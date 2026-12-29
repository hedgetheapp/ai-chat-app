import { MessageSquare } from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { MemberIcon } from "../components/member/member-icon";
import { ActualDuration, OngoingElapsed } from "../components/time";
import type { ConfirmedMessage, ConversationDisplayRow } from "../lib/outbox";
import { fetchConversationDetail, publicMilestoneLabel, syncConversationApi } from "./api";
import { getJobStatusPresentation } from "./labels";
import type {
  CompletedJobNotice,
  ConversationMember,
  PublicMilestone,
  SyncJobSnapshot,
  ThreadReplyCountEntry,
} from "./types";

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

/** 時刻は常に HH:MM の静的表示（トグルは廃止）。 */
export function StageTime({
  value,
  testId,
}: {
  readonly value: string | number;
  readonly testId?: string;
}) {
  return (
    <span className="cv-time" data-stage-time="" data-testid={testId}>
      {shortTime(value)}
    </span>
  );
}

export function holdNew(follow: boolean, focused: boolean, hasDraft: boolean, offline: boolean) {
  return !follow || focused || hasDraft || offline;
}

export interface Preview {
  readonly id: string;
  readonly sender: string;
  readonly member?: ConversationMember;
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
    member:
      message.sender_type === "ai_member" ? members.get(message.sender_member_id ?? "") : undefined,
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

/** Scope count metadata to its own root and child. A stale snapshot contributes count only. */
export function scopedThreadInfo(
  info: ThreadReplyCountEntry | null | undefined,
  parentId: string,
  rootId: string,
  expectedChild?: string,
  fresh = true,
): ThreadReplyCountEntry | null {
  if (
    !info ||
    info.root_message_id !== rootId ||
    !info.conversation_id ||
    info.conversation_id === parentId ||
    (expectedChild && info.conversation_id !== expectedChild)
  )
    return null;
  if (fresh) return info;
  return {
    conversation_id: info.conversation_id,
    root_message_id: rootId,
    reply_count: info.reply_count,
  };
}

function OriginJobFact({
  job,
  stale,
  frozenNowMs,
  members,
}: {
  job: SyncJobSnapshot;
  stale: boolean;
  frozenNowMs: number | null;
  members?: ReadonlyMap<string, ConversationMember>;
}) {
  const elapsed = jobElapsedSeconds(job);
  const start = Date.parse(job.started_at ?? "");
  const running =
    (job.status === "running" || job.status === "handoff") &&
    job.ended_at === null &&
    Number.isFinite(start);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running || stale) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running, stale]);
  const member = members?.get(job.target_member_id ?? "");
  const clock = stale ? frozenNowMs : now;
  return (
    <div className="cv-origin-fact" data-testid={`origin-job-fact-${job.job_id}`}>
      <span>
        分岐元ジョブ{member ? `（${member.name}）` : ""}：{stale ? "最終取得時・" : ""}
        {getJobStatusPresentation(job.status).label}
      </span>
      {elapsed !== null ? (
        <span>
          実績 <ActualDuration seconds={elapsed} />
        </span>
      ) : running && job.started_at && clock !== null && clock >= start ? (
        <span>
          経過 <OngoingElapsed startedAt={job.started_at} now={clock} />
        </span>
      ) : null}
    </div>
  );
}

export function ThreadEntrance({
  info,
  selected,
  members,
  title,
  previews,
  testId,
  toggle,
  originJobs = [],
  stale = false,
  frozenNowMs = null,
}: {
  readonly info: ThreadReplyCountEntry;
  readonly selected: boolean;
  readonly members?: ReadonlyMap<string, ConversationMember>;
  readonly title: string;
  readonly previews: PreviewState;
  readonly testId?: string;
  readonly toggle: () => void;
  readonly originJobs?: readonly SyncJobSnapshot[];
  readonly stale?: boolean;
  readonly frozenNowMs?: number | null;
}) {
  // Never call a thread autonomous based on a handoff job. Origin facts are
  // labeled separately and only accepted for the exact root from the owner.
  const facts = originJobs.filter((job) => job.message_id === info.root_message_id);
  const originFacts = facts.map((job) => (
    <OriginJobFact
      key={job.job_id}
      job={job}
      stale={stale}
      frozenNowMs={frozenNowMs}
      members={members}
    />
  ));
  if (!stale && info.thread_kind === "orchestration") {
    const stages = info.public_stages;
    return (
      <section className="cv-autonomous">
        <header>
          <strong style={{ fontSize: 13, fontWeight: 600, color: "#0B57D0" }}>
            <MessageSquare
              aria-hidden="true"
              size={14}
              strokeWidth={1.75}
              color="currentColor"
              className="mr-1 inline-block align-[-0.125em]"
            />
            スレッド：{title}
          </strong>
          {info.public_status ? (
            <span className="cv-state" data-state={info.public_status}>
              {info.public_status === "running"
                ? "実行中"
                : getJobStatusPresentation(info.public_status).label}
            </span>
          ) : (
            <span>状態未取得</span>
          )}
        </header>
        {stages && stages.length > 0 ? (
          stages.map((step) => (
            <div
              className="cv-stage-row"
              key={JSON.stringify([step.member_id, step.state, step.duration_sec, step.fact])}
            >
              <SmallAvatar member={members?.get(step.member_id)} />
              <span>{publicMilestoneLabel(step.fact) ?? "公開工程要約未取得"}</span>
              <span className="cv-state" data-state={step.state}>
                {step.state === "running" ? "実行中" : getJobStatusPresentation(step.state).label}
                {step.duration_sec !== null && (
                  <>
                    {" "}
                    <ActualDuration seconds={step.duration_sec} />
                  </>
                )}
              </span>
            </div>
          ))
        ) : (
          <p>公開工程情報は未取得</p>
        )}
        {originFacts}
        <footer>
          <span>{info.reply_count}件のやり取り</span>
          <button type="button" data-testid={testId} aria-expanded={selected} onClick={toggle}>
            {selected ? "スレッドを閉じる" : "スレッドを開く ›"}
          </button>
        </footer>
      </section>
    );
  }
  if (info.reply_count < 1 && facts.length === 0) return null;
  return (
    <div className="cv-replies">
      <div className="cv-preview" data-open={selected || undefined}>
        <header>
          <span>↩ {info.reply_count}件の返信</span>
          <button type="button" data-testid={testId} aria-expanded={selected} onClick={toggle}>
            <span className="sr-only">
              {selected
                ? `返信 ${info.reply_count}件（閉じる）`
                : `スレッドで返信（返信 ${info.reply_count}件）`}
            </span>
            <span aria-hidden="true">{selected ? "閉じる" : "スレッドで返信 ›"}</span>
          </button>
        </header>
        {facts.length > 0 && (
          <div>
            {(!info.thread_kind || stale) && <p>スレッド種別・担当別工程は未取得</p>}
            {originFacts}
          </div>
        )}
        {previews.items.map((p) => (
          <div key={p.id} className="cv-preview-row" data-own={p.own || undefined}>
            <SmallAvatar member={p.member} name={p.sender} own={p.own} />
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

// 同じ会話の確定済み依頼と返信を、完了したジョブで対応付ける。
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
  // rows は表示順。元依頼からこの結果までの開区間でのみ、別の本人発言を数える。
  let origin: ConfirmedMessage | null = null;
  let interveningRequest = false;
  for (const row of rows) {
    if (row.kind !== "confirmed" || row.message.conversation_id !== conversation) continue;
    if (row.message_id === result.message_id) {
      return origin && interveningRequest ? { message: origin, job } : null;
    }
    if (row.message.sender_type !== "user") continue;
    if (row.message_id === job.message_id) {
      origin ??= row.message;
    } else if (origin) {
      interveningRequest = true;
    }
  }
  return null;
}

export function CompletedCard({
  origin,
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
      {!expanded && <p className="cv-excerpt">公開要約未取得（全文を開けます）</p>}
      {expanded && full}
      <div className="cv-completed-footer">
        <span>保存先情報未取得</span>
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {expanded ? "全文を閉じる" : "差分・全文を開く ›"}
        </button>
      </div>
    </div>
  );
}

/** 進行中ジョブの段階情報（L: ラベル / S: 工程履歴 / I: セッションID）。 */
export interface StageFieldValues {
  readonly label?: PublicMilestone;
  readonly steps?: readonly PublicMilestone[];
  readonly index?: number;
}

/**
 * 現行の SyncJobSnapshot 契約から段階情報を射影する。
 * 既存の公開進捗と許可リスト済みの作業事実に限定する。公開用と確認できるセッション番号は未定義。
 */
export function stageFieldsOf(job: SyncJobSnapshot): StageFieldValues {
  return { label: job.public_phase, steps: job.public_work_steps, index: job.public_step_number };
}

export function StageFields({ label, steps = [], index }: StageFieldValues) {
  const [open, setOpen] = useState(false);
  const safeLabel = publicMilestoneLabel(label);
  const occurrences = new Map<PublicMilestone, number>();
  const safeSteps =
    steps.length <= 64 && steps.every((code) => publicMilestoneLabel(code))
      ? steps.map((code) => {
          const occurrence = (occurrences.get(code) ?? 0) + 1;
          occurrences.set(code, occurrence);
          return { label: publicMilestoneLabel(code), key: `${code}:${occurrence}` };
        })
      : [];
  return (
    <>
      {safeLabel && <p className="cv-step-label">{safeLabel}</p>}
      {safeSteps.length > 0 && (
        <div>
          {safeSteps.length > 0 && (
            <button
              type="button"
              aria-label="工程履歴"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
            >
              ステップ{" "}
              {index !== undefined && index >= 1 && index <= safeSteps.length ? `${index}/` : ""}
              {safeSteps.length} ▾
            </button>
          )}
          {open && safeSteps.length > 0 && (
            <ol className="cv-step-list">
              {safeSteps.map((step) => (
                <li key={step.key}>{step.label}</li>
              ))}
            </ol>
          )}
        </div>
      )}
    </>
  );
}

/** Only consume an explicit existing G1 palette key; do not assign a color from a name/id or define a palette. */
export function memberColor(member?: ConversationMember) {
  const v = member && "theme_color" in member ? member.theme_color : null;
  return v === "blue" || v === "green" || v === "purple" || v === "amber" || v === "rose"
    ? v
    : "unknown";
}
export function SmallAvatar({
  member,
  name,
  own,
}: {
  member?: ConversationMember;
  name?: string;
  own?: boolean;
}) {
  const label = member?.name ?? name ?? "担当不明";
  return (
    <span
      role="img"
      aria-label={label}
      className="cv-small-avatar"
      data-color={memberColor(member)}
    >
      {own ? (
        "清"
      ) : (
        <MemberIcon name={label} iconPresetId={member?.icon_preset_id ?? null} size="sm" />
      )}
    </span>
  );
}

export function LiveMembers({
  members,
  working,
  stale,
  jobs = [],
  navigateTo,
}: {
  readonly members: readonly ConversationMember[];
  readonly working: ReadonlySet<string>;
  readonly stale: boolean;
  readonly jobs?: readonly SyncJobSnapshot[];
  readonly navigateTo?: (
    memberId: string,
    job: SyncJobSnapshot | undefined,
    trigger: HTMLElement,
  ) => void;
}) {
  const tick = !stale && jobs.some((j) => j.status === "running" && !!j.started_at);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!tick) return;
    setNow(Date.now());
    const handle = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(handle);
  }, [tick]);
  if (!members.length) return null;
  return (
    <>
      {stale && <small role="status">メンバー状態は最終取得時のものです</small>}
      <ul aria-label="プロジェクト参加メンバー" className="cv-members">
        {members.map((m) => {
          const owned = jobs
            .filter((j) => j.target_member_id === m.id)
            .sort((a, b) => (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0));
          const awaiting = owned.filter((j) => j.status === "waiting_approval");
          const running = owned.find((j) => j.status === "running");
          const job = awaiting[0] ?? running ?? owned[0];
          const state = awaiting.length
            ? `承認${awaiting.length}`
            : running || working.has(m.id)
              ? "稼働中"
              : job?.status === "completed"
                ? "完了"
                : "";
          return (
            <li
              key={m.id}
              data-color={memberColor(m)}
              data-awaiting={awaiting.length > 0 || undefined}
              data-working={!!running || undefined}
            >
              <button
                type="button"
                disabled={!navigateTo}
                onClick={(e) => navigateTo?.(m.id, job, e.currentTarget)}
              >
                <SmallAvatar member={m} />
                <span>
                  {m.name}
                  {state && `・${state}`}
                </span>
                {!stale && !awaiting.length && running?.started_at && (
                  <OngoingElapsed startedAt={running.started_at} now={now} />
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function visibleCompletionNotices(
  notices: readonly CompletedJobNotice[],
  ownerConversationId: string,
  isWindow = false,
) {
  // Preserve the already-authorized mini-window branch, not new cross-chat access.
  return notices.filter((notice) => isWindow || notice.conversationId === ownerConversationId);
}

// Shared presentation for the floating unread slot (no change to notice ownership).
const floatingUnreadPosition: CSSProperties = {
  position: "absolute",
  bottom: "calc(100% + 8px)",
  left: 0,
  right: 0,
  display: "flex",
  justifyContent: "center",
  boxSizing: "border-box",
  paddingInline: 8,
  pointerEvents: "none",
};

const floatingUnreadSurface: CSSProperties = {
  display: "flex",
  alignItems: "stretch",
  minWidth: 0,
  maxWidth: "100%",
  borderRadius: 9999,
  backgroundColor: "#1f1f1f",
  boxShadow: "0 4px 12px rgba(0,0,0,0.18)",
  color: "#fff",
  pointerEvents: "auto",
};

const floatingUnreadButton: CSSProperties = {
  display: "block",
  flex: "1 1 auto",
  minWidth: 44,
  minHeight: 44,
  paddingBlock: 6,
  paddingInline: 14,
  border: 0,
  borderRadius: 9999,
  background: "transparent",
  color: "inherit",
  whiteSpace: "normal",
  overflowWrap: "anywhere",
  cursor: "pointer",
};

const floatingUnreadDismiss: CSSProperties = {
  ...floatingUnreadButton,
  flex: "0 0 44px",
  paddingInline: 0,
};

// 正本 §1.5：未読ジャンプピルの退場は 140ms。表示条件が消えた事実と、表示要素を
// 消す事実は分ける（conversation-stop の退場と同じ形）。動き削減時は退場を残さない。
const FLOATING_PILL_EXIT_MS = 140;
const reducedMotionQuery = "(prefers-reduced-motion: reduce)";
const noReducedMotion = () => false;

function readReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(reducedMotionQuery).matches
    : false;
}

function subscribeReducedMotion(notify: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const query = window.matchMedia(reducedMotionQuery);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

type FloatingPillContent =
  | { readonly kind: "notice"; readonly notice: CompletedJobNotice }
  | { readonly kind: "unread" };

function completionNoticeLabel(
  notice: CompletedJobNotice,
  ownerConversationId: string,
  jobs: readonly SyncJobSnapshot[],
  members: ReadonlyMap<string, ConversationMember>,
) {
  if (notice.conversationId !== ownerConversationId) return "別会話の";
  const id = jobs.find(
    (job) =>
      job.job_id === notice.jobId &&
      job.message_id === notice.messageId &&
      (notice.resultMessageId === null || notice.resultMessageId === job.result_message_id),
  )?.target_member_id;
  const who = id ? members.get(id)?.name : null;
  return who ? `${who}の` : "";
}

/** Legacy action name; distinct visible destination remains an accessible description. */
function NoticeJumpButton({
  label,
  jump,
  floating = false,
  disabled = false,
}: {
  label: string;
  jump: () => void;
  floating?: boolean;
  disabled?: boolean;
}) {
  const descriptionId = useId();
  return (
    <button
      type="button"
      aria-label="対象行へ移動"
      aria-describedby={descriptionId}
      onClick={jump}
      disabled={disabled}
      style={floating ? floatingUnreadButton : undefined}
    >
      <span id={descriptionId}>↓ {label}完了報告を見る</span>
    </button>
  );
}

export function CompletionPills({
  notices,
  jobs,
  members,
  ownerConversationId,
  isWindow = false,
  jump,
  dismiss,
  floatingUnread,
}: {
  notices: readonly CompletedJobNotice[];
  jobs: readonly SyncJobSnapshot[];
  members: ReadonlyMap<string, ConversationMember>;
  ownerConversationId: string;
  isWindow?: boolean;
  jump: (notice: CompletedJobNotice) => void;
  dismiss: (jobId: string) => void;
  floatingUnread?: { hasUnreadNew: boolean; jumpLatest: () => void };
}) {
  const visible = visibleCompletionNotices(notices, ownerConversationId, isWindow);
  const reducedMotion = useSyncExternalStore(
    subscribeReducedMotion,
    readReducedMotion,
    noReducedMotion,
  );
  // Use the existing visible notice order; show at most one destination.
  // 完了優先・未読の独立判定は従来どおり（表示内容の決定だけをここで行う）。
  const firstNotice = floatingUnread ? visible[0] : undefined;
  const content: FloatingPillContent | null = !floatingUnread
    ? null
    : firstNotice
      ? { kind: "notice", notice: firstNotice }
      : floatingUnread.hasUnreadNew
        ? { kind: "unread" }
        : null;
  const contentKey =
    content === null
      ? null
      : content.kind === "notice"
        ? `notice:${content.notice.jobId}`
        : "unread";
  // 表示専用の保持：条件が消えても退場の間だけ最後の内容を残す。
  // 通知・コールバック・移動先は保持しない（保持するのは描画用の写しだけ）。
  const [lastPill, setLastPill] = useState<{
    owner: string;
    key: string;
    content: FloatingPillContent;
  } | null>(null);
  const exiting =
    content === null &&
    lastPill !== null &&
    lastPill.owner === ownerConversationId &&
    !reducedMotion;
  useLayoutEffect(() => {
    if (content !== null && contentKey !== null) {
      if (lastPill?.key !== contentKey || lastPill.owner !== ownerConversationId) {
        setLastPill({ owner: ownerConversationId, key: contentKey, content });
      }
      return;
    }
    if (lastPill === null) return;
    if (lastPill.owner !== ownerConversationId || reducedMotion) {
      setLastPill(null);
      return;
    }
    const timer = window.setTimeout(() => setLastPill(null), FLOATING_PILL_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [content, contentKey, lastPill, ownerConversationId, reducedMotion]);
  if (floatingUnread) {
    const shown = content ?? (exiting && lastPill ? lastPill.content : null);
    if (!shown) return null;
    const notice = shown.kind === "notice" ? shown.notice : undefined;
    const label = notice ? completionNoticeLabel(notice, ownerConversationId, jobs, members) : "";
    return (
      <section
        style={floatingUnreadPosition}
        aria-live="polite"
        aria-label={notice ? "完了通知" : "新着案内"}
        aria-hidden={exiting || undefined}
        data-testid={notice ? `completed-notices-${ownerConversationId}` : undefined}
      >
        <div
          className="cv-floating-pill"
          data-exiting={exiting || undefined}
          style={
            exiting ? { ...floatingUnreadSurface, pointerEvents: "none" } : floatingUnreadSurface
          }
        >
          {notice ? (
            <>
              <NoticeJumpButton
                label={label}
                jump={() => jump(notice)}
                floating
                disabled={exiting}
              />
              <button
                type="button"
                aria-label={`${label || "対象の"}完了通知を閉じる`}
                onClick={() => dismiss(notice.jobId)}
                disabled={exiting}
                style={floatingUnreadDismiss}
              >
                ×
              </button>
            </>
          ) : (
            <button
              type="button"
              aria-label="新着へ移動"
              data-testid={`jump-to-latest-${ownerConversationId}`}
              onClick={floatingUnread.jumpLatest}
              disabled={exiting}
              style={floatingUnreadButton}
            >
              <span aria-hidden="true">↓ </span>
              <span>新着へ移動</span>
            </button>
          )}
        </div>
      </section>
    );
  }
  if (!visible.length) return null;
  return (
    <section
      className="cv-notice-pills"
      aria-live="polite"
      aria-label="完了通知"
      data-testid={`completed-notices-${ownerConversationId}`}
    >
      {visible.map((notice) => {
        const label = completionNoticeLabel(notice, ownerConversationId, jobs, members);
        return (
          <div key={notice.jobId}>
            <NoticeJumpButton label={label} jump={() => jump(notice)} />
            <button
              type="button"
              aria-label={`${label || "対象の"}完了通知を閉じる`}
              onClick={() => dismiss(notice.jobId)}
            >
              ×
            </button>
          </div>
        );
      })}
    </section>
  );
}

export function BatonTargets({
  origin,
  sender,
  jobs,
  members,
}: {
  origin: string;
  sender: string;
  jobs: readonly SyncJobSnapshot[];
  members: ReadonlyMap<string, ConversationMember>;
}) {
  const ids = new Set(
    jobs
      .filter(
        (j) =>
          j.message_id === origin &&
          j.baton_source_type === "ai_handoff" &&
          j.baton_source_member_id === sender,
      )
      .map((j) => j.target_member_id),
  );
  return (
    <>
      {[...ids].map((id) => {
        const target = id && members.get(id);
        return target ? (
          <span key={target.id} data-color={memberColor(target)} className="cv-baton-chip">
            → {target.name}へ指示
          </span>
        ) : null;
      })}
    </>
  );
}
export function LimitNotice({ state }: { state?: "near" | "reached" }) {
  return state ? (
    <p role="status" className="cv-warning">
      {state === "near" ? "バトン上限に近づいています" : "バトン上限に達しました"}
      。次の進め方を確認してください。
    </p>
  ) : null;
}
