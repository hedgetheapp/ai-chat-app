import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { FullDateTime } from "../components/time";
import { Button } from "../components/ui/button";
import { fetchConversationDetail, fetchMembers } from "../conversation/api";
import { getJobStatusPresentation } from "../conversation/labels";
import { useOutboxEngine } from "../frame";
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
import type { Detail, Job } from "./types";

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
      <JobBody
        key={content.target.id}
        route={{ id: content.target.id, title }}
        visit={(target) => manager.requestClose(content.windowKey, () => go(target))}
      />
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
          <h3 className="text-base font-semibold">{title}</h3>
          <p className="text-xs text-muted-foreground">ジョブ ID：{job.id}</p>
          <div ref={focus} tabIndex={-1} className="space-y-2">
            <Status item={job} operations={operations} />
            {changed && <p role="status">状態が更新されました</p>}
          </div>
          {job.target_member_name && <p>担当：{job.target_member_name}</p>}
          <BatonView baton={job.baton} name={sourceName} />
        </div>
        <Section title="両セッション情報">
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
          <p>AI実行セッションID：未確認（公開用IDなし）</p>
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
        </Section>
        <Times
          timing={job.timing}
          measured={session?.app_measured_total_sec}
          running={job.status === "running" || job.status === "handoff"}
          detail
          received={received}
          held={error}
        />
        <Records tasks={detail.related_tasks} notes={detail.related_notes} />
        {!!detail.arrival_history.length && (
          <Section title="状態到達の履歴">
            <ol className="space-y-3">
              {detail.arrival_history.map((entry) => (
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
          </Section>
        )}
      </div>
      <footer
        data-testid="s13-actions"
        className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border bg-surface p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
      >
        {isMoving(job.status) ? (
          <CancelControl
            confirmStop
            label="手動停止"
            operations={operations}
            key={job.status}
            project={job.project_id}
            item={job}
          />
        ) : (
          <Button size="sm" variant="outline" disabled>
            手動停止
          </Button>
        )}
        <Button size="sm" disabled={!conv} onClick={() => open(job.message_id, true)}>
          元の会話を開く
        </Button>
      </footer>
    </div>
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
