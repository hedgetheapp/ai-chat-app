import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { useOpenJobDetail } from "../board/open-job-detail";
import { AbsoluteDate } from "../components/time";
import { members, Refusal } from "../tasks/api";
import { statuses } from "../tasks/types";
import { Dialog } from "./document-actions";
import {
  changeLink,
  type Doc,
  detail,
  relatedTasks,
  type TaskCandidate,
  taskCandidates,
} from "./documents-api";
import { countView } from "./g7-view-state";
import {
  archivedMessage,
  confirmArchived,
  conflictMessage,
  inOtherProject,
  updateTaskViews,
  useLinkProjects,
} from "./link-dialog";
import { LocalFailure, offlineReason, useOnline, useResource } from "./resource";

export function RelatedTasks({
  doc,
  openPicker,
  consumePicker,
}: {
  doc: Doc;
  openPicker?: boolean;
  consumePicker: () => void;
}) {
  const projects = useLinkProjects();
  const currentProjects = useRef(projects);
  currentProjects.current = projects;
  const online = useOnline();
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const openJob = useOpenJobDetail();
  const load = useCallback((signal: AbortSignal) => relatedTasks(doc.id, signal), [doc.id]);
  const data = useResource(load);
  const people = useResource(members);
  const [pick, setPick] = useState(false),
    [all, setAll] = useState(false),
    [finished, setFinished] = useState(false);
  const [owner, setOwner] = useState("all"),
    [title, setTitle] = useState("");
  const [choice, choose] = useState<TaskCandidate | null>(null);
  const [busy, setBusy] = useState(false),
    [stale, setStale] = useState(false),
    [message, say] = useState("");
  const [archivedElsewhere, setArchivedElsewhere] = useState(false);
  const lock = useRef(false);
  const addTrigger = useRef<HTMLButtonElement>(null);
  const loadCandidates = useCallback(
    (signal: AbortSignal) => (pick ? taskCandidates(signal) : Promise.resolve([])),
    [pick],
  );
  const candidates = useResource(loadCandidates);
  const archived = doc.doc_status === "archived" || archivedElsewhere;
  const canWrite =
    online &&
    !projects.readonly(doc.project_id) &&
    !data.error &&
    !data.loading &&
    !!data.value &&
    !stale;
  useEffect(() => {
    if (openPicker && !archived && canWrite) {
      setPick(true);
      consumePicker();
    }
  }, [openPicker, archived, canWrite, consumePicker]);
  function close() {
    if (lock.current) return;
    setPick(false);
    choose(null);
    requestAnimationFrame(() => addTrigger.current?.focus());
  }
  async function refresh() {
    const updated = await data.refresh();
    if (!updated) return;
    if (pick) await candidates.refresh();
    choose(null);
    setStale(false);
    say("最新の紐づけを取得しました");
  }
  async function submit(
    target: Pick<TaskCandidate, "id" | "revision" | "project_id" | "title">,
    remove: boolean,
  ) {
    if (
      !canWrite ||
      busy ||
      lock.current ||
      projects.readonly(target.project_id) ||
      !navigator.onLine ||
      (!remove && archived)
    )
      return;
    lock.current = true;
    setBusy(true);
    say("送信中…");
    try {
      if (remove) {
        const fresh = await detail(doc.id).catch(() => null);
        if (!active.current) return;
        if (
          !fresh ||
          !navigator.onLine ||
          currentProjects.current.readonly(fresh.project_id) ||
          currentProjects.current.readonly(target.project_id)
        ) {
          setStale(true);
          say("現在の状態を確認できないか閲覧専用のため解除しません。再読み込みしてください。");
          return;
        }
        setArchivedElsewhere(fresh.doc_status === "archived");
        if (fresh.doc_status === "archived" && !confirmArchived(fresh.title, target.title)) {
          say("解除を取り消しました。");
          return;
        }
      }
      const result = await changeLink(target.id, doc.id, target.revision, remove);
      updateTaskViews(result.task, result.listVersion);
      choose(null);
      setPick(false);
      if (!(await data.refresh())) setStale(true);
      say(remove ? "紐づけを解除しました" : "紐づけました");
    } catch (e) {
      if (e instanceof Refusal) {
        if (e.code === "revision_conflict") {
          setStale(true);
          say(conflictMessage);
        } else if (e.code === "document_archived") {
          setArchivedElsewhere(true);
          choose(null);
          setPick(false);
          say(archivedMessage);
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
  const name = (t: Pick<TaskCandidate, "owner_type" | "owner_member_id">) =>
    t.owner_type === "user"
      ? "清志"
      : (people.value?.find((p) => p.id === t.owner_member_id)?.name ?? "AI 担当");
  const observed = countView(data.value, {
    stale,
    loading: data.loading,
    error: !!data.error,
    busy,
    online,
  });
  return (
    <section id="related-tasks" aria-label="関連タスク">
      <h2>
        このノートに紐づくタスク{observed.current ? `（${observed.count}）` : "（件数未確認）"}
      </h2>
      <LocalFailure label="関連タスク" {...data} retry={() => void refresh()} />
      {!online && !pick && <p>{offlineReason}</p>}
      {!pick && <p role="status">{message}</p>}
      {projects.readonly(doc.project_id) && <p>所属プロジェクトの状態により閲覧専用です。</p>}
      {stale && (
        <button type="button" disabled={busy} onClick={() => void refresh()}>
          再読み込み
        </button>
      )}
      {observed.retained && (
        <p>
          以下は前回取得時の記録です（現在の件数・紐づけは未確認）。前回 {data.value?.length}件。
        </p>
      )}
      {observed.current && observed.count === 0 && <p>紐づいているタスクはありません</p>}
      <ul>
        {data.value?.map((t) => (
          <li className="doc-task-card" key={t.id}>
            {t.owner_type === "user" ? (
              <Link
                to="/tasks"
                search={{ focusTask: t.id, taskDay: t.scheduled_date ?? "undated" }}
              >
                {t.title}
              </Link>
            ) : t.linked_job_id ? (
              <button
                type="button"
                onClick={(e) => {
                  if (t.linked_job_id) openJob(t.linked_job_id, t.title, e.currentTarget);
                }}
              >
                {t.title}
              </button>
            ) : t.project_id && t.owner_member_id ? (
              <Link
                to="/projects/$projectId"
                params={{ projectId: t.project_id }}
                search={{ tab: "board" }}
                hash={`linked-task:${encodeURIComponent(t.owner_member_id)}:${encodeURIComponent(t.id)}`}
              >
                {t.title}
              </Link>
            ) : (
              <>{t.title}（移動先を確認できません）</>
            )}{" "}
            <span className="doc-task-state">
              {statuses[t.task_status]}
              {(t.owner_type === "user" ||
                t.linked_job_id ||
                (t.project_id && t.owner_member_id)) && <span aria-hidden="true"> ›</span>}
            </span>{" "}
            担当：{name(t)} ·{" "}
            {t.scheduled_date ? <AbsoluteDate value={t.scheduled_date} /> : "日付未指定"} ·{" "}
            {projects.name(t.project_id)}
            {t.project_id !== doc.project_id && " · 別所属"}
            {t.link_type === "ai_generated" && " · AI 整理で追加"}{" "}
            <button
              type="button"
              disabled={!canWrite || busy || projects.readonly(t.project_id)}
              onClick={() => void submit(t, true)}
            >
              解除
            </button>
          </li>
        ))}
      </ul>
      {!archived && (
        <button
          ref={addTrigger}
          type="button"
          disabled={!canWrite || busy}
          onClick={() => setPick(true)}
        >
          既存タスクを紐づける
        </button>
      )}
      {pick && !archived && (
        <Dialog title="既存タスクを紐づける" close={close} className="doc-link-dialog">
          <button
            className="doc-dialog-x"
            type="button"
            aria-label="閉じる"
            disabled={busy}
            onClick={close}
          >
            ×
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
            担当{" "}
            <select
              value={owner}
              onChange={(e) => {
                setOwner(e.target.value);
                choose(null);
              }}
            >
              <option value="all">すべて</option>
              <option value="user">清志</option>
              <option value="ai_member">AI 担当</option>
            </select>
          </label>{" "}
          <label>
            完了表示{" "}
            <select
              value={finished ? "all" : "open"}
              onChange={(e) => {
                setFinished(e.target.value === "all");
                choose(null);
              }}
            >
              <option value="open">未完了のみ</option>
              <option value="all">完了・取り消しを含む</option>
            </select>
          </label>{" "}
          <label>
            タイトル絞り込み{" "}
            <input
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                choose(null);
              }}
            />
          </label>
          {!online && <p>{offlineReason}</p>}
          {message && <p role="status">{message}</p>}
          {stale && (
            <button type="button" disabled={busy} onClick={() => void refresh()}>
              再読み込み
            </button>
          )}
          <LocalFailure
            label="タスク候補"
            {...candidates}
            retry={() => void candidates.refresh()}
          />
          <ul>
            {candidates.value
              ?.filter(
                (t) =>
                  (all || t.project_id === doc.project_id) &&
                  (owner === "all" || owner === t.owner_type) &&
                  (finished || (t.status !== "done" && t.status !== "cancelled")) &&
                  t.title.toLocaleLowerCase().includes(title.trim().toLocaleLowerCase()),
              )
              .map((t) => {
                const linked = data.value?.some((x) => x.id === t.id);
                return (
                  <li key={t.id}>
                    <button
                      type="button"
                      disabled={busy || linked || projects.readonly(t.project_id)}
                      onClick={() => choose(t)}
                    >
                      {t.title}（{projects.name(t.project_id)}／{name(t)}）
                      {linked
                        ? observed.current
                          ? " 紐づけ済み"
                          : " 前回の紐づけ（現状未確認）"
                        : ""}
                    </button>
                  </li>
                );
              })}
          </ul>
          {choice && (
            <>
              {choice.project_id !== doc.project_id && (
                <p>
                  {inOtherProject(projects.name(choice.project_id), projects.name(doc.project_id))}
                </p>
              )}
              <button
                type="button"
                disabled={
                  busy ||
                  !canWrite ||
                  candidates.loading ||
                  !!candidates.error ||
                  projects.readonly(choice.project_id)
                }
                onClick={() => void submit(choice, false)}
              >
                紐づける
              </button>
            </>
          )}
        </Dialog>
      )}
    </section>
  );
}
