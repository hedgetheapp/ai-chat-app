import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { FullDateTime } from "../components/time";
import { Button } from "../components/ui/button";
import { fetchConversationDetail, fetchMembers } from "../conversation/api";
import { getJobStatusPresentation } from "../conversation/labels";
import { useOutboxEngine } from "../frame";
import { useWindows } from "../windows";
import type { WindowContentProps, WindowInstance, WindowKey } from "../windows/types";
import { fetchJobDetail } from "./api";
import { useGoToConversation } from "./landing";
import {
  actionLabel,
  BatonView,
  CancelControl,
  FetchFailure,
  Records,
  Section,
  Settings,
  Status,
  Times,
} from "./parts";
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

type Route = { id: string; title: string; top: number };
type Screen = { id: string; routeIds: string[]; backTo: (id: string) => void };
const screens = new Map<WindowKey, Screen>();

// 基盤の target は開いたときの ID のまま。辿った先の表示中 ID も検索対象にする。
export function frontJob(manager: ReturnType<typeof useWindows>, id: string, except?: WindowKey) {
  const canUse = (win: WindowInstance) => win.target.kind === "job" && win.key !== except;
  const existing =
    manager.windows.find((win) => canUse(win) && screens.get(win.key)?.id === id) ??
    manager.windows.find((win) => canUse(win) && win.target.id === id) ??
    manager.windows.find((win) => canUse(win) && screens.get(win.key)?.routeIds.includes(id));
  if (!existing) return false;
  const screen = screens.get(existing.key);
  if (screen && screen.id !== id) screen.backTo(id);
  if (existing.displayState === "minimized") manager.restore(existing.key);
  manager.bringToFront(existing.key);
  return true;
}

export function JobDetail({ content, title }: { content: WindowContentProps; title: string }) {
  const manager = useWindows();
  const go = useGoToConversation();
  const scroller = useRef<HTMLDivElement | null>(null);
  const [stack, setStack] = useState<Route[]>(() => [{ id: content.target.id, title, top: 0 }]);
  const route = stack[stack.length - 1];
  const current = route?.id ?? content.target.id;
  const key = content.windowKey;
  useLayoutEffect(() => {
    screens.set(key, {
      id: current,
      routeIds: stack.map((row) => row.id),
      backTo: (id) =>
        setStack((prev) => {
          const index = prev.findIndex((row) => row.id === id);
          return index < 0 ? prev : prev.slice(0, index + 1);
        }),
    });
    return () => {
      screens.delete(key);
    };
  }, [key, current, stack]);
  if (!route) return null;

  const follow = (id: string) => {
    if (id === current || frontJob(manager, id, key)) return;
    if (stack.some((row) => row.id === id)) {
      screens.get(key)?.backTo(id);
      return;
    }
    const top = scroller.current?.scrollTop ?? 0;
    setStack((prev) => [...prev.slice(0, -1), { ...route, top }, { id, title: "", top: 0 }]);
  };
  return (
    <section
      ref={scroller}
      data-testid={`s13-job-${current}`}
      aria-label={`ジョブ詳細（${current}）`}
      className="h-full min-h-0 min-w-0 space-y-2 overflow-y-auto overscroll-contain p-[var(--job-detail-padding)] text-sm [overflow-wrap:anywhere]"
    >
      {stack.length > 1 && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            const previous = stack[stack.length - 2];
            if (previous && !frontJob(manager, previous.id, key))
              setStack((prev) => prev.slice(0, -1));
          }}
        >
          前のジョブに戻る
        </Button>
      )}
      <JobBody
        key={current}
        route={route}
        follow={follow}
        restore={() => {
          if (scroller.current) scroller.current.scrollTop = route.top;
        }}
        visit={(target) => {
          manager.requestClose(key, () => go(target));
        }}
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
  follow,
  visit,
  restore,
}: {
  route: Route;
  follow: (id: string) => void;
  visit: ReturnType<typeof useGoToConversation>;
  restore: () => void;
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
  const restored = useRef(false);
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
    if (detail && !restored.current) {
      restored.current = true;
      restore();
    }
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
  }, [detail, restore, operation]);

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
  const { job, conversation, execution_session: session, predecessor_job: prior } = detail;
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
  const label = actionLabel(job.status, job.message_id);
  const hasSession =
    session != null ||
    job.accepted_settings?.effective_model ||
    job.accepted_settings?.effective_effort;
  return (
    <div
      className="min-w-0 space-y-3"
      onFocusCapture={(event) => {
        focusedAction.current = event.target.closest<HTMLElement>("button,a");
      }}
    >
      {error && <FetchFailure received={received} retry={retry} />}
      <div className="space-y-2">
        <h3 className="text-base font-semibold">{title}</h3>
        <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>ジョブ ID：{job.id}</span>
          {job.target_member_name && <span>担当：{job.target_member_name}</span>}
        </p>
        <div ref={focus} tabIndex={-1} className="space-y-2">
          <Status item={job} operations={operations} />
          {changed && <p role="status">状態が更新されました</p>}
        </div>
        <BatonView baton={job.baton} name={sourceName} onOpen={follow} />
        <div className="flex flex-wrap items-center gap-2">
          <CancelControl
            operations={operations}
            key={job.status}
            project={job.project_id}
            item={job}
          />
          {conv && job.message_id && (
            <Button size="sm" onClick={() => open(job.message_id, true)}>
              {label}
            </Button>
          )}
          {prior && job.baton?.source_job_id !== prior.id && (
            <Button variant="outline" size="sm" onClick={() => follow(prior.id)}>
              前任ジョブを開く
            </Button>
          )}
          {detail.successor_jobs.map((next) => (
            <Button key={next.id} variant="outline" size="sm" onClick={() => follow(next.id)}>
              後継ジョブを開く（{next.id}）
            </Button>
          ))}
        </div>
      </div>
      {conv && (
        <Section title="会話セッション">
          {(parentName || conversation?.title) && (
            <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {parentName && <span>会話名：{parentName}</span>}
              {conversation?.title && (
                <span>
                  {conversation.scope_type === "thread" ? "スレッド名" : "会話名"}：
                  {conversation.title}
                </span>
              )}
            </p>
          )}
          {!job.message_id && (
            <Button size="sm" variant="outline" onClick={() => open(null, true)}>
              会話を開く
            </Button>
          )}
          {job.message_id && (
            <Button size="sm" variant="outline" onClick={() => open(job.message_id, true)}>
              起点メッセージを開く
            </Button>
          )}
          {job.result_message_id && (
            <Button size="sm" variant="outline" onClick={() => open(job.result_message_id)}>
              結果を開く
            </Button>
          )}
          {job.status === "cancelled" &&
            job.result_message_id &&
            job.status_label === "中断済み（途中出力）" && (
              <p>回収された途中出力は会話から確認できます。</p>
            )}
        </Section>
      )}
      {hasSession && (
        <Section title="AI 実行セッション">
          {session?.provider_session_id && <SessionId value={session.provider_session_id} />}
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {session && <p>セッション状態：{session.session_state_label || "未取得"}</p>}
            {session?.session_state_reason && <p>{session.session_state_reason}</p>}
            {received > 0 && (
              <p>
                詳細取得：
                <FullDateTime value={new Date(received).toISOString()} />
              </p>
            )}
            <Settings item={detailForSettings(job, session)} />
          </div>
        </Section>
      )}
      <Times
        timing={job.timing}
        measured={session?.app_measured_total_sec}
        running={job.status === "running" || job.status === "handoff"}
        detail
        received={received}
        held={error}
      />
      <Consumption detail={detail} />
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
  );
}

function detailForSettings(job: Job, session: Detail["execution_session"]) {
  return { accepted_settings: job.accepted_settings, execution_session: session };
}

function SessionId({ value }: { value: string }) {
  const [message, setMessage] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setMessage("コピーしました");
    } catch {
      setMessage("コピーできませんでした。IDを選択してコピーしてください。");
    }
  };
  return (
    <div className="space-y-1">
      <p>実行セッション ID（接続側）</p>
      <code className="block select-text break-all font-mono">{value}</code>
      <Button size="sm" variant="outline" onClick={() => void copy()}>
        IDをコピー
      </Button>
      {message && <p role="status">{message}</p>}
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
  if (reported == null && committed == null && !totals.length && !job.length) return null;
  return (
    <Section title="ターン数と消費量">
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
    </Section>
  );
}
