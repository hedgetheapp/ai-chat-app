import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { type MouseEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FullDateTime } from "../components/time";
import { useProjects } from "../frame";
import { useRegisterUnsavedChanges, useUnsavedChanges } from "../frame/unsaved-changes-context";
import { Refusal } from "../tasks/api";
import { useWindows, type WindowContentProps } from "../windows";
import { Actions, Dialog } from "./document-actions";
import { CreateForm, useDocumentLeave } from "./document-create-form";
import { Editor, type Position } from "./document-editor";
import { DocumentMarkdown as Markdown } from "./document-markdown";
import {
  authorText,
  changes,
  type Detail,
  detail,
  docPath,
  kindNames,
  statusNames,
  write,
} from "./documents-api";
import { RelatedTasks } from "./related-tasks";
import { Feedback, useResource } from "./resource";
import { RevisionPeek } from "./revision-review-screen";
import { approvalNotices } from "./revision-state";
import "./style.css";

type Draft = {
  base: Detail;
  title: string;
  body: string;
  state: "normal" | "conflict" | "archived" | "unknown";
};
type Session = { draft: Draft | null; pos: Position; scroll: number };
const handoffs = new Map<string, Session>();
export function useOpenNote() {
  const wm = useWindows();
  return (id: string, trigger: HTMLElement) =>
    wm.open({
      target: { kind: "note", id },
      title: "ノート詳細",
      triggerElement: trigger,
      renderContent: (c) => <DocumentDetail key={id} id={id} content={c} />,
    });
}
export function DetailRoute() {
  const { documentId } = useParams({ from: "/documents/$documentId" });
  return <DocumentDetail key={documentId} id={documentId} />;
}
function primary(e: MouseEvent<HTMLAnchorElement>) {
  return e.button === 0 && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;
}
function Related({ id, inside, children }: { id: string; inside: boolean; children: ReactNode }) {
  const open = useOpenNote();
  return (
    <Link
      to="/documents/$documentId"
      params={{ documentId: id }}
      onClick={(e) => {
        if (inside && primary(e)) {
          e.preventDefault();
          open(id, e.currentTarget);
        }
      }}
    >
      {children}
    </Link>
  );
}
function Back({ project, content }: { project?: string | null; content?: WindowContentProps }) {
  const origin = useSearch({ strict: false }) as { fromProject?: string; fromTasks?: boolean };
  const wm = useWindows(),
    nav = useNavigate();
  const route = project
    ? {
        to: "/projects/$projectId" as const,
        params: { projectId: project },
        search: { tab: "documents" as const },
      }
    : {
        to: "/documents/unaffiliated" as const,
        search: { fromProject: origin.fromProject, fromTasks: origin.fromTasks },
      };
  return (
    <Link
      {...route}
      onClick={(e) => {
        if (content && primary(e)) {
          e.preventDefault();
          wm.requestClose(content.windowKey, () => void nav(route));
        }
      }}
    >
      一覧に戻る
    </Link>
  );
}
export function DocumentDetail({
  id,
  content,
  companionTarget,
}: {
  id: string;
  content?: WindowContentProps;
  companionTarget?: HTMLElement | null;
}) {
  const confirmed = useRef<Detail | null>(null);
  const unverifiedPatch = useRef(false);
  const load = useCallback(
      async (s: AbortSignal) => {
        const next = await detail(id, s);
        const prior = confirmed.current;
        if (prior?.id === id && next.revision < prior.revision)
          throw new Error("確認済みの版より古い応答です");
        if (!s.aborted) {
          confirmed.current = next;
          unverifiedPatch.current = false;
        }
        return next;
      },
      [id],
    ),
    data = useResource(load),
    doc = data.value,
    projects = useProjects(),
    project = projects.projects.find((p) => p.id === doc?.project_id);
  const readOnly =
    !doc ||
    doc.doc_status === "archived" ||
    (!!doc.project_id && (project?.status !== "active" || projects.isLoading || projects.error));
  const dirtyIds = useUnsavedChanges().dirtyIds;
  const wm = useWindows(),
    nav = useNavigate(),
    openNote = useOpenNote(),
    root = useRef<HTMLElement>(null);
  const [session] = useState<Session>(
    () => handoffs.get(id) ?? { draft: null, pos: { a: 0, z: 0, top: 0 }, scroll: 0 },
  );
  const [editOpen, setEditOpen] = useState(true);
  const [panelChoice, pickPanel] = useState("");
  const [savedDraft, setDraft] = useState<Draft | null>(session.draft),
    [latest, peek] = useState<Detail | null>(null),
    [busy, B] = useState(false),
    [message, M] = useState(""),
    [copyNew, C] = useState(false);
  // Virtual untouched draft follows the last confirmed read; no write or dirty flag on open.
  const draft: Draft | null =
    savedDraft ??
    (doc && !readOnly && !data.error && editOpen
      ? { base: doc, title: doc.title, body: doc.content_md, state: "normal" }
      : null);
  const [notice] = useState(() => (content ? undefined : approvalNotices.get(id)));
  const [openRelated, setOpenRelated] = useState(false);
  const consumeRelated = useCallback(() => setOpenRelated(false), []);
  useEffect(() => {
    if (notice) approvalNotices.delete(id);
  }, [id, notice]);
  const lock = useRef(false),
    transfer = useRef(false),
    live = useRef(true),
    saveRef = useRef<() => Promise<boolean>>(async () => false);
  const dirty = !!draft && Object.keys(changes(draft.base, draft.title, draft.body)).length > 0;
  function change(d: Draft | null) {
    session.draft = d;
    setDraft(d);
  }
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const loaded = !!doc;
  useEffect(() => {
    if (!loaded) return;
    if (root.current) root.current.scrollTop = session.scroll;
    if (handoffs.get(id) === session) handoffs.delete(id);
  }, [loaded, id, session]);
  const copyPane = copyNew && draft && doc ? content : undefined;
  // Only the visible form owns the host key; the original draft still exists behind it.
  useRegisterUnsavedChanges((!copyPane && content?.dirtyId) || `s18:${id}`, dirty);
  const leave = useDocumentLeave(
    () => dirty && !transfer.current && !copyNew,
    () => save(),
    !content && !copyNew,
  );
  const register = copyPane ? undefined : content?.registerSaveHandler;
  useEffect(() => register?.(() => saveRef.current()), [register]);
  async function save(snapshot?: Detail) {
    if (
      !draft ||
      readOnly ||
      data.error ||
      lock.current ||
      !draft.title.trim() ||
      draft.state === "archived"
    )
      return false;
    if (!snapshot && (draft.state !== "normal" || doc?.revision !== draft.base.revision))
      return false;
    const base = snapshot ?? draft.base,
      payload = changes(base, draft.title, draft.body);
    if (!Object.keys(payload).length) {
      change(null);
      return true;
    }
    lock.current = true;
    B(true);
    M("");
    peek(null);
    try {
      const saved = await write(
        docPath(id),
        "PATCH",
        { expected_revision: base.revision, ...payload },
        id,
      );
      if (!live.current) return false;
      const latestKnown = confirmed.current ?? base;
      const next =
        latestKnown.revision > saved.revision ? latestKnown : { ...latestKnown, ...saved };
      confirmed.current = next;
      unverifiedPatch.current = true;
      data.adopt(next);
      change(null);
      M("保存しました");
      await data.refresh();
      return true;
    } catch (e) {
      if (!live.current) return false;
      if (e instanceof Refusal) {
        if (e.code === "revision_conflict") {
          change({ ...draft, state: "conflict" });
          void data.refresh();
        } else if (e.code === "document_archived") {
          change({ ...draft, state: "archived" });
          void data.refresh();
        } else M(`保存できませんでした：${e.code}`);
      } else {
        change({ ...draft, state: "unknown" });
        M("保存できたか確認できません。最新の内容を確認してください");
      }
      return false;
    } finally {
      lock.current = false;
      if (live.current) B(false);
    }
  }
  saveRef.current = () => save();
  const conflict =
    draft &&
    (draft.state === "conflict" ||
      doc?.revision !== draft.base.revision ||
      draft.state === "unknown");
  const archived = draft && (doc?.doc_status === "archived" || draft.state === "archived");
  const missing =
    !unverifiedPatch.current && data.error instanceof Refusal && data.error.status === 404;
  if (missing && !draft)
    return (
      <section className="doc">
        <p>指定されたドキュメントが見つかりません</p>
        <Back project={doc?.project_id} content={content} />
      </section>
    );
  if (!doc) return <Feedback {...data} retry={() => void data.refresh()} />;
  if (copyNew && draft)
    return (
      <CreateForm
        project={doc.project_id}
        locked={!!doc.project_id && (project?.status !== "active" || !!projects.error)}
        name={project?.name ?? "未所属"}
        seed={draft}
        pane={copyPane}
        transferred={() => {
          transfer.current = true;
        }}
        cancel={() => {
          transfer.current = false;
          C(false);
        }}
      />
    );
  function switchForm(button: HTMLElement) {
    if (!doc || busy) return;
    if (
      !content &&
      wm.windows.some((w) => w.key === `note:${id}` || dirtyIds.has(`window:${w.key}`))
    ) {
      M("開いているペインを保存または閉じてから切り替えてください");
      return;
    }
    handoffs.set(id, session);
    transfer.current = true;
    if (content) {
      wm.close(content.windowKey);
      void nav({ to: "/documents/$documentId", params: { documentId: id } });
    } else {
      openNote(id, button);
      void (doc.project_id
        ? nav({
            to: "/projects/$projectId",
            params: { projectId: doc.project_id },
            search: { tab: "documents" },
          })
        : nav({ to: "/documents/unaffiliated" }));
    }
  }
  const proposals = doc.doc_status === "canonical" ? doc.pending_revisions : undefined;
  const selectedProposal =
    proposals?.find((x) => x.id === panelChoice) ??
    (proposals?.length === 1 ? proposals[0] : undefined);
  const companion = (
    <div className={companionTarget ? "doc doc-companion" : "doc-companion"}>
      {companionTarget && proposals && proposals.length > 1 && (
        <label>
          比較する改訂案
          <select value={selectedProposal?.id ?? ""} onChange={(e) => pickPanel(e.target.value)}>
            <option value="">選択してください</option>
            {proposals.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
        </label>
      )}
      {companionTarget && selectedProposal && (
        <RevisionPeek
          key={selectedProposal.id}
          proposalId={selectedProposal.id}
          baseId={doc.id}
          baseRevision={doc.revision}
          projectId={doc.project_id}
          baseWitness={doc}
          enabled={
            !busy &&
            !data.loading &&
            !data.error &&
            !unverifiedPatch.current &&
            !conflict &&
            !archived &&
            doc.doc_status === "canonical"
          }
        />
      )}
      <RelatedTasks doc={doc} openPicker={openRelated} consumePicker={consumeRelated} />
    </div>
  );
  return (
    <section
      className="doc doc-detail"
      ref={root}
      onScroll={(e) => {
        session.scroll = e.currentTarget.scrollTop;
      }}
    >
      {leave.dialog}
      {notice && (
        <aside aria-label="承認完了">
          <p>
            承認しました。この文書が新しい正本です。タスクへのリンク {notice.tasks}{" "}
            件は旧版に残ります。{notice.pinOmitted && "この正本の自動参照は OFF です。"}
          </p>
          <Link to="/documents/$documentId" params={{ documentId: notice.previous }}>
            アーカイブされた旧版を確認する
          </Link>{" "}
          {notice.pinOmitted && (
            <button
              type="button"
              onClick={() => {
                const target = root.current?.querySelector<HTMLElement>('[role="switch"]');
                target?.scrollIntoView({ block: "center" });
                target?.focus({ preventScroll: true });
              }}
            >
              自動参照を再指定する
            </button>
          )}{" "}
          {notice.tasks > 0 && (
            <button type="button" onClick={() => setOpenRelated(true)}>
              旧版のリンクを確認し、既存タスクを紐づける
            </button>
          )}
        </aside>
      )}
      <nav>
        <Back project={doc.project_id} content={content} />{" "}
        <button type="button" disabled={busy} onClick={(e) => switchForm(e.currentTarget)}>
          {content ? "専用画面で開く" : "ペインで開く"}
        </button>
      </nav>
      <Feedback {...data} retry={() => void data.refresh()} />
      {doc.doc_status === "archived" && (
        <aside>
          この文書はアーカイブされています（本文は編集できません。既存のタスクリンクは確認・解除できます）{" "}
          {doc.latest_canonical_document_id || doc.successor_document_id ? (
            <Related
              inside={!!content}
              id={doc.latest_canonical_document_id ?? doc.successor_document_id ?? id}
            >
              {doc.latest_canonical_document_id
                ? "後継の正本を開く"
                : "後継の文書を開く（現在は正本ではありません）"}
            </Related>
          ) : null}
        </aside>
      )}
      {doc.doc_status === "proposal" && doc.base_document_id && (
        <aside>
          正本の改訂案です{" "}
          <a href={`/documents/${encodeURIComponent(id)}/revision-review`}>
            現在の正本と比較・承認
          </a>
        </aside>
      )}
      <header>
        <div className="doc-meta-bar">
          <span className={`doc-badge ${doc.doc_status}`}>{statusNames[doc.doc_status]}</span>
          <span>作成：{authorText(doc.author)}</span>
          {!!doc.project_id && doc.doc_status === "canonical" && !!doc.is_pinned_context && (
            <span className="doc-pin">📌 自動参照中</span>
          )}
        </div>
        <div className="doc-title-row">
          <h1>{doc.title}</h1>
          {proposals?.length === 1 && proposals[0] && (
            <Link
              className="doc-proposal-pill"
              to="/documents/$documentId/revision-review"
              params={{ documentId: proposals[0].id }}
            >
              改訂案 1件 ›
            </Link>
          )}
          {proposals && proposals.length > 1 && (
            <details>
              <summary className="doc-proposal-pill">改訂案 {proposals.length}件 ›</summary>
              <ul>
                {proposals.map((p) => (
                  <li key={p.id}>
                    <Link to="/documents/$documentId/revision-review" params={{ documentId: p.id }}>
                      {p.title}
                    </Link>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      </header>
      <small>
        {kindNames[doc.doc_kind]} · {project?.name ?? doc.project_id ?? "未所属"}
      </small>
      <p>
        作成 <FullDateTime value={doc.created_at} /> · 更新 <FullDateTime value={doc.updated_at} />
      </p>
      {doc.doc_status === "canonical" && doc.base_document && (
        <Related inside={!!content} id={doc.base_document.id}>
          改訂前の旧版（{statusNames[doc.base_document.doc_status]}）を開く
        </Related>
      )}
      <Actions
        doc={doc}
        readonly={!!readOnly || dirty || !!archived || !!conflict || !!missing || !!data.error}
        refresh={data.refresh}
      />
      {!draft ? (
        <>
          {!readOnly && !data.error && (
            <button
              type="button"
              onClick={() => {
                setEditOpen(true);
                change({ base: doc, title: doc.title, body: doc.content_md, state: "normal" });
                M("");
              }}
            >
              編集
            </button>
          )}
          {doc.content_md ? <Markdown content={doc.content_md} /> : <p>本文はまだありません</p>}
        </>
      ) : (
        <>
          {archived ? (
            <aside>
              この文書は編集中にアーカイブされたため保存できません。編集中の内容は保持しています。
              {(!doc.project_id || (project?.status === "active" && !projects.error)) && (
                <button type="button" onClick={() => C(true)}>
                  コピーして新規ノートとして保存
                </button>
              )}
            </aside>
          ) : readOnly ? (
            <p>プロジェクトは閲覧専用です。</p>
          ) : null}
          {conflict && !archived && (
            <aside>
              この文書は編集中に別の操作で更新されたか、保存結果が未確認です。
              <button
                type="button"
                onClick={async () => {
                  const d = await data.refresh();
                  if (d && live.current) peek(d);
                }}
              >
                最新の内容を確認する
              </button>
              <button
                type="button"
                onClick={() =>
                  void navigator.clipboard
                    .writeText(draft.body)
                    .catch(() => M("コピーできませんでした"))
                }
              >
                編集中の本文をコピー
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  if (!window.confirm("編集中の内容を破棄して最新の内容で読み込み直しますか？"))
                    return;
                  const atConfirmation = session.draft;
                  const d = await data.refresh();
                  if (d && live.current && session.draft === atConfirmation)
                    change({ base: d, title: d.title, body: d.content_md, state: "normal" });
                }}
              >
                最新の内容で読み込み直す
              </button>
            </aside>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              leave.ask(() => {
                setEditOpen(false);
                change(null);
                M("");
              })
            }
          >
            キャンセル
          </button>
          <Editor
            save={() => void save()}
            saveDisabled={
              busy ||
              !dirty ||
              !draft.title.trim() ||
              !!readOnly ||
              !!conflict ||
              !!archived ||
              missing ||
              !!data.error
            }
            disabled={busy}
            readOnly={!!readOnly || !!archived}
            title={draft.title}
            body={draft.body}
            position={session.pos}
            update={(title, body) => change({ ...draft, title, body })}
          />
        </>
      )}
      {latest && draft && (
        <Dialog title="最新の内容を確認" close={() => peek(null)}>
          <h4>{latest.title}</h4>
          <p>
            版 {latest.revision} · <FullDateTime value={latest.updated_at} />
          </p>
          <Markdown content={latest.content_md} />
          <button type="button" onClick={() => peek(null)}>
            閉じる
          </button>
          <button
            type="button"
            disabled={readOnly || latest.doc_status === "archived" || busy}
            onClick={() => void save(latest)}
          >
            最新の内容へ上書き保存する
          </button>
        </Dialog>
      )}
      <p role="status">{message}</p>
      {companionTarget ? createPortal(companion, companionTarget) : companion}
    </section>
  );
}
