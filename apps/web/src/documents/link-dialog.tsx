import { Link, useBlocker } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { useProjects } from "../frame/projects-context";
import { Refusal } from "../tasks/api";
import { invalidateLinkCount } from "../tasks/link-count";
import { tasks } from "../tasks/store";
import { Dialog } from "./document-actions";
import {
  type CreateLinkedRequest,
  changeLink,
  createLinkedNote,
  type Doc,
  linkedRequest,
  listing,
  noteLinks,
  statusNames,
  type TaskCandidate,
  taskCandidates,
} from "./documents-api";
import { Feedback, offlineReason, useOnline, useResource } from "./resource";

export const conflictMessage =
  "対象タスクが別の操作で更新されました。最新の状態を読み直してからもう一度お試しください。";
export const archivedMessage = "この文書はアーカイブされたため、新しく紐づけられません。";
export const inOtherProject = (task: string, note: string) =>
  `タスクとノートの所属が異なります（タスク：${task}／ノート：${note}）。清志の直接操作として紐づけます。なお、タスクへの紐づけだけでは AI の自動参照対象には含まれません。`;
export function confirmArchived(note: string, task: string) {
  return window.confirm(
    `『${note}』はアーカイブ済みのため、タスク『${task}』との紐づけを解除すると再度紐づけることはできません。解除しますか？`,
  );
}
export function updateTaskViews(task: TaskCandidate, listVersion: number | null) {
  invalidateLinkCount(task.id);
  if (task.owner_type === "user") {
    tasks.floor(task.scheduled_date, listVersion);
    void tasks.refresh();
  }
}
export function useLinkProjects() {
  const data = useProjects();
  return {
    ids: data.projects,
    error: data.error || data.isLoading,
    name: (id: string | null) =>
      id === null ? "未所属" : (data.projects.find((p) => p.id === id)?.name ?? id),
    readonly: (id: string | null) =>
      id !== null &&
      (data.error || data.isLoading || data.projects.find((p) => p.id === id)?.status !== "active"),
  };
}
type Mode = "list" | "pick" | "create";
export function LinkDialog({
  taskId,
  title: taskTitle,
  initial,
  onClose,
}: {
  taskId: string;
  title: string;
  initial?: TaskCandidate;
  onClose: () => void;
}) {
  const projects = useLinkProjects();
  const currentProjects = useRef(projects);
  currentProjects.current = projects;
  const online = useOnline();
  const [task, setTask] = useState<TaskCandidate | null>(initial ?? null);
  const [mode, setMode] = useState<Mode>("list"),
    [all, setAll] = useState(false),
    [filter, setFilter] = useState("");
  const [choice, choose] = useState<Doc | null>(null);
  const [title, setTitle] = useState(""),
    [body, setBody] = useState("");
  const [message, say] = useState(""),
    [busy, setBusy] = useState(false),
    [stale, setStale] = useState(false);
  const [made, setMade] = useState<Doc | null>(null);
  const [savedRequest, setSavedRequest] = useState<CreateLinkedRequest | null>(null);
  const [incident, setIncident] = useState<"unknown" | "missing" | "mismatch" | null>(null);
  const lock = useRef(false);
  const opener = useRef(typeof document !== "undefined" ? document.activeElement : null);
  const loadLinks = useCallback((s: AbortSignal) => noteLinks(taskId, s), [taskId]);
  const data = useResource(loadLinks);
  const [versionIssue, setVersionIssue] = useState("");
  const active = useRef(true);
  const reloadVersion = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const row = (await taskCandidates(signal)).find((t) => t.id === taskId);
        if (signal?.aborted || !active.current) return false;
        if (!row) {
          setTask(null);
          setVersionIssue("タスクの版を確認できません。一覧を再取得してください。");
          return false;
        }
        setTask(row);
        setVersionIssue("");
        return true;
      } catch {
        if (!signal?.aborted && active.current)
          setVersionIssue("タスクの版を取得できませんでした。");
        return false;
      }
    },
    [taskId],
  );
  useEffect(() => {
    active.current = true;
    const c = new AbortController();
    if (!initial) void reloadVersion(c.signal);
    return () => {
      active.current = false;
      c.abort();
    };
  }, [initial, reloadVersion]);
  const scope = task?.project_id ?? null;
  // A partial enumeration must not masquerade as the complete list.
  const keys = JSON.stringify(all ? [...projects.ids.map((p) => p.id), null] : [scope]);
  const loadCandidates = useCallback(
    (s: AbortSignal) =>
      mode === "pick"
        ? Promise.all(
            (JSON.parse(keys) as (string | null)[]).map((key) => listing(key, false, s)),
          ).then((rows) => rows.flat().filter((d) => d.doc_status !== "archived"))
        : Promise.resolve([]),
    [keys, mode],
  );
  const candidates = useResource(loadCandidates);
  const canWrite =
    online &&
    !!task &&
    !versionIssue &&
    !stale &&
    !data.error &&
    !!data.value &&
    !projects.readonly(task.project_id);
  const changed =
    !!savedRequest && (savedRequest.title !== title.trim() || savedRequest.content_md !== body);
  const dirty = !!(title || body || incident || savedRequest) && !made;
  const lost =
    incident === "unknown"
      ? "作成と紐づけの結果は不明です。閉じた後はリンク一覧で確認してください。"
      : "";
  function confirmDiscard() {
    return !dirty || window.confirm(`入力を破棄しますか？ ${lost}`);
  }
  useBlocker({
    shouldBlockFn: () => lock.current || !confirmDiscard(),
    enableBeforeUnload: () => dirty || lock.current,
  });
  function close() {
    if (lock.current || !confirmDiscard()) return;
    onClose();
    requestAnimationFrame(() => {
      if (opener.current instanceof HTMLElement && opener.current.isConnected)
        opener.current.focus();
    });
  }
  function finishCreate() {
    setSavedRequest(null);
    setIncident(null);
    setTitle("");
    setBody("");
    setMade(null);
  }
  function back() {
    if (!lock.current && confirmDiscard()) {
      setMode("list");
      choose(null);
      finishCreate();
    }
  }
  async function reload() {
    const [links, valid] = await Promise.all([data.refresh(), reloadVersion()]);
    if (links && valid) {
      setStale(false);
      say("最新の紐づけを取得しました");
    }
  }
  async function mutate(
    remove: boolean,
    note: Pick<Doc, "id" | "title" | "doc_status" | "project_id">,
  ) {
    if (
      !canWrite ||
      !task ||
      lock.current ||
      projects.readonly(note.project_id) ||
      !navigator.onLine
    )
      return;
    lock.current = true;
    setBusy(true);
    say("送信中…");
    try {
      if (remove) {
        const fresh = (await data.refresh())?.find((n) => n.id === note.id);
        if (!active.current) return;
        if (
          !fresh ||
          !navigator.onLine ||
          currentProjects.current.readonly(fresh.project_id) ||
          currentProjects.current.readonly(task.project_id)
        ) {
          setStale(true);
          say("現在の状態を確認できないか閲覧専用のため解除しません。再読み込みしてください。");
          return;
        }
        if (fresh.doc_status === "archived" && !confirmArchived(fresh.title, task.title)) {
          say("解除を取り消しました。");
          return;
        }
      }
      const result = await changeLink(taskId, note.id, task.revision, remove);
      setTask(result.task);
      updateTaskViews(result.task, result.listVersion);
      setMode("list");
      choose(null);
      if (!remove) finishCreate();
      if (!(await data.refresh())) setStale(true);
      say(remove ? "紐づけを解除しました" : "紐づけました");
    } catch (e) {
      if (e instanceof Refusal) {
        if (e.code === "revision_conflict") {
          setStale(true);
          say(conflictMessage);
        } else if (e.code === "document_archived") {
          choose(null);
          say(archivedMessage);
          await candidates.refresh();
        } else say(`変更できませんでした：${e.code}`);
      } else {
        setStale(true);
        say("変更結果を確認できません。最新の紐づけを確認してください。");
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function create() {
    if (!canWrite || !task || lock.current || !navigator.onLine) return;
    if (!title.trim()) {
      say("タイトルを入力してください");
      return;
    }
    if (incident === "missing" && !changed) return;
    const separate =
      !!savedRequest && (changed || incident === "mismatch" || incident === "missing");
    if (
      separate &&
      !window.confirm(
        "前回の作成がすでに完了している可能性があります。別のノートとして新規に作成しますか？",
      )
    )
      return;
    const payload =
      !savedRequest || separate || (!incident && savedRequest.expected_revision !== task.revision)
        ? linkedRequest(title, body, task.revision)
        : savedRequest;
    setSavedRequest(payload);
    setIncident(null);
    setMade(null);
    lock.current = true;
    setBusy(true);
    say("送信中…");
    try {
      const x = await createLinkedNote(taskId, payload);
      setTask(x.task);
      setMade(x.document);
      setSavedRequest(null);
      setTitle("");
      setBody("");
      setMode("list");
      updateTaskViews(x.task, x.listVersion);
      if (!(await data.refresh())) setStale(true);
      say("ノートを作成して紐づけました");
    } catch (e) {
      if (e instanceof Refusal) {
        if (e.code === "document_link_missing") {
          setIncident("missing");
          say("ノートは作成済みですが紐づけを完了できませんでした。既存ノートから確認してください");
        } else if (e.code === "document_content_mismatch") {
          setIncident("mismatch");
          say("同じ文書 ID の内容が異なります。別の操作として作り直してください。");
        } else if (e.code === "revision_conflict") {
          setSavedRequest(null);
          setStale(true);
          say(conflictMessage);
        } else {
          setSavedRequest(null);
          say(`作成できませんでした：${e.code}`);
        }
      } else {
        setIncident("unknown");
        say("作成と紐づけが完了したか確認できません");
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  function goToNote() {
    if (!lock.current) onClose();
  }
  return (
    <Dialog title="関連ノート" close={close} className="doc-link-dialog">
      {!online && <p>{offlineReason}</p>}
      <h4>{task?.title ?? taskTitle}</h4>
      <button
        className="doc-dialog-x"
        type="button"
        aria-label="閉じる"
        disabled={busy}
        onClick={close}
      >
        ×
      </button>
      {versionIssue && <p role="alert">{versionIssue}</p>}
      {!task && !versionIssue && <p>タスクの版を取得中</p>}
      {(!task || stale || data.error || versionIssue) && (
        <button type="button" disabled={busy} onClick={() => void reload()}>
          再読み込み
        </button>
      )}
      {task && projects.readonly(scope) && <p>所属プロジェクトの状態により閲覧専用です。</p>}
      <p role="status">{message}</p>
      {mode === "list" && (
        <>
          <Feedback {...data} retry={() => void data.refresh()} />
          {data.value?.length === 0 && <p>紐づいているノートはありません</p>}
          <ul>
            {data.value?.map((note) => (
              <li key={note.id}>
                <Link
                  to="/documents/$documentId"
                  params={{ documentId: note.id }}
                  onClick={goToNote}
                >
                  {note.title}
                </Link>{" "}
                {statusNames[note.doc_status]} · {projects.name(note.project_id)}
                {note.project_id !== scope && " · 別所属"}
                {note.link_type === "ai_generated" && " · AI 整理で追加"}
                {note.doc_status === "archived" && " · アーカイブ（読み取り専用）"}{" "}
                <button
                  type="button"
                  disabled={!canWrite || busy || projects.readonly(note.project_id)}
                  onClick={() => void mutate(true, note)}
                >
                  解除
                </button>
              </li>
            ))}
          </ul>
          {made && (
            <Link to="/documents/$documentId" params={{ documentId: made.id }} onClick={goToNote}>
              作成したノートを開く
            </Link>
          )}{" "}
          <button
            type="button"
            disabled={!canWrite || busy}
            onClick={() => {
              setMode("pick");
              setMade(null);
            }}
          >
            既存ノートを紐づける
          </button>{" "}
          <button
            type="button"
            disabled={!canWrite || busy}
            onClick={() => {
              setMode("create");
              setMade(null);
            }}
          >
            新規ノートを作成して紐づける
          </button>
        </>
      )}
      {mode === "pick" && (
        <>
          <button type="button" disabled={busy} onClick={back}>
            戻る
          </button>
          <label>
            所属{" "}
            <select
              value={all ? "all" : "same"}
              onChange={(e) => {
                setAll(e.target.value === "all");
                choose(null);
              }}
            >
              <option value="same">同じ所属のみ</option>
              <option value="all">すべての所属</option>
            </select>
          </label>{" "}
          <label>
            タイトル絞り込み{" "}
            <input
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                choose(null);
              }}
            />
          </label>
          <Feedback {...candidates} retry={() => void candidates.refresh()} />
          {all && projects.error && (
            <p>所属一覧を確認できないため、すべての候補を表示できません。</p>
          )}
          <ul>
            {candidates.value
              ?.filter((n) =>
                n.title.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()),
              )
              .map((n) => {
                const linked = data.value?.some((row) => row.id === n.id);
                return (
                  <li key={n.id}>
                    <button
                      type="button"
                      disabled={busy || linked || projects.readonly(n.project_id)}
                      onClick={() => choose(n)}
                    >
                      {n.title}（{projects.name(n.project_id)}）{linked ? " 紐づけ済み" : ""}
                    </button>
                  </li>
                );
              })}
          </ul>
          {choice && (
            <div>
              <p>選択：{choice.title}</p>
              {choice.project_id !== scope && (
                <p>{inOtherProject(projects.name(scope), projects.name(choice.project_id))}</p>
              )}
              <button
                type="button"
                disabled={
                  !canWrite ||
                  busy ||
                  !!candidates.error ||
                  candidates.loading ||
                  projects.readonly(choice.project_id) ||
                  (all && projects.error)
                }
                onClick={() => void mutate(false, choice)}
              >
                紐づける
              </button>
            </div>
          )}
        </>
      )}
      {mode === "create" && (
        <>
          <button type="button" disabled={busy} onClick={back}>
            戻る
          </button>
          <p>
            所属：{projects.name(scope)} · {scope ? "一般ノート" : "未所属ノート"} ·
            下書き（正本化はノート詳細から行います）
          </p>
          <label>
            タイトル{" "}
            <input
              required
              value={title}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <br />
          <label>
            本文 <textarea value={body} disabled={busy} onChange={(e) => setBody(e.target.value)} />
          </label>
          {incident === "unknown" && (
            <p>
              {changed
                ? "内容が異なります。別のノートになります。"
                : "同じ内容で再試行すると前回と同じ文書 ID を使います。"}
            </p>
          )}
          {incident === "missing" && savedRequest && (
            <p>
              <Link to="/documents/$documentId" params={{ documentId: savedRequest.document_id }}>
                作成済みのノートを開く
              </Link>{" "}
              <button
                type="button"
                onClick={() => {
                  finishCreate();
                  say("");
                  setMode("pick");
                }}
              >
                既存ノートから確認する
              </button>
            </p>
          )}
          <button
            type="button"
            disabled={!canWrite || busy || (incident === "missing" && !changed)}
            onClick={() => void create()}
          >
            {(incident && changed) || incident === "mismatch"
              ? "別のノートとして作成"
              : incident === "unknown"
                ? "同じ内容で再試行"
                : "作成して紐づける"}
          </button>
        </>
      )}
    </Dialog>
  );
}
