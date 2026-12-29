import { useSearch } from "@tanstack/react-router";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { fetchBoard } from "../board/api";
import { formatDateTime } from "../lib/datetime";
import { projects as getProjects } from "./api";
import { DatePicker, useTokyo } from "./date-picker";
import { groupedMove, taskGroups } from "./grouping";
import { Modal } from "./modal";
import { NoteLinks } from "./note-links";
import { subscribeProposalArrival } from "./proposal-arrival";
import { SortableList } from "./sortable-list";
import { canSort, empty, label, needsZone, shift, tasks } from "./store";
import { ApprovalPanel, type TaskChatNavigation } from "./task-chat-panel";
import { TaskEditDialog } from "./task-edit-dialog";
import { TaskRow } from "./task-row";
import { type Day, isDay, type Option, type Task } from "./types";
import "./style.css";

// Read only the initial board per project. Paging across requests has no snapshot token.
async function readApprovals(projects: readonly Option[], signal: AbortSignal) {
  const boards = await Promise.all(projects.map(({ id }) => fetchBoard(id, signal)));
  const ids = new Set<string>();
  for (const board of boards) {
    for (const column of board.columns) {
      const group = column.groups.awaiting_action;
      if (
        group.has_more ||
        group.omitted_count !== 0 ||
        group.next_cursor !== null ||
        group.cards.length !== group.total_count
      )
        return null;
      for (const { card_key } of group.cards) {
        if (!card_key.trim() || ids.has(card_key)) return null;
        ids.add(card_key);
      }
    }
  }
  return { complete: true as const, ids: [...ids] };
}

function useProjectScope(withBoards: boolean) {
  const [projects, setProjects] = useState<Option[]>([]);
  const [noProjects, setNoProjects] = useState(false);
  const [attempt, retry] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    attempt: number;
    approvals: TaskChatNavigation["approvals"];
  }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void getProjects(signal).then(
      async (values) => {
        if (signal.aborted) return;
        setProjects(values);
        setNoProjects(false);
        if (!withBoards) return;
        const approvals = await readApprovals(values, signal).catch(() => null);
        if (!signal.aborted) setSnapshot({ attempt, approvals });
      },
      () => {
        if (!signal.aborted) {
          setNoProjects(true);
          if (withBoards) setProjects([]);
        }
      },
    );
    return () => controller.abort();
  }, [attempt, withBoards]);
  useEffect(() => {
    if (!withBoards) return;
    const invalidate = () => {
      if (!document.hidden) retry((n) => n + 1);
    };
    window.addEventListener("focus", invalidate);
    window.addEventListener("online", invalidate);
    window.addEventListener("offline", invalidate);
    document.addEventListener("visibilitychange", invalidate);
    return () => {
      window.removeEventListener("focus", invalidate);
      window.removeEventListener("online", invalidate);
      window.removeEventListener("offline", invalidate);
      document.removeEventListener("visibilitychange", invalidate);
    };
  }, [withBoards]);
  return {
    projects,
    noProjects,
    retry,
    approvals: snapshot?.attempt === attempt ? snapshot.approvals : null,
  };
}

export function RoutedTaskListScreen() {
  const scope = useProjectScope(true);
  return <TaskListView scope={scope} chat={{ approvals: scope.approvals }} />;
}

export function TaskListScreen({ chat }: { chat?: TaskChatNavigation } = {}) {
  const scope = useProjectScope(false);
  return <TaskListView scope={scope} chat={chat} />;
}

function TaskListView({
  chat,
  scope: { projects, noProjects, retry },
}: {
  chat?:
    | (Pick<TaskChatNavigation, "approvals"> & Partial<Pick<TaskChatNavigation, "openChat">>)
    | undefined;
  scope: ReturnType<typeof useProjectScope>;
}) {
  const accordion = useId();
  const [expandedDay, setExpandedDay] = useState<Day | undefined>(undefined);
  const [showReorderDraft, setShowReorderDraft] = useState(false);
  const state = useSyncExternalStore(tasks.subscribe, tasks.snapshot);
  const {
    day,
    data,
    belowFloor,
    failed,
    last,
    locked,
    saving,
    syncing,
    loading,
    message,
    notice,
    destination,
    optimistic,
  } = state;
  const { focusTask, taskDay } = useSearch({ strict: false }) as {
    focusTask?: string;
    taskDay?: string;
  };
  const selectedLanding = useRef<string | null>(null);
  useEffect(() => {
    if (!focusTask || !taskDay) {
      selectedLanding.current = null;
      return;
    }
    const key = JSON.stringify([focusTask, taskDay]);
    if (saving || key === selectedLanding.current || (taskDay !== "undated" && !isDay(taskDay)))
      return;
    if (tasks.select(taskDay === "undated" ? null : taskDay, focusTask))
      selectedLanding.current = key;
  }, [focusTask, taskDay, saving]);
  const [row, setRow] = useState<Task | null>(null);
  const [proposalArrived, setProposalArrived] = useState(false);
  const [online, setOnline] = useState(() => navigator.onLine);
  const box = useRef<HTMLDivElement>(null),
    restored = useRef(false);
  const clock = useTokyo();
  useEffect(() => {
    const leave = tasks.enter();
    const visible = () => {
      if (!document.hidden) void tasks.refresh();
    };
    const connectivity = () => {
      setOnline(navigator.onLine);
      if (navigator.onLine) visible();
    };
    const timer = window.setInterval(() => {
      if (!tasks.snapshot().loading) visible();
    }, 15000);
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", connectivity);
    window.addEventListener("offline", connectivity);
    const unsubscribe = subscribeProposalArrival(() => {
      const lock = tasks.snapshot().locked;
      if (lock === "edit" || lock === "drag") setProposalArrived(true);
    });
    return () => {
      unsubscribe();
      leave();
      window.clearInterval(timer);
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("online", connectivity);
      window.removeEventListener("offline", connectivity);
    };
  }, []);
  useLayoutEffect(() => {
    if (!box.current || !data) return;
    if (!restored.current) {
      box.current.scrollTop = tasks.scroll();
      restored.current = true;
    }
    if (state.focusId && !loading && !failed && !belowFloor) {
      if (
        expandedDay !== day &&
        data.rows.some((r) => r.id === state.focusId && r.status === "done")
      ) {
        setExpandedDay(day);
        return;
      }
      const target = Array.from(box.current.querySelectorAll<HTMLElement>("[data-task-id]")).find(
        (el) => el.dataset.taskId === state.focusId,
      );
      if (target) {
        target.tabIndex = -1;
        target.focus();
        target.scrollIntoView({ block: "center" });
        tasks.consumeFocus();
      }
    }
  }, [data, loading, failed, belowFloor, state.focusId, expandedDay, day]);
  const select = (d: Day) => {
    if (saving) return;
    tasks.remember(box.current?.scrollTop ?? 0);
    restored.current = false;
    setExpandedDay(undefined);
    setRow(null);
    setProposalArrived(false);
    tasks.select(d);
  };
  const open = (mode: "edit" | "notes", target: Task | null) => {
    if (tasks.lock(mode)) {
      setProposalArrived(false);
      setRow(target);
    }
  };
  const close = () => {
    setRow(null);
    setProposalArrived(false);
    tasks.unlock();
  };
  const rows = optimistic ?? data?.rows ?? [];
  const busy = saving || syncing || belowFloor || !!locked || !!state.unverified;
  return (
    <section
      aria-label="日付別タスク"
      className="t25-page mx-auto max-w-[var(--container-conversation)] bg-surface text-foreground"
    >
      <nav aria-label="表示日" className="t25-datebar">
        <span className="t25-datepill">
          <button
            className="t25-control"
            type="button"
            aria-label="前日"
            disabled={saving}
            onClick={() => select(shift(day ?? clock, -1))}
          >
            ‹
          </button>
          <DatePicker value={day} change={select} disabled={saving} />
          <button
            className="t25-control"
            type="button"
            aria-label="翌日"
            disabled={saving}
            onClick={() => select(shift(day ?? clock, 1))}
          >
            ›
          </button>
        </span>
        <button
          type="button"
          className="t25-control t25-pill"
          aria-pressed={day === null}
          disabled={saving}
          onClick={() => select(null)}
        >
          日付未指定
        </button>
        {day !== clock && (
          <button
            type="button"
            className="t25-control t25-pill"
            disabled={saving}
            onClick={() => select(clock)}
          >
            今日
          </button>
        )}
      </nav>
      <button
        type="button"
        className="t25-quick"
        disabled={!data || busy || !!failed}
        onClick={() => open("edit", null)}
      >
        + タスクを追加…
      </button>
      {needsZone() && <p className="text-sm">日本時間（Asia/Tokyo）の日付で表示しています</p>}
      {noProjects && (
        <p>
          所属名を取得できません{" "}
          <button type="button" onClick={() => retry((x) => x + 1)}>
            所属を再取得
          </button>
        </p>
      )}
      <div role="status" aria-live="polite">
        {!data && !failed && <p>タスクを取得中</p>}
        {failed && !data && <p>タスクを取得できませんでした</p>}
        {(failed || !online) && data && (
          <p>
            {online ? "最新のタスクを取得できません。" : "オフライン。前回取得したタスクを表示中 "}
            最終取得 {formatDateTime(new Date(last))}
          </p>
        )}
        {(failed || state.unverified || belowFloor) && (
          <button type="button" className="t25-control" onClick={() => void tasks.refresh()}>
            再取得
          </button>
        )}
        {state.fresh ? <p>新しい一覧があります</p> : notice && <p>{notice}</p>}
        {belowFloor && <p>更新前の一覧を表示中です。操作するには最新の一覧を取得してください。</p>}
        {proposalArrived && locked === "drag" && <p>整理案が届きました。会話で確認できます</p>}
        {optimistic && <p>並び順を保存中</p>}
        {message && <p>{message}</p>}
        {destination && (
          <button type="button" className="t25-control" onClick={() => select(destination.day)}>
            移動先を開く
          </button>
        )}
        {state.unverified && (
          <button
            type="button"
            className="t25-control"
            disabled={loading || failed}
            onClick={() => tasks.dismissUnknown()}
          >
            未確認のまま最新の一覧に戻る
          </button>
        )}
        {state.focusId &&
          data &&
          !loading &&
          !failed &&
          !belowFloor &&
          !data.rows.some((r) => r.id === state.focusId) && (
            <p>この日に対象のタスクを確認できません</p>
          )}
      </div>
      <div className="t25-columns">
        <div
          key={day ?? "undated"}
          ref={box}
          className="overflow-auto max-h-[65dvh] overscroll-contain"
          onScroll={(e) => tasks.remember(e.currentTarget.scrollTop)}
          data-today={clock}
        >
          {data && !rows.length && !belowFloor && (
            <>
              <p className="py-6">{day === null ? empty(data) : "この日のタスクはありません。"}</p>
              {day !== null && (!data.any || data.undated > 0) && <p>{empty(data)}</p>}
              {day !== null && data.undated > 0 && (
                <button type="button" className="t25-control" onClick={() => select(null)}>
                  日付未指定を開く
                </button>
              )}
            </>
          )}
          {data &&
            taskGroups(rows).map((group) => (
              <section key={group.key} aria-label={group.title}>
                <header className="t25-header">
                  {group.key === "done" && (
                    <h2>
                      <button
                        type="button"
                        className="t25-accordion-toggle"
                        aria-controls={accordion}
                        aria-expanded={expandedDay === day}
                        disabled={locked === "drag"}
                        onClick={() => setExpandedDay(expandedDay === day ? undefined : day)}
                      >
                        <span aria-hidden="true">›</span> 完了（{group.rows.length}件）
                      </button>
                    </h2>
                  )}
                  {group.key === "active" && day !== null && (
                    <button
                      type="button"
                      className="t25-text-action"
                      disabled={busy || !!failed}
                      onClick={() => setShowReorderDraft(true)}
                    >
                      AIに並び替えを依頼
                    </button>
                  )}
                </header>
                <div
                  className={group.key === "done" ? "t25-collapse" : undefined}
                  id={group.key === "done" ? accordion : undefined}
                  data-expanded={expandedDay === day}
                  inert={group.key === "done" && expandedDay !== day}
                  aria-hidden={group.key === "done" && expandedDay !== day ? true : undefined}
                >
                  <div className={group.key === "done" ? "t25-collapse-inner" : undefined}>
                    <SortableList
                      taskCards
                      rows={group.rows}
                      resolveMove={(key, to) => groupedMove(rows, key, to)}
                      disabled={!canSort(state) || group.rows.length < 2}
                      settling={saving || loading || (!failed && syncing)}
                      onGrab={(owner) => {
                        if (!tasks.lock("drag", owner)) return false;
                        setProposalArrived(false);
                        return true;
                      }}
                      onCancel={(owner) => {
                        if (tasks.unlock(owner)) setProposalArrived(false);
                      }}
                      onCommit={(move, owner) => void tasks.sort(move, owner)}
                    >
                      {(r) => (
                        <TaskRow
                          row={r}
                          projects={projects}
                          disabled={busy || failed}
                          open={(mode) => open(mode, r)}
                        />
                      )}
                    </SortableList>
                  </div>
                </div>
              </section>
            ))}
        </div>
        <ApprovalPanel chat={chat} projects={projects} />
      </div>
      {showReorderDraft && (
        <Modal
          title="AIに並び替えを依頼"
          locked={false}
          fresh={false}
          proposalArrived={false}
          onClose={() => setShowReorderDraft(false)}
        >
          <label>
            チャット用の依頼文（未送信）
            <textarea
              className="t25-field"
              readOnly
              value={
                label(day) +
                "の未完了タスクの並び替え案を提示してください。承認するまで反映しないでください。"
              }
              onFocus={(e) => e.target.select()}
            />
          </label>
          {chat?.openChat ? (
            <button
              type="button"
              onClick={() => {
                setShowReorderDraft(false);
                chat.openChat?.();
              }}
            >
              チャットを開く
            </button>
          ) : (
            <p>依頼文をコピーし、依頼先のチャットで確認してください。</p>
          )}
        </Modal>
      )}
      {locked === "notes" && row && <NoteLinks initial={row} close={close} />}
      {data && locked === "edit" && (
        <Modal
          editSheet
          title={row ? "タスクを編集" : "タスクを追加"}
          onClose={close}
          locked={saving}
          fresh={state.fresh}
          proposalArrived={proposalArrived}
        >
          <TaskEditDialog
            row={row}
            source={data}
            projects={projects}
            busy={saving}
            manageNotes={
              row
                ? () => {
                    if (tasks.unlock()) open("notes", row);
                  }
                : undefined
            }
          />
        </Modal>
      )}
    </section>
  );
}
