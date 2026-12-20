import { Link, useSearch } from "@tanstack/react-router";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { projects as getProjects } from "./api";
import { DatePicker, useTokyo } from "./date-picker";
import { Modal } from "./modal";
import { NoteLinks } from "./note-links";
import { subscribeProposalArrival } from "./proposal-arrival";
import { SortableList } from "./sortable-list";
import { canSort, empty, needsZone, shift, tasks, today } from "./store";
import { TaskEditDialog } from "./task-edit-dialog";
import { TaskRow } from "./task-row";
import { type Day, isDay, type Option, type Task } from "./types";
import "./style.css";
export function TaskListScreen() {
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
  const [showDateNotes, setShowDateNotes] = useState(false);
  const dateNotesId = useId();
  const [proposalArrived, setProposalArrived] = useState(false);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [projects, setProjects] = useState<Option[]>([]),
    [noProjects, setNoProjects] = useState(false);
  const [attempt, retry] = useState(0);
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: 再取得カウンタの増加で所属一覧を取り直す起動条件として attempt を依存に意図的に含める
  useEffect(() => {
    const controller = new AbortController();
    void getProjects(controller.signal)
      .then((values) => {
        if (!controller.signal.aborted) {
          setProjects(values);
          setNoProjects(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setNoProjects(true);
      });
    return () => controller.abort();
  }, [attempt]);
  useLayoutEffect(() => {
    if (!box.current || !data) return;
    if (!restored.current) {
      box.current.scrollTop = tasks.scroll();
      restored.current = true;
    }
    if (state.focusId && !loading && !failed && !belowFloor) {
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
  }, [data, loading, failed, belowFloor, state.focusId]);
  const select = (d: Day) => {
    if (saving) return;
    tasks.remember(box.current?.scrollTop ?? 0);
    restored.current = false;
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
  const tokyoNote = "日本時間（Asia/Tokyo）の日付で表示しています";
  const aiTaskNote = "AI 担当タスクはプロジェクトの議場ボードで確認";
  return (
    <section
      aria-label="日付別タスク"
      className="t25-page mx-auto w-full min-w-0 max-w-[var(--container-conversation)] text-foreground"
    >
      <nav aria-label="表示日" className="t25-date-nav">
        {day !== null ? (
          <button
            type="button"
            className="t25-control t25-icon-control"
            aria-label="前日"
            disabled={saving}
            onClick={() => select(shift(day, -1))}
          >
            <span aria-hidden="true">‹</span>
          </button>
        ) : (
          <button
            type="button"
            className="t25-control t25-date-short"
            disabled={saving}
            onClick={() => select(today())}
          >
            今日
          </button>
        )}
        <DatePicker
          value={day}
          change={select}
          disabled={saving}
          triggerClassName="t25-control t25-date-picker"
        />
        {day !== null ? (
          <button
            type="button"
            className="t25-control t25-icon-control"
            aria-label="翌日"
            disabled={saving}
            onClick={() => select(shift(day, 1))}
          >
            <span aria-hidden="true">›</span>
          </button>
        ) : (
          <button
            type="button"
            className="t25-control t25-date-short"
            disabled={saving}
            onClick={() => select(shift(today(), 1))}
          >
            明日
          </button>
        )}
        {day !== null ? (
          <button
            type="button"
            className="t25-control t25-date-short"
            disabled={saving}
            onClick={() => select(null)}
          >
            日付未指定
          </button>
        ) : (
          <span className="t25-date-short" aria-current="true">
            日付未指定
          </span>
        )}
        <button
          type="button"
          className="t25-control t25-date-short"
          aria-controls={dateNotesId}
          aria-expanded={showDateNotes}
          onClick={() => setShowDateNotes((shown) => !shown)}
        >
          注記
        </button>
      </nav>
      <div id={dateNotesId} hidden={!showDateNotes} className="t25-date-notes text-sm">
        {showDateNotes && (
          <>
            <p>{tokyoNote}</p>
            <p>{aiTaskNote}</p>
          </>
        )}
      </div>
      <div className="t25-list-actions">
        <button
          type="button"
          className="t25-control t25-icon-control font-semibold"
          aria-label="タスクを追加"
          disabled={!data || busy || !!failed}
          onClick={() => open("edit", null)}
        >
          <span aria-hidden="true">＋</span>
        </button>
        <Link to="/documents/unaffiliated" search={{ fromTasks: true }}>
          未所属ノート
        </Link>
      </div>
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
            最終取得 {new Date(last).toLocaleString("ja-JP")}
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
      <div
        key={day ?? "undated"}
        ref={box}
        className="overflow-auto max-h-[65dvh] overscroll-contain"
        onScroll={(e) => tasks.remember(e.currentTarget.scrollTop)}
        data-today={clock}
      >
        {data && !rows.length && !belowFloor && (
          <>
            <div className="t25-empty text-sm">
              <p className="font-medium">{empty(data)}</p>
              {!showDateNotes && (
                <p>{day !== null && needsZone() ? `${tokyoNote}。${aiTaskNote}` : aiTaskNote}</p>
              )}
            </div>
            {day !== null && data.undated > 0 && (
              <button type="button" className="t25-control" onClick={() => select(null)}>
                日付未指定を開く
              </button>
            )}
          </>
        )}
        {day === null ? (
          <ul>
            {rows.map((r) => (
              <li key={r.id} data-task-id={r.id} className="t25-row border-border">
                <div>
                  <TaskRow
                    row={r}
                    projects={projects}
                    disabled={busy || failed}
                    open={(mode) => open(mode, r)}
                  />
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <SortableList
            rows={rows}
            disabled={!canSort(state)}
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
        )}
      </div>
      {locked === "notes" && row && <NoteLinks initial={row} close={close} />}
      {data && locked === "edit" && (
        <Modal
          title={row ? "タスクを編集" : "タスクを追加"}
          onClose={close}
          locked={saving}
          fresh={state.fresh}
          proposalArrived={proposalArrived}
        >
          <TaskEditDialog row={row} source={data} projects={projects} busy={saving} />
        </Modal>
      )}
    </section>
  );
}
