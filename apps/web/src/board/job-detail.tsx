import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { FullDateTime } from "../components/time";
import { Button } from "../components/ui/button";
import { fetchConversationDetail, fetchMembers } from "../conversation/api";
import { getJobStatusPresentation } from "../conversation/labels";
import { write } from "../documents/documents-api";
import { useOpenNote } from "../documents/use-open-note";
import { useOutboxEngine } from "../frame";
import { Refusal } from "../tasks/api";
import { useWindows } from "../windows";
import type { WindowContentProps } from "../windows/types";
import { fetchJobDetail } from "./api";
import {
  type ApprovalResolution,
  consumeOnlineRetry,
  reserveOnlineRetry,
  resolveUnconfirmedApproval,
} from "./approval-recovery";
import {
  type ApprovalResolutionKind,
  currentOrderSeq,
  loadApprovalResolution,
  loadApprovalResolutionMeta,
  loadConfirmedResolutionFor,
  loadDirectlyConfirmedResolution,
  loadPendingBoardRefreshes,
  loadUnconfirmedApproval,
  resolutionPublicationComplete,
  savePendingBoardRefresh,
  saveUnconfirmedApproval,
  saveUnconfirmedApprovalStamped,
  subscribeUnconfirmedApprovals,
  supersedingResolution,
  type UnconfirmedApproval,
  updateApprovalResolutionProject,
} from "./approval-unconfirmed";
import { useGoToConversation } from "./landing";
import { BatonView, CancelControl, FetchFailure, Records, Section, Status, Times } from "./parts";
import {
  beginRead,
  findTitle,
  isMoving,
  type Operations,
  operationsFor,
  POLL_MS,
  subscribeTitles,
  titleFor,
} from "./store";
import {
  type Detail,
  type Job,
  parseVerifiedApprovalTarget,
  type VerifiedApprovalTarget,
} from "./types";

/** Display only the approved public labels. Never interpolate an unknown reason. */
function publicSessionReason(value: string | null | undefined): string | null {
  switch (value) {
    case null:
    case undefined:
      return null;
    case "client_history_replay":
      return "クライアント側で履歴を再生する方式のため、継続セッションはありません";
    case "continuity_undetermined":
      return "継続できるかどうかを判定できませんでした";
    case "lease_expired":
      return "実行の貸出期限が切れました";
    case "cancelled":
      return "取り消されました";
    case "expired":
      return "セッションの有効期限が切れました";
    case "unresumable":
      return "継続できない状態になりました";
    case "closed":
      return "セッションは閉じられました";
    default:
      return "理由未確認";
  }
}

// The windows host owns overlay geometry, focus, backdrop, Esc and dirty-close.
export function DetailFrame({
  form,
  close,
  children,
}: {
  form: WindowContentProps["form"];
  close: () => void;
  children: ReactNode;
}) {
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  return (
    <div data-s13-form={form} className="flex h-full min-h-0 flex-col">
      {form === "sheet" && (
        <div
          aria-hidden="true"
          data-testid="s13-drag-handle"
          className="s13-grip flex h-8 shrink-0 touch-none select-none items-center justify-center"
          onPointerDown={(e) => {
            if (!e.isPrimary || e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
          }}
          onPointerCancel={() => {
            drag.current = null;
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
          onPointerUp={(e) => {
            const start = drag.current;
            drag.current = null;
            if (!start || start.id !== e.pointerId) return;
            const dy = e.clientY - start.y;
            if (dy >= 48 && dy > Math.abs(e.clientX - start.x)) close();
          }}
        >
          <span className="h-1 w-10 rounded-full bg-border-strong" />
        </div>
      )}
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}

type Route = { id: string; title: string };
export function JobDetail({ content, title }: { content: WindowContentProps; title: string }) {
  const manager = useWindows();
  const go = useGoToConversation();
  return (
    <section
      data-testid={`s13-job-${content.target.id}`}
      aria-label={`ジョブ詳細（${content.target.id}）`}
      className="h-full min-h-0 text-sm [overflow-wrap:anywhere]"
    >
      <DetailFrame form={content.form} close={content.requestClose}>
        <JobBody
          key={content.target.id}
          route={{ id: content.target.id, title }}
          visit={(target) => manager.requestClose(content.windowKey, () => go(target))}
        />
      </DetailFrame>
    </section>
  );
}

type Loaded = {
  detail: Detail | null;
  received: number;
  error: boolean;
  changed: boolean;
  // Causal order / wall time at the START of the detail read whose
  // response produced `detail` (round 8, item 4-A). This lives IN the
  // same state object as the detail itself, so the stamp and the
  // displayed detail are adopted in ONE setState: while round 7 kept
  // the stamp in a ref updated just before setState, a click landing
  // after the response arrived but before React rendered the new
  // detail could still read the NEW stamp against the OLD display and
  // send a new operation_id for a target the user had not seen. With
  // both in one state, any render (and any handler it creates) sees
  // the stamp of exactly the detail it displays.
  readStart: { order: number; at: number };
};

function useDetail(id: string, operations: Operations) {
  const { recordRead, recheck, observeResults } = operations;
  const [state, setState] = useState<Loaded>({
    detail: null,
    received: 0,
    error: false,
    changed: false,
    readStart: { order: 0, at: 0 },
  });
  const refreshRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    let owner: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let previous: Detail | null = null;
    const refresh = async () => {
      clearTimeout(timer);
      owner?.abort();
      const controller = new AbortController();
      owner = controller;
      const { signal } = controller;
      const version = beginRead();
      const startOrder = currentOrderSeq();
      const startAt = Date.now();
      try {
        const detail = await fetchJobDetail(id, signal);
        if (signal.aborted) return;
        if (detail.job.id !== id) throw new Error("different job");
        const { status } = detail.job;
        recordRead(detail.job, version, Date.now());
        void findTitle(detail.job, signal).catch(() => undefined);
        if (previous && previous.job.status !== status) recheck(detail.job.project_id, id, true);
        previous = detail;
        const received = Date.now();
        // Adopted atomically (round 8, item 4-A): the detail and the
        // start stamp of the read that produced it enter the state in
        // the same update. A read still in flight — or one that fails —
        // never moves the stamp, and no handler can observe the new
        // stamp alongside the old detail.
        setState((prev) => ({
          detail,
          received,
          error: false,
          changed: !!prev.detail && prev.detail.job.status !== status,
          readStart: { order: startOrder, at: startAt },
        }));
      } catch {
        if (!signal.aborted) setState((prev) => ({ ...prev, error: true }));
      } finally {
        if (!signal.aborted && !document.hidden && previous) {
          const status = previous.job.status;
          if (isMoving(status) || status === "waiting_approval" || status === "manual_review") {
            timer = setTimeout(refresh, POLL_MS);
          }
        }
      }
    };
    const restore = () => {
      clearTimeout(timer);
      if (!document.hidden) void refresh();
    };
    const unsubscribe = observeResults((_, target, boardOnly) => {
      if (!boardOnly && target === id) void refresh();
    });
    document.addEventListener("visibilitychange", restore);
    window.addEventListener("online", restore);
    refreshRef.current = refresh;
    void refresh();
    return () => {
      owner?.abort();
      clearTimeout(timer);
      unsubscribe();
      document.removeEventListener("visibilitychange", restore);
      window.removeEventListener("online", restore);
    };
  }, [id, recordRead, recheck, observeResults]);
  return { ...state, retry: () => refreshRef.current() };
}

export function representative(detail: Detail, title: string) {
  return titleFor(detail.job.project_id, detail.job.id) ?? (title || `ジョブ ${detail.job.id}`);
}

function JobBody({
  route,
  visit,
}: {
  route: Route;
  visit: ReturnType<typeof useGoToConversation>;
}) {
  const operations = operationsFor(useOutboxEngine());
  const { subscribeOperation, operationFor } = operations;
  const { detail, received, retry, error, changed, readStart } = useDetail(route.id, operations);
  const projectRef = useRef<string | null>(null);
  // Latest eligibility judgement, refreshed on every render (round 7,
  // item 11): the recovery's re-settle path re-reads this after its
  // asynchronous wait, so a fresh approval is only started when the
  // CURRENTLY displayed detail still qualifies for the tapped target.
  const eligibilityRef = useRef<{
    canApprove: boolean;
    target: VerifiedApprovalTarget | null;
  } | null>(null);
  const detailRefreshRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    detailRefreshRef.current = retry;
  });
  useEffect(() => {
    projectRef.current = detail?.job.project_id ?? null;
  }, [detail]);
  // U-28 §5 recovery lives here, not in the waiting-only action bar: an
  // unconfirmed record must stay resolvable even when the job has already
  // reached a terminal state, and its confirmed outcome must stay visible
  // after the waiting-only components unmount.
  const approval = useApprovalRecovery(
    route.id,
    operations,
    projectRef,
    detailRefreshRef,
    received,
    readStart,
    eligibilityRef,
  );
  const operation = useSyncExternalStore(
    subscribeOperation,
    () => operationFor(route.id),
    () => undefined,
  );
  const title = useSyncExternalStore(
    subscribeTitles,
    () => (detail ? representative(detail, route.title) : route.title),
    () => route.title,
  );
  const focus = useRef<HTMLDivElement | null>(null);
  const focusedAction = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const clear = (event: FocusEvent) => {
      if (event.target !== focusedAction.current) focusedAction.current = null;
    };
    document.addEventListener("focusin", clear);
    return () => document.removeEventListener("focusin", clear);
  }, []);
  const [sourceName, setSourceName] = useState<string>();
  const [parentName, setParentName] = useState("");
  const parentId = detail?.conversation?.parent_conversation_id;
  const projectId = detail?.job.project_id;
  useEffect(() => {
    setParentName("");
    if (!parentId) return;
    const owner = new AbortController();
    void fetchConversationDetail(parentId, owner.signal)
      .then((result) => {
        if (!owner.signal.aborted && result.id === parentId && result.project_id === projectId) {
          setParentName(result.title);
        }
      })
      .catch(() => undefined);
    return () => owner.abort();
  }, [parentId, projectId]);
  const source = detail?.job.baton?.source_member_id;
  useEffect(() => {
    setSourceName(undefined);
    if (!source) return;
    const owner = new AbortController();
    void fetchMembers(true, owner.signal)
      .then((rows) => {
        if (!owner.signal.aborted) setSourceName(rows.find((row) => row.id === source)?.name);
      })
      .catch(() => undefined);
    return () => owner.abort();
  }, [source]);
  useLayoutEffect(() => {
    const last = focusedAction.current;
    if (
      last !== null &&
      !last.isConnected &&
      document.activeElement === document.body &&
      (operation || detail)
    ) {
      focus.current?.focus({ preventScroll: true });
      focusedAction.current = null;
    }
  }, [detail, operation]);

  if (!detail) {
    // §4-3 (review item 5): an approval outcome already confirmed by the
    // recovery (e.g. an auto-recovery that succeeded before the first
    // detail read, which then failed) stays visible even though there is
    // no detail to render yet — the early return must not erase it. This
    // covers every terminal kind, not only success (review round 4): a
    // refusal, a target change and a state change are all confirmed
    // results the user must be able to see without a detail. For a state
    // change the text must NOT claim the latest detail was obtained —
    // by construction here it was not.
    const confirmed =
      approval.outcome === "approved" ? (
        <p role="status">承認しました</p>
      ) : approval.outcome === "refusal" ? (
        <p role="status">条件が変わったため承認できませんでした。元の会話で確認してください。</p>
      ) : approval.outcome === "target_gone" ? (
        <p role="status">承認対象が変わっていたため、承認は成立していません。</p>
      ) : approval.outcome === "state_changed" ? (
        <p role="status">状態が変わっていました。最新の状態は取得できていません。</p>
      ) : null;
    return error ? (
      <div role="alert">
        ジョブ詳細を取得できませんでした
        {confirmed}
        <Button size="sm" onClick={retry}>
          再取得
        </Button>
      </div>
    ) : (
      <>
        <p role="status">ジョブ詳細を取得中</p>
        {confirmed}
      </>
    );
  }
  const { job, conversation, execution_session: session } = detail;
  const sessionReason = publicSessionReason(session?.session_state_reason);
  const conv = job.conversation_id;
  // §4-3 (review item 5): a success confirmed by the approve API response
  // itself makes the job completed for display purposes, even when the
  // detail re-read afterwards fails and the last fetched detail still says
  // waiting_approval. The waiting-only status, summary card and guidance
  // must end with that confirmation, not coexist with "承認しました".
  const displayJob =
    approval.outcome === "approved"
      ? {
          ...job,
          status: "completed",
          status_label: getJobStatusPresentation("completed").label,
        }
      : job;
  const waiting = displayJob.status === "waiting_approval";
  const running = displayJob.status === "running" || displayJob.status === "handoff";
  const reason = [job.error?.code, job.error?.message].filter(Boolean).join(" / ");
  // Reason UI only; never infer permission or an actionable retry from display text.
  const showReason =
    !waiting &&
    (!!reason ||
      displayJob.status === "failed" ||
      displayJob.status === "manual_review" ||
      displayJob.status === "unresumable" ||
      (!isMoving(displayJob.status) && displayJob.status_label.includes("認証")));
  const history = [...detail.arrival_history].sort(
    (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.server_seq - b.server_seq,
  );
  const open = (messageId: string | null, origin = false, serverSeq?: number) => {
    if (conv)
      visit({
        projectId: job.project_id,
        conversationId: conv,
        messageId,
        jobId: job.id,
        ...(origin
          ? { statusLabel: job.status_label }
          : serverSeq === undefined
            ? { row: "result" as const }
            : { row: "notice" as const, serverSeq }),
      });
  };
  const origin = () => open(job.message_id, true);
  // Same conversation value the summary receives, so display and the approve
  // button share one eligibility judgement (§3).
  const eligibility = approvalEligibility(displayJob, error ? null : conversation);
  eligibilityRef.current = eligibility;
  return (
    <div
      className="flex h-full min-h-0 flex-col"
      onFocusCapture={(event) => {
        focusedAction.current = event.target.closest<HTMLElement>("button,a");
      }}
    >
      <div
        data-testid="s13-scroll"
        className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-[var(--job-detail-padding)]"
      >
        {error && <FetchFailure received={received} retry={retry} />}
        <div className="space-y-2">
          <div ref={focus} tabIndex={-1} className="space-y-2">
            <Status item={displayJob} operations={operations} compact />
            {changed && <p role="status">状態が更新されました</p>}
            {approval.outcome === "approved" && <p role="status">承認しました</p>}
            {approval.outcome === "state_changed" &&
              !waiting &&
              (error ? (
                // Round 5, item 5: the confirmed outcome (the approval did
                // not take effect because the state had changed) and the
                // claim "the latest state was obtained" are separate
                // facts. A failed re-read must not erase the former; it
                // only changes which of the two texts may be shown.
                <p role="status">
                  状態が変わっていたため、承認は成立していません。最新の状態は取得できていません。
                </p>
              ) : (
                <p role="status">状態が変わっていました。最新の状態を表示しています。</p>
              ))}
            {approval.outcome === "refusal" &&
              !waiting &&
              // Round 6, item 5: the same maintenance for refusals — a
              // confirmed refusal stays visible on an already-fetched
              // non-waiting detail, with the "latest state obtained"
              // claim kept separate from the confirmed outcome, exactly
              // as for state_changed above.
              (error ? (
                <p role="status">
                  条件が変わったため承認できませんでした。最新の状態は取得できていません。
                </p>
              ) : (
                <p role="status">
                  条件が変わったため承認できませんでした。元の会話で確認してください。
                </p>
              ))}
            {approval.outcome === "target_gone" &&
              !waiting &&
              (error ? (
                <p role="status">
                  承認対象が変わっていたため、承認は成立していません。最新の状態は取得できていません。
                </p>
              ) : (
                <p role="status">承認対象が変わっていたため、承認は成立していません。</p>
              ))}
          </div>
          <h3 className="text-lg font-semibold">{title}</h3>
          <p className="text-xs text-muted-foreground">ジョブ ID：{job.id}</p>
          {job.target_member_name && <p>担当：{job.target_member_name}</p>}
          <BatonView baton={job.baton} name={sourceName} />
        </div>
        {waiting && (
          <ApprovalSummary
            job={displayJob}
            boardTitle={titleFor(job.project_id, job.id)}
            conversation={error ? null : conversation}
            noteWriteAllowed={!error}
            openResult={(id) => open(id)}
          />
        )}
        {running && (
          <section
            aria-label="現在の工程"
            className="space-y-1 rounded-2xl border border-[#A8DAB5] bg-[#F7FCF8] p-3"
          >
            <h4 className="font-semibold">現在の工程</h4>
            <p>工程名・ステップ数は未確認です。</p>
            <p className="text-xs">現在の状態：{job.status_label}</p>
          </section>
        )}
        {showReason && (
          <section
            aria-label="状態の理由"
            className="space-y-2 rounded-2xl border border-border p-3"
          >
            <h4 className="font-semibold">状態の理由</h4>
            <p>{reason || "公開された理由はありません。"}</p>
            {job.status === "manual_review" && (
              <p>会話で外部の結果を確認し、破棄または再実行を判断してください。</p>
            )}
            {job.status === "unresumable" && (
              <p>
                会話で同一実行セッションへの追加指示、または新規セッションでの再実行を確認してください。
              </p>
            )}
            <Button size="sm" variant="outline" disabled={!conv} onClick={origin}>
              {job.status === "manual_review"
                ? "会話で外部の結果を確認"
                : "会話で再試行の可否を確認"}
            </Button>
          </section>
        )}
        <section aria-label="実行情報" className="space-y-2 rounded-2xl border border-border p-3">
          <h4 className="font-semibold">実行情報</h4>
          <p>接続先：{job.provider_id || "未確認"}</p>
          {parentName && <p>親会話：{parentName}</p>}
          {conversation?.id === conv && conversation?.title && <p>会話名：{conversation.title}</p>}
          <p>
            会話セッションID：
            {conv && conversation?.id === conv && conversation.project_id === projectId ? (
              <button
                type="button"
                className="underline"
                onClick={() => open(job.message_id, true)}
              >
                {conv} ›
              </button>
            ) : (
              "未確認"
            )}
          </p>
          <SessionId key={session?.id ?? ""} id={session?.id ?? null} />
          <p>実使用モデル：{session?.actual_model || "未確認"}</p>
          <p>推論レベル：{session?.actual_effort || "未確認"}</p>
          {session?.session_state_label && <p>セッション状態：{session.session_state_label}</p>}
          {sessionReason !== null && <p>セッション状態の理由：{sessionReason}</p>}
          {(job.accepted_settings?.effective_model || job.accepted_settings?.effective_effort) && (
            <p>
              受付時設定：
              {[job.accepted_settings.effective_model, job.accepted_settings.effective_effort]
                .filter(Boolean)
                .join(" / ")}
            </p>
          )}
          {session?.observed_model && <p>観測モデル：{session.observed_model}</p>}
          <Consumption detail={detail} />
          {conv && job.result_message_id && (
            <Button size="sm" variant="outline" onClick={() => open(job.result_message_id)}>
              結果を開く
            </Button>
          )}
          {conv &&
            job.status === "cancelled" &&
            job.result_message_id &&
            job.status_label === "中断済み（途中出力）" && (
              <p>回収された途中出力は会話から確認できます。</p>
            )}
        </section>
        <Times
          timing={job.timing}
          measured={session?.app_measured_total_sec}
          running={job.status === "running" || job.status === "handoff"}
          detail
          received={received}
          held={error}
        />
        <Records tasks={detail.related_tasks} notes={detail.related_notes} />
        <Section title="状態到達記録">
          {!history.length ? (
            <p>到達記録はありません。</p>
          ) : (
            <ol className="space-y-3">
              {history.map((entry) => (
                <li key={entry.id} className="flex flex-wrap items-center gap-2">
                  <FullDateTime value={entry.created_at} />
                  <span>
                    {entry.status ? getJobStatusPresentation(entry.status).label : "状態通知"}
                  </span>
                  {entry.error_code && <span>{entry.error_code}</span>}
                  {conv && (
                    <Button
                      size="sm"
                      variant="ghost"
                      data-record-id={entry.id}
                      data-record-seq={entry.server_seq}
                      onClick={() => open(entry.id, false, entry.server_seq)}
                    >
                      会話の通知を開く
                    </Button>
                  )}
                </li>
              ))}
            </ol>
          )}
        </Section>
      </div>
      <footer
        data-testid="s13-actions"
        className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-surface p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
      >
        {waiting ? (
          <ApprovalActions
            key={
              eligibility.target
                ? `${job.id}:${eligibility.target.document_id}:${eligibility.target.revision}`
                : `${job.id}:none`
            }
            jobId={job.id}
            canApprove={eligibility.canApprove}
            target={eligibility.target}
            canVisit={!!conv}
            visit={origin}
            recovery={approval}
          />
        ) : (
          <>
            {approval.record && (
              <>
                <p className="w-full text-xs text-muted-foreground">
                  承認結果が未確認です。結果が確定するまで、新しい承認や差し戻しはできません。
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  className="rounded-full bg-white text-slate-900"
                  disabled={approval.sending}
                  onClick={approval.recheckRecord}
                >
                  承認結果を再確認
                </Button>
                {approval.message && (
                  <span role="status" aria-live="polite" className="w-full text-xs">
                    {approval.message}
                  </span>
                )}
                {approval.notice && (
                  <span role="status" aria-live="polite" className="w-full text-xs">
                    {approval.notice}
                  </span>
                )}
              </>
            )}
            {isMoving(job.status) && (
              <CancelControl
                confirmStop
                label="手動停止"
                className="rounded-full border-red-200 bg-white text-slate-900"
                operations={operations}
                key={job.status}
                project={job.project_id}
                item={job}
              />
            )}
            <Button
              size="sm"
              className="rounded-full bg-blue-700 text-white"
              disabled={!conv}
              onClick={origin}
            >
              元の会話を開く
            </Button>
          </>
        )}
      </footer>
    </div>
  );
}

// Clipboard is attempted only from an explicit click; a missing API is a failure.
function SessionId({ id }: { id: string | null }) {
  const [message, setMessage] = useState("");
  const last = useRef(0);
  if (!id?.trim()) return <p>AI実行セッションID：未確認</p>;
  const copy = async () => {
    const attempt = ++last.current;
    setMessage("");
    try {
      await navigator.clipboard.writeText(id);
      if (attempt === last.current) setMessage("コピーしました");
    } catch {
      if (attempt === last.current) setMessage("コピーできませんでした");
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p>AI実行セッションID：{id}</p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-label="AI実行セッションIDをコピー"
        onClick={copy}
      >
        コピー
      </Button>
      <span role="status" aria-live="polite">
        {message}
      </span>
    </div>
  );
}

type PublicTarget = VerifiedApprovalTarget;
function record(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
export function publicTarget(v: unknown): PublicTarget | null {
  return parseVerifiedApprovalTarget(v);
}

// Read a single response from the existing comparison GET. Do not navigate to
// an unpinned URL after checking: that second request might return a later edit.
type Snapshot = { base: string; proposal: string };
function body(row: Record<string, unknown>): string | null {
  return typeof row.content_md === "string" ? row.content_md : null;
}
export function checkedComparison(
  raw: unknown,
  target: PublicTarget,
  project: string,
): Snapshot | null {
  if (!record(raw) || !record(raw.proposal) || !record(raw.base)) return null;
  const p = raw.proposal,
    b = raw.base;
  if (
    p.id !== target.document_id ||
    p.revision !== target.revision ||
    p.doc_status !== "proposal" ||
    typeof p.base_document_id !== "string" ||
    !p.base_document_id ||
    p.base_document_id !== b.id ||
    b.doc_status !== "canonical" ||
    p.project_id !== project ||
    b.project_id !== project ||
    typeof b.revision !== "number" ||
    !Number.isSafeInteger(b.revision) ||
    b.revision < 1 ||
    p.base_document_revision !== b.revision
  )
    return null;
  const before = body(b),
    after = body(p);
  return before === null || after === null ? null : { base: before, proposal: after };
}
function RevisionRead({ target, project }: { target: PublicTarget; project: string }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [status, setStatus] = useState("");
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function read() {
    pending.current?.abort();
    const owner = new AbortController();
    pending.current = owner;
    setSnapshot(null);
    setStatus("読み込み中");
    try {
      const r = await fetch(
        "/api/v1/documents/" + encodeURIComponent(target.document_id) + "/revision-comparison",
        {
          method: "GET",
          credentials: "same-origin",
          redirect: "error",
          cache: "no-store",
          signal: owner.signal,
        },
      );
      if (!r.ok) throw new Error("unavailable");
      const pair = checkedComparison(await r.json(), target, project);
      if (owner.signal.aborted) return;
      if (!pair) throw new Error("not the saved revision");
      setSnapshot(pair);
      setStatus("");
    } catch {
      if (!owner.signal.aborted) setStatus("指定された版の差分を確認できません。");
    }
  }
  return (
    <div>
      <p>
        承認する操作：文書改訂（対象：{target.document_id}、改訂番号：{target.revision}）
      </p>
      <Button type="button" size="sm" variant="outline" onClick={() => void read()}>
        この改訂の差分を見る
      </Button>
      <span role="status">{status}</span>
      {snapshot && (
        <section aria-label="指定版の比較">
          <h5>変更前</h5>
          <pre className="whitespace-pre-wrap">{snapshot.base}</pre>
          <h5>変更案</h5>
          <pre className="whitespace-pre-wrap">{snapshot.proposal}</pre>
        </section>
      )}
    </div>
  );
}

// baton.ts commits waiting_approval together with result_message_id and records
// approval_request. approve_job on success completes this job and queues its
// successor for the same target member. This proves the job-level transition,
// not the domain action, document, or revision inside the opaque request.
type ApprovalSummaryJob = Pick<Job, "id" | "status_label" | "error"> &
  Partial<
    Pick<
      Job,
      | "status"
      | "project_id"
      | "conversation_id"
      | "message_id"
      | "result_message_id"
      | "target_member_name"
      | "verified_approval_target"
    >
  >;

export type ApprovalEligibility = {
  /** The persisted request reference matches this job's conversation/project. */
  matched: boolean;
  /** The verified target that can be displayed in S13, or null when unverified. */
  target: VerifiedApprovalTarget | null;
  /** U-28 §3: instant approval is enabled only for a verified, displayable target. */
  canApprove: boolean;
};

// U-28 §3 (任意指摘2): the summary display and the approve button share this
// single judgement, so the card never says "verified" while the button uses a
// different condition (or vice versa).
export function approvalEligibility(
  job: ApprovalSummaryJob,
  conversation: Detail["conversation"],
): ApprovalEligibility {
  // A known result row is the persisted request reference, not a user approval
  // message. Only expose a read-only visit for the matching conversation/project.
  const requestId = job.result_message_id;
  const matched =
    job.status === "waiting_approval" &&
    typeof requestId === "string" &&
    requestId.trim() !== "" &&
    requestId !== job.message_id &&
    !!job.conversation_id &&
    conversation !== null &&
    conversation.id === job.conversation_id &&
    conversation.project_id === job.project_id;
  const target = matched && job.project_id ? publicTarget(job.verified_approval_target) : null;
  return { matched, target, canApprove: matched && target !== null };
}

export function ApprovalSummary({
  job,
  boardTitle,
  conversation = null,
  openResult,
  noteWriteAllowed = true,
}: {
  job: ApprovalSummaryJob;
  boardTitle?: string | null;
  conversation?: Detail["conversation"];
  openResult?: (id: string) => void;
  noteWriteAllowed?: boolean;
}) {
  const reason = [job.error?.code, job.error?.message].filter(Boolean).join(" / ");
  const requestId = job.result_message_id;
  const { matched, target } = approvalEligibility(job, conversation);
  return (
    <section
      aria-label="確認してほしい内容"
      className="space-y-1 rounded-2xl border border-border p-3"
    >
      <h4 className="font-semibold">確認してほしい内容</h4>
      <p>対象ジョブ：{job.id}</p>
      {boardTitle?.trim() && <p>ボード上のジョブ名：{boardTitle}</p>}
      <p>状態：{job.status_label}</p>
      {matched && typeof requestId === "string" && (
        <>
          <p>確認内容：この依頼に対する後続作業の承認</p>
          <p>
            承認成立時、このジョブは完了し、同じ担当
            {job.target_member_name?.trim() ? `（${job.target_member_name}）` : ""}
            の後続ジョブが受付されます。
          </p>
          {openResult && (
            <Button type="button" size="sm" variant="outline" onClick={() => openResult(requestId)}>
              会話の承認依頼を読む
            </Button>
          )}
        </>
      )}
      {target && job.project_id ? (
        <>
          <RevisionRead
            key={JSON.stringify([
              job.id,
              job.result_message_id,
              job.project_id,
              target.document_id,
              target.revision,
            ])}
            target={target}
            project={job.project_id}
          />
          <p>
            検証済みなのは、指定された改訂案と元の正本の対応関係と、その版の有効性までです。後続作業の全内容や変更理由までは検証されていません。
          </p>
          <p>この承認は後続作業の受付です。改訂案を正本へ反映する操作は別です。</p>
        </>
      ) : (
        <p>
          承認する操作・変更対象：未確認。依頼内容は元の会話で確認してください。会話で返信しても承認待ちは解消されません。承認できない場合は、元の会話で『却下』を選んでから再依頼してください。
        </p>
      )}
      {reason && <p>ジョブに記録された理由：{reason}</p>}
      <ApprovalNoteActions
        key={job.id}
        job={job}
        boardTitle={boardTitle}
        matched={matched}
        target={target}
        reason={reason}
        allowed={noteWriteAllowed}
      />
    </section>
  );
}

// These are the card's public fields, not the approval payload or a comparison body.
// Keep each template item on one line. Do not turn a public error message
// into a Markdown image destination or embedded HTML.
function noteLine(value: string) {
  return value.replace(/[\r\n]+/g, " ").replace(/[\\[\]<>]/g, "\\$&");
}

type ApprovalNoteInput = {
  title: string;
  content_md: string;
  project_id: string;
  doc_kind: "project_note";
  doc_status: "draft";
};

function ApprovalNoteActions({
  job,
  boardTitle,
  matched,
  target,
  reason,
  allowed,
}: {
  job: ApprovalSummaryJob;
  boardTitle?: string | null;
  matched: boolean;
  target: PublicTarget | null;
  reason: string;
  allowed: boolean;
}) {
  const openNote = useOpenNote();
  const project = job.project_id;
  const lines = [`対象ジョブ：${noteLine(job.id)}`, `状態：${noteLine(job.status_label)}`];
  if (matched && typeof job.result_message_id === "string") {
    const member = job.target_member_name?.trim() ? `（${noteLine(job.target_member_name)}）` : "";
    lines.push(
      "確認内容：この依頼に対する後続作業の承認",
      `承認成立時：このジョブは完了し、同じ担当${member}の後続ジョブが受付されます。`,
      `依頼本文のメッセージID：${noteLine(job.result_message_id)}`,
    );
  }
  lines.push(
    target
      ? `承認する操作：文書改訂（対象：${noteLine(target.document_id)}、改訂番号：${target.revision}）`
      : "承認する操作・変更対象：未確認",
  );
  if (reason) lines.push(`ジョブに記録された理由：${noteLine(reason)}`);
  const input: ApprovalNoteInput | null = project?.trim()
    ? {
        title: `確認依頼：${boardTitle?.trim() || job.id}`,
        content_md: lines.join("\n"),
        project_id: project,
        doc_kind: "project_note",
        doc_status: "draft",
      }
    : null;
  const fingerprint = JSON.stringify(input);
  const prepared = useRef<(ApprovalNoteInput & { operation_id: string }) | null>(null);
  const firstFingerprint = useRef<string | null>(null);
  const inFlight = useRef(false);
  const completed = useRef(false);
  const live = useRef(false);
  const current = useRef({ allowed, fingerprint });
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [status, setStatus] = useState("");
  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    current.current = { allowed, fingerprint };
  }, [allowed, fingerprint]);
  const changed = firstFingerprint.current !== null && firstFingerprint.current !== fingerprint;

  async function send(trigger: HTMLElement) {
    if (
      !input ||
      !allowed ||
      changed ||
      inFlight.current ||
      completed.current ||
      !live.current ||
      current.current.fingerprint !== fingerprint ||
      !current.current.allowed
    )
      return;
    inFlight.current = true;
    setBusy(true);
    setStatus("");
    try {
      // Once an operation has been attempted, its payload and ID stay together.
      // A live job-detail refresh cannot turn a retry into a different write.
      if (!prepared.current) {
        prepared.current = { ...input, operation_id: crypto.randomUUID() };
        firstFingerprint.current = fingerprint;
      }
      const payload = prepared.current;
      const doc = await write("documents", "POST", payload);
      if (
        doc.project_id !== payload.project_id ||
        doc.doc_kind !== payload.doc_kind ||
        doc.doc_status !== payload.doc_status ||
        doc.title !== payload.title ||
        doc.content_md !== payload.content_md
      )
        throw new Error("document mismatch");
      completed.current = true;
      if (!live.current) return;
      setDone(true);
      setStatus("ノートを作成しました");
      // Do not resurrect a dismissed surface or open a document under a changed scope.
      if (
        !current.current.allowed ||
        current.current.fingerprint !== fingerprint ||
        !trigger.isConnected
      ) {
        setStatus("ノートを作成しました。現在の表示を確認してから開いてください。");
        return;
      }
      try {
        openNote(doc.id, trigger);
      } catch {
        // Saving succeeded even if opening the existing note window failed.
        setStatus("ノートを作成しました。ノート一覧から開いてください。");
      }
    } catch (e) {
      if (!live.current) return;
      setStatus(
        e instanceof Refusal
          ? `作成できませんでした：${e.code}`
          : "作成できたか確認できません。同じボタンで再試行できます。",
      );
    } finally {
      inFlight.current = false;
      if (live.current) setBusy(false);
    }
  }

  if (!target && !input) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {target && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={(event) => openNote(target.document_id, event.currentTarget)}
        >
          対象ノートを開く
        </Button>
      )}
      {input && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!allowed || busy || done || changed}
          onClick={(event) => void send(event.currentTarget)}
        >
          ジョブ内容をノートに送る
        </Button>
      )}
      <span role="status">
        {!done && !busy && (changed || !allowed) ? (
          <>
            {status &&
              status !== "作成できたか確認できません。同じボタンで再試行できます。" &&
              status}
            {status === "作成できたか確認できません。同じボタンで再試行できます。" &&
              "作成できたか確認できません。"}
            {changed
              ? "確認内容が変わったため、同じ送信を再試行できません。先に保存結果を確認してください。"
              : "最新のジョブ詳細を確認してから操作してください。"}
          </>
        ) : (
          status
        )}
      </span>
    </div>
  );
}

const UNCONFIRMED_MESSAGE =
  "承認結果を確認できませんでした。結果が確定するまで、新しい承認や差し戻しはできません。";

export type ApprovalOutcome = "approved" | "refusal" | "target_gone" | "state_changed" | null;

export type ApprovalRecovery = ReturnType<typeof useApprovalRecovery>;

// U-28 §5 recovery state for one job, owned by JobBody so it is independent
// of the waiting_approval-only action bar (§8-2 review items 1/5):
// - the record is loaded, auto-resent and manually re-checked even when the
//   job is already in a terminal state;
// - a confirmed outcome (approved / state changed) is kept here, outside
//   ApprovalActions, so a detail re-read cannot make it disappear;
// - after invalid_state the approval stays disabled ("state_changed") until
//   JobBody's detail actually shows a non-waiting state; only then does
//   JobBody present the "latest state is shown" notice.
export function useApprovalRecovery(
  jobId: string,
  operations: Operations,
  projectRef: { current: string | null },
  detailRefreshRef: { current: () => void },
  detailReceived: number,
  // Round 8, item 4-A: the start stamp of the ADOPTED detail read, passed
  // as a plain state value (not a ref): it changes only together with
  // the displayed detail, in the same React state update.
  detailReadStart?: { order: number; at: number },
  eligibilityRef?: {
    current: { canApprove: boolean; target: VerifiedApprovalTarget | null } | null;
  },
) {
  const [record, setRecord] = useState<UnconfirmedApproval | null>(() =>
    loadUnconfirmedApproval(jobId),
  );
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<ApprovalOutcome>(null);
  const [message, setMessage] = useState("");
  // Round 7, item 9-C: a re-settle failure (the surviving record could
  // not be cleared / re-published) is reported SEPARATELY from the
  // already-confirmed outcome in `message`. Overwriting the confirmed
  // refusal's reason with the deletion-failure guidance erased it;
  // the two facts now live in two fields and are rendered as two
  // distinct status lines.
  const [notice, setNotice] = useState("");
  // Round 8, item 7-C: bumped by the storage-notification handler to
  // force a re-render that re-runs the board-debt effect (see there).
  const [, setDebtRetryTick] = useState(0);
  // Review round 4, item 8: the operation whose outcome this screen has
  // confirmed. A record for that operation may survive in storage when
  // its clear failed; it is confirmed, not unconfirmed, and the record
  // exposed to the UI is filtered accordingly (see the return value).
  const [confirmedOp, setConfirmedOp] = useState<string | null>(null);
  // §5 (review item 4): another screen resolved the record but no confirmed
  // outcome was shared with this screen. New approvals stay suppressed until
  // a fresh detail read lands on this screen.
  const [externalPending, setExternalPending] = useState(false);
  const inFlight = useRef(false);
  const live = useRef(false);
  const attempted = useRef(new Set<string>());
  const recordRef = useRef<UnconfirmedApproval | null>(null);
  // Operation IDs whose confirmed resolution this screen has already
  // applied (review item 4 / optional item A): applying is idempotent per
  // operation, and a different operation's shared resolution is the only
  // thing that may supersede what is shown.
  const appliedOps = useRef(new Set<string>());
  // The confirmed kind per applied operation (round 6, item 9-C): a
  // resolution this screen confirmed directly may never have been
  // published (storage failure), so shared storage cannot prove it —
  // this map is what lets a later tap reconcile the surviving record
  // against the outcome this screen already knows.
  const appliedResolutions = useRef(new Map<string, ApprovalResolutionKind>());
  // Ordering for the already-applied re-handle below: every handleResult
  // invocation takes a sequence number, and each attempt remembers the
  // sequence at its start. A re-check attempt whose operation was last
  // handled *before* it started restores the confirmed message; one that
  // the subscription already handled *during* this attempt does not
  // re-handle (that would re-read the detail a second time, optional A).
  const handleSeq = useRef(0);
  const handledSeq = useRef(new Map<string, number>());
  const attemptStartSeq = useRef(0);
  // The last record this screen itself attempted, kept after the record
  // disappears from storage so a late shared resolution for that very
  // operation can still be adopted (review item 4-A).
  const lastAttempted = useRef<UnconfirmedApproval | null>(null);
  // The shared resolution as this screen last saw it. A backgrounded tab
  // may process another tab's save → publish → clear notifications only
  // after all three already landed in storage (review round 4, item 4-A):
  // by then this screen may never have held the record at all, so the
  // *change* of the shared resolution (against this baseline) is the
  // signal that a new confirmed outcome exists to adopt.
  const lastShared = useRef(loadApprovalResolution(jobId));
  const externalPendingSince = useRef<number | null>(null);
  // §4-3 (review item 7): a success whose project is not known yet (the
  // first detail read has not landed) owes the board a refresh; it is paid
  // as soon as the project becomes known while this detail is mounted. When
  // the detail is already gone, the project saved in the record itself
  // addresses the refresh at success time.
  const pendingBoardProject = useRef(false);
  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    recordRef.current = record;
  }, [record]);

  // One place that turns a confirmed resolution into this screen's outcome,
  // used both for this screen's own attempts and for a resolution another
  // screen shared after resolving the same record.
  const handleResult = (result: ApprovalResolution) => {
    if (result === "success") {
      setOutcome("approved");
      setMessage("承認しました");
      detailRefreshRef.current();
    } else if (result === "refusal") {
      setOutcome("refusal");
      setMessage("条件が変わったため承認できませんでした。元の会話で確認してください。");
      detailRefreshRef.current();
    } else if (result === "target_changed") {
      setOutcome("target_gone");
      setMessage(
        "承認対象が変わっていたため、承認は成立していません。最新の対象を確認し、承認できない場合は元の会話で『却下』を選んでから再依頼してください。",
      );
      detailRefreshRef.current();
    } else if (result === "invalid_state") {
      // The terminal state is confirmed, but this screen still shows the
      // stale waiting_approval detail. Keep the approval disabled and do
      // not claim the latest state is displayed until JobBody's detail
      // actually reflects it; if the display re-read fails, the outcome
      // stays "state_changed" and the button stays disabled.
      setOutcome("state_changed");
      setMessage("状態が変わっていました。最新の状態を取得しています。");
      detailRefreshRef.current();
    } else if (result === "fingerprint_mismatch") {
      setMessage(
        "承認の状態を照合できませんでした。新しい承認は出さず、状態を確認してから判断してください。",
      );
    } else {
      setMessage(UNCONFIRMED_MESSAGE);
    }
  };
  const handleResultRef = useRef(handleResult);
  useLayoutEffect(() => {
    handleResultRef.current = handleResult;
  });

  // §4-3 (review item 7): a confirmed success owes the board a re-read,
  // triggered by the success itself — not by the detail re-read and not by
  // this detail still being open. Address it with the project from the
  // detail if known, else with the project saved in the record at send
  // time. If neither is known (an old record without project_id), the debt
  // is persisted so the board store can pay it from its own loaded data,
  // independent of this component's lifetime; while this detail stays
  // mounted it is also paid below as soon as the project becomes known.
  const notifyBoardSuccess = (rec: UnconfirmedApproval | null) => {
    const projectId = projectRef.current ?? rec?.project_id ?? null;
    if (projectId) operations.recheck(projectId, jobId, true);
    else {
      pendingBoardProject.current = true;
      void savePendingBoardRefresh(jobId);
    }
  };

  // One place that applies a confirmed resolution to this screen, for this
  // screen's own attempts and for resolutions other screens shared alike.
  // - Idempotent per operation (optional item A): a resolution this screen
  //   published itself is not applied a second time when the subscription
  //   observes it, so the detail is not re-read twice for one outcome.
  // - Review item 4-B: when a *different* operation's resolution is the
  //   shared current one, this (older) operation's late outcome never
  //   overwrites it — the shared one is adopted instead.
  // The board notification runs even after unmount; the UI update only
  // while this screen is live.
  const applyResolution = (
    operationId: string,
    result: ApprovalResolution,
    rec: UnconfirmedApproval | null,
    viaAttempt = false,
  ) => {
    if (
      result !== "success" &&
      result !== "refusal" &&
      result !== "target_changed" &&
      result !== "invalid_state"
    )
      return;
    const superseding = supersedingResolution(
      jobId,
      operationId,
      rec?.seq ?? lastAttempted.current?.seq,
      rec?.saved_at ?? lastAttempted.current?.saved_at,
    );
    if (superseding) {
      // Review round 5, items 4-A/9: a different operation's shared
      // resolution supersedes this operation's outcome only when it is
      // *causally* newer — this operation's record is already gone (a
      // newer operation can only have started after it was cleared) or
      // the record now held is the newer operation's own. While this
      // operation's record is still held, a different shared resolution
      // belongs to an older operation (e.g. an old refusal whose
      // replacement publication failed, or one that merely *looks* newer
      // because the clock moved): it must not replace the outcome this
      // screen confirmed directly. Timestamp ordering is not used here:
      // a clock correction must not let an old response overwrite a
      // newer confirmed operation (item 9-B), and an old-format record
      // without timestamps must not let an old resolution win either
      // (item 9-A).
      applyResolutionRef.current(superseding.operation_id, superseding.resolution, null);
      return;
    }
    appliedResolutions.current.set(operationId, result);
    if (live.current) setConfirmedOp(operationId);
    if (appliedOps.current.has(operationId)) {
      // Already applied: a re-check by the user still restores the
      // confirmed message (review round 4, item 8 — the message must not
      // vanish behind the surviving record), but only when the last
      // handling predates this attempt; a handling the subscription
      // performed during this very attempt already restored it, and the
      // subscription observing this screen's own publication stays a
      // no-op so the detail is not re-read twice (optional item A).
      if (
        viaAttempt &&
        live.current &&
        (handledSeq.current.get(operationId) ?? 0) <= attemptStartSeq.current
      ) {
        handledSeq.current.set(operationId, ++handleSeq.current);
        handleResultRef.current(result);
      }
      return;
    }
    appliedOps.current.add(operationId);
    handledSeq.current.set(operationId, ++handleSeq.current);
    if (result === "success") notifyBoardSuccess(rec);
    if (live.current) handleResultRef.current(result);
  };
  const applyResolutionRef = useRef(applyResolution);
  useLayoutEffect(() => {
    applyResolutionRef.current = applyResolution;
  });

  const attempt = async (input: UnconfirmedApproval): Promise<ApprovalResolution | null> => {
    if (inFlight.current) return null;
    inFlight.current = true;
    attemptStartSeq.current = handleSeq.current;
    // Round 6, item 7-B: an old-format record carries no project_id, but
    // this screen may have learned the project from its detail read.
    // Enrich the record before resolving so the published resolution is
    // addressed to that project — boards that have not loaded the job's
    // card can then be notified through the shared resolution itself.
    // The enrichment is persisted under the same operation_id (stamps
    // are preserved by the save), so every later reader benefits too.
    let rec = input;
    if (!rec.project_id && projectRef.current) {
      rec = { ...rec, project_id: projectRef.current };
      void saveUnconfirmedApproval(rec);
    }
    lastAttempted.current = rec;
    if (live.current) {
      setSending(true);
      // Item 9-C: a re-confirmation attempt for an operation this screen
      // already confirmed must not blank the confirmed message up front
      // either — if the attempt then fails on the network, the confirmed
      // outcome is still all this screen knows, and it stays displayed.
      if (!appliedOps.current.has(rec.operation_id)) setMessage("");
    }
    let attemptResult: ApprovalResolution | null = null;
    try {
      const result = await resolveUnconfirmedApproval(rec);
      attemptResult = result;
      const terminal =
        result === "success" ||
        result === "refusal" ||
        result === "target_changed" ||
        result === "invalid_state";
      if (terminal) applyResolutionRef.current(rec.operation_id, result, rec, true);
      if (!live.current) return attemptResult;
      setRecord(loadUnconfirmedApproval(jobId));
      if (terminal) return attemptResult;
      if (result === "fingerprint_mismatch") {
        handleResult(result);
        return attemptResult;
      }
      // Review round 5, item 9-C: this screen already confirmed this very
      // operation's outcome directly (its publication failed, so the
      // record survived and a later re-confirmation was attempted). A
      // network failure on that re-confirmation proves nothing new — the
      // directly confirmed outcome and its message stay, and must not be
      // replaced by the generic "unconfirmed" notice.
      if (appliedOps.current.has(rec.operation_id)) return attemptResult;
      // Round 9, item 10: the direct confirmation may belong to an
      // EARLIER mount of this detail (the tab-wide registry outlives the
      // component). A re-confirmation that now fails on the network must
      // not reclassify that operation as unconfirmed on this fresh
      // screen either: restore the directly confirmed outcome instead
      // of falling through to the generic unconfirmed handling.
      const direct = loadDirectlyConfirmedResolution(jobId, rec.operation_id);
      if (direct) {
        applyResolutionRef.current(rec.operation_id, direct, rec, true);
        if (live.current) setRecord(loadUnconfirmedApproval(jobId));
        return attemptResult;
      }
      // Review item 4-A: this screen's own resend ended unconfirmed, but
      // another screen may have resolved the same operation in the
      // meantime and this attempt's storage re-read simply observed the
      // record's disappearance. Reconcile against the shared resolution
      // for the attempted operation before treating the vanished record
      // as a fresh start: adopt the confirmed outcome when one is shared,
      // and keep new approvals suppressed while none is.
      const current = loadUnconfirmedApproval(jobId);
      const shared = loadApprovalResolution(jobId);
      if (shared && shared.operation_id === rec.operation_id) {
        applyResolutionRef.current(rec.operation_id, shared.resolution, rec, true);
      } else if (
        !current &&
        shared &&
        supersedingResolution(jobId, rec.operation_id, rec.seq, rec.saved_at)
      ) {
        // A different operation's resolution supersedes only when it is
        // causally newer (items 4-A/9): this record is gone, so the
        // shared one may belong to the operation that replaced it. A
        // merely *different* resolution — an older operation's leftover
        // that cannot be ordered against this record (old format, clock
        // moved) — is never adopted unconditionally (item 9-A/9-B); the
        // suppression below applies instead.
        applyResolutionRef.current(shared.operation_id, shared.resolution, null, true);
      } else if (!current) {
        externalPendingSince.current = Date.now();
        setExternalPending(true);
        setMessage("他の画面で承認結果が確定しました。最新の状態を確認しています。");
        detailRefreshRef.current();
      } else {
        handleResult(result);
      }
    } finally {
      inFlight.current = false;
      if (live.current) setSending(false);
      // An "online" that arrived mid-attempt was not a no-op: one shared
      // reservation (per job+operation, across screens) retries the
      // still-unconfirmed record once this attempt has settled.
      if (consumeOnlineRetry(rec)) {
        const current = loadUnconfirmedApproval(jobId);
        if (current) void attemptRef.current(current);
      }
    }
    return attemptResult;
  };
  const attemptRef = useRef(attempt);
  useLayoutEffect(() => {
    attemptRef.current = attempt;
  });

  // Whether this screen has already nudged the board for the persisted
  // debt (round 6, item 7-C). Issuing the recheck must NOT discharge
  // anything: neither the persisted debt nor the in-memory pending flag
  // is cleared here — only a board load that actually lands and covers
  // the success discharges the debt (the board store clears it then).
  // Clearing at issuance lost the refresh whenever that GET went on to
  // fail. If the GET fails, the debt survives in storage and the board
  // store re-triggers the paying refresh on the next notification.
  const debtRecheckIssued = useRef(false);
  // Round 10, optional item A: a confirmed refusal settled by an
  // earlier tap of this mount (see `settledRefusal` in approve()).
  const settledRefusalRef = useRef(false);
  // Issue the direct debt recheck: returns true when a recheck was
  // actually issued. Round 8, item 7-C: the round-7 re-trigger only
  // reset the issued mark inside the storage notification handler and
  // waited for a re-render that might never come (setRecord with an
  // unchanged record does not re-render), so a failed paying GET
  // stranded the debt. The handler now also bumps a dedicated retry
  // tick state, guaranteeing the re-render that re-runs the debt
  // effect below and re-issues through this function.
  const issueDebtRecheck = (): boolean => {
    if (!projectRef.current || debtRecheckIssued.current) return false;
    if (!loadPendingBoardRefreshes().some((debt) => debt.job_id === jobId)) return false;
    debtRecheckIssued.current = true;
    operations.recheck(projectRef.current, jobId, true);
    return true;
  };
  const issueDebtRecheckRef = useRef(issueDebtRecheck);
  useLayoutEffect(() => {
    issueDebtRecheckRef.current = issueDebtRecheck;
  });
  // Pay the deferred board refresh (review item 7) as soon as the project
  // is known while this detail is mounted. The debt is also persisted, so
  // the board store can pay it even after this detail has closed.
  useEffect(() => {
    const inStorage = loadPendingBoardRefreshes().some((debt) => debt.job_id === jobId);
    if (!inStorage) {
      // The debt is gone: a covering board load discharged it on landing
      // (round 7, item 7-C) — the payment is complete, so both the
      // in-memory flag and the issued mark are released.
      if (debtRecheckIssued.current) {
        debtRecheckIssued.current = false;
        pendingBoardProject.current = false;
        return;
      }
      // It was never persisted — the storage-failure case of round 5,
      // item 7-C, where this screen's own nudge below is the only
      // payment path and the in-memory flag alone drives it.
      if (pendingBoardProject.current) {
        // Not persisted but still owed from this screen: pay it directly
        // now that the project is known.
        if (!projectRef.current) return;
        pendingBoardProject.current = false;
        debtRecheckIssued.current = true;
        operations.recheck(projectRef.current, jobId, true);
      }
      return;
    }
    issueDebtRecheckRef.current();
  });

  // Round 6, item 7-B: as soon as this screen learns the project from
  // its detail read, stamp it onto a surviving old-format record that
  // lacks one. A later resolution of that record — from any screen —
  // then publishes the project with the result, so boards that never
  // loaded the job's card are notified too.
  // Round 7, item 7-B: the stamping above only ran while the record
  // survived. When auto-recovery already resolved and cleared the
  // record BEFORE the project became known, the project is backfilled
  // onto the already-published shared resolution instead, so boards
  // that never loaded the card are still addressed by it.
  useEffect(() => {
    if (!projectRef.current) return;
    const current = loadUnconfirmedApproval(jobId);
    if (current && !current.project_id) {
      void saveUnconfirmedApproval({ ...current, project_id: projectRef.current });
      return;
    }
    if (!current) {
      const meta = loadApprovalResolutionMeta(jobId);
      if (meta && !meta.project_id) void updateApprovalResolutionProject(jobId, projectRef.current);
    }
  });

  // Keep the local record in step with saves/clears from other screens or
  // tabs sharing this storage (same-tab notifications plus "storage" events).
  useEffect(
    () =>
      subscribeUnconfirmedApprovals(() => {
        // Round 8, item 7-C: a fresh notification is a new trigger
        // opportunity for a persisted board-refresh debt. Release the
        // one-shot issued mark AND force the re-issue: round 7 only
        // released the mark and waited for a re-render that does not
        // happen when the notification changes no state (setRecord with
        // an unchanged record is a no-op), stranding the debt after a
        // failed paying GET. The retry tick is a dedicated state bump
        // whose only job is to re-run the debt effect, which then
        // re-issues the direct recheck immediately — no incidental
        // re-render is required.
        debtRecheckIssued.current = false;
        setDebtRetryTick((tick) => tick + 1);
        const current = loadUnconfirmedApproval(jobId);
        const held = recordRef.current;
        const shared = loadApprovalResolution(jobId);
        // Whether the shared resolution changed since this screen last
        // processed a notification (baseline: mount time). A backgrounded
        // tab processes another tab's save → publish → clear only after
        // all three landed, so the change — not the record's presence —
        // is what proves a new confirmed outcome (round 4, item 4-A).
        const sharedChanged =
          shared !== null &&
          (lastShared.current?.operation_id !== shared.operation_id ||
            lastShared.current?.resolution !== shared.resolution ||
            lastShared.current?.at !== shared.at);
        lastShared.current = shared;
        // The operation this screen is concerned with: the record it still
        // holds, or — after that record vanished before the notification
        // was processed (review item 4-A) — the one it last attempted.
        const knownOp = held?.operation_id ?? lastAttempted.current?.operation_id ?? null;
        // Round 10, optional item B: the reverse direction of the
        // round-9 item-10 notification — a result the CONVERSATION
        // screen confirmed directly (its shared publication failed, so
        // nothing reached shared storage) is adopted by this already
        // open detail on the registry's own notification, instead of
        // the detail keeping its "unconfirmed" notice until its own
        // re-confirmation happens to run.
        const directOp = current?.operation_id ?? knownOp;
        const direct = directOp ? loadDirectlyConfirmedResolution(jobId, directOp) : null;
        if (direct && directOp && !appliedOps.current.has(directOp)) {
          applyResolutionRef.current(directOp, direct, current ?? held ?? lastAttempted.current);
        }
        // Round 5, item 4-A: a *changed* shared resolution is adopted
        // regardless of which operation this screen holds or has already
        // applied. The previous branching required `!knownOp` for this
        // case, so a screen that had applied an older operation's
        // outcome (and still held its record reference) silently dropped
        // a newer operation's confirmed result when the notifications
        // arrived batched. The only blocker is a *different* record that
        // is still genuinely unconfirmed in storage right now: a newer
        // operation is in flight, and the changed resolution belongs to
        // an older one.
        if (sharedChanged && shared && !appliedOps.current.has(shared.operation_id)) {
          const blockedByUnconfirmed =
            current &&
            current.operation_id !== shared.operation_id &&
            !loadConfirmedResolutionFor(jobId, current.operation_id);
          if (!blockedByUnconfirmed) {
            applyResolutionRef.current(shared.operation_id, shared.resolution, current);
          }
        }
        if (knownOp && !appliedOps.current.has(knownOp)) {
          // A resolution another screen confirmed for this very record is
          // shared ahead of the clear: adopt the outcome itself, so this
          // screen never treats the vanished record as a fresh start and
          // re-enables approval on its stale waiting_approval detail.
          if (shared && shared.operation_id === knownOp) {
            applyResolutionRef.current(knownOp, shared.resolution, held ?? lastAttempted.current);
          } else if (!current && held) {
            // Cleared without a shared outcome: suppress new approvals
            // until this screen's own detail re-read lands.
            externalPendingSince.current = Date.now();
            setExternalPending(true);
            setMessage("他の画面で承認結果が確定しました。最新の状態を確認しています。");
            detailRefreshRef.current();
          }
        } else if (!current && !held && lastAttempted.current) {
          // Review item 4-B (subscription side): this screen attempted an
          // operation, holds nothing now, and has applied nothing yet —
          // a shared resolution for a newer operation may have landed
          // while its own attempt was still in flight. Adopt it rather
          // than letting the older attempt's late outcome win. A shared
          // resolution that predates that attempt's record is an older
          // operation's leftover (round 4, item 9): it proves nothing
          // about this screen, so suppression — not adoption — follows.
          if (shared && !appliedOps.current.has(shared.operation_id)) {
            if (
              shared.operation_id !== lastAttempted.current.operation_id &&
              !supersedingResolution(
                jobId,
                lastAttempted.current.operation_id,
                lastAttempted.current.seq,
                lastAttempted.current.saved_at,
              )
            ) {
              // Not causally newer than this screen's own attempt: an
              // older operation's leftover (round 5, item 9 — judged
              // without timestamps, so old-format records and clock
              // corrections cannot flip the answer). It proves nothing
              // about this screen, so suppression — not adoption.
              externalPendingSince.current = Date.now();
              setExternalPending(true);
              setMessage("他の画面で承認結果が確定しました。最新の状態を確認しています。");
              detailRefreshRef.current();
            } else {
              applyResolutionRef.current(shared.operation_id, shared.resolution, null);
            }
          }
        } else if (
          !knownOp &&
          sharedChanged &&
          shared &&
          !appliedOps.current.has(shared.operation_id)
        ) {
          // Review round 4, item 4-A: this screen never held the record
          // at all (it sat in a background tab while another tab saved,
          // resolved and cleared it, and the notifications are only being
          // processed now, batched). The newly changed shared resolution
          // is the confirmed outcome: adopt it when the record is already
          // gone, or when the record still present is that very
          // operation. A different record still present belongs to a
          // newer in-flight operation and is left to its own attempt; a
          // resolution that did not change is an old leftover and is
          // never adopted on a mere storage notification.
          if (!current || current.operation_id === shared.operation_id) {
            applyResolutionRef.current(shared.operation_id, shared.resolution, current);
          }
        }
        setRecord((prev) => (prev?.operation_id === current?.operation_id ? prev : current));
      }),
    [jobId],
  );

  // The suppression for an unshared external resolution lifts once a detail
  // read that started after the resolution has actually landed here.
  useEffect(() => {
    if (
      externalPending &&
      externalPendingSince.current !== null &&
      detailReceived > externalPendingSince.current
    ) {
      externalPendingSince.current = null;
      setExternalPending(false);
    }
  }, [externalPending, detailReceived]);

  // Whether a shared resolution is already reflected in the detail this
  // screen displays (round 6, item 4-A): judged against the START of the
  // latest detail read, never its arrival. A resolution published after
  // that read began cannot be reflected in its response — however late
  // the response arrived — so it must be adopted, never bypassed with a
  // new operation_id. A resolution published at/before the read began
  // IS reflected: the user is looking at the post-resolution state and
  // deciding again. Returns true when a not-yet-applied resolution was
  // adopted and the caller must not send.
  const reconcileSharedBeforeSend = (): boolean => {
    const shared = loadApprovalResolution(jobId);
    if (!shared || appliedOps.current.has(shared.operation_id)) return false;
    const meta = loadApprovalResolutionMeta(jobId);
    const start = detailReadStart ?? { order: 0, at: 0 };
    const reflected = meta
      ? meta.seq > 0
        ? meta.seq <= start.order
        : meta.at > 0
          ? meta.at <= start.at
          : false
      : false;
    if (reflected) return false;
    applyResolutionRef.current(shared.operation_id, shared.resolution, null);
    return true;
  };

  // Round 9, item 4-A: a shared resolution that PROHIBITS approval
  // (success / invalid_state / target_changed — everything except a
  // refusal, after which a fresh approval is the designed next step)
  // and is NOT reflected in the detail this screen displays (it was
  // published after that detail's read started). Such a result may
  // already have been applied by the subscription (its operation sits
  // in appliedOps) while the click that started this save came from
  // the pre-update display, or it may have landed while the save was
  // waiting — in both cases no new operation_id may be saved or sent.
  // Judged at save time, inside the pre-write guard, so neither a
  // stale-display click nor a save-window race can pass it.
  const sharedProhibitsNewApproval = (): boolean => {
    const shared = loadApprovalResolution(jobId);
    if (!shared || shared.resolution === "refusal") return false;
    const meta = loadApprovalResolutionMeta(jobId);
    const start = detailReadStart ?? { order: 0, at: 0 };
    const reflected = meta
      ? meta.seq > 0
        ? meta.seq <= start.order
        : meta.at > 0
          ? meta.at <= start.at
          : false
      : false;
    return !reflected;
  };

  // §5 recovery triggers: reopening the detail (any job state) and regaining
  // connectivity resend the same operation_id. A record adopted from another
  // screen is attempted once here; the manual button and "online" retry it.
  useEffect(() => {
    if (!record || attempted.current.has(record.operation_id)) return;
    attempted.current.add(record.operation_id);
    void attemptRef.current(record);
  }, [record]);
  useEffect(() => {
    const onOnline = () => {
      const current = loadUnconfirmedApproval(jobId);
      if (current) {
        setRecord(current);
        if (inFlight.current) reserveOnlineRetry(current);
        else void attemptRef.current(current);
      }
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [jobId]);

  const approve = async (target: VerifiedApprovalTarget | null) => {
    if (
      inFlight.current ||
      externalPending ||
      outcome === "approved" ||
      outcome === "state_changed"
    )
      return;
    if (live.current) setNotice("");
    // Round 9, item 9-C: set when this tap first settled a confirmed
    // refusal and then fell through to a fresh approval. A failure of
    // the FRESH save below is a separate fact from that refusal and is
    // reported in `notice`, never over the refusal's reason in
    // `message`.
    // Round 10, optional item A: the same separation must survive the
    // NEXT tap as well — once the settled record is gone, a repeated
    // tap no longer passes through the settle branch, so the refusal
    // flag is also kept in a ref across taps of this mount. A fresh
    // save failure on any later tap is still a `notice`, and the
    // confirmed refusal's reason stays on screen.
    let settledRefusal = settledRefusalRef.current;
    // §5 multi-screen rule: if any screen already holds a record for this
    // job, adopt it — never generate, save or send a second operation_id.
    const existing = loadUnconfirmedApproval(jobId);
    if (existing) {
      // Round 5, item 8: a surviving record whose operation is already
      // confirmed (its clear failed earlier) is not an unconfirmed
      // record. The confirmation may be proven by shared storage — or,
      // when its publication itself failed, by this screen's own direct
      // confirmation (round 6, item 9-C residual): both are applied the
      // same way, and an enabled approve button must never dead-end on
      // either. Of the confirmed kinds, only a definitive refusal leaves
      // anything for a fresh tap to do; success, a state change and a
      // confirmed target change (round 6, item 4-A: a target change
      // confirmed against this stale display) all end the tap here.
      const sharedConfirmed = loadConfirmedResolutionFor(jobId, existing.operation_id);
      const kind =
        sharedConfirmed?.resolution ?? appliedResolutions.current.get(existing.operation_id);
      if (!kind) {
        setRecord(existing);
        return;
      }
      applyResolutionRef.current(existing.operation_id, kind, existing, true);
      if (kind === "success" || kind === "invalid_state" || kind === "target_changed") return;
      const appliedBeforeSettle = new Set(appliedOps.current);
      // Round 8, item 9-C: remember HOW the settle ended, so a surviving
      // record can be reported by its actual failure stage (below).
      let settleOutcome: ApprovalResolution | null = null;
      // Refusal: settle the surviving record before starting fresh.
      // Round 9, item 9-C: a confirmation proven ONLY by the shared
      // slot (the per-operation confirmed entry was never stored — the
      // original publication failed after the slot write) is an
      // INCOMPLETE publication. It goes through the same-ID attempt
      // like an unpublished one, so its finish bookkeeping first
      // restores the confirmed entry (completes the publication) and
      // only then clears the record. Treating the slot alone as a
      // finished publication skipped the restoration and misreported
      // the failure stage below.
      // Round 13, item 9: the same applies when a confirmed entry DOES
      // exist but the publication is still incomplete (a copy lacks
      // the complement). Round 12 sent that state straight to the
      // removal, which deleted the record without ever completing the
      // slot — the retained staging row of the failed publication
      // stayed behind and blocked the next approval's save. The
      // settle therefore ALWAYS goes through the same-ID attempt: its
      // finish bookkeeping completes the publication first (no server
      // resend — an already-confirmed operation is re-published from
      // the shared copies) and removes the record only once the
      // publication is complete; while it reports "failed", neither
      // the record nor the staging rows are deleted.
      settleOutcome = await attemptRef.current(existing);
      const remainingRecord = loadUnconfirmedApproval(jobId);
      if (remainingRecord && remainingRecord.operation_id !== existing.operation_id) {
        // Round 14, item 9-C: THIS operation's record was removed —
        // what is stored now is a DIFFERENT operation's record (a
        // newer operation another screen started while the settle was
        // in flight). Judging by the record's mere presence misread
        // that as this operation's deletion failure. Adopt the newer
        // record instead: no failure notice, and no new operation_id
        // is stacked on top of it.
        if (live.current) setRecord(remainingRecord);
        return;
      }
      if (remainingRecord) {
        // The settle attempt left the record in place: do not stack a
        // new operation_id on top of it. The failure goes to `notice`,
        // never over the confirmed outcome's message (round 7, item
        // 9-C). Round 8, item 9-C: the notice names the stage that
        // ACTUALLY failed. Round 9, item 9-C: the stage is judged from
        // the post-settle storage state, not from how the confirmation
        // looked before the settle. Round 13, item 9-C: an existing
        // confirmed ENTRY alone no longer proves the deletion step
        // was reached — the publication (both copies carrying the
        // complement, entry_seq in agreement) must be COMPLETE; an
        // incomplete publication is a publication-save failure even
        // when its entry exists, and only a complete publication with
        // a surviving record is a deletion failure.
        if (live.current) {
          const sharedNow = loadConfirmedResolutionFor(jobId, existing.operation_id);
          if (!sharedConfirmed && settleOutcome === "unconfirmed" && !sharedNow) {
            setNotice(
              "承認結果を再確認できなかったため、新しい承認を開始できませんでした。通信状態を確認してから、もう一度お試しください。",
            );
          } else if (!resolutionPublicationComplete(jobId, existing.operation_id)) {
            setNotice(
              "確定済みの承認結果を保存できなかったため、新しい承認を開始できませんでした。通信状態を確認してから、もう一度お試しください。",
            );
          } else {
            setNotice(
              "確定済みの承認記録を削除できなかったため、新しい承認を開始できませんでした。通信状態を確認してから、もう一度お試しください。",
            );
          }
        }
        return;
      }
      if (live.current) setRecord(null);
      if (kind === "refusal") {
        settledRefusal = true;
        settledRefusalRef.current = true;
      }
      // The settle itself may have let the subscription adopt a newer
      // operation's outcome (its notifications land while the clear is
      // in flight): that outcome ends this tap — do not fall through.
      if ([...appliedOps.current].some((op) => !appliedBeforeSettle.has(op))) return;
      // Round 6, item 4-A: the deletion window is exactly where another
      // screen may have resolved a newer operation. Re-reconcile the
      // shared result AFTER the deletion, before any new ID is saved —
      // the pre-deletion check alone cannot see results that landed
      // while the clear was in flight.
      if (reconcileSharedBeforeSend()) return;
      // Round 7, item 11: the settle above waited on a same-ID resend.
      // While it was in flight, the detail this screen displays may
      // have lost its approval eligibility (the job was cancelled
      // elsewhere, the verified target vanished, or the re-read
      // failed). Re-check the CURRENTLY adopted detail's eligibility
      // against the target verified at tap time before saving any new
      // record: a screen that already knows approval is impossible
      // must not start a new operation_id with the stale target.
      if (eligibilityRef) {
        const now = eligibilityRef.current;
        if (
          !target ||
          !now?.canApprove ||
          !now.target ||
          now.target.document_id !== target.document_id ||
          now.target.revision !== target.revision
        ) {
          // Round 8, item 9-C: this abort notice is separate from the
          // confirmed outcome — it goes to `notice`, so the confirmed
          // refusal's reason in `message` is not erased by it (round 7
          // used setMessage here and the reason vanished).
          if (live.current)
            setNotice(
              "承認の状態が変わったため、新しい承認を開始できませんでした。最新の状態を確認してください。",
            );
          return;
        }
      }
      // Fall through: start the fresh approval below.
    } else {
      // Round 5/6, item 4-A: starting a new approval must reconcile the
      // shared confirmed result itself, not only the notifications that
      // happened to arrive — judged against the START of the latest
      // detail read (see reconcileSharedBeforeSend).
      if (reconcileSharedBeforeSend()) return;
    }
    // §4-2 fixed order: generate the ID, persist the record, and only after a
    // successful save send with that same ID. A failed save sends nothing.
    // The project is saved with the record so a later auto-recovery success
    // can still address its board refresh (review item 7).
    const rec: UnconfirmedApproval = {
      job_id: jobId,
      operation_id: crypto.randomUUID(),
      approval_source: "job_detail",
      saved_at: Date.now(),
      ...(target ? { document_id: target.document_id, revision: target.revision } : {}),
      ...(projectRef.current ? { project_id: projectRef.current } : {}),
    };
    // Round 6, item 9-B: use the record AS STORED (with its persisted
    // seq/saved_at stamps) for the send and for every later late-outcome
    // comparison — the unstamped in-memory copy silently degraded the
    // ordering to wall-clock comparisons on the normal tap path.
    // Round 8, item 11: the save waits on the per-job lock and on the
    // shared seq allocation. Eligibility can be lost DURING that wait
    // (the detail re-read lands with a cancelled job, a vanished or
    // changed target, or a failed re-read), so the save re-checks the
    // CURRENT eligibility against the tap-time verified target at the
    // last moment — inside the save, immediately before the record is
    // written. A failed guard writes nothing and sends nothing.
    let eligibilityLostAtSave = false;
    const stamped = await saveUnconfirmedApprovalStamped(rec, {
      preWriteGuard: () => {
        // Round 9, item 4-A: a prohibiting shared result that this
        // screen has already taken in (or that landed while this save
        // waited) blocks the write itself — the tap may have come from
        // the pre-update display, so the eligibility check alone,
        // which only reads the detail-derived state, is not enough.
        if (sharedProhibitsNewApproval()) return false;
        if (!eligibilityRef) return true;
        const now = eligibilityRef.current;
        return Boolean(
          target &&
            now?.canApprove &&
            now.target &&
            now.target.document_id === target.document_id &&
            now.target.revision === target.revision,
        );
      },
      onGuardFailed: () => {
        eligibilityLostAtSave = true;
      },
    });
    if (!stamped) {
      if (eligibilityLostAtSave && sharedProhibitsNewApproval()) {
        // The shared prohibiting outcome stands (it was applied by the
        // subscription, or reconcile adopts it now): end the tap
        // without overwriting its message and without sending.
        reconcileSharedBeforeSend();
        return;
      }
      if (eligibilityLostAtSave) {
        // Round 8, items 9-C/11: an eligibility-loss abort is its own
        // notice, never a replacement for a confirmed outcome's message.
        if (live.current)
          setNotice(
            "承認の状態が変わったため、新しい承認を開始できませんでした。最新の状態を確認してください。",
          );
        return;
      }
      // A record may have appeared between the check and the save; adopt it
      // instead of reporting a plain persistence failure.
      const raced = loadUnconfirmedApproval(jobId);
      if (raced) {
        setRecord(raced);
        return;
      }
      if (settledRefusal) {
        // Round 9, item 9-C: this tap already settled a confirmed
        // refusal whose reason is on screen in `message`. The fresh
        // save's failure is a separate notice — replacing the reason
        // with it would leave the user unable to see why the confirmed
        // refusal happened, even though nothing new was decided.
        if (live.current)
          setNotice(
            "承認の記録を保存できなかったため、新しい承認を開始できませんでした。通信状態を確認してから、もう一度お試しください。",
          );
        return;
      }
      setMessage("承認の記録を保存できなかったため、送信しませんでした。");
      return;
    }
    setRecord(stamped);
    attempted.current.add(stamped.operation_id);
    // A fresh approval is now actually in flight: the settled-refusal
    // display separation has served its purpose for the next tap.
    settledRefusalRef.current = false;
    void attempt(stamped);
  };

  const recheckRecord = () => {
    const current = loadUnconfirmedApproval(jobId) ?? record;
    if (current) void attemptRef.current(current);
  };

  // Review round 4, item 8: a record whose operation is already confirmed
  // (its clear failed, so it survived in storage) is not unconfirmed.
  // Exposing it as `record` would resurrect the "承認結果が未確認です"
  // notice and the reject suppression next to the confirmed outcome.
  const visibleRecord =
    record && confirmedOp !== null && record.operation_id === confirmedOp ? null : record;
  return {
    record: visibleRecord,
    sending,
    outcome,
    message,
    notice,
    approve,
    recheckRecord,
    blocked: externalPending,
  };
}

export function ApprovalActions({
  canApprove,
  target,
  canVisit,
  visit,
  recovery,
}: {
  jobId: string;
  canApprove: boolean;
  target: VerifiedApprovalTarget | null;
  canVisit: boolean;
  visit: () => void;
  recovery: ApprovalRecovery;
}) {
  const hint = useId();
  const { record, sending, outcome, message, notice, approve, recheckRecord, blocked } = recovery;
  const done = outcome === "approved";
  const targetGone = outcome === "target_gone";
  const stateChanged = outcome === "state_changed";
  const hintText = done
    ? "承認しました。"
    : stateChanged
      ? "状態が変わっていました。最新の状態が表示されるまで、承認はできません。"
      : blocked
        ? "他の画面で承認結果が確定しました。最新の状態が表示されるまで、承認はできません。"
        : record
          ? "承認結果が未確認のため、新しい承認とこの画面からの差し戻しはできません。「承認結果を再確認」で同じ操作を再送できます。"
          : targetGone
            ? "承認対象が変わっています。最新の対象を確認し、承認できない場合は元の会話で『却下』を選んでから再依頼してください。"
            : canApprove
              ? "検証済みの対象を確認できます。承認はこの依頼に対する後続作業の受付です。"
              : canVisit
                ? "承認対象を確認できないため、ここでは承認できません。元の会話で依頼内容を確認し、必要なら『却下』を選んでから再依頼してください。会話で返信しても承認待ちは解消されません。"
                : "承認対象を確認できず、元の会話のリンクも未確認です。";
  return (
    <>
      <p id={hint} className="w-full text-xs text-muted-foreground">
        {hintText}
      </p>
      {target && !done && (
        <span className="text-xs text-muted-foreground">
          対象：{target.document_id}（改訂番号：{target.revision}）
        </span>
      )}
      <Button
        size="sm"
        variant="outline"
        className="rounded-full bg-white text-slate-900"
        disabled={!canVisit || !!record || sending}
        onClick={visit}
      >
        会話で返信・調整
      </Button>
      {record && !done && (
        <Button
          size="sm"
          variant="outline"
          className="rounded-full bg-white text-slate-900"
          disabled={sending}
          onClick={recheckRecord}
        >
          承認結果を再確認
        </Button>
      )}
      <Button
        size="sm"
        className="rounded-full bg-blue-700 text-white"
        disabled={
          done || sending || !canApprove || !!record || targetGone || stateChanged || blocked
        }
        aria-describedby={hint}
        onClick={() => approve(target)}
      >
        {done ? "承認しました" : sending ? "承認しています…" : "✓ 承認する"}
      </Button>
      {message && (
        <span role="status" aria-live="polite" className="w-full text-xs">
          {message}
        </span>
      )}
      {notice && (
        <span role="status" aria-live="polite" className="w-full text-xs">
          {notice}
        </span>
      )}
    </>
  );
}

const metrics = [
  ["input_tokens", "入力"],
  ["output_tokens", "出力"],
  ["thinking_tokens", "思考"],
  ["total_tokens", "合計"],
] as const;

function measurements(value: Job["usage"]) {
  if (!value) return [];
  return metrics.flatMap(([key, name]) => {
    const count = value[key];
    return count == null
      ? []
      : [
          <p key={key}>
            {name} {count} トークン
          </p>,
        ];
  });
}

export function Consumption({ detail }: { detail: Detail }) {
  const session = detail.execution_session;
  const reported = session?.provider_reported_turns;
  const committed = session?.committed_turn_count;
  const totals = measurements(session?.usage ?? null);
  const job = measurements(detail.job.usage);
  if (reported == null && committed == null && !totals.length && !job.length)
    return <p>トークン消費量：未確認</p>;
  return (
    <section aria-label="ターン数とトークン消費量">
      {!totals.length && !job.length && <p>トークン消費量：未確認</p>}
      {reported != null && <p>接続報告ターン数 {reported} 回</p>}
      {committed != null && <p>アプリ確定ターン数 {committed} 回</p>}
      {!!totals.length && (
        <div>
          <h5>セッション報告値</h5>
          {totals}
        </div>
      )}
      {!!job.length && (
        <div>
          <h5>このジョブ</h5>
          {job}
        </div>
      )}
    </section>
  );
}
