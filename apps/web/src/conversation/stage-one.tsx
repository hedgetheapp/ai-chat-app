import { type ReactNode, useEffect, useState } from "react";
import { ActualDuration, FullDateTime, OngoingElapsed } from "../components/time";
import type { ConfirmedMessage, ConversationDisplayRow } from "../lib/outbox";
import { fetchConversationDetail, syncConversationApi } from "./api";
import { getJobStatusPresentation } from "./labels";
import type { ConversationMember, SyncJobSnapshot, ThreadReplyCountEntry } from "./types";

export function shortTime(value: string | number) {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("ja-JP", {
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(date)
    : "時刻不明";
}

/** REF-02：通常表示は HH:MM。既存の時刻トグルと同じ操作で完全日時（年月日＋時分秒）を開く。 */
export function StageTime({
  value,
  testId,
}: {
  readonly value: string | number;
  readonly testId?: string;
}) {
  const [showFull, setShowFull] = useState(false);
  return (
    <button
      type="button"
      data-stage-time=""
      data-testid={testId}
      aria-expanded={showFull}
      className="cv-time"
      onClick={() => setShowFull((prev) => !prev)}
    >
      {showFull ? <FullDateTime value={value} /> : shortTime(value)}
    </button>
  );
}

export function holdNew(follow: boolean, focused: boolean, hasDraft: boolean, offline: boolean) {
  return !follow || focused || hasDraft || offline;
}

export interface Preview {
  readonly id: string;
  readonly sender: string;
  readonly own: boolean;
  readonly content: string;
  readonly time: string;
}

/** 返信プレビューの取得状態。空配列を「取得完了」として扱わない。 */
export interface PreviewState {
  readonly items: readonly Preview[];
  readonly status: "pending" | "ready" | "unavailable";
}

const PREVIEW_PENDING: PreviewState = { items: [], status: "pending" };

function toPreview(
  message: ConfirmedMessage,
  members: ReadonlyMap<string, ConversationMember>,
): Preview {
  return {
    id: message.id,
    content: message.content_md,
    time: message.created_at,
    own: message.sender_type === "user",
    sender:
      message.sender_type === "user"
        ? "清志"
        : (members.get(message.sender_member_id ?? "")?.name ?? "AI"),
  };
}

// 返信件数を所有する親＋起点に対応する読み取りだけを使用する。未取得は空行を捏造しない。
export function usePreview(
  parent: string | null,
  root: string,
  thread: string | undefined,
  count: number,
  members: ReadonlyMap<string, ConversationMember>,
): PreviewState {
  const [saved, setSaved] = useState<{ key: string; state: PreviewState } | null>(null);
  const key = JSON.stringify([parent, root, thread]);
  // プレビューはスレッド同一性（親・起点・スレッド）ごとに取得し、返信件数が変化したときも再取得する。
  // 既存の呼び出し回数テストの予算は、この返信件数増加に伴う再取得1回を含む。
  useEffect(() => {
    if (!parent || !thread || count <= 0) return;
    const controller = new AbortController();
    const { signal } = controller;
    // 実発言（user / ai_member）だけを拾う。状態通知しか無いページを「取得完了」として扱わない。
    const read = async (afterSeq: number): Promise<readonly Preview[] | null> => {
      const page = await syncConversationApi(thread, { afterSeq }, signal);
      if (
        signal.aborted ||
        page.conversation_id !== thread ||
        page.has_more ||
        page.reset_required
      ) {
        return null;
      }
      return page.messages
        .filter(
          (m) =>
            m.conversation_id === thread &&
            (m.sender_type === "ai_member" || m.sender_type === "user"),
        )
        .sort((a, b) => a.server_seq - b.server_seq)
        .slice(-2)
        .map((m) => toPreview(m, members));
    };
    void (async () => {
      const detail = await fetchConversationDetail(thread, signal);
      if (
        signal.aborted ||
        detail.id !== thread ||
        detail.scope_type !== "thread" ||
        detail.parent_conversation_id !== parent ||
        detail.root_message_id !== root
      )
        return;
      let items = await read(Math.max(0, detail.last_server_seq - 12));
      // 直近の窓が状態通知だけで埋まった場合は、契約の範囲で履歴全体へ広げて最後の実発言まで遡る。
      if (items && items.length === 0) items = await read(0);
      if (signal.aborted) return;
      setSaved({
        key,
        state:
          items && items.length > 0
            ? { items, status: "ready" }
            : { items: [], status: "unavailable" },
      });
    })().catch(() => {
      // 読み取り失敗時は同一スレッドの最終取得分のみ残す。取得できていなければ未取得として明示する。
      if (signal.aborted) return;
      setSaved((prior) =>
        prior?.key === key ? prior : { key, state: { items: [], status: "unavailable" } },
      );
    });
    return () => controller.abort();
  }, [parent, root, thread, count, key, members]);
  return saved?.key === key ? saved.state : PREVIEW_PENDING;
}

/** ジョブの実時刻から確定済みの経過秒を出す。開始／終了のどちらかが無ければ未取得。 */
export function jobElapsedSeconds(job: SyncJobSnapshot): number | null {
  const start = Date.parse(job.started_at ?? "");
  const end = Date.parse(job.ended_at ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return Math.floor((end - start) / 1000);
}

export function ThreadEntrance({
  info,
  selected,
  stepsJob,
  title,
  previews,
  testId,
  toggle,
}: {
  readonly info: ThreadReplyCountEntry;
  readonly selected: boolean;
  readonly stepsJob?: SyncJobSnapshot;
  readonly title: string;
  readonly previews: PreviewState;
  readonly testId?: string;
  readonly toggle: () => void;
}) {
  if (stepsJob) {
    const state = getJobStatusPresentation(stepsJob.status);
    const elapsed = jobElapsedSeconds(stepsJob);
    const startedAt = stepsJob.started_at;
    const running = elapsed === null && startedAt !== null && stepsJob.ended_at === null;
    return (
      <section className="cv-autonomous" data-autonomous-job={stepsJob.job_id}>
        <header>
          <strong>💬 スレッド：{title}</strong>
          <span
            data-testid={`autonomous-status-${stepsJob.job_id}`}
            data-awaiting={stepsJob.status === "waiting_approval" || undefined}
          >
            {state.label}
          </span>
        </header>
        {/* 担当別の工程データは現行契約に無い。取得できた単一ジョブの状態と実時刻だけを出す。 */}
        <p className="cv-autonomous-note" data-testid={`autonomous-fallback-${stepsJob.job_id}`}>
          担当別の内訳は取得できません。取得できた単一ジョブの状態
          {elapsed !== null || running ? "と経過時間" : ""}を表示しています。
        </p>
        {elapsed !== null ? (
          <p
            className="cv-autonomous-elapsed"
            data-testid={`autonomous-elapsed-${stepsJob.job_id}`}
          >
            経過 <ActualDuration seconds={elapsed} />
          </p>
        ) : running && startedAt !== null ? (
          <p
            className="cv-autonomous-elapsed"
            data-testid={`autonomous-elapsed-${stepsJob.job_id}`}
          >
            経過 <OngoingElapsed startedAt={startedAt} now={Date.now()} />
          </p>
        ) : null}
        <footer>
          <span>{info.reply_count}件のやり取り</span>
          <button type="button" data-testid={testId} aria-expanded={selected} onClick={toggle}>
            <span className="cv-pc">スレッドを開く ›</span>
            <span className="cv-mobile">スレッドを開いて確認 ›</span>
          </button>
        </footer>
      </section>
    );
  }
  if (info.reply_count < 1) return null;
  return (
    <div className="cv-replies">
      <div className="cv-preview" data-open={selected || undefined}>
        <header>
          <span>↩ {info.reply_count}件の返信</span>
          <button type="button" data-testid={testId} aria-expanded={selected} onClick={toggle}>
            <span className="sr-only">
              返信 {info.reply_count}件{selected ? "（閉じる）" : ""}
            </span>
            <span aria-hidden="true">{selected ? "閉じる" : "開く ›"}</span>
          </button>
        </header>
        {previews.items.map((p) => (
          <div key={p.id} className="cv-preview-row" data-own={p.own || undefined}>
            <span role="img" aria-label={p.sender} className="cv-small-avatar">
              {Array.from(p.sender)[0]}
            </span>
            <time dateTime={p.time}>{shortTime(p.time)}</time>
            <span>{p.content}</span>
          </div>
        ))}
        {previews.status === "unavailable" ? (
          <p className="cv-preview-note" data-preview-unavailable="">
            返信の内容を取得できませんでした
          </p>
        ) : null}
      </div>
    </div>
  );
}

// 同一所属の確定済み依頼・結果・後続の依頼の順序を要求する。
// 閲覧位置や下書きは結果の表現形式に影響しない。
export function previousOrigin(
  result: ConversationDisplayRow,
  rows: readonly ConversationDisplayRow[],
  jobs: readonly SyncJobSnapshot[],
  conversation: string,
) {
  if (
    result.kind !== "confirmed" ||
    result.message.conversation_id !== conversation ||
    !result.message.job_id ||
    result.message.sender_type !== "ai_member"
  )
    return null;
  const job = jobs.find(
    (j) =>
      j.job_id === result.message.job_id &&
      j.result_message_id === result.message_id &&
      j.status === "completed",
  );
  if (!job) return null;
  const origin = rows.find(
    (r) =>
      r.kind === "confirmed" &&
      r.message_id === job.message_id &&
      r.message.conversation_id === conversation &&
      r.message.sender_type === "user",
  );
  if (origin?.kind !== "confirmed") return null;
  const later = rows.some(
    (r) =>
      r.kind === "confirmed" &&
      r.message.conversation_id === conversation &&
      r.message.sender_type === "user" &&
      r.message.server_seq > origin.message.server_seq &&
      r.message.server_seq < result.message.server_seq,
  );
  return later ? { message: origin.message, job } : null;
}

export function CompletedCard({
  origin,
  text,
  full,
}: {
  readonly origin: NonNullable<ReturnType<typeof previousOrigin>>;
  readonly text: string;
  readonly full: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const elapsed = jobElapsedSeconds(origin.job);
  const requestName = origin.message.content_md.split(/\r?\n/, 1)[0];
  return (
    <div className="cv-completed">
      <div className="cv-completed-header">
        <span className="cv-completed-ref">
          ↪ {shortTime(origin.message.created_at)} の依頼（{requestName}）
        </span>
        <span className="cv-completed-pill">
          完了
          {elapsed !== null && (
            <>
              ・<ActualDuration seconds={elapsed} />
            </>
          )}
        </span>
      </div>
      {!expanded && <p className="cv-excerpt">{text.split(/\r?\n/).slice(0, 2).join("\n")}</p>}
      {expanded && full}
      <div className="cv-completed-footer">
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {expanded ? "全文を閉じる" : "差分・全文を開く ›"}
        </button>
      </div>
    </div>
  );
}

/** 進行中ジョブの段階情報（L: ラベル / S: 工程履歴 / I: セッションID）。 */
export interface StageFieldValues {
  readonly label?: string;
  readonly steps?: readonly string[];
  readonly sessionId?: string;
  readonly index?: number;
}

/**
 * 現行の SyncJobSnapshot 契約から段階情報を射影する。
 * 契約は段階ラベル（L）・工程履歴（S）・セッションID（I）を持たないため、
 * 取得できない値は未指定のまま返す（捏造しない。契約拡張は後段）。
 */
export function stageFieldsOf(_job: SyncJobSnapshot): StageFieldValues {
  return {};
}

export function StageFields({ label, steps = [], sessionId, index }: StageFieldValues) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {label && <p className="cv-step-label">{label}</p>}
      {(steps.length > 0 || sessionId) && (
        <div>
          {sessionId && <span>#{sessionId}</span>}
          {sessionId && steps.length > 0 && " ・ "}
          {steps.length > 0 && (
            <button
              type="button"
              aria-label="工程履歴"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
            >
              ステップ{" "}
              {index !== undefined && index >= 1 && index <= steps.length ? `${index}/` : ""}
              {steps.length} ▾
            </button>
          )}
          {open && steps.length > 0 && (
            <ol className="cv-step-list">
              {steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          )}
        </div>
      )}
    </>
  );
}

export function LiveMembers({
  members,
  working,
  stale,
}: {
  readonly members: readonly ConversationMember[];
  readonly working: ReadonlySet<string>;
  readonly stale: boolean;
}) {
  if (!members.length) return null;
  return (
    <ul aria-label="プロジェクト参加メンバー" className="cv-members">
      {members.map((m) => (
        <li key={m.id} data-working={working.has(m.id) || undefined}>
          {m.name}
          {working.has(m.id) ? "・稼働中" : ""}
          {stale ? "（最終取得時）" : ""}
        </li>
      ))}
    </ul>
  );
}
