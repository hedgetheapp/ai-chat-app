import { Link, useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { FullDateTime } from "../components/time";
import { CreateForm } from "./document-create-form";
import { useOpenNote } from "./document-detail-screen";
import {
  authorText,
  excerpt,
  type Filters,
  kindNames,
  listing,
  statusNames,
  visible,
} from "./documents-api";
import { Feedback, useResource } from "./resource";
import "./style.css";

const memory = new Map<string, { filters: Filters; top: number; focus: string }>();
const initial = (): Filters => ({ archived: false, status: "", kind: "", pinned: false });
export function DocumentList({
  project = null,
  name = "未所属",
  archivedProject = false,
}: {
  project?: string | null;
  name?: string;
  archivedProject?: boolean;
}) {
  const navigate = useNavigate();
  const hash = useLocation({ select: (l) => l.hash });
  const target = hash.startsWith("document-") ? hash.slice("document-".length) : null;
  const key = project ?? "",
    q = useSearch({ strict: false }) as {
      pinned?: number;
      fromProject?: string;
      fromTasks?: boolean;
    },
    openNote = useOpenNote();
  const [filters, F] = useState<Filters>(() => ({
    ...initial(),
    ...memory.get(key)?.filters,
    ...(q.pinned === 1 && project ? { pinned: true, archived: false } : {}),
  }));
  const [create, C] = useState(false);
  const box = useRef<HTMLDivElement>(null),
    focus = useRef(memory.get(key)?.focus ?? ""),
    top = useRef(memory.get(key)?.top ?? 0),
    restored = useRef(false);
  function patch(x: Partial<Filters>) {
    F((v) => ({ ...v, ...x }));
  }
  const load = useCallback(
    (s: AbortSignal) => listing(project, filters.archived || target !== null, s),
    [project, filters.archived, target],
  );
  const data = useResource(load);
  const match =
    target !== null &&
    data.value?.find((d) => d.project_id === project && encodeURIComponent(d.id) === target);
  useEffect(() => {
    if (!match || data.loading || data.error) return;
    void navigate({
      to: "/documents/$documentId",
      params: { documentId: match.id },
      search: project ? {} : { fromProject: q.fromProject, fromTasks: q.fromTasks },
      replace: true,
    });
  }, [match, data.loading, data.error, navigate, project, q.fromProject, q.fromTasks]);
  useEffect(() => {
    const remember = () => memory.set(key, { filters, top: top.current, focus: focus.current });
    remember();
    return () => {
      remember();
    };
  }, [key, filters]);
  useLayoutEffect(() => {
    if (!data.value || restored.current || !box.current) return;
    restored.current = true;
    box.current.scrollTop = top.current;
    Array.from(box.current.querySelectorAll<HTMLAnchorElement>("[data-doc]"))
      .find((a) => a.dataset.doc === focus.current)
      ?.focus({ preventScroll: true });
  }, [data.value]);
  if (create)
    return (
      <CreateForm locked={archivedProject} project={project} name={name} cancel={() => C(false)} />
    );
  const rows = visible(data.value ?? [], filters),
    total = (data.value ?? []).filter(
      (d) => (d.doc_status === "archived") === filters.archived,
    ).length;
  return (
    <section
      aria-labelledby="document-list-heading"
      className="doc doc-list doc-in-frame"
      ref={box}
      onScroll={(e) => {
        top.current = e.currentTarget.scrollTop;
      }}
    >
      <h2 id="document-list-heading" className="sr-only">
        {project ? `${name}のドキュメント` : "未所属ノート"}
      </h2>
      {target !== null && data.value && !data.loading && !data.error && !match && (
        <p role="status">この所属の一覧に指定された文書はありません。</p>
      )}
      <nav>
        {project ? (
          <Link to="/documents/unaffiliated" search={{ fromProject: project }}>
            未所属ノート
          </Link>
        ) : q.fromProject ? (
          <Link
            to="/projects/$projectId"
            params={{ projectId: q.fromProject }}
            search={{ tab: "documents" }}
          >
            プロジェクトへ戻る
          </Link>
        ) : q.fromTasks ? (
          <Link to="/tasks">タスク一覧へ戻る</Link>
        ) : (
          <Link to="/">メイン会話へ戻る</Link>
        )}
      </nav>
      {!archivedProject && !filters.archived && (
        <button type="button" onClick={() => C(true)}>
          新規ノートを作成
        </button>
      )}
      <div className="doc-filters">
        <fieldset className="doc-segments">
          <legend>表示対象</legend>
          {[false, true].map((a) => (
            <button
              type="button"
              key={String(a)}
              aria-pressed={filters.archived === a}
              onClick={() => patch({ archived: a })}
            >
              {a ? "アーカイブ済み" : "有効な文書"}
            </button>
          ))}
        </fieldset>
        <label className="doc-scope-select">
          表示対象
          <select
            value={filters.archived ? "archived" : "active"}
            onChange={(e) => patch({ archived: e.target.value === "archived" })}
          >
            <option value="active">有効な文書</option>
            <option value="archived">アーカイブ済み</option>
          </select>
        </label>
        {!filters.archived && (
          <label>
            状態
            <select value={filters.status} onChange={(e) => patch({ status: e.target.value })}>
              <option value="">すべて</option>
              {Object.entries(statusNames)
                .filter(([k]) => k !== "archived")
                .map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
            </select>
          </label>
        )}
        <label>
          種別
          <select value={filters.kind} onChange={(e) => patch({ kind: e.target.value })}>
            <option value="">すべて</option>
            {Object.entries(kindNames)
              .filter(
                ([k]) => k === "ai_artifact" || (project ? k !== "standalone" : k === "standalone"),
              )
              .map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
          </select>
        </label>
        {project && !filters.archived && (
          <label>
            <input
              type="checkbox"
              checked={filters.pinned}
              onChange={(e) => patch({ pinned: e.target.checked })}
            />
            自動参照のみ
          </label>
        )}
      </div>
      <Feedback {...data} retry={() => void data.refresh()} />
      {data.value && !rows.length && (
        <p>
          {total ? (
            <>
              条件に一致するドキュメントはありません{" "}
              <button type="button" onClick={() => F({ ...initial(), archived: filters.archived })}>
                絞り込みを解除
              </button>
            </>
          ) : filters.archived ? (
            "アーカイブ済みのドキュメントはありません"
          ) : project ? (
            "このプロジェクトのドキュメントはまだありません"
          ) : (
            "未所属ノートはまだありません"
          )}
        </p>
      )}
      <ul className="doc-index-rows">
        {rows.map((d) => {
          const summary = excerpt(d.content_md);
          return (
            <li className="doc-index-row" key={d.id}>
              <Link
                data-doc={d.id}
                to="/documents/$documentId"
                params={{ documentId: d.id }}
                search={project ? {} : { fromProject: q.fromProject, fromTasks: q.fromTasks }}
                onFocus={() => {
                  focus.current = d.id;
                }}
              >
                {d.title}
              </Link>{" "}
              <span className={`doc-badge ${d.doc_status}`}>{statusNames[d.doc_status]}</span>{" "}
              {d.doc_status === "proposal" && d.base_document_id && (
                <>
                  改訂案{" "}
                  <a href={`/documents/${encodeURIComponent(d.id)}/revision-review`}>比較・承認</a>
                </>
              )}{" "}
              {project && d.doc_status === "canonical" && !!d.is_pinned_context && "自動参照"}{" "}
              <button
                type="button"
                onClick={(e) => {
                  focus.current = d.id;
                  openNote(d.id, e.currentTarget);
                }}
              >
                ペインで開く
              </button>
              <p className="doc-meta">
                <span>{kindNames[d.doc_kind]}</span>
                <span>{authorText(d.author)}</span>
                <span>
                  更新 <FullDateTime value={d.updated_at} />
                </span>
              </p>
              {summary && <p className="doc-summary">{summary}</p>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
