import {
  computeHistoryCutoffServerSeq,
  type HistoryMessage,
  selectConfirmedHistoryMessages,
  defaultWebCryptoSha256Hex as sha,
} from "@ai-chat-app/shared";
import { lessonRowSqlCondition } from "../lessons/state";
import {
  resolveEffectiveSettings,
  type SettingsModel,
  type SettingsProvider,
} from "../settings/resolve";
import { type C, guarded, obj, q, type Row, reject, result, snap, str } from "./read-common";
import type { McpSnapshotObject } from "./types";

/**
 * 読み取り道具 `read_job_context`（設計案の読み口・viewer 資格の接続だけが呼べる）。
 *
 * claim 済みの1ジョブについて、生成に必要な文脈をアプリ DB の正本から1回で組み立てて返す。
 * - 範囲の判定は既存の読み取り道具と同じ仕組み（read-common の viewer・permitted・conv）を再利用する。
 *   ジョブは `conv` に載る会話のものだけを対象にし、範囲外・不存在はどちらも not_found にする。
 * - 範囲内でも claim 済み（生成中）の状態でないジョブは対象にしない（CLAIMED_JOB_STATUS を参照）。
 *   未 claim・終端・状態不明はいずれも out-of-scope と同じ not_found にし、存在も内容も漏らさない。
 * - 確定履歴の採録条件・順序は runner-api の confirmed_history と同じ正本
 *   （selectConfirmedHistoryMessages / computeHistoryCutoffServerSeq）を使う。
 * - 読み取り処理では D1 へ一切書き込まない（1回の読み取り専用 batch で組み立てる）。
 * - 応答の大きさは既存の道具と同じ 64 KiB の枠（result）に収める。履歴が大きすぎる時は
 *   履歴を載せず size_status だけを返し、呼び出し側が再構成できないことを見失わないようにする。
 */

/**
 * 確定履歴の本文（body_md）の合計文字数の上限。
 * これを超える履歴は欠落なしに1回で返せないので、履歴を載せず
 * `size_status: "reconstruction_unavailable"` だけを返す。上限はここで変える。
 */
export const CONFIRMED_HISTORY_MAX_CHARS = 200_000;

/** 記憶・ルールの本文を1本にまとめる時の区切り（settings/resolve の合成と同じ流儀）。 */
const MEMORY_RULES_SEPARATOR = "\n\n";

/**
 * 生成中（claim 済み）を表す `ai_jobs.status` の値。この道具が扱えるのはこの状態のジョブだけ。
 *
 * 語彙と根拠（migrations/app/0001_phase1_initial.sql の ai_jobs.status の定義）:
 *   queued | running | handoff | waiting_approval | manual_review | unresumable
 *   | completed | failed | cancelled
 * このうち claim の遷移（runner-api の claimCandidate: 候補条件は status='queued' か
 * lease 切れの 'running' で、確定は `UPDATE ai_jobs SET status = 'running' ... RETURNING *`）が
 * 成功した後に付く状態は 'running' だけ。'queued' は未 claim（または再試行待ち）、
 * 'handoff' / 'waiting_approval' は応答を確定して lease を手放した後の状態（baton が
 * 結果メッセージを書いて status を遷移させる）、'unresumable' / 'completed' / 'failed' /
 * 'cancelled' は終端。よって claim 済みの段階の状態は 'running' のみを対象にする。
 */
export const CLAIMED_JOB_STATUS = "running";

/**
 * 対象ジョブの行。範囲は `conv`（viewer と permitted から導く既存の会話範囲）で判定する。
 * 会話とプロジェクトが食い違うジョブは対象にしない（candidate-scope の jobs と同じ条件）。
 * 束縛は ?6 に対象ジョブ ID を取る。
 */
const scopedJob = `, job AS (
 SELECT j.id AS job_id, j.conversation_id AS conversation_id,
  COALESCE(j.project_id, c.project_id) AS project_id, j.message_id AS message_id,
  j.target_member_id AS target_member_id, j.turn_seq AS turn_seq,
  j.history_cutoff_turn_seq AS history_cutoff_turn_seq,
  j.history_cutoff_server_seq AS history_cutoff_server_seq,
  j.status AS status, j.attempt_generation AS attempt_generation, j.updated_at AS updated_at,
  c.last_server_seq AS last_server_seq, c.last_turn_seq AS last_turn_seq
 FROM ai_jobs j JOIN conv c ON c.id=j.conversation_id AND c.project_id IS j.project_id
 WHERE j.id=?6) `;

// runner-api の readHistory と同じ条件・順序。採録判定は selectConfirmedHistoryMessages が行う。
const historySql = `SELECT m.id AS id, m.turn_seq AS turn_seq, m.server_seq AS server_seq,
  m.sender_type AS sender_type, m.sender_member_id AS sender_member_id,
  m.delivery_status AS delivery_status, m.content_md AS content_md, m.created_at AS created_at,
  am.name AS member_name
 FROM job j JOIN messages m ON m.conversation_id=j.conversation_id
 LEFT JOIN ai_members am ON am.id=m.sender_member_id
 WHERE m.turn_seq < COALESCE(j.history_cutoff_turn_seq,j.turn_seq) OR m.id=j.message_id
 ORDER BY m.turn_seq, m.server_seq`;

const originSql = `SELECT m.id AS message_id, m.content_md AS body_md, m.created_at AS created_at,
  m.sender_type AS sender_type, am.name AS member_name
 FROM job j JOIN messages m ON m.id=j.message_id AND m.conversation_id=j.conversation_id
 LEFT JOIN ai_members am ON am.id=m.sender_member_id`;

// 宛先メンバーの現行値。上書きは配属が有効な時だけ効く（read-bundle と同じ解決経路）。
// 接続がそのプロジェクトを読めるときだけ上書きを載せる（permitted を読み取り時に引き直す）。
const memberSql = `SELECT m.id AS member_id, m.name AS display_name, m.provider_id AS provider_id,
  m.default_model AS default_model, m.default_effort AS default_effort,
  m.default_custom_prompt AS default_custom_prompt,
  pr.supports_model_selection AS sm, pr.supports_effort_selection AS se, pr.supports_custom_prompt AS sp,
  pm.override_model AS override_model, pm.override_effort AS override_effort,
  pm.override_custom_prompt AS override_custom_prompt, pm.project_prompt_append AS project_prompt_append
 FROM job j JOIN ai_members m ON m.id=j.target_member_id
 JOIN ai_providers pr ON pr.id=m.provider_id
 LEFT JOIN permitted g ON g.id=j.project_id
 LEFT JOIN project_members pm ON pm.project_id=g.id AND pm.member_id=m.id AND pm.is_active=1`;

const modelsSql = `SELECT z.model_slug AS model_slug, z.is_default AS is_default, z.is_enabled AS is_enabled,
  z.allowed_efforts_json AS allowed_efforts_json
 FROM job j JOIN ai_members m ON m.id=j.target_member_id
 JOIN ai_provider_models z ON z.provider_id=m.provider_id
 ORDER BY z.sort_order, z.model_slug`;

// 参照文書の選定は read_context の project_bundle と同じ（正本かつ自動参照対象）。
const documentsSql = `SELECT d.id AS document_id, d.title AS title, d.content_md AS body_md, d.revision AS revision
 FROM job j JOIN permitted g ON g.id=j.project_id
 JOIN documents d ON d.project_id=g.id AND d.doc_status='canonical' AND d.is_pinned_context=1
 ORDER BY d.id`;

// その席（宛先メンバー）とそのプロジェクトに効く記憶・ルール。正本にある分だけを承認の古い順に読む。
const memorySql = `SELECT mr.id AS id, mr.content_md AS content_md, mr.revision AS revision
 FROM job j JOIN memories_and_rules mr ON mr.status='approved' AND mr.is_active=1
 WHERE ((mr.scope_type='project' AND mr.scope_id=j.project_id)
   OR (mr.scope_type='member' AND mr.scope_id=j.target_member_id))
  AND ${lessonRowSqlCondition("mr")}
 ORDER BY mr.approved_at ASC, mr.id ASC`;

// 利用者発言の表示名はアプリ DB の正本（単一利用者）から引く。無ければ null。
const userNameSql = `SELECT (SELECT display_name FROM app_users ORDER BY id LIMIT 1) AS display_name FROM job j`;

type JobRow = {
  job_id: string;
  conversation_id: string;
  project_id: string | null;
  message_id: string;
  target_member_id: string;
  turn_seq: number;
  history_cutoff_turn_seq: number | null;
  history_cutoff_server_seq: number | null;
  status: string;
  attempt_generation: number;
  updated_at: string;
  last_server_seq: number;
  last_turn_seq: number;
};

type HistoryRow = Pick<
  HistoryMessage,
  | "id"
  | "turn_seq"
  | "server_seq"
  | "sender_type"
  | "sender_member_id"
  | "delivery_status"
  | "content_md"
> & { created_at: string; member_name: string | null };

type OriginRow = {
  message_id: string;
  body_md: string;
  created_at: string;
  sender_type: string;
  member_name: string | null;
};

type MemberRow = {
  member_id: string;
  display_name: string;
  provider_id: string;
  default_model: string | null;
  default_effort: string | null;
  default_custom_prompt: string | null;
  sm: number;
  se: number;
  sp: number;
  override_model: string | null;
  override_effort: string | null;
  override_custom_prompt: string | null;
  project_prompt_append: string | null;
};

type ModelRow = {
  model_slug: string;
  is_default: number;
  is_enabled: number;
  allowed_efforts_json: string | null;
};

type DocumentRow = { document_id: string; title: string; body_md: string; revision: number };
type MemoryRow = { id: string; content_md: string; revision: number };

function nullableText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** 発言者の表示名。AI メンバーはその名前、利用者は利用者の表示名、それ以外は null。 */
function authorName(senderType: string, memberName: string | null, userName: string | null) {
  if (senderType === "ai_member") return memberName;
  if (senderType === "user") return userName;
  return null;
}

/** 宛先メンバーの現行の実効設定（read-bundle と同じ解決経路を通す）。 */
async function memberSettings(row: MemberRow, models: readonly ModelRow[]) {
  const provider: SettingsProvider = {
    id: row.provider_id,
    supports_model_selection: row.sm === 1 ? 1 : 0,
    supports_effort_selection: row.se === 1 ? 1 : 0,
    supports_custom_prompt: row.sp === 1 ? 1 : 0,
  };
  const list: SettingsModel[] = models.map((model) => ({
    model_slug: model.model_slug,
    is_default: model.is_default === 1 ? 1 : 0,
    is_enabled: model.is_enabled === 1 ? 1 : 0,
    allowed_efforts_json: nullableText(model.allowed_efforts_json),
  }));
  const effective = await resolveEffectiveSettings(
    provider,
    list,
    {
      default_model: nullableText(row.default_model),
      default_effort: nullableText(row.default_effort),
      default_custom_prompt: nullableText(row.default_custom_prompt),
    },
    {
      override_model: nullableText(row.override_model),
      override_effort: nullableText(row.override_effort),
      override_custom_prompt: nullableText(row.override_custom_prompt),
      project_prompt_append: nullableText(row.project_prompt_append),
    },
  );
  return {
    member_id: row.member_id,
    display_name: row.display_name,
    model: effective.model,
    effort: effective.effort,
    custom_prompt: effective.custom_prompt,
    config_hash: effective.config_hash,
  };
}

/**
 * 対象ジョブが claim 済み（生成中）だと確認できるか。状態や同一性の項目が取れない行は
 * 「確認できない」として対象にしない（範囲外と同じ not_found にする）。
 */
function isClaimedJob(job: JobRow | undefined): job is JobRow {
  return (
    job !== undefined &&
    nullableText(job.status) === CLAIMED_JOB_STATUS &&
    nullableText(job.job_id) !== null &&
    nullableText(job.conversation_id) !== null
  );
}

export function runReadJobContext(c: C, raw: unknown) {
  return guarded(async () => {
    const a = obj(raw ?? {}, ["job_id", "fingerprint_only"]),
      jobId = str(a.job_id);
    // 既定値を入れる前に型を検証する。明示的な null を「未指定」に潰さないため、
    // 省略（キーが無い）と null／文字列／数値／オブジェクトを区別する。
    if ("fingerprint_only" in a && typeof a.fingerprint_only !== "boolean")
      reject("validation_error");
    const fingerprintOnly = a.fingerprint_only === true;

    // 読み取り専用の1回の batch。ジョブが範囲に無ければ他の結果は使わない。
    const batch = await c.db.batch<Row>([
      q(c, scopedJob + "SELECT * FROM job", jobId),
      q(c, scopedJob + historySql, jobId),
      q(c, scopedJob + originSql, jobId),
      q(c, scopedJob + memberSql, jobId),
      q(c, scopedJob + modelsSql, jobId),
      q(c, scopedJob + documentsSql, jobId),
      q(c, scopedJob + memorySql, jobId),
      q(c, scopedJob + userNameSql, jobId),
    ]);

    const job = batch[0]?.results[0] as unknown as JobRow | undefined;
    // 範囲内でも claim 済み（生成中）でなければ対象にしない。通常形・fingerprint_only の
    // どちらも、範囲外・不存在と同じ not_found にして内容も存在も漏らさない。
    if (!isClaimedJob(job)) reject("not_found");
    const origin = batch[2]?.results[0] as unknown as OriginRow | undefined;
    if (!origin) reject("snapshot_changed");

    const conversationId = String(job.conversation_id),
      userName = nullableText(batch[7]?.results[0]?.display_name);

    // 確定履歴は runner-api と同じ境界・同じ採録条件で選ぶ。
    const rows = (batch[1]?.results ?? []) as unknown as HistoryRow[],
      firstClaim = job.history_cutoff_turn_seq === null,
      cutoffTurn = Number(job.history_cutoff_turn_seq ?? job.turn_seq),
      cutoffServer = firstClaim
        ? computeHistoryCutoffServerSeq(rows, cutoffTurn)
        : Number(job.history_cutoff_server_seq ?? 0),
      history = selectConfirmedHistoryMessages(
        rows,
        cutoffTurn,
        cutoffServer,
        String(job.message_id),
      );

    // 指紋は確定履歴の message_id を順序どおり連結したものの SHA-256（16進）。
    const ids = history.map((message) => String(message.id)),
      historyFingerprint = await sha(ids.join("")),
      latestConfirmedId = ids.length > 0 ? (ids[ids.length - 1] ?? null) : null;

    const objects: McpSnapshotObject[] = [
      await snap(
        "job",
        String(job.job_id),
        `status=${String(job.status)};attempt_generation=${String(job.attempt_generation)};updated_at=${String(job.updated_at)}`,
        {
          job_id: job.job_id,
          conversation_id: job.conversation_id,
          project_id: job.project_id,
          status: job.status,
          attempt_generation: job.attempt_generation,
        },
      ),
      await snap(
        "conversation",
        conversationId,
        `last_server_seq=${String(job.last_server_seq)};last_turn_seq=${String(job.last_turn_seq)}`,
        {
          conversation_id: conversationId,
          last_server_seq: job.last_server_seq,
          last_turn_seq: job.last_turn_seq,
        },
      ),
    ];

    // 指紋だけを求められた時は、履歴の大きさに関わらず指紋と末尾 ID を返す。
    if (fingerprintOnly) {
      return result(
        c,
        objects,
        {
          job_id: String(job.job_id),
          history_fingerprint: historyFingerprint,
          latest_confirmed_id: latestConfirmedId,
          assembled_at: c.observedAt,
        },
        null,
      );
    }

    // 履歴を欠落なしに返せない大きさなら、履歴も他の項目も載せない。
    const historyChars = history.reduce(
      (sum, message) => sum + String(message.content_md).length,
      0,
    );
    if (historyChars > CONFIRMED_HISTORY_MAX_CHARS) {
      return result(c, objects, { size_status: "reconstruction_unavailable" }, null);
    }

    const memberRow = batch[3]?.results[0] as unknown as MemberRow | undefined;
    if (!memberRow) reject("snapshot_changed");
    const settings = await memberSettings(
      memberRow,
      (batch[4]?.results ?? []) as unknown as ModelRow[],
    );
    const docs = (batch[5]?.results ?? []) as unknown as DocumentRow[],
      memory = (batch[6]?.results ?? []) as unknown as MemoryRow[];

    objects.push(
      await snap(
        "member_settings",
        `${String(memberRow.member_id)}:${String(job.project_id ?? "")}`,
        settings.config_hash,
        {
          member_id: settings.member_id,
          model: settings.model,
          effort: settings.effort,
          custom_prompt: settings.custom_prompt,
        },
      ),
      ...(await Promise.all(
        docs.map((doc) =>
          snap("document", String(doc.document_id), `revision=${String(doc.revision)}`, {
            document_id: doc.document_id,
            title: doc.title,
            revision: doc.revision,
          }),
        ),
      )),
    );

    const memoryRulesMd =
      memory.length === 0
        ? null
        : memory.map((entry) => String(entry.content_md)).join(MEMORY_RULES_SEPARATOR);

    return result(
      c,
      objects,
      {
        job_id: String(job.job_id),
        conversation_id: conversationId,
        member: {
          member_id: settings.member_id,
          display_name: settings.display_name,
          model: settings.model,
          effort: settings.effort,
          custom_prompt: settings.custom_prompt,
        },
        origin_message: {
          message_id: String(origin.message_id),
          author_name: authorName(
            String(origin.sender_type),
            nullableText(origin.member_name),
            userName,
          ),
          body_md: String(origin.body_md),
          created_at: String(origin.created_at),
        },
        confirmed_history: history.map((message) => ({
          message_id: String(message.id),
          role: String(message.sender_type),
          author_name: authorName(
            String(message.sender_type),
            nullableText(message.member_name),
            userName,
          ),
          body_md: String(message.content_md),
          confirmed_at: String(message.created_at),
        })),
        history_fingerprint: historyFingerprint,
        latest_confirmed_id: latestConfirmedId,
        assembled_at: c.observedAt,
        project_reference_docs: docs.map((doc) => ({
          document_id: String(doc.document_id),
          title: String(doc.title),
          body_md: String(doc.body_md),
        })),
        memory_rules_md: memoryRulesMd,
        size_status: "ok",
      },
      null,
    );
  });
}
