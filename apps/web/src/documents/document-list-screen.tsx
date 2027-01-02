import { Link, useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { Pin, Sparkles } from "lucide-react";
import {
  type MouseEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CreateForm } from "./document-create-form";
import {
  createDocumentListUpdates,
  type Doc,
  type Filters,
  formatNoteDateTime,
  listing,
  visible,
} from "./documents-api";
import { useNoteSource } from "./note-move";
import { ordinary } from "./note-move-core";
import { Feedback, useResource } from "./resource";
import "./style.css";

const memory = new Map<string, { filters: Filters; top: number; focus: string }>();
const initial = (): Filters => ({ archived: false, query: "" });
/** A selection intent, not an authorization, save or ownership proof. */
export type NoteSelectionIntent = {
  id: string;
  project: string | null;
  revision: number;
  reason: "initial" | "row" | "hash" | "created";
};

type ListRow = { id: string; revision: number };
export type CentralListSnapshot = {
  generation: number;
  rows: readonly ListRow[] | null;
  // Only for an already-open editor: a named change to another ID does not
  // revoke this row. Never use these rows for a selection, creation or move.
  unaffectedEditors?: readonly ListRow[];
};
type SelectionMode = {
  createdInPlace?: boolean;
  selectedId: string | null;
  onSelect: (intent: NoteSelectionIntent) => void;
  onSnapshot?: (snapshot: CentralListSnapshot) => void;
  enabled?: boolean;
  deniedIds?: ReadonlySet<string>;
  canCreate?: () => boolean;
  canMove?: (id: string) => boolean;
  onRelease?: (id: string) => void;
};

type ListProps = {
  project?: string | null;
  name?: string;
  archivedProject?: boolean;
  selection?: SelectionMode;
};
export function DocumentList(props: ListProps) {
  // Memory belongs to the list owner even if the router reuses the same component.
  return <DocumentListContents key={props.project ?? ""} {...props} />;
}
function DocumentListContents({
  project = null,
  name = "未所属",
  archivedProject = false,
  selection,
}: ListProps) {
  const source = useNoteSource();
  const navigate = useNavigate();
  const hash = useLocation({ select: (l) => l.hash });
  const target = hash.startsWith("document-") ? hash.slice("document-".length) : null;
  const key = project ?? "",
    q = useSearch({ strict: false }) as {
      pinned?: number;
      fromProject?: string;
      fromTasks?: boolean;
    };
  const [filters, F] = useState<Filters>(() => ({
    ...initial(),
    ...memory.get(key)?.filters,
  }));
  const [create, C] = useState(false);
  const opening = useRef<string | null>(null);
  const [createNotice, setCreateNotice] = useState("");
  const box = useRef<HTMLDivElement>(null),
    focus = useRef(memory.get(key)?.focus ?? ""),
    top = useRef(memory.get(key)?.top ?? 0),
    restored = useRef(false);
  function patch(x: Partial<Filters>) {
    F((v) => ({ ...v, ...x }));
  }
  // One gate per mounted list owner, including its manual/initial/segment reads.
  const [updates] = useState(createDocumentListUpdates);
  const selectionRef = useRef(selection);
  useLayoutEffect(() => {
    selectionRef.current = selection;
  }, [selection]);
  const serial = useRef(0);
  const confirmedList = useRef<{ generation: number; key: string; docs: Doc[] } | null>(null);
  const readKey = JSON.stringify([project, filters.archived, target]);
  const retained = useRef<{ key: string; rows: readonly ListRow[] } | null>(null);
  const namedReload = useRef(false);
  const invalidate = useCallback((keepUnaffected = false) => {
    if (!keepUnaffected) retained.current = null;
    confirmedList.current = null;
    const generation = ++serial.current;
    selectionRef.current?.onSnapshot?.({
      generation,
      rows: null,
      unaffectedEditors: retained.current?.rows,
    });
    return generation;
  }, []);
  const load = useCallback(
    async (s: AbortSignal) => {
      const generation = invalidate(namedReload.current && retained.current?.key === readKey);
      namedReload.current = false;
      let docs: Doc[];
      try {
        docs = await updates.read(() =>
          listing(project, filters.archived || target !== null, s, { includeBody: false }),
        );
      } finally {
        // No carry-forward on failure, malformed proof, or an unscoped refresh.
        if (!s.aborted && serial.current === generation) retained.current = null;
      }
      if (
        !s.aborted &&
        serial.current === generation &&
        docs.every((d) => d.project_id === project) &&
        new Set(docs.map((d) => d.id)).size === docs.length
      ) {
        confirmedList.current = { generation, key: readKey, docs };
      }
      return docs;
    },
    [project, filters.archived, target, updates, readKey, invalidate],
  );
  const data = useResource(load);
  const currentRefresh = useRef(data.refresh);
  useLayoutEffect(() => {
    currentRefresh.current = data.refresh;
  }, [data.refresh]);
  useLayoutEffect(() => {
    if (create) return;
    const onChanged = (event: Event) => {
      const changed: unknown = (event as CustomEvent<{ id?: unknown }>).detail?.id;
      if (!selectionRef.current?.onSnapshot || typeof changed !== "string") return;
      const last = confirmedList.current;
      const rows =
        last?.key === readKey
          ? last.docs
              .filter((d) => ordinary(d, { id: d.id, project }))
              .map(({ id, revision }) => ({ id, revision }))
          : retained.current?.key === readKey
            ? retained.current.rows
            : [];
      retained.current = { key: readKey, rows: rows.filter((row) => row.id !== changed) };
      invalidate(true);
    };
    window.addEventListener("notes:document-updated", onChanged);
    const stop = updates.listen(window, () => {
      namedReload.current = true;
      try {
        return currentRefresh.current();
      } finally {
        namedReload.current = false;
      }
    });
    return () => {
      stop();
      window.removeEventListener("notes:document-updated", onChanged);
    };
  }, [create, updates, invalidate, readKey, project]);
  const match =
    target !== null &&
    data.value?.find((d) => d.project_id === project && encodeURIComponent(d.id) === target);
  useEffect(() => {
    if (selection || !match || data.loading || data.error) return;
    void navigate({
      to: "/documents/$documentId",
      params: { documentId: match.id },
      search: project ? {} : { fromProject: q.fromProject, fromTasks: q.fromTasks },
      replace: true,
    });
  }, [match, data.loading, data.error, navigate, project, q.fromProject, q.fromTasks, selection]);
  // Selection mode never infers authority from the list. The parent may decline
  // any intent (dirty editor, loss of scope, another owner, etc.).
  const rows = useMemo(() => visible(data.value ?? [], filters), [data.value, filters]);
  const initialOffered = useRef(false);
  const hashObserved = useRef<string | null>(null);
  const hashOffered = useRef<string | null>(null);
  const boundSelection = !!selection?.onSnapshot;
  const proof = confirmedList.current;
  const fresh =
    !!data.value &&
    !data.loading &&
    !data.error &&
    !create &&
    (!boundSelection || (proof?.key === readKey && proof.docs === data.value));
  const unaffectedEditors =
    !fresh && !create && !data.error && retained.current?.key === readKey
      ? retained.current.rows
      : undefined;
  const snapshotSink = selection?.onSnapshot;
  useLayoutEffect(() => {
    if (!snapshotSink) return;
    snapshotSink({
      generation: proof?.generation ?? serial.current,
      unaffectedEditors,
      rows:
        fresh && proof
          ? proof.docs
              .filter((d) => ordinary(d, { id: d.id, project }))
              .map(({ id, revision }) => ({ id, revision }))
          : null,
    });
  }, [snapshotSink, proof, fresh, project, unaffectedEditors]);
  const displayRows = boundSelection && !fresh ? [] : rows;
  const selectable = (d: Doc) => !archivedProject && ordinary(d, { id: d.id, project });
  const intent = (d: Doc, reason: NoteSelectionIntent["reason"]): NoteSelectionIntent => ({
    id: d.id,
    project,
    revision: d.revision,
    reason,
  });
  useEffect(() => {
    if (hashObserved.current !== target) {
      hashObserved.current = target;
      hashOffered.current = null;
    }
    if (!selection || selection.enabled === false || archivedProject || data.error) {
      opening.current = null;
      return;
    }
    if (!fresh) return;
    if (opening.current !== null) {
      const id = opening.current;
      opening.current = null;
      initialOffered.current = true;
      hashOffered.current = target;
      const created = proof?.docs.find((doc) => doc.id === id);
      if (created && !selection.deniedIds?.has(id) && ordinary(created, { id, project })) {
        selection.onSelect({ id, project, revision: created.revision, reason: "created" });
      } else
        setCreateNotice(
          "保存済みですが、この所属の通常ノートとして確認できないため開いていません。",
        );
      return;
    }
    if (target !== null) {
      if (hashOffered.current === target || !match || !ordinary(match, { id: match.id, project }))
        return;
      hashOffered.current = target;
      initialOffered.current = true;
      selection.onSelect({ id: match.id, project, revision: match.revision, reason: "hash" });
    } else {
      if (initialOffered.current || selection.selectedId !== null) return;
      const first = boundSelection ? rows.find((d) => ordinary(d, { id: d.id, project })) : rows[0];
      if (!first || !ordinary(first, { id: first.id, project })) return;
      initialOffered.current = true;
      selection.onSelect({ id: first.id, project, revision: first.revision, reason: "initial" });
    }
  }, [
    target,
    selection,
    fresh,
    archivedProject,
    match,
    project,
    rows,
    boundSelection,
    proof,
    data.error,
  ]);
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
      <CreateForm
        locked={archivedProject || selection?.enabled === false}
        onOpenCreated={
          selection?.createdInPlace
            ? (id) => {
                opening.current = id;
                invalidate();
                C(false);
                void data.refresh();
              }
            : undefined
        }
        project={project}
        name={name}
        cancel={() => {
          C(false);
          if (boundSelection) void data.refresh();
        }}
      />
    );
  const total = (data.value ?? []).filter(
    (d) => (d.doc_status === "archived") === filters.archived,
  ).length;
  return (
    <section
      className="doc doc-list"
      ref={box}
      onScroll={(e) => {
        top.current = e.currentTarget.scrollTop;
      }}
    >
      <h1>{project ? `${name}のドキュメント` : "未所属ノート"}</h1>
      {target !== null && data.value && !data.loading && !data.error && !match && (
        <p role="status">この所属の一覧に指定された文書はありません。</p>
      )}
      {createNotice && <p role="status">{createNotice}</p>}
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
        <button
          type="button"
          onClick={() => {
            if (selection?.canCreate?.() === false) return;
            opening.current = null;
            setCreateNotice("");
            if (boundSelection) invalidate();
            C(true);
          }}
        >
          新規ノートを作成
        </button>
      )}
      <div className="doc-filters">
        <label className="doc-search">
          <span>タイトル検索</span>
          <input
            type="search"
            value={filters.query}
            onChange={(e) => patch({ query: e.target.value })}
          />
        </label>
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
      </div>
      <Feedback {...data} retry={() => void data.refresh()} />
      {boundSelection && !fresh && !data.loading && !data.error && (
        <button type="button" onClick={() => void data.refresh()}>
          一覧を再確認
        </button>
      )}
      {data.value && (!boundSelection || fresh) && !rows.length && (
        <p>
          {total ? (
            <>
              条件に一致するドキュメントはありません{" "}
              <button type="button" onClick={() => patch({ query: "" })}>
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
      <ul className="doc-list-rows">
        {displayRows.map((d) => {
          if (selection?.deniedIds?.has(d.id))
            return (
              <li key={d.id} className="doc-result-row">
                ノートの内容を確認できません
              </li>
            );
          const aiReferenceOn =
            !!d.project_id && d.doc_status === "canonical" && d.is_pinned_context === 1;
          const sourceAttrs = source({
            id: d.id,
            project,
            pane: "center",
            valid: () =>
              !data.loading &&
              !data.error &&
              !archivedProject &&
              !filters.archived &&
              ordinary(d, { id: d.id, project }) &&
              selection?.canMove?.(d.id) !== false,
            permit: (fn) => (selection?.canMove?.(d.id) !== false ? fn() : undefined),
            release: () => {
              /* Existing move core invokes release only after adoption. */
              selection?.onRelease?.(d.id);
            },
          });
          const inPlace = !!selection && selectable(d);
          const selected = inPlace && fresh && selection?.selectedId === d.id;
          const handleSelection = (event: MouseEvent<HTMLAnchorElement>) => {
            if (
              sourceAttrs &&
              "onClick" in sourceAttrs &&
              typeof sourceAttrs.onClick === "function"
            )
              sourceAttrs.onClick(event);
            if (
              event.defaultPrevented ||
              event.button !== 0 ||
              event.altKey ||
              event.ctrlKey ||
              event.metaKey ||
              event.shiftKey
            )
              return;
            event.preventDefault();
            if (!fresh || !selection || selection.enabled === false) return;
            initialOffered.current = true;
            selection.onSelect(intent(d, "row"));
          };
          return (
            <li key={d.id} className="doc-result-row">
              <Link
                {...sourceAttrs}
                {...(inPlace
                  ? {
                      onClick: handleSelection,
                      "aria-current": selected ? ("true" as const) : undefined,
                      "data-note-selected": selected ? "true" : undefined,
                    }
                  : {})}
                className="note-list-main"
                data-doc={d.id}
                to="/documents/$documentId"
                params={{ documentId: d.id }}
                search={project ? {} : { fromProject: q.fromProject, fromTasks: q.fromTasks }}
                onFocus={() => {
                  focus.current = d.id;
                }}
              >
                <span className="note-list-title">{d.title}</span>
                <span className="note-list-byline">
                  <span aria-hidden="true" className="note-list-avatar">
                    ?
                  </span>
                  <span className="note-list-author">更新者不明</span>
                  <span aria-hidden="true"> ・ </span>
                  <span className="note-list-time">{formatNoteDateTime(d.updated_at)}</span>
                </span>
              </Link>
              {d.doc_status === "proposal" &&
                (d.base_document_id ? (
                  <a
                    className="note-list-review"
                    href={`/documents/${encodeURIComponent(d.id)}/revision-review`}
                  >
                    改訂案 比較・承認
                  </a>
                ) : (
                  <span className="note-list-review">提案</span>
                ))}
              {(d.is_favorite === 1 || aiReferenceOn) && (
                <span className="note-list-icons">
                  {d.is_favorite === 1 && (
                    <span role="img" aria-label="ピン留め" title="ピン留め">
                      <Pin size={14} fill="currentColor" aria-hidden="true" />
                    </span>
                  )}
                  {aiReferenceOn && (
                    <span role="img" aria-label="AI参照" title="AI参照">
                      <Sparkles size={14} aria-hidden="true" />
                    </span>
                  )}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
