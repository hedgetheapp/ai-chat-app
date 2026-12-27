import {
  calculateJobCompletedExp,
  defaultWebCryptoSha256Hex,
  EXP_REWARDS,
  isTerminalJobStatus,
} from "@ai-chat-app/shared";
import { incrementThreadReplyCountStatement } from "../conversations/reply-count";
import { buildExpCreditStatements, buildLinkedTaskCompletedExpStatements } from "../exp";
import {
  arrivalRecordStatement,
  computeActualSec,
  type GenerationGuard,
  type JobRow,
  nextUpdatedAtSql,
} from "../jobs/shared";
import {
  AUDIT_EVENT_TYPES,
  recordAuditCounted,
  recordAuditStatementCounted,
} from "../observability/audit";
import { newId } from "../settings/members";
import { notifyConversationChanged } from "../web-sync-notify";
import { guarded, int, obj, Refusal, reject, result, snap, str } from "./read-common";
import type { McpToolCallContext } from "./tools";
import type { McpErrorCode, McpToolResult } from "./types";

/**
 * MCP 書き口（第1段）の共通部品と書き込み道具。
 *
 * - 書き込み道具は actor 資格の接続だけが呼べる（資格の振り分けは tools.ts が行う）
 * - 範囲と対象の当たり判定は毎回 D1 で引き直す（接続レコードの付与だけを信じない）
 * - 失敗は固定文言の業務コードだけで返し、どのガードで落ちたかを漏らさない
 * - 監査は1呼び出し1行だけ残し、秘密・本文・生の入力値は決して載せない
 */

/** claim の lease 長（10分）。進捗の延長も同じ長さを使う。 */
const CLAIM_LEASE_MS = 10 * 60 * 1000;
const PROGRESS_LEASE_MS = CLAIM_LEASE_MS;
/** 引数の文字数上限。 */
const EXECUTOR_INSTANCE_ID_MAX = 128;
const CLAIM_REQUEST_ID_MAX = 256;
/** 進捗の上限。既存の進捗口と同じく UTF-8 のバイト数で測る。 */
const PHASE_MAX_BYTES = 128;
const LIVE_TEXT_MAX_BYTES = 384;
/** 出来事一覧の既定件数と上限、カーソルの文字数上限。 */
const EVENTS_LIMIT_DEFAULT = 20;
const EVENTS_LIMIT_MAX = 50;
const EVENT_CURSOR_MAX_CHARS = 8192;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 文字数ではなく UTF-8 のバイト数で測る（既存の進捗口と同じ）。 */
function utf8Length(value: string): number {
  return encoder.encode(value).length;
}

/** ai_jobs の書き込み経路で参照する列（0018・0019 で足された列を含む）。 */
export type WriteJobRow = JobRow & {
  claim_request_hash: string | null;
  started_attempt_generation: number | null;
};

/**
 * 接続が今も書き込みに使えることの SQL ガード。
 * プレースホルダは (connection_id, member_id, nowIso) の順。
 *
 * 失効期限の比較は strftime で正準形（UTC のミリ秒付き ISO）へ直してから行う。
 * オフセット付きの値も UTC に直るので、文字列比較のように書式の違いで順序が崩れない。
 * 解釈できない値（'never' など）は strftime が NULL を返すので、この項が成り立たず
 * ガードは落ちる（期限の判定不能を通さない）。束縛は正準形の nowIso のまま。
 *
 * ただし strftime は SQLite だけが解釈する形（'now' やユリウス日数）も読めてしまうので、
 * 書式そのものも GLOB で確かめる。通すのは auth.ts の parseExpiryMs が受けるのと同じ族
 * （正準形の ISO と、オフセット付きの ISO）だけ。日付と時刻の区切りまでは文字で見て、
 * それ以降（小数秒・オフセット・Z）は strftime の比較に委ねる。
 *
 * 目指す形は '[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}*' だが、
 * D1（workerd）の SQLite は GLOB のパターン長を 50 文字までに制限しており（超過は
 * 「LIKE or GLOB pattern too complex」で文ごと落ちる）、1本の GLOB では足りない。
 * 同じ形を、日付と時刻の区切りまで（1〜11 文字目）と秒まで（12〜19 文字目）の
 * 2本に分けて確かめる。2本を合わせた条件は上の1本と同じ文字だけを通す。
 *
 * 文字だけでは足りないので、範囲と正規化も見る（auth.ts の parseExpiryMs と同じ族）。
 * - 時・分・秒と、オフセットの時・分の範囲（24 時や 60 分を通さない）
 * - 丸め戻し（round-trip）：strftime へ通した時に別の日時へ化けないこと
 *   （'2030-02-30' は '2030-03-02' に化けるので落ちる）。オフセット付きの値は
 *   strftime が UTC へ直してしまうため、壁時計の部分（1〜19 文字目）で確かめる
 * - 終端：'Z' か ±HH:MM のどちらか。' Z' や '+0900' のような崩れた終端を通さない
 * - オフセットの直前は数字（'…00 +09:00' のように空白を挟む崩れた値を落とす）
 * - オフセットの範囲は |offset| ≤ 14:00（14 時は分が 00 の時だけ許す。+15:00 等を落とす）
 * - 小数秒は「無し」か「ちょうど3桁」のどちらか（'.' の位置と桁数を Z／オフセットの
 *   それぞれの枝で確かめる。'.12Z'・'.1239Z'・'.1239+09:00' のような値を落とす）
 * - NUL バイトを含む値は落とす（SQLite の関数は埋め込み NUL 以降を無視するため、
 *   書式や範囲の確認が後半を見ずに通ってしまう。instr で先に弾く、M9）
 */
export const CONNECTION_GUARD_SQL =
  "EXISTS (SELECT 1 FROM mcp_connections c JOIN ai_members m ON m.id = c.member_id WHERE c.id = ? AND c.member_id = ? AND c.status = 'active' AND c.qualification = 'actor' AND c.expires_at IS NOT NULL AND instr(c.expires_at, char(0)) = 0 AND c.expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*' AND substr(c.expires_at, 12, 8) GLOB '[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*' AND substr(c.expires_at, 12, 2) < '24' AND substr(c.expires_at, 15, 2) < '60' AND substr(c.expires_at, 18, 2) < '60' AND (strftime('%Y-%m-%dT%H:%M:%S', c.expires_at) = substr(c.expires_at, 1, 19) OR (substr(c.expires_at, -6, 1) IN ('+', '-') AND strftime('%Y-%m-%dT%H:%M:%S', substr(c.expires_at, 1, 19)) = substr(c.expires_at, 1, 19))) AND ((substr(c.expires_at, -1) = 'Z' AND substr(c.expires_at, -2, 1) GLOB '[0-9.]' AND (instr(c.expires_at, '.') = 0 OR (substr(c.expires_at, -5, 1) = '.' AND substr(c.expires_at, -4, 3) GLOB '[0-9][0-9][0-9]' AND substr(c.expires_at, -6, 1) GLOB '[0-9]'))) OR (substr(c.expires_at, -6, 1) IN ('+', '-') AND substr(c.expires_at, -3, 1) = ':' AND substr(c.expires_at, -7, 1) GLOB '[0-9]' AND substr(c.expires_at, -5, 2) GLOB '[0-9][0-9]' AND substr(c.expires_at, -2) GLOB '[0-9][0-9]' AND substr(c.expires_at, -5, 2) < '24' AND substr(c.expires_at, -2) < '60' AND (CAST(substr(c.expires_at, -5, 2) AS INTEGER) < 14 OR (substr(c.expires_at, -5, 2) = '14' AND substr(c.expires_at, -2) = '00')) AND (instr(c.expires_at, '.') = 0 OR (substr(c.expires_at, -10, 1) = '.' AND substr(c.expires_at, -9, 3) GLOB '[0-9][0-9][0-9]' AND substr(c.expires_at, -11, 1) GLOB '[0-9]')))) AND strftime('%Y-%m-%dT%H:%M:%fZ', c.expires_at) > ? AND m.is_archived = 0)";

/**
 * ジョブ行が接続の書ける範囲にあることの条件。
 * プレースホルダはテキスト順に (pm.member_id, g.connection_id, c2.id)。
 * 呼び出し側は [memberId, connectionId, connectionId] をこの順で束縛する。
 */
export function jobScopeSql(alias: string): string {
  return `(${alias}.project_id IS NOT NULL AND EXISTS (SELECT 1 FROM mcp_connection_project_grants g JOIN project_members pm ON pm.project_id = ${alias}.project_id AND pm.member_id = ? JOIN projects p ON p.id = ${alias}.project_id WHERE g.connection_id = ? AND g.project_id = ${alias}.project_id AND g.is_active = 1 AND g.revoked_at IS NULL AND pm.is_active = 1 AND p.status = 'active')) OR (${alias}.project_id IS NULL AND EXISTS (SELECT 1 FROM mcp_connections c2 WHERE c2.id = ? AND c2.include_main = 1))`;
}

type GatedJobRow = WriteJobRow & { in_scope: number | null };

/**
 * 対象ジョブを読み、接続ガード・範囲・宛先の当たり判定を通す。
 * 接続が今も有効な actor 資格でない・行が無い・宛先が接続メンバーと違う・範囲外の
 * いずれでも null を返す（呼び出し側で not_found にする）。
 *
 * 束縛順はテキスト順：(範囲条件の member_id, connection_id, connection_id,
 *  接続ガードの connection_id, member_id, now, job_id)
 */
export async function loadGatedJob(
  context: McpToolCallContext,
  jobId: string,
): Promise<WriteJobRow | null> {
  const row = await context.db
    .prepare(
      `SELECT j.*, (${jobScopeSql("j")}) AS in_scope FROM ai_jobs j
       WHERE ${CONNECTION_GUARD_SQL} AND j.id = ?`,
    )
    .bind(
      context.principal.member_id,
      context.principal.connection_id,
      context.principal.connection_id,
      context.principal.connection_id,
      context.principal.member_id,
      context.observedAt,
      jobId,
    )
    .first<GatedJobRow>();
  if (row === null) return null;
  if (row.target_member_id !== context.principal.member_id) return null;
  if (Number(row.in_scope) !== 1) return null;
  const { in_scope: _inScope, ...job } = row;
  return job;
}

/** 実行者の同一性。接続に紐づけ、接続をまたいで同じ名前を使えないようにする。 */
export function executorKey(context: McpToolCallContext, executorInstanceId: string): string {
  return `mcp:${context.principal.connection_id}:${executorInstanceId}`;
}

/** 文字列引数に上限を課す。 */
export function strCapped(v: unknown, max: number): string {
  const s = str(v);
  if (s.length > max) reject("validation_error");
  return s;
}

/**
 * 監査に載せてよい対象の可視性条件。loadGatedJob が評価する条件と同じものを EXISTS 1本にまとめる。
 * ジョブが存在し、宛先が接続メンバーで、範囲条件（jobScopeSql）と接続ガードが成り立つこと。
 *
 * 束縛順はテキスト順：(job_id, 宛先の member_id,
 *  範囲条件の member_id, connection_id, connection_id,
 *  接続ガードの connection_id, member_id, now)
 */
function auditTargetVisibleSql(): string {
  return `EXISTS (SELECT 1 FROM ai_jobs j WHERE j.id = ? AND j.target_member_id = ? AND (${jobScopeSql("j")}) AND ${CONNECTION_GUARD_SQL})`;
}

/** auditTargetVisibleSql の束縛値（テキスト順）。 */
function auditTargetVisibleBinds(context: McpToolCallContext, jobId: string): string[] {
  const connectionId = context.principal.connection_id;
  const memberId = context.principal.member_id;
  return [
    jobId,
    memberId,
    memberId,
    connectionId,
    connectionId,
    connectionId,
    memberId,
    context.observedAt,
  ];
}

/**
 * 対象を確定させた書き込み道具の監査行を、1本の INSERT ... SELECT で入れる（M8）。
 *
 * 対象（target_id と trace_id）は挿入文の中で決める。読み直し（loadGatedJob）で確かめてから
 * 別の文で入れる形だと、確かめと挿入の間に付与が取り消された時に、見えなくなった対象を
 * 残してしまう。ここでは CASE WHEN <可視性 EXISTS> THEN ? ELSE NULL END を挿入文の中に置き、
 * 可視性の判定と挿入を同じ文の中で行う（見えない対象は NULL に落ちる）。
 *
 * 行の作りは recordAuditCounted と同じ（ID は newId、列と並びも同じ）。
 * 束縛順はテキスト順：(id, actor_type, actor_id, event_type, target_type,
 *  対象の可視性条件, target_id の値, 同じ可視性条件, trace_id の値, summary_json, created_at)。
 */
function writeToolAuditStatement(
  context: McpToolCallContext,
  tool: string,
  jobId: string,
  generation: number | null,
  resultCode: string,
  extra?: Record<string, unknown>,
): D1PreparedStatement {
  const nowIso = context.observedAt;
  const visible = auditTargetVisibleSql();
  const visibleBinds = auditTargetVisibleBinds(context, jobId);
  return context.db
    .prepare(
      `INSERT INTO audit_logs (
        id, actor_type, actor_id, event_type, target_type, target_id,
        trace_id, summary_json, created_at
      )
      SELECT ?, ?, ?, ?, ?,
        CASE WHEN ${visible} THEN ? ELSE NULL END,
        CASE WHEN ${visible} THEN ? ELSE NULL END,
        ?, ?`,
    )
    .bind(
      newId(Date.parse(nowIso)),
      "worker",
      context.principal.connection_id,
      AUDIT_EVENT_TYPES.mcpWriteTool,
      "ai_job",
      ...visibleBinds,
      jobId,
      ...visibleBinds,
      jobId,
      JSON.stringify({
        connection_id: context.principal.connection_id,
        tool,
        generation,
        result_code: resultCode,
        ...(extra ?? {}),
      }),
      nowIso,
    );
}

/**
 * 書き込み道具の監査を1行残す。
 * summary には接続・道具名・世代・結果コードと、呼び出し側が渡したマスク済みの値だけを載せる。
 * 監査の失敗は道具呼び出しを失敗させない。
 *
 * 対象を確定させた呼び出しは、対象の当たり判定を挿入文の中へ取り込んだ文で入れる（M8）。
 * 対象を確定させなかった呼び出し（claim_job の not_found など）は、これまでどおり
 * 対象なしの1行を recordAuditCounted で入れる。
 */
export async function auditWriteTool(
  context: McpToolCallContext,
  tool: string,
  jobId: string | null,
  generation: number | null,
  resultCode: string,
  extra?: Record<string, unknown>,
): Promise<void> {
  if (jobId === null) {
    await recordAuditCounted(
      context.db,
      {
        actorType: "worker",
        actorId: context.principal.connection_id,
        eventType: AUDIT_EVENT_TYPES.mcpWriteTool,
        targetType: "ai_job",
        targetId: undefined,
        traceId: undefined,
        summary: {
          connection_id: context.principal.connection_id,
          tool,
          generation,
          result_code: resultCode,
          ...(extra ?? {}),
        },
      },
      context.observedAt,
    );
    return;
  }
  // 監査の書き込み失敗は道具呼び出しを失敗させない。失敗は recordAuditCounted と同じく
  // 計数器で観測可能にする（専用文も recordAuditStatementCounted を通す、N6）。
  await recordAuditStatementCounted(context.db, () =>
    writeToolAuditStatement(context, tool, jobId, generation, resultCode, extra),
  );
}

/**
 * 道具の振り分け段で起きた拒否の監査を1行残す。
 *
 * 書き込み道具を呼んだのに、資格が合わない（viewer 接続）・引数の形が壊れている、
 * といった理由で道具の処理へ入る前に断った場合でも、呼び出しの事実は1行残す。
 * この段では対象を確かめていないので、世代と対象は null のままにする。
 * 監査の失敗は拒否の応答を変えない（recordAuditCounted が件数だけを観測可能にする）。
 */
export async function auditDispatchRefusal(
  context: McpToolCallContext,
  tool: string,
  resultCode: McpErrorCode,
): Promise<void> {
  await recordAuditCounted(
    context.db,
    {
      actorType: "worker",
      actorId: context.principal.connection_id,
      eventType: AUDIT_EVENT_TYPES.mcpWriteTool,
      targetType: "ai_job",
      targetId: undefined,
      traceId: undefined,
      summary: {
        connection_id: context.principal.connection_id,
        tool,
        generation: null,
        result_code: resultCode,
      },
    },
    context.observedAt,
  );
}

/**
 * 変更が確定した会話だけを web-sync 通知へ回す（呼び出し側の判別子で確定を確かめた後に呼ぶ）。
 * 通知経路の失敗は道具の結果へ波及させない。
 */
async function notifyJobConversation(
  context: McpToolCallContext,
  job: Pick<JobRow, "conversation_id">,
): Promise<void> {
  const env = context.env;
  if (!env) return;
  try {
    await notifyConversationChanged(env, [job.conversation_id]);
  } catch {
    // 通知できなくても道具の結果は変えない。
  }
}

/** 書き込み道具の成功形。対象ジョブ1件を版つきで載せる。 */
export async function writeResult(
  context: McpToolCallContext,
  job: Pick<JobRow, "id" | "attempt_generation">,
  data: unknown,
): Promise<McpToolResult<unknown>> {
  const object = await snap("ai_job", job.id, String(job.attempt_generation), data);
  return result(context, [object], data, null);
}

/**
 * 監査に載せる、呼び出しの途中で確定した対象と世代。
 * generation は呼び出しが提示した世代だけを入れる（claim_job は世代を提示しないので null のまま）。
 */
export type WriteAuditState = {
  jobId: string | null;
  generation: number | null;
  /** summary へ足す、呼び出し側が確定させたマスク済みの値（秘密・本文は載せない）。 */
  extra?: Record<string, unknown>;
};

/**
 * 1呼び出し1回だけ監査する包み。
 * 成功・業務上の失敗（Refusal）・想定外の例外のいずれでも結果コードを1度だけ記録し、
 * 結果（または例外）はそのまま呼び出し側へ返す。監査は必ず1呼び出し1行になる。
 * 呼び出しが確定させた対象を監査に載せてよいかは、記録の文の中で判定する（M8）。
 * ここで読み直してから別の文で入れると、読み直しと挿入の間に当たり判定が外れた
 * （付与の取り消し・接続の失効など）時に、見えなくなった対象を残してしまう。
 */
export async function auditedWrite(
  context: McpToolCallContext,
  tool: string,
  state: WriteAuditState,
  work: () => Promise<McpToolResult<unknown>>,
): Promise<McpToolResult<unknown>> {
  // 操作の結果（値または例外）を先に確定させ、監査の試行とは完全に切り離す（N6）。
  // 監査の組み立て・実行のどちらで落ちても、操作の結果を変えない。
  let outcome: McpToolResult<unknown> | undefined;
  let thrown: unknown;
  let threw = false;
  try {
    outcome = await work();
  } catch (error) {
    threw = true;
    thrown = error;
  }
  // 想定外の例外も業務上の失敗と同じく1行残す（例外の文言は監査に載せない）。
  const resultCode = threw
    ? thrown instanceof Refusal
      ? thrown.code
      : "internal_error"
    : outcome?.ok
      ? "ok"
      : (outcome?.error.code ?? "internal_error");
  // 監査は1回だけ試す。ここで起きた例外は握りつぶし、結果も例外も変えない。
  try {
    await auditWriteTool(context, tool, state.jobId, state.generation, resultCode, state.extra);
  } catch {
    // 監査の失敗で操作の結果を変えない（計数は auditWriteTool 側で行う）。
  }
  if (threw) throw thrown;
  return outcome as McpToolResult<unknown>;
}

/** 生きている lease を持つ実行中のジョブか。 */
function hasLiveLease(job: JobRow, nowIso: string): boolean {
  return job.status === "running" && job.lease_expires_at !== null && job.lease_expires_at > nowIso;
}

/** claim の応答に載せる形。 */
function claimPayload(job: JobRow, replayed: boolean) {
  return {
    job_id: job.id,
    attempt_generation: job.attempt_generation,
    lease_token: job.lease_token,
    lease_expires_at: job.lease_expires_at,
    effective_model: job.effective_model,
    effective_effort: job.effective_effort,
    effective_custom_prompt: job.effective_custom_prompt,
    replayed,
  };
}

/**
 * claim の UPDATE が 0 件だったときの分類。
 * どのガードで落ちたかは返さず、呼び出し側が扱える業務コードだけに丸める。
 * 終端済みは already_finalized（設計 §2.1）、それ以外は already_claimed の汎用形。
 */
function classifyClaimFailure(job: JobRow, nowIso: string): McpErrorCode {
  if (job.cancel_requested === 1) return "cancel_requested";
  if (isTerminalJobStatus(job.status)) return "already_finalized";
  if (hasLiveLease(job, nowIso)) return "already_claimed";
  return "already_claimed";
}

/**
 * claim の CAS が 0 件だった時に、監査の summary へ残す内部の理由。
 *
 * 外部へ返す結果コード（classifyClaimFailure）は変えず、どのガードで落ちたかを
 * 運用が辿れるようにするためだけの値。秘密・本文・依頼 ID は載せない。
 * 判定は上から順に、決まったものから確定させる。
 * - 読み直した行が終端 → already_finalized
 * - 取消要求が立っている → cancel_requested
 * - 読み直した行に生きた lease がある → self_live_lease
 * - 順序ガードの下でブロッカーになる先行が残っている → prior_blocking
 * - 後続の確保が確定している（後続の世代が 1 以上） → successor_claimed
 * - 同じ会話・同じ宛先に生きた lease の実行中がある → member_active
 * - どれでもない → cas_other
 *
 * 読み直しの追加 SELECT はこの関数の中だけで、CAS が 0 件だった時にしか呼ばない。
 */
async function claimFailureReason(
  context: McpToolCallContext,
  job: WriteJobRow,
  nowIso: string,
): Promise<string> {
  if (isTerminalJobStatus(job.status)) return "already_finalized";
  if (job.cancel_requested === 1) return "cancel_requested";
  if (hasLiveLease(job, nowIso)) return "self_live_lease";
  // 順序ガード（CLAIM_UPDATE_SQL の prior）と同じ条件で、ブロッカーになる先行が残っているか。
  const prior = await context.db
    .prepare(
      `SELECT 1 AS blocked FROM ai_jobs prior
       WHERE prior.conversation_id = ?
         AND prior.turn_seq < ?
         AND prior.status IN ('queued','running','handoff','waiting_approval','manual_review')
         AND NOT (
           prior.status = 'running'
           AND prior.lease_expires_at IS NOT NULL
           AND prior.lease_expires_at <= ?
         )
       LIMIT 1`,
    )
    .bind(job.conversation_id, job.turn_seq, nowIso)
    .first<{ blocked: number }>();
  if (prior !== null) return "prior_blocking";
  // 後続ガード（CLAIM_UPDATE_SQL の successor）と同じ条件。後続の確保が確定しているか。
  const successor = await context.db
    .prepare(
      `SELECT 1 AS blocked FROM ai_jobs successor
       WHERE successor.conversation_id = ?
         AND successor.turn_seq > ?
         AND successor.attempt_generation >= 1
       LIMIT 1`,
    )
    .bind(job.conversation_id, job.turn_seq)
    .first<{ blocked: number }>();
  if (successor !== null) return "successor_claimed";
  // 同じ会話・同じ宛先の実行中ガード（CLAIM_UPDATE_SQL の active）と同じ条件。
  const active = await context.db
    .prepare(
      `SELECT 1 AS blocked FROM ai_jobs active
       WHERE active.conversation_id = ?
         AND active.target_member_id = ?
         AND active.id <> ?
         AND active.status = 'running'
         AND active.lease_expires_at > ?
       LIMIT 1`,
    )
    .bind(job.conversation_id, job.target_member_id, job.id, nowIso)
    .first<{ blocked: number }>();
  if (active !== null) return "member_active";
  return "cas_other";
}

/**
 * 文内認可ガード（接続・範囲）の束縛値。
 * テキスト順に (接続ガードの connection_id, member_id, now, 範囲条件の member_id, connection_id, connection_id)。
 */
function guardBinds(context: McpToolCallContext, nowIso: string): string[] {
  const connectionId = context.principal.connection_id;
  const memberId = context.principal.member_id;
  return [connectionId, memberId, nowIso, memberId, connectionId, connectionId];
}

/**
 * 接続ガード（接続が今も有効な actor 資格であること）だけを確かめる。
 * 文を伴わない成功（再生など）を返す前に、文内ガードと同じ条件を読み直して確かめるために使う。
 */
async function connectionGuardHolds(context: McpToolCallContext, nowIso: string): Promise<boolean> {
  const row = await context.db
    .prepare(`SELECT 1 AS ok WHERE ${CONNECTION_GUARD_SQL}`)
    .bind(context.principal.connection_id, context.principal.member_id, nowIso)
    .first<{ ok: number }>();
  return row !== null;
}

/** 提示された世代・lease・実行者が現在の保持者と一致するか（所有の照合）。 */
function ownsJob(
  job: WriteJobRow,
  generation: number,
  leaseToken: string,
  executor: string,
): boolean {
  return (
    job.lease_token === leaseToken &&
    job.attempt_generation === generation &&
    job.claimed_by_runner_id === executor
  );
}

/**
 * 所有の照合に失敗したときの分類。
 * どのガードで落ちたかは返さず、呼び出し側が扱える業務コードだけに丸める。
 */
function classifyOwnershipFailure(job: WriteJobRow): McpErrorCode {
  if (isTerminalJobStatus(job.status)) return "already_finalized";
  if (job.cancel_requested === 1) return "cancel_requested";
  return "stale_generation";
}

/**
 * 書き込み前の分類。終端・取消を先に見て、所有の不一致・lease の失効・
 * 実行中でない状態はすべて stale_generation に丸める（入口判定は予備にすぎない）。
 */
function assertOwnership(
  job: WriteJobRow,
  generation: number,
  leaseToken: string,
  executor: string,
  nowIso: string,
): void {
  if (isTerminalJobStatus(job.status)) reject("already_finalized");
  if (job.cancel_requested === 1) reject("cancel_requested");
  if (!ownsJob(job, generation, leaseToken, executor)) reject("stale_generation");
  if (job.lease_expires_at === null || job.lease_expires_at <= nowIso) reject("stale_generation");
  if (job.status !== "running") reject("stale_generation");
}

/**
 * claim の単文 UPDATE。
 * started_at には触れない。束縛順はテキスト順：
 * (lease_token, lease_expires_at, claimed_by_runner_id, claim_request_hash, updated_at の now,
 *  job_id, target_member_id, 読み直した世代, lease_expires_at 比較の now,
 *  順序ガードの lease 比較の now, 実行中 lease 比較の now,
 *  接続ガードの connection_id, member_id, now, 範囲条件の member_id, connection_id, connection_id)
 *
 * 世代の CAS（attempt_generation = 読んだ時の世代）を条件に含める。
 * 読んだ後に世代が進んでいれば（別の保持者が先に確保していれば）、この文は0件になる。
 *
 * 順序ガード（同じ会話の先行ジョブ）は、status だけでなく lease も見る。
 * 実行中の先行が lease 失効済み（prior.status = 'running' かつ prior.lease_expires_at <= now）なら
 * ブロッカーとして数えない（失敗を報告しないまま放置された running が後続を永久に止めるのを防ぐ）。
 * 免除するのは lease が記録されていて失効している running だけ。lease_expires_at が NULL の
 * running は「失効済み」と判定できないので従来どおり止める（IS NOT NULL を明示して三値論理を避ける）。
 * queued / handoff / waiting_approval / manual_review の先行は lease に関係なく従来どおり止める。
 *
 * 後続ガード（同じ会話の後続ジョブ）は、その確保が一度でも確定していれば
 * （successor.attempt_generation >= 1）、追い越された側を新しい世代で確保させない。
 * 後続の宛先が同じか別かにも、後続が実行中か終端かにも依らない（status を見ない）。
 * 会話の中の結果が turn_seq の昇順に並ぶことを守るため、後続が確定した以上、
 * 追い越された側が新しく実行されたり投稿されたりしてはならない。
 * 一度も確保されていない後続（attempt_generation = 0）はブロッカーにしない
 * （追い越された側自身の正当な再確保を残すため）。
 */
const CLAIM_UPDATE_SQL = `UPDATE ai_jobs AS j
  SET status = 'running',
      lease_token = ?,
      attempt_generation = j.attempt_generation + 1,
      lease_expires_at = ?,
      claimed_by_runner_id = ?,
      claim_request_hash = ?,
      execution_session_id = NULL,
      updated_at = ${nextUpdatedAtSql}
  WHERE j.id = ?
    AND j.target_member_id = ?
    AND j.attempt_generation = ?
    AND j.cancel_requested = 0
    AND (
      j.status = 'queued'
      OR (
        j.status = 'running'
        AND j.lease_expires_at <= ?
        AND j.retry_policy = 'at_least_once'
        AND j.attempt_generation < j.max_attempts
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM ai_jobs prior
      WHERE prior.conversation_id = j.conversation_id
        AND prior.turn_seq < j.turn_seq
        AND prior.status IN ('queued','running','handoff','waiting_approval','manual_review')
        AND NOT (
          prior.status = 'running'
          AND prior.lease_expires_at IS NOT NULL
          AND prior.lease_expires_at <= ?
        )
    )
    AND NOT EXISTS (
      SELECT 1 FROM ai_jobs successor
      WHERE successor.conversation_id = j.conversation_id
        AND successor.turn_seq > j.turn_seq
        AND successor.attempt_generation >= 1
    )
    AND NOT EXISTS (
      SELECT 1 FROM ai_jobs active
      WHERE active.conversation_id = j.conversation_id
        AND active.target_member_id = j.target_member_id
        AND active.id <> j.id
        AND active.status = 'running'
        AND active.lease_expires_at > ?
    )
    AND ${CONNECTION_GUARD_SQL}
    AND (${jobScopeSql("j")})`;

/**
 * claim の履歴表への記録（0021）。
 * 確保の CAS と同じバッチに置き、CAS が実際に成立した時だけ1行入る形にする
 * （WHERE EXISTS が、CAS が書いたはずの値＝指紋・世代・実行者を確かめる）。
 * EXISTS には CAS と同じ接続ガード・範囲条件も埋め込む（確保と履歴の当たり判定を揃える）。
 * 束縛順はテキスト順：(履歴の job_id, connection_id, executor_instance_id, 指紋, 世代, 作成時刻,
 *  EXISTS の job_id, 指紋, 世代, 実行者の同一性, 接続ガードの connection_id, member_id, now,
 *  範囲条件の member_id, connection_id, connection_id)
 */
const CLAIM_HISTORY_INSERT_SQL = `INSERT INTO mcp_claim_requests (
  job_id, connection_id, executor_instance_id, claim_request_hash, attempt_generation, created_at
)
  SELECT ?, ?, ?, ?, ?, ?
  WHERE EXISTS (
    SELECT 1 FROM ai_jobs j
    WHERE j.id = ? AND j.claim_request_hash = ? AND j.attempt_generation = ? AND j.claimed_by_runner_id = ?
      AND ${CONNECTION_GUARD_SQL} AND (${jobScopeSql("j")})
  )`;

/**
 * 履歴表（mcp_claim_requests）にある、同じ依頼の回の世代。
 * 鍵は (job_id, connection_id, claim_request_hash)＝接続ごとの依頼の単位。
 * claim_request_id の名前空間は接続に属するので、実行者では分けない
 * （再起動した受け手が同じ依頼に別の executor_instance_id を付けても同じ履歴に当たる）。
 * 履歴が無ければ null。
 */
async function servedClaimGeneration(
  context: McpToolCallContext,
  jobId: string,
  requestHash: string,
): Promise<number | null> {
  const row = await context.db
    .prepare(
      `SELECT attempt_generation FROM mcp_claim_requests
       WHERE job_id = ? AND connection_id = ? AND claim_request_hash = ?
       LIMIT 1`,
    )
    .bind(jobId, context.principal.connection_id, requestHash)
    .first<{ attempt_generation: number }>();
  return row?.attempt_generation ?? null;
}

/**
 * claim_job。未処理または lease の切れたジョブを1件だけ確保する。
 * 同じ claim_request_id での再提示は、同じ実行者の生きている lease に限り成功として返す。
 * claim_request_id は秘密なので、保持するのは指紋（SHA-256 hex）だけ。
 * 一度配った依頼の指紋は履歴表に残し、失効した後に同じ依頼で取り直せないようにする。
 */
export function runClaimJob(
  context: McpToolCallContext,
  rawArgs: unknown,
): Promise<McpToolResult<unknown>> {
  const state: WriteAuditState = { jobId: null, generation: null };
  return guarded(() =>
    auditedWrite(context, "claim_job", state, async () => {
      const args = obj(rawArgs, ["job_id", "executor_instance_id", "claim_request_id"]);
      const jobId = str(args.job_id);
      const executorInstanceId = strCapped(args.executor_instance_id, EXECUTOR_INSTANCE_ID_MAX);
      const claimRequestId = strCapped(args.claim_request_id, CLAIM_REQUEST_ID_MAX);

      const job = await loadGatedJob(context, jobId);
      if (job === null) reject("not_found");
      // 監査の対象は、範囲ゲートを通って存在が確かまった時だけ載せる。
      state.jobId = jobId;

      const nowIso = context.observedAt;
      const executor = executorKey(context, executorInstanceId);
      const requestHash = await defaultWebCryptoSha256Hex(claimRequestId);

      // 取消要求済みのジョブは、再提示であっても token を返さない。
      if (job.cancel_requested === 1) reject("cancel_requested");

      // 失効した claim_request_id の再利用を防ぐ。履歴に同じ依頼の回があり、
      // 今の行がその回の結果そのもの（生きている lease・世代・実行者・指紋が全部一致）でなければ、
      // 同じ依頼へ新しい世代は配らない。一致する時は下の再提示の分岐へ落ち、同じ token を返す。
      const servedGeneration = await servedClaimGeneration(context, jobId, requestHash);
      if (servedGeneration !== null) {
        const stillServed =
          hasLiveLease(job, nowIso) &&
          job.attempt_generation === servedGeneration &&
          job.claimed_by_runner_id === executor &&
          job.claim_request_hash === requestHash;
        if (!stillServed) reject("already_claimed");
      }

      // 同じ依頼の再提示。同じ実行者が生きている lease を持ち、依頼の指紋も一致する時だけ成功にする。
      // token を返す前に、接続ガード・範囲・宛先の当たり判定を通した行を読み直す（M6）。
      // 判定は読み直した行だけで行う（最初に読んだ行は、その後で付与が取り消されたり
      // 別の保持者が世代を進めたりしているかもしれない）。
      // 履歴表（mcp_claim_requests）に今の世代の行があることも要る。行の形だけが再提示に
      // 見える確保（履歴を残せなかった確保）は、配った記録が無いので再生として扱わない。
      if (
        hasLiveLease(job, nowIso) &&
        job.claimed_by_runner_id === executor &&
        job.claim_request_hash === requestHash
      ) {
        if (servedGeneration === null || servedGeneration !== job.attempt_generation) {
          reject("already_claimed");
        }
        const fresh = await loadGatedJob(context, jobId);
        if (fresh === null) reject("already_claimed");
        // 読み直した行に取消要求が立っていれば、再生であっても token を返さない（M6）。
        if (fresh.cancel_requested === 1) reject("cancel_requested");
        const stillReplayable =
          hasLiveLease(fresh, nowIso) &&
          fresh.claimed_by_runner_id === executor &&
          fresh.claim_request_hash === requestHash &&
          fresh.attempt_generation === servedGeneration;
        if (!stillReplayable) reject(classifyClaimFailure(fresh, nowIso));
        // token は読み直した行から読む。
        return writeResult(context, fresh, claimPayload(fresh, true));
      }

      if (hasLiveLease(job, nowIso)) reject("already_claimed");
      if (isTerminalJobStatus(job.status)) {
        // 終端を漏らす前に、接続ガード・範囲・宛先の当たり判定を通した行を読み直す（M6）。
        // 読み直しの行が null なら already_finalized は漏らさない。
        const fresh = await loadGatedJob(context, jobId);
        if (fresh === null) reject("already_claimed");
        if (!isTerminalJobStatus(fresh.status)) reject(classifyClaimFailure(fresh, nowIso));
        reject("already_finalized");
      }
      // 同じ依頼が既に確保したジョブの lease が切れている場合、同じ依頼へ新しい世代は配らない。
      // （別の依頼は通常どおり確保できる。）
      if (job.claim_request_hash === requestHash && job.claimed_by_runner_id === executor) {
        reject("already_claimed");
      }

      const leaseToken = crypto.randomUUID();
      const expiresAt = new Date(Date.parse(nowIso) + CLAIM_LEASE_MS).toISOString();
      const connectionId = context.principal.connection_id;
      const memberId = context.principal.member_id;
      const newGeneration = job.attempt_generation + 1;
      // 確保の CAS と履歴の記録を同じバッチで行う（どちらも1件成立して初めて確保が成立する）。
      // 履歴の記録は直後の断言文（changes()）で1件に固定する。0件ならバッチ全体が巻き戻り、
      // 確保は成立しない。
      let casChanges = 0;
      let historyChanges = 0;
      try {
        const [cas, history] = await context.db.batch([
          context.db
            .prepare(CLAIM_UPDATE_SQL)
            .bind(
              leaseToken,
              expiresAt,
              executor,
              requestHash,
              nowIso,
              jobId,
              memberId,
              job.attempt_generation,
              nowIso,
              nowIso,
              nowIso,
              connectionId,
              memberId,
              nowIso,
              memberId,
              connectionId,
              connectionId,
            ),
          context.db
            .prepare(CLAIM_HISTORY_INSERT_SQL)
            .bind(
              jobId,
              connectionId,
              executorInstanceId,
              requestHash,
              newGeneration,
              nowIso,
              jobId,
              requestHash,
              newGeneration,
              executor,
              connectionId,
              memberId,
              nowIso,
              memberId,
              connectionId,
              connectionId,
            ),
          // 直前の履歴 INSERT がちょうど1件を入れたことの断言文（0件なら CHECK 違反で落ちる）。
          context.db
            .prepare("INSERT INTO mcp_result_assertions (id) SELECT ? WHERE changes() != 1")
            .bind(newId(Date.parse(nowIso))),
        ]);
        casChanges = cas?.meta.changes ?? 0;
        historyChanges = history?.meta.changes ?? 0;
      } catch {
        // 履歴の一意制約に当たった場合（同じ依頼の同時実行）。バッチは丸ごと巻き戻るので
        // 確保は成立していない。読み直して通常の分類に回す。
      }

      const current = await loadGatedJob(context, jobId);
      if (current === null) reject("already_claimed");

      if (casChanges !== 1) {
        // 分類は読み直した行（接続ガード・範囲・宛先の当たり判定を通した行）だけで決める（M6）。
        const code = classifyClaimFailure(current, nowIso);
        // 監査には、外部の結果コードとは別に、どのガードで落ちたかの内部理由を1つだけ足す。
        let reason = "cas_other";
        try {
          reason = await claimFailureReason(context, current, nowIso);
        } catch {
          // 監査用の追加読み取りの失敗は対外結果を変えない。
        }
        state.extra = { claim_fail_reason: reason };
        reject(code);
      }
      // CAS は成立したが履歴を残せなかった（読んだ後に世代が進んだ等）。
      // 確保を成立させない。履歴を残せなかった確保は配った記録が無いので、同じ依頼を
      // 再提示しても再生としては扱わない（再提示の分岐でも断る）。
      if (historyChanges !== 1) reject("already_claimed");
      // 読み直した行がこの確保を示していること（他の保持者の token を返さない）。
      const claimedHere =
        current.claimed_by_runner_id === executor &&
        current.attempt_generation === newGeneration &&
        current.claim_request_hash === requestHash &&
        current.lease_token === leaseToken;
      if (!claimedHere) reject("already_claimed");
      // 確保（queued→running）が確定した時だけ、その会話の変更を通知する。
      await notifyJobConversation(context, current);
      return writeResult(context, current, claimPayload(current, false));
    }),
  );
}

/**
 * 開始報告の単文 UPDATE。
 * 束縛順はテキスト順：(started_at, started_attempt_generation, updated_at の now,
 *  job_id, lease_token, attempt_generation, 実行者の同一性, lease 比較の now,
 *  接続ガードの connection_id, member_id, now, 範囲条件の member_id, connection_id, connection_id)
 *
 * 後続ガード（CLAIM_UPDATE_SQL の successor と同じ条件）も確定条件に含める。
 * 後続の確保が確定した後に届いた、先行の遅れた開始は記録しない
 * （入口の所有・lease 判定は、失効直前に受け付けられて到着だけ境界をまたいだ
 * 要求では素通りするため、文内の条件で止める）。
 */
const REPORT_STARTED_SQL = `UPDATE ai_jobs AS j
  SET started_at = ?,
      started_attempt_generation = ?,
      updated_at = ${nextUpdatedAtSql}
  WHERE j.id = ?
    AND j.status = 'running'
    AND j.lease_token = ?
    AND j.attempt_generation = ?
    AND j.claimed_by_runner_id = ?
    AND j.started_at IS NULL
    AND j.cancel_requested = 0
    AND j.lease_expires_at > ?
    AND NOT EXISTS (
      SELECT 1 FROM ai_jobs successor
      WHERE successor.conversation_id = j.conversation_id
        AND successor.turn_seq > j.turn_seq
        AND successor.attempt_generation >= 1
    )
    AND ${CONNECTION_GUARD_SQL}
    AND (${jobScopeSql("j")})`;

/**
 * 進捗の lease 延長。束縛順はテキスト順：
 * (延長後の失効時刻, updated_at の now, job_id, lease_token, attempt_generation,
 *  実行者の同一性, lease 比較の now, 接続ガード, 範囲条件)
 *
 * 後続ガード（CLAIM_UPDATE_SQL の successor と同じ条件）も確定条件に含める。
 * 後続の確保が確定した後に届いた先行の遅れた進捗では、lease を蘇らせない。
 */
const PROGRESS_LEASE_SQL = `UPDATE ai_jobs AS j
  SET lease_expires_at = max(j.lease_expires_at, ?),
      updated_at = ${nextUpdatedAtSql}
  WHERE j.id = ?
    AND j.status = 'running'
    AND j.lease_token = ?
    AND j.attempt_generation = ?
    AND j.claimed_by_runner_id = ?
    AND j.cancel_requested = 0
    AND j.lease_expires_at > ?
    AND NOT EXISTS (
      SELECT 1 FROM ai_jobs successor
      WHERE successor.conversation_id = j.conversation_id
        AND successor.turn_seq > j.turn_seq
        AND successor.attempt_generation >= 1
    )
    AND ${CONNECTION_GUARD_SQL}
    AND (${jobScopeSql("j")})`;

/**
 * 進捗行の upsert。既存の進捗口と同じ形に、完全ガード（所有・取消・lease・接続・範囲）を
 * EXISTS として埋め込み、accepted_seq はサーバー側で「同世代の既存値＋1」に決める。
 * EXISTS には後続ガード（CLAIM_UPDATE_SQL の successor と同じ条件）も含める
 * （lease 延長側と受理の条件を揃え、片方だけが通る状態を作らない）。
 * 束縛順はテキスト順：(job_id, attempt_generation, 副問い合わせの job_id, 副問い合わせの世代,
 *  phase, live_text, updated_at の now, EXISTS の job_id, lease_token, attempt_generation,
 *  実行者の同一性, lease 比較の now, 接続ガード, 範囲条件)
 */
const PROGRESS_UPSERT_SQL = `INSERT INTO job_live_progress (
  job_id, attempt_generation, accepted_seq, kind, phase, live_text, updated_at
)
  SELECT ?, ?,
         COALESCE((SELECT accepted_seq FROM job_live_progress WHERE job_id = ? AND attempt_generation = ?), 0) + 1,
         'phase', ?, ?, ?
  WHERE EXISTS (
    SELECT 1 FROM ai_jobs j
    WHERE j.id = ?
      AND j.status = 'running'
      AND j.lease_token = ?
      AND j.attempt_generation = ?
      AND j.claimed_by_runner_id = ?
      AND j.cancel_requested = 0
      AND j.lease_expires_at > ?
      AND NOT EXISTS (
        SELECT 1 FROM ai_jobs successor
        WHERE successor.conversation_id = j.conversation_id
          AND successor.turn_seq > j.turn_seq
          AND successor.attempt_generation >= 1
      )
      AND ${CONNECTION_GUARD_SQL}
      AND (${jobScopeSql("j")})
  )
  ON CONFLICT(job_id) DO UPDATE SET
    attempt_generation = excluded.attempt_generation,
    accepted_seq = excluded.accepted_seq,
    kind = excluded.kind,
    phase = excluded.phase,
    live_text = excluded.live_text,
    updated_at = excluded.updated_at
  WHERE job_live_progress.attempt_generation != excluded.attempt_generation
     OR job_live_progress.accepted_seq < excluded.accepted_seq`;

/** 開始の記録が現在の世代のものかを示す区分。 */
function startedAtScope(
  job: WriteJobRow,
): "unattributed" | "current_generation" | "earlier_generation" {
  if (job.started_attempt_generation === null) return "unattributed";
  return job.started_attempt_generation === job.attempt_generation
    ? "current_generation"
    : "earlier_generation";
}

/**
 * report_started。確保した世代の開始を一度だけ記録する。
 * 成立の根拠は文内の完全ガード（所有・取消・lease・接続・範囲）に置く。
 */
export function runReportStarted(
  context: McpToolCallContext,
  rawArgs: unknown,
): Promise<McpToolResult<unknown>> {
  const state: WriteAuditState = { jobId: null, generation: null };
  return guarded(() =>
    auditedWrite(context, "report_started", state, async () => {
      const args = obj(rawArgs, [
        "job_id",
        "attempt_generation",
        "lease_token",
        "executor_instance_id",
      ]);
      const jobId = str(args.job_id);
      const generation = int(args.attempt_generation, 1);
      const leaseToken = str(args.lease_token);
      const executorInstanceId = strCapped(args.executor_instance_id, EXECUTOR_INSTANCE_ID_MAX);
      state.generation = generation;

      const job = await loadGatedJob(context, jobId);
      if (job === null) reject("not_found");
      // 監査の対象は、範囲ゲートを通って存在が確かまった時だけ載せる。
      state.jobId = jobId;

      const nowIso = context.observedAt;
      const executor = executorKey(context, executorInstanceId);
      assertOwnership(job, generation, leaseToken, executor, nowIso);

      const [updated, reloaded] = await context.db.batch<WriteJobRow>([
        context.db
          .prepare(REPORT_STARTED_SQL)
          .bind(
            nowIso,
            generation,
            nowIso,
            jobId,
            leaseToken,
            generation,
            executor,
            nowIso,
            ...guardBinds(context, nowIso),
          ),
        context.db.prepare("SELECT * FROM ai_jobs WHERE id = ?").bind(jobId),
      ]);
      const changes = updated?.meta.changes ?? 0;
      const current = reloaded?.results[0] ?? null;
      if (current === null) reject("not_found");

      if (changes === 1) {
        return writeResult(context, current, {
          job_id: jobId,
          started_at: nowIso,
          started: "recorded",
        });
      }
      // 既に記録済みとして成功を返す前に、範囲ゲートを通した読み直しで完全ガードを確かめる。
      // 接続ガードも含めて loadGatedJob が1本の文で判定するので、ここで別に確かめ直さない（M6）。
      const gated = await loadGatedJob(context, jobId);
      if (
        gated !== null &&
        gated.status === "running" &&
        gated.cancel_requested === 0 &&
        gated.lease_expires_at !== null &&
        gated.lease_expires_at > nowIso &&
        ownsJob(gated, generation, leaseToken, executor) &&
        gated.started_at !== null
      ) {
        return writeResult(context, gated, {
          job_id: jobId,
          started_at: gated.started_at,
          started: "already_recorded",
        });
      }
      const refusal: McpErrorCode =
        gated !== null && gated.cancel_requested === 1 ? "cancel_requested" : "stale_generation";
      return reject(refusal);
    }),
  );
}

/**
 * get_job_status。対象ジョブの状態と世代を引く。状態は変えないが監査は残す。
 * lease_token は決して返さない。
 */
export function runGetJobStatus(
  context: McpToolCallContext,
  rawArgs: unknown,
): Promise<McpToolResult<unknown>> {
  const state: WriteAuditState = { jobId: null, generation: null };
  return guarded(() =>
    auditedWrite(context, "get_job_status", state, async () => {
      const args = obj(rawArgs, ["job_id", "executor_instance_id"]);
      const jobId = str(args.job_id);
      const executorInstanceId = strCapped(args.executor_instance_id, EXECUTOR_INSTANCE_ID_MAX);

      const job = await loadGatedJob(context, jobId);
      if (job === null) reject("not_found");
      // 文を伴わない照会でも、接続が今も有効な actor 資格であることを読み直して確かめる。
      if (!(await connectionGuardHolds(context, context.observedAt))) reject("not_found");
      // 監査の対象は、範囲ゲートを通って存在が確かまった時だけ載せる。
      state.jobId = jobId;

      const executor = executorKey(context, executorInstanceId);
      return writeResult(context, job, {
        job_id: job.id,
        status: job.status,
        attempt_generation: job.attempt_generation,
        is_current_holder: job.status === "running" && job.claimed_by_runner_id === executor,
        lease_expires_at: job.lease_expires_at,
        cancel_requested: job.cancel_requested === 1,
        started_at: job.started_at,
        started_attempt_generation: job.started_attempt_generation,
        started_at_scope: startedAtScope(job),
        ended_at: job.ended_at,
        result_id: job.result_id,
        result_payload_hash: job.result_payload_hash,
      });
    }),
  );
}

/**
 * report_progress。生存の更新と進捗の記録を、同じ完全ガードの下で1バッチに行う。
 * 取消要求済みの間は延長も記録も行わない。
 */
export function runReportProgress(
  context: McpToolCallContext,
  rawArgs: unknown,
): Promise<McpToolResult<unknown>> {
  const state: WriteAuditState = { jobId: null, generation: null };
  return guarded(() =>
    auditedWrite(context, "report_progress", state, async () => {
      const args = obj(rawArgs, [
        "job_id",
        "attempt_generation",
        "lease_token",
        "executor_instance_id",
        "phase",
        "live_text",
      ]);
      const jobId = str(args.job_id);
      const generation = int(args.attempt_generation, 1);
      const leaseToken = str(args.lease_token);
      const executorInstanceId = strCapped(args.executor_instance_id, EXECUTOR_INSTANCE_ID_MAX);
      const phase = str(args.phase);
      if (utf8Length(phase) > PHASE_MAX_BYTES) reject("validation_error");
      let liveText: string | null = null;
      if (args.live_text !== undefined) {
        const value = str(args.live_text);
        if (utf8Length(value) > LIVE_TEXT_MAX_BYTES) reject("validation_error");
        liveText = value;
      }
      state.generation = generation;

      const job = await loadGatedJob(context, jobId);
      if (job === null) reject("not_found");
      // 監査の対象は、範囲ゲートを通って存在が確かまった時だけ載せる。
      state.jobId = jobId;

      const nowIso = context.observedAt;
      const executor = executorKey(context, executorInstanceId);
      assertOwnership(job, generation, leaseToken, executor, nowIso);

      const newExpiry = new Date(Date.parse(nowIso) + PROGRESS_LEASE_MS).toISOString();
      const guard = guardBinds(context, nowIso);
      const [lease, progress] = await context.db.batch([
        context.db
          .prepare(PROGRESS_LEASE_SQL)
          .bind(newExpiry, nowIso, jobId, leaseToken, generation, executor, nowIso, ...guard),
        context.db
          .prepare(PROGRESS_UPSERT_SQL)
          .bind(
            jobId,
            generation,
            jobId,
            generation,
            phase,
            liveText,
            nowIso,
            jobId,
            leaseToken,
            generation,
            executor,
            nowIso,
            ...guard,
          ),
      ]);
      const leaseChanges = lease?.meta.changes ?? 0;
      const progressChanges = progress?.meta.changes ?? 0;
      // 応答に載せる行は、接続ガード・範囲・宛先の当たり判定を通した形で読み直す。
      const current = await loadGatedJob(context, jobId);
      if (current === null) reject("stale_generation");

      if (leaseChanges === 1 && progressChanges === 1) {
        // 進捗の反映が確定した時だけ、その会話の変更を通知する。
        await notifyJobConversation(context, current);
        return writeResult(context, current, {
          accepted: true,
          lease_expires_at: current.lease_expires_at,
          cancel_requested: false,
        });
      }
      return reject(classifyOwnershipFailure(current));
    }),
  );
}

/** 確定内容の上限。 */
const COMPLETE_CONTENT_MAX_CHARS = 100_000;
const COMPLETE_ERROR_MESSAGE_MAX_CHARS = 500;
const ERROR_CODE_PATTERN = /^[A-Z0-9_]{1,64}$/;
/** 付随効果バッチの結果区分（監査にだけ載せる）。 */
type SideEffectState = "applied" | "unconfirmed" | "none";

/** complete_job の導出値と、再生判定に使う提示内容。 */
type CompleteAttempt = {
  resultId: string;
  payloadHash: string;
  outcome: "completed" | "failed";
  generation: number;
  leaseToken: string;
  /** 実行者の同一性（`mcp:<connection_id>:<executor_instance_id>`）。 */
  executor: string;
};

/** outcome は2値だけを受け付ける。 */
function readOutcome(v: unknown): "completed" | "failed" {
  const value = str(v);
  if (value !== "completed" && value !== "failed") reject("validation_error");
  return value;
}

/** 省略可能な文字列引数。未指定と null はどちらも「無し」として扱う。 */
function optionalStr(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  return str(v);
}

/**
 * 省略可能な結果本文。未指定・null・空文字（空白だけを含む）はどれも「本文なし」として扱う。
 * 文書だけを結果にする完了（設計 §2.5）では本文が空で来るので、空を「無し」に寄せる。
 */
function optionalBody(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") reject("validation_error");
  return v.trim() ? v : null;
}

/**
 * 既確定の再生に当たるか。当たる場合は確定済みメッセージ ID を返す。
 * 同じ result_id・同じ payload_hash・結果メッセージ付きで、状態が outcome と一致する時だけ再生。
 */
function replayedMessageId(job: JobRow, attempt: CompleteAttempt): string | null {
  if (!isTerminalJobStatus(job.status)) return null;
  if (job.status !== attempt.outcome) return null;
  if (job.result_id !== attempt.resultId) return null;
  if (job.result_payload_hash !== attempt.payloadHash) return null;
  if (job.result_message_id === null) return null;
  return job.result_message_id;
}

/**
 * 再生として成功を返してよいかの所有の照合。
 * 既確定の内容に当たるだけでは足りず、提示した実行者・lease・世代が保持者と一致すること。
 */
function replayOwned(job: JobRow, attempt: CompleteAttempt): boolean {
  return (
    job.claimed_by_runner_id === attempt.executor &&
    job.lease_token === attempt.leaseToken &&
    job.attempt_generation === attempt.generation
  );
}

/**
 * 採用バッチが成立しなかったときの分類。
 * 読み直しは接続ガード・範囲・宛先の当たり判定を通した1本の文（loadGatedJob）で行い、
 * この接続から見えないジョブは再生としても成功させない（stale_generation に丸める）。
 * 再生・終端の判断は、その読み直した行だけで決める（接続ガードだけを別に確かめる経路は置かない、M6）。
 * 行が null なら（接続・範囲・宛先のどれかが落ちた）、終端状態に関わらず stale_generation に丸める
 * （接続が既にガードを通らない相手に already_finalized を漏らさない）。
 * 再生条件に当たれば再生として成功、終端なら already_finalized、それ以外は stale_generation に丸める
 * （例外の文言は決して返さない）。
 */
async function resolveCompleteMiss(
  context: McpToolCallContext,
  jobId: string,
  attempt: CompleteAttempt,
  state: WriteAuditState,
): Promise<McpToolResult<unknown>> {
  const current = await loadGatedJob(context, jobId);
  if (current === null) reject("stale_generation");
  const messageId = replayedMessageId(current, attempt);
  if (messageId !== null && replayOwned(current, attempt)) {
    state.extra = { side_effects: "none" };
    return writeResult(context, current, {
      result_id: attempt.resultId,
      result_message_id: messageId,
      replayed: true,
    });
  }
  if (isTerminalJobStatus(current.status)) reject("already_finalized");
  reject("stale_generation");
}

/**
 * 採用後の付随効果の適用有無を、バッチを流す前に確定させる。
 * 適用の有無はバッチに載せる条件と同じ条件で判定する（task は baton 由来のジョブに限る）。
 * exp の job_completed 計上は完了したジョブで必ず試みる。
 * タスクの効果は、紐づくタスクを状態に関わらず全部捕まえておく（検証でその全行を見る、N1）。
 */
type LinkedTaskSnapshot = { id: string; status: string };

type CompleteSideEffectApplicability = {
  /**
   * 紐づくタスクの (id, status)（無ければ空）。バッチが効かせるはずの行を漏れなく並べる。
   * 完了連動の UPDATE が効かせるのは未完了の行だけだが、経験値の計上は
   * buildLinkedTaskCompletedExpStatements が既に 'done' の行（未計上のもの）にも及ぶので、
   * 検証は状態に関わらず全行を対象にする。
   */
  tasks: LinkedTaskSnapshot[];
  /** タスク連動の付随効果をバッチに載せたか（baton 由来のジョブだけ載せる）。 */
  taskEffects: boolean;
  exp: boolean;
};

/** 紐づくタスクの (id, status) を、状態に関わらず ID 順で全部読む（LIMIT は付けない）。 */
async function loadLinkedTasks(
  context: McpToolCallContext,
  jobId: string,
): Promise<LinkedTaskSnapshot[]> {
  const { results } = await context.db
    .prepare(
      `SELECT id, status FROM tasks
       WHERE linked_job_id = ? AND owner_type = 'ai_member'
       ORDER BY id`,
    )
    .bind(jobId)
    .all<{ id: string; status: string }>();
  return results.map((row) => ({ id: row.id, status: row.status }));
}

async function completeSideEffectApplicability(
  context: McpToolCallContext,
  job: WriteJobRow,
): Promise<CompleteSideEffectApplicability> {
  // バッチの前に、紐づくタスクを状態に関わらず全部捕まえる（N1）。
  const tasks = await loadLinkedTasks(context, job.id);
  return { tasks, taskEffects: job.baton_source_type !== "user_instruction", exp: true };
}

/**
 * 付随効果の検証。バッチが返っても、効いたかどうかは書き込みの結果を読み直して確かめる。
 * - exp：job_completed の行が当該ジョブを発生源として存在すること
 * - task（タスク連動の付随効果をバッチに載せた時だけ。1件でも合わなければ未確認）：
 *   - 紐づくタスクの集合が変わっていないこと（件数と ID が捕まえた時と同じ）
 *   - 捕まえた時に 'todo' / 'in_progress' だった行が、今は 'done' であること
 *   - 捕まえた全行（既に 'done' だった行も含む）について、
 *     buildLinkedTaskCompletedExpStatements が入れる task_completed の行
 *     （target_type='ai_member' / source_ref_type='task' / source_ref_id=タスク ID）が
 *     exp_events に存在すること
 */
async function completeSideEffectsVerified(
  context: McpToolCallContext,
  job: WriteJobRow,
  applicable: CompleteSideEffectApplicability,
): Promise<boolean> {
  const db = context.db;
  if (applicable.exp) {
    const credited = await db
      .prepare(
        `SELECT 1 AS found FROM exp_events
         WHERE source_ref_type = 'ai_job' AND source_ref_id = ? AND event_type = 'job_completed'
         LIMIT 1`,
      )
      .bind(job.id)
      .first<{ found: number }>();
    if (credited === null) return false;
  }
  if (!applicable.taskEffects) return true;
  const current = await loadLinkedTasks(context, job.id);
  // 紐づくタスクの集合が変わっていないこと（件数と ID の両方を見る）。
  if (current.length !== applicable.tasks.length) return false;
  for (let index = 0; index < applicable.tasks.length; index += 1) {
    const captured = applicable.tasks[index] as LinkedTaskSnapshot;
    const now = current[index] as LinkedTaskSnapshot;
    if (now.id !== captured.id) return false;
    const wasPending = captured.status === "todo" || captured.status === "in_progress";
    if (wasPending && now.status !== "done") return false;
    const taskExp = await db
      .prepare(
        `SELECT 1 AS found FROM exp_events
         WHERE target_type = 'ai_member' AND event_type = 'task_completed'
           AND source_ref_type = 'task' AND source_ref_id = ?
         LIMIT 1`,
      )
      .bind(captured.id)
      .first<{ found: number }>();
    if (taskExp === null) return false;
  }
  return true;
}

/**
 * 採用後の付随効果（採用バッチには入れない）。
 * ガードは「ai_jobs が当該 result_id で終端していること」に、文内認可ガード（接続・範囲）を
 * 重ねた形に置き換える（採用の後に付与が取り消された接続は付随効果も書けない）。
 * この段の例外はどこで起きても結果採用の成否に混ぜない（監査用の区分だけを返す）。
 * バッチが通っただけでは適用とみなさず、適用すべき効果を読み直して確かめる（N1）。
 */
async function applyCompleteSideEffects(
  context: McpToolCallContext,
  job: WriteJobRow,
  resultId: string,
  actualSec: number | null,
  nowIso: string,
): Promise<SideEffectState> {
  try {
    const db = context.db;
    // 束縛順はテキスト順：(job_id, result_id, 接続ガード, 範囲条件)。
    const guard = {
      sql: `EXISTS (SELECT 1 FROM ai_jobs j WHERE j.id = ? AND j.result_id = ? AND j.status = 'completed' AND ${CONNECTION_GUARD_SQL} AND (${jobScopeSql("j")}))`,
      binds: [job.id, resultId, ...guardBinds(context, nowIso)],
    };
    // 適用の有無はバッチの前に決める（バッチの後に読むと、効いた結果を見てしまう）。
    const applicable = await completeSideEffectApplicability(context, job);
    const statements: D1PreparedStatement[] = [];

    // 紐づくタスクの完了連動は baton 由来のジョブだけ（適用の有無の判定と同じ条件）。
    if (applicable.taskEffects) {
      statements.push(
        db
          .prepare(
            `UPDATE tasks
             SET status = 'done', revision = revision + 1, updated_at = ${nextUpdatedAtSql}
             WHERE linked_job_id = ?
               AND owner_type = 'ai_member'
               AND status IN ('todo', 'in_progress')
               AND (${guard.sql})`,
          )
          .bind(nowIso, job.id, ...guard.binds),
        ...buildLinkedTaskCompletedExpStatements(
          db,
          job.id,
          EXP_REWARDS.taskCompleted,
          nowIso,
          guard,
        ),
      );
    }
    statements.push(
      ...buildExpCreditStatements(
        db,
        [
          {
            target_type: "ai_member",
            target_id: job.target_member_id,
            event_type: "job_completed",
            exp_delta: calculateJobCompletedExp(actualSec),
            source_ref_type: "ai_job",
            source_ref_id: job.id,
          },
        ],
        nowIso,
        guard,
      ),
    );

    if (statements.length === 0) return "applied";
    await db.batch(statements);
    return (await completeSideEffectsVerified(context, job, applicable))
      ? "applied"
      : "unconfirmed";
  } catch {
    // 適用の有無の判定から検証まで、付随効果の段の例外はすべて unconfirmed に丸める。
    return "unconfirmed";
  }
}

/**
 * complete_job。確保した世代の結果を1バッチで採用する。
 * 成立の根拠は文内の完全ガード（所有・取消・lease・接続・範囲）に置き、終端 UPDATE を最後尾に置く。
 * 断言文は「条件が成り立たない時に CHECK 違反でバッチ全体を落とす」形で検証に使う。
 * 必須文の成立は、後姿の照合ではなく直前の文の changes() で確かめる（双子の更新に満たされない）。
 */
export function runCompleteJob(
  context: McpToolCallContext,
  rawArgs: unknown,
): Promise<McpToolResult<unknown>> {
  const state: WriteAuditState = { jobId: null, generation: null };
  return guarded(() =>
    auditedWrite(context, "complete_job", state, async () => {
      const args = obj(rawArgs, [
        "job_id",
        "attempt_generation",
        "lease_token",
        "executor_instance_id",
        "outcome",
        "content_md",
        "document_id",
        "error_code",
        "error_message",
        "result_id",
        "payload_hash",
      ]);
      const jobId = str(args.job_id);
      const generation = int(args.attempt_generation, 1);
      const leaseToken = str(args.lease_token);
      const executorInstanceId = strCapped(args.executor_instance_id, EXECUTOR_INSTANCE_ID_MAX);
      const outcome = readOutcome(args.outcome);

      // 結果本文の上限は、outcome の分岐より前に提示された生の文字列へ掛ける
      // （空白だけの本文を「無し」に寄せる正規化より前、失敗の outcome でも同じ上限）。
      const rawContentMd = args.content_md;
      if (typeof rawContentMd === "string" && rawContentMd.length > COMPLETE_CONTENT_MAX_CHARS) {
        reject("validation_error");
      }

      let contentMd: string | null = null;
      let documentId: string | null = null;
      let errorCode: string | null = null;
      let errorMessage: string | null = null;
      if (outcome === "completed") {
        // 設計 §2.5：完了は「本文」か「結果文書への参照」のどちらかを要する。
        contentMd = optionalBody(rawContentMd);
        documentId = optionalStr(args.document_id);
        if (contentMd === null && documentId === null) reject("validation_error");
      } else {
        errorCode = str(args.error_code);
        if (!ERROR_CODE_PATTERN.test(errorCode)) reject("validation_error");
        errorMessage = optionalStr(args.error_message);
        if (errorMessage !== null && errorMessage.length > COMPLETE_ERROR_MESSAGE_MAX_CHARS) {
          reject("validation_error");
        }
      }
      const presentedResultId = optionalStr(args.result_id);
      const presentedPayloadHash = optionalStr(args.payload_hash);
      state.generation = generation;

      const job = await loadGatedJob(context, jobId);
      if (job === null) reject("not_found");
      // 監査の対象は、範囲ゲートを通って存在が確かまった時だけ載せる。
      state.jobId = jobId;
      if (job.job_type !== "chat_reply") reject("validation_error");

      const resultId = `${jobId}:${generation}`;
      const canonical =
        outcome === "completed"
          ? JSON.stringify({
              outcome: "completed",
              content_md: contentMd,
              document_id: documentId,
            })
          : JSON.stringify({
              outcome: "failed",
              error_code: errorCode,
              error_message: errorMessage,
            });
      const payloadHash = await defaultWebCryptoSha256Hex(canonical);
      if (presentedResultId !== null && presentedResultId !== resultId) reject("result_mismatch");
      if (presentedPayloadHash !== null && presentedPayloadHash !== payloadHash) {
        reject("result_mismatch");
      }

      const nowIso = context.observedAt;
      const executor = executorKey(context, executorInstanceId);
      const attempt: CompleteAttempt = {
        resultId,
        payloadHash,
        outcome,
        generation,
        leaseToken,
        executor,
      };

      // 既確定の再生。新しい確定は作らない。
      // 再生として成功を返すのは、提示した実行者・lease・世代が保持者と一致し、
      // 接続ガード・範囲・宛先の当たり判定も通る時だけ（一致しなければ再生ではない）。
      // 再生も終端も、判定は読み直した行（loadGatedJob が1本の文で接続ガード・範囲・宛先を
      // 確かめた行）だけで決める（M6）。読み直しの行が null なら、この接続から見えない相手に
      // 何も明かさず stale_generation に丸める。
      const replayId = replayedMessageId(job, attempt);
      if (replayId !== null || isTerminalJobStatus(job.status)) {
        const fresh = await loadGatedJob(context, jobId);
        if (fresh === null) reject("stale_generation");
        const freshReplayId = replayedMessageId(fresh, attempt);
        if (freshReplayId !== null) {
          if (!replayOwned(fresh, attempt)) reject("stale_generation");
          state.extra = { side_effects: "none" };
          return writeResult(context, fresh, {
            result_id: resultId,
            result_message_id: freshReplayId,
            replayed: true,
          });
        }
        if (isTerminalJobStatus(fresh.status)) {
          if (
            fresh.attempt_generation === generation &&
            fresh.lease_token === leaseToken &&
            fresh.result_payload_hash !== payloadHash
          ) {
            reject("result_mismatch");
          }
          reject("already_finalized");
        }
        reject("stale_generation");
      }

      assertOwnership(job, generation, leaseToken, executor, nowIso);

      // 結果文書の参照は、ジョブと同じプロジェクトの実在する文書に限る（状態は変えない）。
      // 再生の判定より後に置く（確定済みの再生は、参照先の文書が後から消えていても再生として返す）。
      if (documentId !== null) {
        const document = await context.db
          .prepare("SELECT id, project_id FROM documents WHERE id = ?")
          .bind(documentId)
          .first<{ id: string; project_id: string | null }>();
        if (document === null) reject("validation_error");
        if ((document.project_id ?? null) !== (job.project_id ?? null)) reject("validation_error");
      }

      // 完全ガード。束縛順はテキスト順：
      // (job_id, lease_token, attempt_generation, 実行者の同一性, lease 比較の now, 接続ガード, 範囲条件)
      // 末尾の後続ガード（CLAIM_UPDATE_SQL の successor と同じ条件、束縛なし）により、
      // 後続の確保が確定した後に届いた先行の遅れた完了は、バッチの全段で確定しない
      // （結果が後続→先行の逆順に載る経路を文内の条件で閉じる）。
      // 既確定の同一再生はこのガードより前の分岐で返すので、ここでは壊れない。
      const guardSql = `j.id = ? AND j.status = 'running' AND j.lease_token = ? AND j.attempt_generation = ? AND j.claimed_by_runner_id = ? AND j.cancel_requested = 0 AND j.lease_expires_at > ? AND ${CONNECTION_GUARD_SQL} AND (${jobScopeSql("j")}) AND NOT EXISTS (SELECT 1 FROM ai_jobs successor WHERE successor.conversation_id = j.conversation_id AND successor.turn_seq > j.turn_seq AND successor.attempt_generation >= 1)`;
      const guardValues: unknown[] = [
        jobId,
        leaseToken,
        generation,
        executor,
        nowIso,
        ...guardBinds(context, nowIso),
      ];
      // ai_jobs 以外の文でも使えるよう EXISTS で包んだ形。
      const guard: GenerationGuard = {
        sql: `EXISTS (SELECT 1 FROM ai_jobs j WHERE ${guardSql})`,
        binds: guardValues,
      };

      const actualSec =
        job.started_at !== null && job.started_attempt_generation === generation
          ? computeActualSec(job.started_at, nowIso)
          : null;

      const db = context.db;
      const timestampMs = Date.parse(nowIso);
      const conversationId = job.conversation_id;
      const sessionId = job.execution_session_id;
      const memberId = context.principal.member_id;

      const statements: D1PreparedStatement[] = [];
      const required: boolean[] = [];
      const add = (statement: D1PreparedStatement, isRequired: boolean): void => {
        statements.push(statement);
        required.push(isRequired);
      };
      // 断言文。条件が成り立たない時だけ CHECK 違反でバッチを落とす。
      const addAssertion = (sql: string, binds: unknown[]): void => {
        add(db.prepare(sql).bind(...binds), false);
      };
      // 直前の文がちょうど1件を変更したことの断言文（changes()）。
      // バッチの中の文は順に実行されるので、この SELECT は直前の文の変更件数を見る。
      // 後姿の照合と違い、同時に走る双子の更新に満たされることがない。
      // 必ず対象の文の直後（間に別の文を挟まない位置）に置くこと。
      const addChangesAssertion = (): void => {
        addAssertion("INSERT INTO mcp_result_assertions (id) SELECT ? WHERE changes() != 1", [
          newId(timestampMs),
        ]);
      };
      // セッション確定。execution_session_id を持つジョブでは必須文。
      const addSession = (): boolean => {
        if (sessionId === null) return false;
        add(
          db
            .prepare(
              `UPDATE ai_execution_sessions
               SET last_committed_job_id = ?, in_flight_job_id = NULL, in_flight_generation = NULL,
                   updated_at = ${nextUpdatedAtSql}
               WHERE id = ? AND (${guard.sql})`,
            )
            .bind(job.id, nowIso, sessionId, ...guard.binds),
          true,
        );
        // セッションの確定も必須文なので、直前の文の変更件数で確かめる。
        addChangesAssertion();
        return true;
      };
      // actual_sec を残さない理由が「同世代の開始が無い」時だけの断言文。
      // バッチの途中で同世代の開始が入った場合は、ここでバッチを落とす（再試行が正しい値を算出する）。
      const addStartRaceAssertion = (): void => {
        addAssertion(
          "INSERT INTO mcp_result_assertions (id) SELECT ? WHERE EXISTS (SELECT 1 FROM ai_jobs WHERE id = ? AND started_at IS NOT NULL AND started_attempt_generation = ?)",
          [newId(timestampMs), job.id, generation],
        );
      };

      let resultMessageId: string;
      if (outcome === "completed") {
        const messageId = newId(timestampMs);
        resultMessageId = messageId;
        const actionsJson =
          documentId === null
            ? null
            : JSON.stringify({ kind: "ai_artifact", document_id: documentId });

        // 1. 会話の採番更新。
        add(
          db
            .prepare(
              `UPDATE conversations
               SET last_server_seq = last_server_seq + 1, updated_at = ${nextUpdatedAtSql}
               WHERE id = ? AND (${guard.sql})`,
            )
            .bind(nowIso, conversationId, ...guard.binds),
          true,
        );
        // 1b. 断言文（会話の採番更新がちょうど1件を変更したこと）。
        addChangesAssertion();
        // 2. 確定発言。
        add(
          db
            .prepare(
              `INSERT INTO messages (
                 id, conversation_id, project_id, server_seq, turn_seq, sender_type,
                 sender_member_id, content_md, delivery_status, job_id, structured_actions_json,
                 created_at, updated_at
               )
               SELECT ?, c.id, ?, c.last_server_seq, ?, 'ai_member', ?, ?, 'completed', ?, ?, ?, ?
               FROM conversations c
               WHERE c.id = ? AND (${guard.sql})`,
            )
            .bind(
              messageId,
              job.project_id,
              job.turn_seq,
              memberId,
              // 文書だけを結果にする完了では本文が無いので、空の本文を入れる。
              contentMd ?? "",
              job.id,
              actionsJson,
              nowIso,
              nowIso,
              conversationId,
              ...guard.binds,
            ),
          true,
        );
        // 2a. 断言文（確定発言の挿入がちょうど1件を変更したこと）。
        addChangesAssertion();
        // 2b. 断言文（結果文書の参照が、同じプロジェクトの実在する文書であること）。
        if (documentId !== null) {
          addAssertion(
            "INSERT INTO mcp_result_assertions (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = ? AND ((d.project_id = ?) OR (d.project_id IS NULL AND ? IS NULL)))",
            [newId(timestampMs), documentId, job.project_id, job.project_id],
          );
        }
        // 3. スレッド返信数の加算（スレッドでない会話では0件が正規なので必須にしない）。
        add(incrementThreadReplyCountStatement(db, { conversationId, messageId, guard }), false);
        // 4. セッション確定。
        const hasSession = addSession();
        // 5. 断言文A（確定発言が存在し、その server_seq が会話の現在の採番と一致すること）。
        // 採番がずれた発言を結果として残さない（会話側の採番が後から動いた場合もここで落ちる）。
        addAssertion(
          "INSERT INTO mcp_result_assertions (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = ? AND m.job_id = ? AND m.delivery_status = 'completed' AND m.server_seq = (SELECT last_server_seq FROM conversations WHERE id = m.conversation_id))",
          [newId(timestampMs), messageId, job.id],
        );
        if (hasSession && sessionId !== null) {
          addAssertion(
            "INSERT INTO mcp_result_assertions (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM ai_execution_sessions WHERE id = ? AND last_committed_job_id = ?)",
            [newId(timestampMs), sessionId, job.id],
          );
        }
        // 6. total_active_sec の加算（開始が現世代の時だけ）。
        // 成立の根拠は完全ガードに置く。束縛順はテキスト順：
        // (加算値, updated_at の now, メンバー ID, 完全ガード)
        if (actualSec !== null) {
          add(
            db
              .prepare(
                `UPDATE ai_members
                 SET total_active_sec = total_active_sec + ?, updated_at = ${nextUpdatedAtSql}
                 WHERE id = ? AND (${guard.sql})`,
              )
              .bind(actualSec, nowIso, job.target_member_id, ...guard.binds),
            true,
          );
          // 6b. 断言文（累計の加算がちょうど1件を変更したこと）。
          // 加算が空振りすれば（actual_sec が 0 の時も含めて）ここでバッチが落ちる。
          addChangesAssertion();
        } else {
          // 同世代の開始が無いので actual_sec を残さない（途中で開始が入ったらバッチを落とす）。
          addStartRaceAssertion();
        }
        // 7. 終端 UPDATE（最後尾）。
        add(
          db
            .prepare(
              `UPDATE ai_jobs AS j
               SET status = 'completed',
                   result_id = ?,
                   result_payload_hash = ?,
                   result_message_id = ?,
                   ended_at = ?,
                   actual_sec = ?,
                   error_code = NULL,
                   error_message = NULL,
                   updated_at = ${nextUpdatedAtSql}
               WHERE ${guardSql}`,
            )
            .bind(resultId, payloadHash, messageId, nowIso, actualSec, nowIso, ...guardValues),
          true,
        );
        // 7b. 断言文（終端 UPDATE がちょうど1件を変更したこと）。
        addChangesAssertion();
        // 8. 断言文B。
        addAssertion(
          "INSERT INTO mcp_result_assertions (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM ai_jobs WHERE id = ? AND result_id = ? AND result_message_id = ? AND status = 'completed')",
          [newId(timestampMs), job.id, resultId, messageId],
        );
      } else {
        const arrivalId = newId(timestampMs);
        resultMessageId = arrivalId;

        // 1. 到達記録（会話の採番更新＋system 発言）。
        const [conversationSeq, arrivalMessage] = arrivalRecordStatement(db, {
          conversationId,
          job,
          status: "failed",
          errorCode,
          nowIso,
          newMessageId: arrivalId,
          guard,
        });
        add(conversationSeq, true);
        // 1b. 断言文（会話の採番更新がちょうど1件を変更したこと）。
        addChangesAssertion();
        add(arrivalMessage, true);
        // 1c. 断言文（到達記録の発言の挿入がちょうど1件を変更したこと）。
        addChangesAssertion();
        // 2. セッション確定。
        const hasSession = addSession();
        // 3. 断言文A（到達記録の発言が当該ジョブに結んで存在すること）。
        addAssertion(
          "INSERT INTO mcp_result_assertions (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM messages WHERE id = ? AND job_id = ?)",
          [newId(timestampMs), arrivalId, job.id],
        );
        if (hasSession && sessionId !== null) {
          addAssertion(
            "INSERT INTO mcp_result_assertions (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM ai_execution_sessions WHERE id = ? AND last_committed_job_id = ?)",
            [newId(timestampMs), sessionId, job.id],
          );
        }
        // 3b. 同世代の開始が無いので actual_sec を残さない（途中で開始が入ったらバッチを落とす）。
        if (actualSec === null) addStartRaceAssertion();
        // 4. 終端 UPDATE（最後尾）。
        add(
          db
            .prepare(
              `UPDATE ai_jobs AS j
               SET status = 'failed',
                   error_code = ?,
                   error_message = ?,
                   result_id = ?,
                   result_payload_hash = ?,
                   result_message_id = ?,
                   ended_at = ?,
                   actual_sec = ?,
                   updated_at = ${nextUpdatedAtSql}
               WHERE ${guardSql}`,
            )
            .bind(
              errorCode,
              errorMessage,
              resultId,
              payloadHash,
              arrivalId,
              nowIso,
              actualSec,
              nowIso,
              ...guardValues,
            ),
          true,
        );
        // 4b. 断言文（終端 UPDATE がちょうど1件を変更したこと）。
        addChangesAssertion();
        // 5. 断言文B。
        addAssertion(
          "INSERT INTO mcp_result_assertions (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM ai_jobs WHERE id = ? AND result_id = ? AND result_message_id = ? AND status = 'failed')",
          [newId(timestampMs), job.id, resultId, arrivalId],
        );
      }

      let batchResults: D1Result[] | null = null;
      try {
        batchResults = await db.batch(statements);
      } catch {
        // 確定しなかったものとして扱い、後続の判断は照会で確定させる。
        return resolveCompleteMiss(context, jobId, attempt, state);
      }

      // 必須文に0件があれば成功の応答を返さない。バッチが返ったのに必須文が空振りした場合は、
      // 再生としても成功させない（断言文が同じ穴を塞いでいるはずだが、決して成功にしない）。
      const missed = statements.some((_, index) => {
        if (required[index] !== true) return false;
        return (batchResults?.[index]?.meta.changes ?? 0) !== 1;
      });
      if (missed) reject("stale_generation");

      // 採用後の付随効果。失敗しても結果採用の成否は変えない。
      const sideEffects =
        outcome === "completed"
          ? await applyCompleteSideEffects(context, job, resultId, actualSec, nowIso)
          : "none";
      state.extra = { side_effects: sideEffects };

      return writeResult(context, job, {
        result_id: resultId,
        result_message_id: resultMessageId,
        replayed: false,
      });
    }),
  );
}

/** 出来事カーソルの中身。最後に返したジョブの並び替えキーだけを持つ。 */
type EventCursor = { created_at: string; id: string };

/** 出来事一覧の1行。 */
type EventRow = {
  id: string;
  conversation_id: string;
  project_id: string | null;
  turn_seq: number;
  attempt_generation: number;
  created_at: string;
};

// カーソルは不透明値として渡すが、復号した中身は信用しない（cursor.ts と同じ扱い）。
function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const withPadding = padded + "=".repeat((4 - (padded.length % 4)) % 4);
  try {
    const binary = atob(withPadding);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

function encodeEventCursor(cursor: EventCursor): string {
  return bytesToBase64Url(encoder.encode(JSON.stringify(cursor)));
}

/** 形が合わないカーソルは null（呼び出し側で validation_error にする）。 */
function decodeEventCursor(value: string): EventCursor | null {
  const bytes = base64UrlToBytes(value);
  if (bytes === null) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || !keys.includes("created_at") || !keys.includes("id")) return null;
  const { created_at: createdAt, id } = record;
  if (typeof createdAt !== "string" || typeof id !== "string") return null;
  if (!createdAt.trim() || !id.trim()) return null;
  // created_at は並び替えキーとして比較に使うので、解釈できる日時であること。
  if (!Number.isFinite(Date.parse(createdAt))) return null;
  return { created_at: createdAt, id };
}

/**
 * 出来事一覧の問い合わせ。
 * 束縛順はテキスト順：(target_member_id, 範囲条件の member_id, connection_id, connection_id,
 *  カーソルの created_at ×3, カーソルの id, 接続ガードの connection_id, member_id, now, 件数上限)
 *
 * 認可の境界は、イベントを読む文そのものに置く（接続ガードを行の選択条件に含める）。
 */
const LIST_EVENTS_SQL = `SELECT j.id, j.conversation_id, j.project_id, j.turn_seq,
    j.attempt_generation, j.created_at
  FROM ai_jobs j
  WHERE j.target_member_id = ?
    AND j.status = 'queued'
    AND j.cancel_requested = 0
    AND (${jobScopeSql("j")})
    AND (
      ? IS NULL
      OR j.created_at > ?
      OR (j.created_at = ? AND j.id > ?)
    )
    AND ${CONNECTION_GUARD_SQL}
  ORDER BY j.created_at ASC, j.id ASC
  LIMIT ?`;

/**
 * list_events。自分宛ての未処理ジョブを古い順に一覧する。
 * 状態は変えないが、書き込み接続の道具として監査は残す（対象ジョブは持たない）。
 */
export function runListEvents(
  context: McpToolCallContext,
  rawArgs: unknown,
): Promise<McpToolResult<unknown>> {
  const state: WriteAuditState = { jobId: null, generation: null };
  return guarded(() =>
    auditedWrite(context, "list_events", state, async () => {
      // 文を伴わない一覧でも、接続が今も有効な actor 資格であることを先に確かめる。
      if (!(await connectionGuardHolds(context, context.observedAt))) reject("not_found");
      const args = obj(rawArgs ?? {}, ["cursor", "limit"]);
      const limit = int(args.limit ?? EVENTS_LIMIT_DEFAULT, 1, EVENTS_LIMIT_MAX);
      let after: EventCursor | null = null;
      if (args.cursor !== undefined) {
        const raw = str(args.cursor);
        if (raw.length > EVENT_CURSOR_MAX_CHARS) reject("validation_error");
        after = decodeEventCursor(raw);
        if (after === null) reject("validation_error");
      }

      const connectionId = context.principal.connection_id;
      const memberId = context.principal.member_id;
      const afterCreatedAt = after?.created_at ?? null;
      const { results } = await context.db
        .prepare(LIST_EVENTS_SQL)
        .bind(
          memberId,
          memberId,
          connectionId,
          connectionId,
          afterCreatedAt,
          afterCreatedAt,
          afterCreatedAt,
          after?.id ?? null,
          connectionId,
          memberId,
          context.observedAt,
          limit + 1,
        )
        .all<EventRow>();

      const page = results.slice(0, limit);
      const last = page[page.length - 1];
      const events = page.map((row) => ({
        event_id: `jobq:${row.id}`,
        type: "job_queued",
        job_id: row.id,
        conversation_id: row.conversation_id,
        project_id: row.project_id,
        turn_seq: row.turn_seq,
        created_at: row.created_at,
      }));
      const next =
        results.length > limit && last !== undefined
          ? encodeEventCursor({ created_at: last.created_at, id: last.id })
          : null;
      // スナップショットは固定の外形に合わせる（対象は ai_job、版はジョブの世代）。
      // 出来事はジョブ1件につき1件なので、スナップショットもジョブ1件につき1つだけ載せる。
      const objects = await Promise.all(
        page.map((row, index) =>
          snap("ai_job", row.id, String(row.attempt_generation), events[index]),
        ),
      );
      return result(context, objects, { events }, next);
    }),
  );
}
