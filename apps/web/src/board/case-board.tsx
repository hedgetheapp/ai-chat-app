import { generateUuidV7 } from "@ai-chat-app/shared";
import { Check, Clock, Hourglass, Zap } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { approveJobApi, ConversationApiError, retryBoardTurn } from "../conversation/api";
import { fetchBoard, fetchJobDetail } from "./api";
import { isCaseRevision } from "./case-evidence-api";
import {
  CaseEvidenceCard,
  type RecoveryEvents,
  type RecoveryNotice,
  sameRow,
} from "./case-evidence-card";
import { useGoToConversation } from "./landing";
import { useOpenJobDetail } from "./open-job-detail";
import { CancelControl, CompactClock } from "./parts";
import type { Action, Approval, BoardActions, BoardStore, Retry } from "./store";
import type { Board, BoardSection, Column, SectionCard } from "./types";
import "./case-board.css";

const labels: Record<BoardSection, string> = {
  awaiting_action: "判断・回答待ち",
  failed: "失敗",
  stopped: "停止",
  review: "レビュー待ち",
  working: "進行中",
  completed: "完了・中止",
};
const waitLabel = { self: "本人待ち", member: "担当待ち", external: "外部待ち" };
function waiting(c: SectionCard) {
  return (
    c.case_info?.waiting_on ??
    (c.section === "working" || c.section === "completed" ? "member" : "self")
  );
}
function projectColor(id: string | null) {
  return id
    ? "hsl(" + Array.from(id).reduce((n, l) => (n * 31 + l.charCodeAt(0)) % 360, 0) + " 48% 47%)"
    : "#9AA0A6";
}

function snapshotOf(c: SectionCard) {
  return JSON.stringify([
    c.card_key,
    c.section,
    c.status,
    c.updated_at,
    c.project_id,
    c.conversation_id,
    c.member_id,
    c.message_id,
  ]);
}
function unresolved(a: Action | undefined) {
  return a && ["sending", "unknown", "rechecking", "held"].includes(a.phase);
}

function QuickApproval({
  card,
  disabled,
  completed,
  actions,
  previous,
  snapshot,
}: {
  card: SectionCard;
  disabled: boolean;
  completed: () => void;
  actions: BoardActions;
  previous: Action | undefined;
  snapshot: string;
}) {
  const active =
    previous?.kind === "approval" && previous.snapshot === snapshot ? previous : undefined;
  const valid =
    card.card_type === "job" && card.status === "waiting_approval" && !!card.conversation_id;
  async function check() {
    if (!valid || disabled || active || unresolved(previous)) return;
    const checking: Approval = {
      kind: "approval",
      snapshot,
      phase: "checking",
      operation: "",
      target: "",
    };
    if (!actions.change(card.card_key, previous, checking)) return;
    try {
      let detail: Awaited<ReturnType<typeof fetchJobDetail>>;
      try {
        detail = await fetchJobDetail(card.card_key, new AbortController().signal);
      } catch (error) {
        // fetchJobDetail also rejects invalid *responses* (including an incorrect job ID).
        // Keep those fail-closed, rather than treating the API's synthetic 500 as a transient GET.
        if (
          error instanceof ConversationApiError &&
          (("code" in error && error.code === "invalid_response") ||
            error.message === "Invalid response")
        )
          throw error;
        // No confirmation, UUID or write exists yet. Release only our own preflight
        // entry so the same card can perform another fresh read after recovery.
        actions.change(card.card_key, checking);
        return;
      }
      const { job, conversation } = detail;
      if (
        job.id !== card.card_key ||
        job.status !== "waiting_approval" ||
        !job.result_message_id ||
        job.result_message_id === job.message_id ||
        !conversation ||
        job.conversation_id !== card.conversation_id ||
        job.project_id !== card.project_id ||
        conversation.id !== job.conversation_id ||
        conversation.project_id !== job.project_id
      )
        throw Error();
      const doc = job.verified_approval_target;
      const target =
        "対象ジョブ：" +
        card.title +
        "（" +
        job.id +
        "）" +
        (doc ? "／文書 " + doc.document_id + " 改訂 " + doc.revision : "") +
        "。承認するとこのジョブが完了し、同じ担当の後続ジョブを受け付けます。";
      actions.change(card.card_key, checking, {
        ...checking,
        phase: "ready",
        operation: crypto.randomUUID(),
        target,
      });
    } catch {
      actions.change(card.card_key, checking, { ...checking, phase: "refused" });
    }
  }
  async function confirm() {
    if (disabled || !valid || !active || !(active.phase === "ready" || active.phase === "unknown"))
      return;
    const sending: Approval = { ...active, phase: "sending" };
    if (!actions.change(card.card_key, active, sending)) return;
    try {
      const response = await approveJobApi(card.card_key, {
        operationId: active.operation,
        approvalSource: "job_detail",
      });
      const r = response as Record<string, unknown> | null;
      if (
        r?.status !== "completed" ||
        r.job_id !== card.card_key ||
        typeof r.approval_message_id !== "string" ||
        !r.approval_message_id ||
        typeof r.successor_job_id !== "string" ||
        !r.successor_job_id
      )
        throw Error();
      if (actions.change(card.card_key, sending, { ...active, phase: "done" })) completed();
    } catch (e) {
      // A later rejection does not settle an earlier response that was lost.
      actions.change(card.card_key, sending, {
        ...active,
        phase:
          active.phase !== "unknown" &&
          typeof e === "object" &&
          e !== null &&
          "status" in e &&
          Number(e.status) >= 400 &&
          Number(e.status) < 500
            ? "refused"
            : "unknown",
      });
    }
  }
  if (active?.phase === "refused")
    return <span role="status">最新の依頼を元の会話で確認してください。</span>;
  if (!active || active.phase === "checking")
    return (
      <button
        type="button"
        className="primary"
        disabled={disabled || !valid || active?.phase === "checking"}
        onClick={() => void check()}
      >
        <Check size={12} /> 承認
      </button>
    );
  if (active.phase === "done") return null;
  return (
    <div role="dialog" aria-label="承認の確認" className="u32-confirm">
      <p>{active.target}</p>
      {active.phase === "unknown" && <p>結果未確認。同じ操作として再確認できます。</p>}
      {active.phase === "ready" && (
        <button type="button" onClick={() => actions.change(card.card_key, active)}>
          戻る
        </button>
      )}
      <button
        type="button"
        className="primary"
        disabled={disabled || active.phase === "sending"}
        onClick={() => void confirm()}
      >
        {active.phase === "unknown" ? "同じ承認の結果を確認" : "承認を確定"}
      </button>
    </div>
  );
}

function Row({
  c,
  all,
  stale,
  displayed,
  store,
  onSuccess,
  received,
  actions,
  refresh,
  recovery,
  recoveryEvents,
}: {
  c: SectionCard;
  all: boolean;
  stale: boolean;
  displayed: boolean;
  store: BoardStore;
  onSuccess: () => void;
  received: number;
  actions: BoardActions;
  refresh: () => void;
  recovery: RecoveryNotice | null;
  recoveryEvents: RecoveryEvents;
}) {
  const open = useOpenJobDetail(),
    go = useGoToConversation(),
    [detail, setDetail] = useState(false);
  const previous = useSyncExternalStore(actions.subscribe, () =>
    c.card_type === "job" ? actions.get(c.card_key) : undefined,
  );
  const snapshot = snapshotOf(c);
  const retry = previous?.kind === "retry" && previous.snapshot === snapshot ? previous : undefined;
  const retryState = retry?.phase;
  const held =
    unresolved(previous) && (previous?.snapshot !== snapshot || previous?.phase === "held");
  // A preflight read is cancellable; a write that already left must settle in
  // the board ledger even if its originating row is no longer on screen.
  const reader = useRef<{ owner: AbortController; snapshot: string } | null>(null);
  useEffect(() => {
    const owner = new AbortController();
    reader.current = { owner, snapshot };
    return () => owner.abort();
  }, [snapshot]);
  async function retryConfirmed() {
    const view = reader.current;
    const signal = view?.snapshot === snapshot ? view.owner.signal : undefined;
    if (
      !signal ||
      signal.aborted ||
      stale ||
      !retry ||
      !(retry.phase === "ready" || retry.phase === "unknown") ||
      c.card_type !== "job" ||
      !c.message_id ||
      !c.member_id ||
      !c.conversation_id ||
      !["failed", "unresumable"].includes(c.status)
    )
      return;
    const checking: Retry = {
      ...retry,
      phase: retry.phase === "unknown" ? "rechecking" : "checking",
    };
    if (!actions.change(c.card_key, retry, checking)) return;
    let owner = checking;
    try {
      const { job, conversation } = await fetchJobDetail(c.card_key, signal);
      if (signal.aborted) {
        actions.change(c.card_key, owner, retry);
        return;
      }
      if (
        job.id !== c.card_key ||
        job.status !== c.status ||
        job.updated_at !== c.updated_at ||
        job.target_member_id !== c.member_id ||
        job.message_id !== c.message_id ||
        conversation?.id !== c.conversation_id ||
        conversation.project_id !== c.project_id
      ) {
        actions.change(c.card_key, owner, {
          ...retry,
          phase: retry.phase === "unknown" ? "held" : "stale",
        });
        return;
      }
      let messageId = retry.operation;
      if (!messageId) {
        const hash = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(JSON.stringify(["u32-retry-v1", job.id, job.updated_at])),
        );
        messageId = generateUuidV7({
          timestampMs: Date.parse(job.updated_at),
          randomBytes: new Uint8Array(hash).slice(0, 10),
        });
      }
      if (signal.aborted) {
        actions.change(c.card_key, owner, retry);
        return;
      }
      const sending: Retry = { ...retry, phase: "sending", operation: messageId };
      if (!actions.change(c.card_key, owner, sending)) return;
      owner = sending;
      await retryBoardTurn(c.conversation_id, c.member_id, c.message_id, c.card_key, messageId);
      if (actions.change(c.card_key, owner, { ...owner, phase: "accepted" })) void store.refresh();
    } catch {
      // If preflight failed, nothing was sent on this attempt. Never discard a
      // previous ambiguous send just because a subsequent read failed.
      actions.change(
        c.card_key,
        owner,
        owner.phase === "sending" ? { ...owner, phase: "unknown" } : retry,
      );
    }
  }
  const live = c.card_type === "job" && (c.status === "running" || c.status === "handoff"),
    seatLive = c.seat?.active ?? live,
    seatElapsed = c.seat?.started_at
      ? Math.max(0, Math.floor((received - Date.parse(c.seat.started_at)) / 1000))
      : live
        ? c.elapsed_sec
        : null,
    w = waiting(c);
  const condition =
    c.case_info?.condition_text ??
    (c.section === "awaiting_action"
      ? "本人が承認または回答する"
      : c.section === "review"
        ? "結果を確認する"
        : c.section === "stopped" || c.section === "failed"
          ? "再試行の可否を確認する"
          : live
            ? (c.current_stage ?? "実行結果を待つ")
            : c.section === "completed"
              ? "終了"
              : c.status === "queued"
                ? "担当の受付を待つ"
                : "担当の進捗を待つ");
  const Icon = ({ deadline: Clock, event: Zap, wait: Hourglass } as const)[
    c.case_info?.condition_kind ?? (live ? "event" : "wait")
  ];
  const visit = () => {
    if (c.conversation_id)
      go({
        projectId: c.project_id,
        conversationId: c.conversation_id,
        messageId: c.message_id,
        ...(c.card_type === "job" ? { jobId: c.card_key, statusLabel: c.status_label } : {}),
      });
  };
  const legacy = (
    <article
      className="u32-card"
      data-card={c.card_key}
      data-section={c.section}
      data-live={seatLive && c.section !== "completed"}
    >
      <div className="u32-meta">
        <b className="u32-badge">
          {c.section === "awaiting_action"
            ? "判断待ち"
            : c.section === "completed"
              ? c.status_label
              : c.section === "working" && (c.card_type === "case" || live)
                ? "実行中"
                : labels[c.section]}
        </b>
        {all && (
          <span className="u32-project">
            <i style={{ background: projectColor(c.project_id) }} />
            {c.project_name ?? "所属なし"}
          </span>
        )}
        {c.section !== "completed" && (
          <span className="u32-wait" data-self={w === "self"}>
            {waitLabel[w]}
          </span>
        )}
        {c.section === "working" && c.member_name && (
          <span className="w13-owner">{c.member_name}</span>
        )}
      </div>
      <h4>{c.title}</h4>
      <p className="u32-condition" title={condition}>
        <Icon size={12} strokeWidth={1.75} />
        <span>{condition}</span>
      </p>
      <div className="u32-foot">
        <small>
          {c.section !== "working" || !c.member_name ? (c.member_name ?? "担当未設定") + " · " : ""}
          {seatLive
            ? "作業中"
            : c.section === "stopped"
              ? "停止"
              : c.section === "completed"
                ? "終了"
                : "待機中"}{" "}
          {seatLive && seatElapsed !== null && (
            <CompactClock base={seatElapsed} received={received} ticking={!stale} />
          )}
        </small>
        <div className="u32-actions">
          {live && (stale || held) ? (
            <button type="button" disabled>
              停止
            </button>
          ) : live && c.member_id ? (
            <CancelControl
              item={{ ...c, member_id: c.member_id }}
              project={c.project_id}
              operations={store.operations}
              confirmStop
              label="停止"
              className="stop"
            />
          ) : (
            <button
              type="button"
              onClick={(e) =>
                c.card_type === "job"
                  ? open(c.card_key, c.title, e.currentTarget)
                  : setDetail(!detail)
              }
            >
              {c.section === "working" ? "詳細 ›" : "詳細"}
            </button>
          )}
          {held && (
            <span role="status">
              前の操作は結果未確認です。対象が変わったため保留しています。元の会話で確認してください。
            </span>
          )}
          {c.section === "awaiting_action" && (
            <>
              <button type="button" disabled={!c.conversation_id} onClick={visit}>
                会話
              </button>
              {!held && c.card_type !== "case" && (
                <QuickApproval
                  actions={actions}
                  previous={previous}
                  snapshot={snapshot}
                  card={c}
                  disabled={stale}
                  completed={onSuccess}
                />
              )}
            </>
          )}
          {!held && (c.section === "failed" || c.section === "stopped") && (
            <button
              type="button"
              className="primary"
              disabled={
                stale ||
                c.card_type !== "job" ||
                !c.conversation_id ||
                !c.message_id ||
                !c.member_id ||
                (!!retry && retry.phase !== "ready")
              }
              title={
                c.card_type === "case" ? "案件の発生源を再実行対象とはみなしません" : undefined
              }
              onClick={() =>
                actions.change(
                  c.card_key,
                  previous,
                  retry ? undefined : { kind: "retry", phase: "ready", snapshot, operation: "" },
                )
              }
            >
              再実行
            </button>
          )}
        </div>
      </div>
      {retry && !held && (
        <div className="u32-confirm">
          <p>
            {retryState === "accepted"
              ? "元の会話で同じ担当へ再実行を依頼しました。"
              : retryState === "stale"
                ? "元のジョブが変わりました。最新の状態を確認してください。"
                : retryState === "unknown"
                  ? "受付結果が未確認です。同じ操作として再確認できます。"
                  : "「" +
                    c.title +
                    "」の元の依頼を引用し、同じ担当へ新しいターンで再依頼します。外部の処理が済んでいないことを確認してください。"}
          </p>
          {!["accepted", "stale"].includes(retry.phase) && (
            <button
              type="button"
              disabled={stale || !(retryState === "ready" || retryState === "unknown")}
              onClick={() => void retryConfirmed()}
            >
              {retryState === "unknown" ? "同じ依頼の結果を確認" : "再実行を依頼する"}
            </button>
          )}
          <button type="button" onClick={visit}>
            元の会話を開く
          </button>
        </div>
      )}
      {detail && (
        <div className="u32-confirm">
          <p>
            {c.title} · {c.status_label}
          </p>
          <p>{condition}</p>
          {c.case_info && (
            <small>
              案件 {c.card_key} · 版 {c.case_info.revision}
            </small>
          )}
          {c.conversation_id && (
            <button type="button" onClick={visit}>
              元の会話を開く
            </button>
          )}
          {c.case_info?.job_id && (
            <button
              type="button"
              onClick={(e) => open(c.case_info!.job_id!, "参照元ジョブ", e.currentTarget)}
            >
              参照元ジョブ
            </button>
          )}
          {c.card_type === "task" && <a href="/tasks">タスク一覧</a>}
        </div>
      )}
    </article>
  );
  if (c.card_type !== "case" || !c.case_info || !isCaseRevision(c.case_info.revision))
    return legacy;
  return (
    <CaseEvidenceCard
      key={JSON.stringify([
        all,
        store.project,
        c.card_key,
        c.case_info.revision,
        c.section,
        c.status,
        c.case_info.waiting_on,
      ])}
      card={c}
      scope={all ? "@all" : store.project}
      stale={stale}
      displayed={displayed}
      refresh={refresh}
      recovery={recovery}
      recoveryEvents={recoveryEvents}
      source={
        <div className="u32-actions">
          {c.conversation_id && (
            <button type="button" onClick={visit}>
              元の会話を開く
            </button>
          )}
          {c.case_info.job_id && (
            <button
              type="button"
              onClick={(e) => open(c.case_info!.job_id!, "参照元ジョブ", e.currentTarget)}
            >
              参照元ジョブ
            </button>
          )}
        </div>
      }
    >
      {legacy}
    </CaseEvidenceCard>
  );
}

export function CaseBoard({
  project,
  store,
  visible,
  stale,
  memberHead,
  pendingRows,
}: {
  project: Board;
  store: BoardStore;
  visible: boolean;
  stale: boolean;
  memberHead: (col: Column) => ReactNode;
  pendingRows: (member: string | null, self: boolean, all: boolean) => ReactNode;
}) {
  const [all, scope] = useState(true),
    [global, loaded] = useState<Board | null>(null),
    [failed, fail] = useState(false),
    [tick, bump] = useState(0);
  const [filter, select] = useState<string | null>(null),
    [self, owner] = useState(false),
    [fold, setFold] = useState<boolean | null>(null),
    [limit, more] = useState(20),
    [history, setHistory] = useState(false),
    [toast, say] = useState("");
  const actions = store.caseActions;
  const [hiding, hide] = useState<string | null>(null);
  const currentOperation = useRef<symbol | null>(null);
  const [recovery, setRecovery] = useState<RecoveryNotice | null>(null);
  const [proof, setProof] = useState<{ notice: RecoveryNotice; row: SectionCard } | null>(null);
  const clearRecovery = useCallback(() => {
    currentOperation.current = null;
    setRecovery(null);
    setProof(null);
  }, []);
  const beginRecovery = useCallback((operation: symbol) => {
    currentOperation.current = operation;
    setRecovery(null);
    setProof(null);
    say("");
  }, []);
  const waitRecovery = useCallback((notice: RecoveryNotice) => {
    if (currentOperation.current !== notice.operation) return;
    setRecovery(notice);
    setProof(null);
  }, []);
  const reportRecovery = useCallback((notice: RecoveryNotice, row: SectionCard) => {
    if (currentOperation.current !== notice.operation) return;
    const report = { notice, row };
    setProof(report);
    return () => setProof((current) => (current === report ? null : current));
  }, []);
  const finishRecovery = useCallback(
    (operation: symbol, message: string) => {
      if (currentOperation.current !== operation) return;
      clearRecovery();
      say(message);
    },
    [clearRecovery],
  );
  const recoveryEvents = {
    begin: beginRecovery,
    pending: waitRecovery,
    displayed: reportRecovery,
    finish: finishRecovery,
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: both the project head and an explicit refresh invalidate this board read.
  useEffect(() => {
    if (!all || !visible) return;
    const ctrl = new AbortController();
    void fetchBoard("@all", ctrl.signal).then(
      (b) => {
        if (!ctrl.signal.aborted) {
          loaded(b);
          fail(false);
        }
      },
      () => {
        if (!ctrl.signal.aborted) fail(true);
      },
    );
    return () => ctrl.abort();
  }, [all, visible, project.generated_at, tick]);
  function reset() {
    // Scope/filter changes invalidate outstanding UI notifications, even if
    // the previous Row's asynchronous work settles after this event.
    clearRecovery();
    say("");
    select(null);
    owner(false);
    setFold(null);
    more(20);
    setHistory(false);
    hide(null);
  }
  const data = all ? global : project,
    locked = stale || (all && failed);
  const found = new Map((data?.columns ?? []).map((col) => [col.member_id, col.name]));
  const rows = data?.sections ?? [],
    flat = rows.flatMap((b) => b.cards);
  for (const c of flat)
    if (c.member_id && !found.has(c.member_id))
      found.set(c.member_id, c.member_name ?? c.member_id);
  const mine = (c: SectionCard) => c.section !== "completed" && waiting(c) === "self";
  const mineCount = flat.filter(mine).length;
  const show = (c: SectionCard) => (!filter || c.member_id === filter) && (!self || mine(c));
  const active = flat.some((c) => show(c) && c.section !== "completed"),
    expanded = fold ?? !active;
  const completionHistory = (list: SectionCard[]) =>
    history && data
      ? list.filter((c) => Date.parse(c.updated_at) < Date.parse(data.generated_at) - 7 * 86400000)
      : list;
  const visibleCases = flat.filter((c) => show(c) && c.section !== "completed");
  if (expanded) {
    const completed = flat.filter((c) => show(c) && c.section === "completed");
    visibleCases.push(...completionHistory(completed).slice(0, limit));
  }
  // Check the actual current render as well as the child's post-commit proof:
  // a hidden/removed row or a failed board refresh is not an updated display.
  const recovered =
    recovery &&
    proof &&
    proof.notice === recovery &&
    visible &&
    !locked &&
    visibleCases.some((c) => sameRow(c, proof.row));
  const selected = data?.columns.find((c) => c.member_id === filter);
  const refresh = useCallback(() => {
    bump((n) => n + 1);
    void store.refresh();
  }, [store]);
  return (
    <section data-testid="s14-board" className="u32">
      <nav className="u32-scope" aria-label="表示範囲">
        {[true, false].map((v) => (
          <button
            type="button"
            key={String(v)}
            aria-pressed={v === all}
            onClick={() => {
              if (all !== v) {
                scope(v);
                reset();
              }
            }}
          >
            {v ? "全案件" : "このPJ"}
          </button>
        ))}
      </nav>
      {data && <span className="u32-count">要対応 {data.action_required_total}件</span>}
      {locked && (
        <p role="alert">
          最新の情報を取得できませんでした。
          <button type="button" onClick={refresh}>
            再取得
          </button>
        </p>
      )}
      {!data ? (
        <p role="status">{failed ? "全案件を取得できませんでした" : "ボードを取得中"}</p>
      ) : !data.sections ? (
        <p>この表示にはボードの更新が必要です。</p>
      ) : (
        <>
          <div className="bt4-filters">
            <nav aria-label="表示するメンバー">
              <button type="button" aria-pressed={!filter && !self} onClick={reset}>
                全員
              </button>
              <button
                type="button"
                aria-pressed={self}
                onClick={() => {
                  reset();
                  owner(true);
                }}
              >
                本人待ち{mineCount ? " (" + mineCount + ")" : ""}
              </button>
              {[...found].map(([id, name]) => (
                <button
                  type="button"
                  key={id}
                  aria-pressed={filter === id}
                  onClick={() => {
                    reset();
                    select(id);
                  }}
                >
                  {name}
                </button>
              ))}
            </nav>
          </div>
          {selected && memberHead(selected)}
          {rows.map(({ section, cards }) => {
            const list = cards.filter(show),
              done = section === "completed";
            const local = section === "working" ? pendingRows(filter, self, all) : null;
            const completedSet = done ? completionHistory(list) : list;
            const render = (c: SectionCard) => (
              <div
                className="u32-slot"
                data-hidden={
                  hiding === snapshotOf(c) &&
                  c.card_type === "job" &&
                  c.section === "awaiting_action"
                }
                key={c.card_type + ":" + c.card_key}
              >
                <Row
                  c={c}
                  all={all}
                  actions={actions}
                  store={store}
                  stale={locked || !visible}
                  displayed={visible && (!done || expanded)}
                  refresh={refresh}
                  recovery={recovery?.caseId === c.card_key ? recovery : null}
                  recoveryEvents={recoveryEvents}
                  received={Date.parse(data.generated_at)}
                  onSuccess={() => {
                    // Legacy job completion has its own authority and notice;
                    // it cannot cancel a case decision's recovery ownership.
                    say("承認しました（会話に記録）");
                    hide(snapshotOf(c));
                    refresh();
                  }}
                />
              </div>
            );
            if (!done && !list.length && !(Array.isArray(local) && local.length)) return null;
            return (
              <section key={section} aria-label={labels[section]}>
                {done ? (
                  <>
                    <button
                      type="button"
                      className="u32-fold-button"
                      aria-expanded={expanded}
                      onClick={() => setFold(!expanded)}
                    >
                      <span className="bt4-chevron" data-open={expanded}>
                        ›
                      </span>{" "}
                      完了・中止 {list.length}件
                    </button>
                    <div
                      className="bt4-fold"
                      data-open={expanded}
                      aria-hidden={!expanded}
                      inert={!expanded}
                    >
                      <div className="u32-fold-body">
                        {completedSet.slice(0, limit).map(render)}
                        {history && !completedSet.length && <p>7日より前の履歴はありません。</p>}
                        {completedSet.length > limit && (
                          <button type="button" onClick={() => more(limit + 20)}>
                            もっと見る
                          </button>
                        )}
                        {list.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setHistory(!history);
                              more(20);
                            }}
                          >
                            {history ? "直近の履歴に戻る" : "過去の履歴を見る ›"}
                          </button>
                        )}
                      </div>
                    </div>
                  </>
                ) : (
                  <>
                    <h3>
                      {labels[section]} {list.length}件
                    </h3>
                    {list.map(render)}
                    {local}
                  </>
                )}
              </section>
            );
          })}
        </>
      )}
      <div role="status" className="u32-toast">
        {toast && <div>{toast}</div>}
        {recovery && (
          <div>
            {recovered ? (
              "最新の状態に更新しました"
            ) : (
              <>
                <span>表示は未更新です。</span>
                <button className="w13-recovery-retry" type="button" onClick={refresh}>
                  ボードを再取得
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
