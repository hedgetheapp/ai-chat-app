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

type Loaded = { detail: Detail | null; received: number; error: boolean; changed: boolean };

function useDetail(id: string, operations: Operations) {
  const { recordRead, recheck, observeResults } = operations;
  const [state, setState] = useState<Loaded>({
    detail: null,
    received: 0,
    error: false,
    changed: false,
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
        setState((prev) => ({
          detail,
          received,
          error: false,
          changed: !!prev.detail && prev.detail.job.status !== status,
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
  const { detail, received, retry, error, changed } = useDetail(route.id, operations);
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
    return error ? (
      <div role="alert">
        ジョブ詳細を取得できませんでした
        <Button size="sm" onClick={retry}>
          再取得
        </Button>
      </div>
    ) : (
      <p role="status">ジョブ詳細を取得中</p>
    );
  }
  const { job, conversation, execution_session: session } = detail;
  const sessionReason = publicSessionReason(session?.session_state_reason);
  const conv = job.conversation_id;
  const waiting = job.status === "waiting_approval";
  const running = job.status === "running" || job.status === "handoff";
  const reason = [job.error?.code, job.error?.message].filter(Boolean).join(" / ");
  // Reason UI only; never infer permission or an actionable retry from display text.
  const showReason =
    !waiting &&
    (!!reason ||
      job.status === "failed" ||
      job.status === "manual_review" ||
      job.status === "unresumable" ||
      (!isMoving(job.status) && job.status_label.includes("認証")));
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
            <Status item={job} operations={operations} compact />
            {changed && <p role="status">状態が更新されました</p>}
          </div>
          <h3 className="text-lg font-semibold">{title}</h3>
          <p className="text-xs text-muted-foreground">ジョブ ID：{job.id}</p>
          {job.target_member_name && <p>担当：{job.target_member_name}</p>}
          <BatonView baton={job.baton} name={sourceName} />
        </div>
        {waiting && (
          <ApprovalSummary
            job={job}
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
          <ApprovalActions canVisit={!!conv} visit={origin} />
        ) : (
          <>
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
  return (
    <section
      aria-label="確認してほしい内容"
      className="space-y-1 rounded-2xl border border-border p-3"
    >
      <h4 className="font-semibold">確認してほしい内容</h4>
      <p>対象ジョブ：{job.id}</p>
      {boardTitle?.trim() && <p>ボード上のジョブ名：{boardTitle}</p>}
      <p>状態：{job.status_label}</p>
      {matched && (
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
      ) : (
        <p>承認する操作・変更対象：未確認。元の会話の承認依頼で確認してください。</p>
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

export function ApprovalActions({ canVisit, visit }: { canVisit: boolean; visit: () => void }) {
  const hint = useId();
  return (
    <>
      <p id={hint} className="w-full text-xs text-muted-foreground">
        {canVisit
          ? "ここでは書き込み先と変更理由を確認できないため、承認は元の会話で行ってください。"
          : "ここでは書き込み先と変更理由を確認できません。元の会話のリンクも未確認です。"}
      </p>
      <Button
        size="sm"
        variant="outline"
        className="rounded-full bg-white text-slate-900"
        disabled={!canVisit}
        onClick={visit}
      >
        会話で返信・調整
      </Button>
      <Button
        size="sm"
        className="rounded-full bg-blue-700 text-white"
        disabled
        aria-describedby={hint}
      >
        ✓ 承認する
      </Button>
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
