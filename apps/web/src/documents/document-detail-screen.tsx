import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { ChevronRight, History, List, Sparkles } from "lucide-react";
import {
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { FullDateTime } from "../components/time";
import { useProjects } from "../frame";
import { useRegisterUnsavedChanges, useUnsavedChanges } from "../frame/unsaved-changes-context";
import { Refusal } from "../tasks/api";
import { useWindows, type WindowContentProps } from "../windows";
import { Actions, Dialog } from "./document-actions";
import { CreateForm, useDocumentLeave } from "./document-create-form";
import { Editor, type Position } from "./document-editor";
import { DocumentHistoryModal } from "./document-history-modal";
import { DocumentMarkdown as Markdown } from "./document-markdown";
import {
  authorText,
  changes,
  type Detail,
  detail,
  docPath,
  formatNoteDateTime,
  kindNames,
  statusNames,
  write,
} from "./documents-api";
import { NoteGrip, useNoteSource } from "./note-move";
import { ordinary as isMovableNote } from "./note-move-core";
import { Feedback, useResource } from "./resource";
import { approvalNotices } from "./revision-state";
import { useOpenNote } from "./use-open-note";
import "./style.css";

type Draft = {
  base: Detail;
  title: string;
  body: string;
  state: "normal" | "failed" | "conflict" | "archived" | "unknown";
  editedAt?: number;
};
type Session = { draft: Draft | null; pos: Position; scroll: number };
const handoffs = new Map<string, Session>();
// In-memory only. The validated view's React key is also its draft owner.
const scopedSessions = new Map<string, Session>();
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
function Back({
  project,
  content,
  icon = false,
}: {
  project?: string | null;
  content?: WindowContentProps;
  icon?: boolean;
}) {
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
      className={icon ? "s18-note-nav-icon" : undefined}
      aria-label={icon ? "一覧に戻る" : undefined}
      onClick={(e) => {
        if (content && primary(e)) {
          e.preventDefault();
          wm.requestClose(content.windowKey, () => void nav(route));
        }
      }}
    >
      {icon ? <span aria-hidden="true">←</span> : "一覧に戻る"}
    </Link>
  );
}
// Display only. No timer, request, optimistic state or knowledge of the last editor.
function NoteFooter({ updatedAt, children }: { updatedAt: string; children?: ReactNode }) {
  const minute = formatNoteDateTime(updatedAt);
  return (
    <section className="s18-note-footer" aria-label="ノートの更新情報">
      <span className="s18-note-avatar" aria-hidden="true">
        ?
      </span>
      <span className="s18-note-author" title="更新者不明">
        更新者不明
      </span>
      <span className="s18-note-updated">
        更新 {minute === "日時不明" ? minute : <time dateTime={updatedAt}>{minute}</time>}
      </span>
      {children}
    </section>
  );
}
type ReadScope = {
  project: string | null;
  revision: number;
  minimumRevision?: number;
  // An independent list may be invalidated without disposing an already mounted view.
  // While that confirmation is pending, do not expose detail or signal readiness.
  displayAllowed?: boolean;
  conversation?: string;
  locked?: boolean;
  staged?: boolean;
  generation?: string;
  /** Central only: selected owner can edit; hidden visited owners cannot write. */
  active?: boolean;
};
export type PanelEditorControl = {
  canReplace: () => boolean;
  canMove: () => boolean;
  movable: boolean;
};
export type CentralEditorControl = {
  hasUnsavedInput?: () => boolean;
  canReplace: () => boolean;
  canMove: () => boolean;
  requestLeave: (proceed: () => boolean) => boolean;
};
export type MoveDraftSlot = { session?: Session };
export type MoveTarget = {
  draftSlot: MoveDraftSlot;
  project: string | null;
  t: string;
  adopted: boolean;
  minimumRevision?: number;
  ready: (t: string) => void;
  refuse: (t: string) => void;
  close: () => void;
};
type DetailProps = {
  moveTarget?: MoveTarget;
  panelProof?: { ready: () => void; fail: () => void };
  surface?: "panel" | "central";
  registerCentralControl?: (id: string, control: CentralEditorControl | null) => void;
  registerPanelControl?: (id: string, control: PanelEditorControl | null) => void;
  id: string;
  content?: WindowContentProps;
  companionTarget?: HTMLElement | null;
  chrome?: "full" | "panel";
  onOpenNoteList?: () => void;
  readScope?: ReadScope;
};
export function DocumentDetail(props: DetailProps) {
  // A scoped editor is opt-in. Legacy panel readers and full/window callers
  // retain their old dispatch. Do not mount an unbound panel editor.
  if (props.surface === "central") {
    const scope = props.readScope;
    if (
      !scope ||
      props.content ||
      (props.moveTarget &&
        (props.moveTarget.project !== scope.project ||
          props.moveTarget.t !== scope.generation ||
          (props.moveTarget.minimumRevision !== undefined &&
            props.moveTarget.minimumRevision !== scope.minimumRevision))) ||
      props.chrome === "panel" ||
      (scope.project !== null && (!scope.project || !scope.conversation)) ||
      typeof scope.minimumRevision !== "number" ||
      !Number.isSafeInteger(scope.minimumRevision) ||
      scope.minimumRevision < 0 ||
      !Number.isSafeInteger(scope.revision) ||
      !scope.generation
    )
      return <p role="status">ノートの所属を確認できません</p>;
    const sessionKey = JSON.stringify([
      "central",
      scope.conversation ?? null,
      scope.project,
      props.id,
    ]);
    return <DetailView key={sessionKey} {...props} sessionKey={sessionKey} />;
  }
  if (props.surface === "panel") {
    if (props.chrome !== "panel" || !props.readScope?.conversation)
      return <p role="status">ノートの所属を確認できません</p>;
    const sessionKey = JSON.stringify([
      props.readScope.conversation,
      props.readScope.project,
      props.id,
    ]);
    return <DetailView key={sessionKey} {...props} sessionKey={sessionKey} />;
  }
  if (props.chrome === "panel" && props.readScope) {
    return (
      <ScopedPanelDetail
        key={JSON.stringify([
          props.id,
          props.readScope.project,
          props.readScope.revision,
          props.readScope.minimumRevision,
        ])}
        id={props.id}
        project={props.readScope.project}
        proof={props.panelProof}
        minimumRevision={props.readScope.minimumRevision}
        displayAllowed={props.readScope.displayAllowed !== false}
      />
    );
  }
  return <DetailView key={props.id} {...props} />;
}

// The read-only companion and the existing editable window have separate lifetimes.
// No second editor/dirty key is registered; re-reading cannot discard an unsaved edit.
function ScopedPanelDetail({
  id,
  project,
  proof,
  minimumRevision,
  displayAllowed,
}: {
  id: string;
  project: string | null;
  proof?: DetailProps["panelProof"];
  minimumRevision?: number;
  displayAllowed: boolean;
}) {
  const [state, setState] = useState<Detail | "loading" | "unknown" | "forbidden">("loading");
  const openNote = useOpenNote();
  useEffect(() => {
    const controller = new AbortController();
    void detail(id, controller.signal).then(
      (doc) => {
        if (controller.signal.aborted) return;
        const ordinary =
          doc.doc_kind === (project === null ? "standalone" : "project_note") &&
          (doc.doc_status === "draft" || doc.doc_status === "canonical");
        setState(
          doc.id === id &&
            doc.project_id === project &&
            ordinary &&
            (minimumRevision === undefined || doc.revision >= minimumRevision)
            ? doc
            : "unknown",
        );
      },
      (failure) => {
        if (!controller.signal.aborted)
          setState(
            failure instanceof Refusal && (failure.status === 403 || failure.status === 401)
              ? "forbidden"
              : "unknown",
          );
      },
    );
    return () => controller.abort();
  }, [id, project, minimumRevision]);
  useLayoutEffect(() => {
    if (!displayAllowed) return;
    if (typeof state !== "string") proof?.ready();
    else if (state !== "loading") proof?.fail();
  }, [state, proof, displayAllowed]);
  if (!displayAllowed) return null;
  if (typeof state === "string")
    return (
      <p role="status">
        {state === "loading"
          ? "ノートを読み込み中…"
          : state === "forbidden"
            ? "このノートは閲覧できません"
            : "ノートの内容を確認できません"}
      </p>
    );
  return (
    <section className="doc doc-detail" aria-label="ノート詳細">
      <h2>{state.title}</h2>
      {state.content_md ? <Markdown content={state.content_md} /> : <p>本文はまだありません</p>}
      <NoteFooter updatedAt={state.updated_at} />
      <button type="button" onClick={(event) => openNote(id, event.currentTarget)}>
        既存の編集画面で開く
      </button>
    </section>
  );
}
function DetailView({
  id,
  content,
  companionTarget,
  chrome = "full",
  onOpenNoteList,
  moveTarget,
  surface,
  readScope,
  panelProof,
  registerPanelControl,
  registerCentralControl,
  sessionKey,
}: DetailProps & { sessionKey?: string }) {
  const noteSource = useNoteSource();
  const panel = surface === "panel";
  const central = surface === "central";
  const scopedEditor = panel || central;
  const bound = !!moveTarget || scopedEditor,
    boundProject = scopedEditor ? readScope?.project : moveTarget?.project,
    minimumRevision = scopedEditor ? readScope?.minimumRevision : moveTarget?.minimumRevision;
  const readStamp = scopedEditor
    ? JSON.stringify([
        id,
        readScope?.conversation,
        boundProject,
        readScope?.revision,
        minimumRevision,
        readScope?.generation,
      ])
    : null;
  const centralMayRead = !central || readScope?.displayAllowed === true;
  const verifiedRead = useRef<string | null>(null);
  const readsStarted = useRef(0),
    verifiedSerial = useRef(0);
  const [deniedAt, setDeniedAt] = useState<{
    serial: number;
    reason: "forbidden" | "unknown";
  } | null>(null);
  const confirmed = useRef<Detail | null>(null);
  const unverifiedPatch = useRef(false);
  const load = useCallback(
      async (s: AbortSignal) => {
        const serial = ++readsStarted.current;
        if (!centralMayRead) throw new Error("中央一覧の所属を確認できません");
        const next = await detail(id, s);
        if (
          bound &&
          (boundProject === undefined ||
            !isMovableNote(next, { id, project: boundProject }) ||
            (minimumRevision !== undefined && next.revision < minimumRevision))
        )
          throw new Error("移動先でノートの所属を確認できません");
        const prior = confirmed.current;
        if (prior?.id === id && next.revision < prior.revision)
          throw new Error("確認済みの版より古い応答です");
        if (!s.aborted) {
          confirmed.current = next;
          verifiedRead.current = readStamp;
          verifiedSerial.current = serial;
          unverifiedPatch.current = false;
        }
        return next;
      },
      [id, bound, boundProject, minimumRevision, readStamp, centralMayRead],
    ),
    data = useResource(load),
    doc = data.value,
    projects = useProjects(),
    project = projects.projects.find((p) => p.id === doc?.project_id);
  const accessBlocked =
    !doc ||
    doc.doc_status === "archived" ||
    (!!doc.project_id && (project?.status !== "active" || projects.isLoading || projects.error));
  const staged = (!!moveTarget && !moveTarget.adopted) || (scopedEditor && !!readScope?.staged);
  const observedDenial =
    scopedEditor && deniedAt !== null && verifiedSerial.current <= deniedAt.serial;
  const panelReadOK =
    scopedEditor &&
    !observedDenial &&
    !!readScope?.displayAllowed &&
    !!doc &&
    !data.loading &&
    !data.error &&
    verifiedRead.current === readStamp &&
    confirmed.current === doc &&
    boundProject !== undefined &&
    isMovableNote(doc, { id, project: boundProject }) &&
    (minimumRevision === undefined || doc.revision >= minimumRevision) &&
    (!doc.project_id || (!projects.isLoading && !projects.error && !!project));
  const readOnly =
    accessBlocked ||
    staged ||
    (scopedEditor && (!panelReadOK || !!readScope?.locked || unverifiedPatch.current)) ||
    (central && readScope?.active !== true);
  const dirtyIds = useUnsavedChanges().dirtyIds;
  const wm = useWindows(),
    nav = useNavigate(),
    openNote = useOpenNote(),
    root = useRef<HTMLElement>(null);
  const [session] = useState<Session>(() => {
    const retained =
      sessionKey !== undefined
        ? (scopedSessions.get(sessionKey) ?? moveTarget?.draftSlot.session)
        : moveTarget
          ? moveTarget.draftSlot.session
          : handoffs.get(id);
    const next = retained ?? { draft: null, pos: { a: 0, z: 0, top: 0 }, scroll: 0 };
    if (sessionKey !== undefined) scopedSessions.set(sessionKey, next);
    return next;
  });
  const [history, setHistory] = useState(false);
  const [editOpen, setEditOpen] = useState(true);
  const metaHeld = useRef(false);
  const [metadataHeld, setMetadataHeld] = useState(false);
  const holdMeta = useCallback((held: boolean) => {
    metaHeld.current = held;
    setMetadataHeld(held);
  }, []);
  const [actionSlot, setActionSlot] = useState<HTMLDivElement | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const inComposition = useRef(false);
  const ordinary =
    !!doc &&
    (doc.doc_kind === "standalone" || doc.doc_kind === "project_note") &&
    (doc.doc_status === "canonical" || doc.doc_status === "draft");
  const ordinaryKind = !!doc && (doc.doc_kind === "standalone" || doc.doc_kind === "project_note");
  const [savedDraft, setDraft] = useState<Draft | null>(session.draft),
    [latest, peek] = useState<Detail | null>(null),
    [busy, B] = useState(false),
    [message, M] = useState(""),
    [copyNew, C] = useState(false);
  // A DOM composition cannot survive the withdrawal of its verified editor.
  // Keep the draft, but do not schedule a PATCH of interrupted IME input.
  const lastSurface = useRef<string | null>(null);
  useLayoutEffect(() => {
    const nextSurface = panelReadOK ? readStamp : null;
    if (scopedEditor && lastSurface.current !== nextSurface && inComposition.current) {
      inComposition.current = false;
      setComposing(false);
      if (session.draft) {
        const kept = { ...session.draft, editedAt: undefined };
        session.draft = kept;
        setDraft(kept);
      }
    }
    lastSurface.current = nextSurface;
  }, [scopedEditor, panelReadOK, readStamp, session]);
  // Virtual untouched draft follows the last confirmed read; no write or dirty flag on open.
  const draft: Draft | null =
    savedDraft ??
    (doc && !readOnly && !data.error && editOpen
      ? { base: doc, title: doc.title, body: doc.content_md, state: "normal" }
      : null);
  const [notice] = useState(() => (content || scopedEditor ? undefined : approvalNotices.get(id)));
  useEffect(() => {
    if (notice) approvalNotices.delete(id);
  }, [id, notice]);
  const lock = useRef(false),
    transfer = useRef(false),
    live = useRef(true),
    saveRef = useRef<() => Promise<boolean>>(async () => false);
  const dirty = !!draft && Object.keys(changes(draft.base, draft.title, draft.body)).length > 0;
  const needsGuard = dirty || busy || (!!savedDraft && savedDraft.state !== "normal");
  const panelCurrent = useRef(false);
  const panelCanWrite = scopedEditor && !readOnly && panelReadOK;
  const centralCurrent = useRef(false);
  const activeOwner = useRef(false);
  const refusedDraft = useRef<{ from: Draft; failed: Draft } | null>(null);
  useLayoutEffect(() => {
    activeOwner.current = central && readScope?.active === true && !staged && !readScope?.locked;
    return () => {
      activeOwner.current = false;
    };
  }, [central, readScope?.active, readScope?.locked, staged]);
  const centralCanDisplay = central && panelReadOK && readScope?.active === true;
  useLayoutEffect(() => {
    centralCurrent.current = centralCanDisplay;
    return () => {
      centralCurrent.current = false;
    };
  }, [centralCanDisplay]);
  useLayoutEffect(() => {
    panelCurrent.current = panelCanWrite;
    return () => {
      panelCurrent.current = false;
    };
  }, [panelCanWrite]);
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
  useLayoutEffect(() => {
    if (!scopedEditor) return;
    live.current = true;
    return () => {
      live.current = false;
      panelCurrent.current = false;
      if (lock.current && session.draft) {
        session.draft = { ...session.draft, state: "unknown" };
      } else if (inComposition.current && session.draft?.state === "normal") {
        // A retired IME session must not schedule its unconfirmed text on remount.
        // Keep the draft; a later user edit or composition end can schedule it again.
        session.draft = { ...session.draft, editedAt: undefined };
      }
    };
  }, [scopedEditor, session]);
  useEffect(() => {
    if (scopedEditor && !panelReadOK) peek(null);
  }, [scopedEditor, panelReadOK]);
  const loaded = !!doc;
  useEffect(() => {
    if (!loaded) return;
    if (root.current) root.current.scrollTop = session.scroll;
    if (!bound && handoffs.get(id) === session) handoffs.delete(id);
  }, [loaded, id, session, bound]);
  const copyPane = copyNew && draft && doc ? content : undefined;
  // Only the visible form owns the host key; the original draft still exists behind it.
  const guardedPanel = scopedEditor && (composing || metadataHeld);
  const currentDraftNeedsGuard = () => {
    const current = session.draft;
    return (
      needsGuard ||
      lock.current ||
      inComposition.current ||
      metaHeld.current ||
      (!!current &&
        (current.state !== "normal" ||
          Object.keys(changes(current.base, current.title, current.body)).length > 0))
    );
  };
  useRegisterUnsavedChanges(
    central
      ? `central:${JSON.stringify([readScope?.conversation ?? null, boundProject, id])}`
      : panel
        ? `panel:${JSON.stringify([readScope?.conversation, id])}`
        : (!copyPane && content?.dirtyId) || `s18:${id}`,
    needsGuard || guardedPanel,
  );
  const leave = useDocumentLeave(
    () => (central ? currentDraftNeedsGuard() : needsGuard) && !transfer.current && !copyNew,
    // Autosave can finish while this dialog is open. Only skip the write when
    // the live owner has no draft or other input left to protect.
    async () => {
      if (
        live.current &&
        !session.draft &&
        !transfer.current &&
        !copyNew &&
        !currentDraftNeedsGuard()
      )
        return true;
      return save();
    },
    !content && !copyNew,
    false,
    scopedEditor
      ? () => {
          const atRequest = session.draft;
          return () => {
            if (
              !live.current ||
              lock.current ||
              transfer.current ||
              inComposition.current ||
              metaHeld.current
            )
              return false;
            const now = session.draft;
            const denied = refusedDraft.current;
            if (
              now &&
              now !== atRequest &&
              !(denied && denied.from === atRequest && denied.failed === now)
            )
              return false;
            if (now) change(null);
            return true;
          };
        }
      : undefined,
  );
  useLayoutEffect(() => {
    if (!moveTarget || moveTarget.adopted || data.loading) return;
    if (data.error) {
      moveTarget.refuse(moveTarget.t);
      return;
    }
    if (projects.isLoading) return;
    if (
      accessBlocked ||
      (central && (!panelReadOK || readScope?.locked || unverifiedPatch.current)) ||
      !doc ||
      confirmed.current !== doc ||
      !isMovableNote(doc, { id, project: moveTarget.project })
    ) {
      moveTarget.refuse(moveTarget.t);
      return;
    }
    moveTarget.ready(moveTarget.t);
  }, [
    moveTarget,
    doc,
    id,
    data.loading,
    data.error,
    accessBlocked,
    projects.isLoading,
    central,
    panelReadOK,
    readScope?.locked,
  ]);
  // Keep the existing editor mounted across list invalidation. Readiness is from
  // this instance's actual load, never a read-only predecessor or a PATCH.
  const canReplace = () => {
    const currentDraft = session.draft;
    return (
      live.current &&
      !inComposition.current &&
      !lock.current &&
      !metaHeld.current &&
      !transfer.current &&
      !copyNew &&
      !needsGuard &&
      (!currentDraft ||
        (currentDraft.state === "normal" &&
          Object.keys(changes(currentDraft.base, currentDraft.title, currentDraft.body)).length ===
            0))
    );
  };
  // Central selection is a user operation, never a raw key replacement.
  // Keep a dirty owner if the existing dialog cancels, or a newer draft appears.
  // A return releases an adopted landing, not permission to read or write it.
  // Capture the committed token separately from the read proof withdrawn on 403/refresh.
  const returnToken = central && moveTarget?.adopted ? moveTarget.t : undefined;
  const committedReturn = useRef<string | undefined>(undefined);
  const leaveRequest = useRef(0);
  useLayoutEffect(() => {
    committedReturn.current = returnToken;
    return () => {
      committedReturn.current = undefined;
      leaveRequest.current++;
    };
  }, [returnToken]);
  const requestCentralLeave = (
    proceed: () => boolean,
    selectionOnly = false,
    landingToken?: string,
  ) => {
    // Leaving the active central selection is not permission to read, move or
    // save it; BoundWorkspace independently validates the destination.
    const sameLanding = () =>
      landingToken !== undefined && committedReturn.current === landingToken && activeOwner.current;
    const ownerCanLeave = () =>
      landingToken !== undefined
        ? sameLanding()
        : selectionOnly
          ? activeOwner.current
          : centralCurrent.current;
    const canDecide = () =>
      live.current &&
      !lock.current &&
      !inComposition.current &&
      !metaHeld.current &&
      !transfer.current &&
      !copyNew;
    const returnAllowed = () =>
      landingToken === undefined || (sameLanding() && session.draft?.state !== "unknown");
    if (!central || !canDecide() || !returnAllowed()) return false;
    const request = ++leaveRequest.current;
    if (canReplace()) return proceed();
    if (!ownerCanLeave() || !currentDraftNeedsGuard()) return false;
    const atRequest = session.draft;
    leave.ask(() => {
      const denied = refusedDraft.current;
      if (
        !canDecide() ||
        !returnAllowed() ||
        (landingToken !== undefined && leaveRequest.current !== request) ||
        !ownerCanLeave() ||
        (session.draft &&
          session.draft !== atRequest &&
          !(
            (selectionOnly || sameLanding()) &&
            denied &&
            denied.from === atRequest &&
            denied.failed === session.draft
          ))
      )
        return;
      // Save success already cleared its draft. Otherwise a live selection
      // accepts the explicit discard even if its destination is awaiting rows.
      // change(null) also invalidates the scheduled autosave's identity check.
      const departing = session.draft;
      if (landingToken !== undefined) leaveRequest.current++;
      if (proceed() && departing && session.draft === departing) change(null);
    });
    return true;
  };
  const returnButton = moveTarget ? (
    <button
      type="button"
      className="s18-note-nav-icon"
      aria-label="前の中央表示に戻る"
      onClick={() => {
        if (!central) leave.ask(moveTarget.close);
        else if (returnToken !== undefined)
          requestCentralLeave(
            () => {
              moveTarget.close();
              return true;
            },
            false,
            returnToken,
          );
      }}
    >
      ←
    </button>
  ) : null;
  useLayoutEffect(() => {
    if (central)
      registerCentralControl?.(id, {
        canReplace,
        canMove: () =>
          panelReadOK &&
          !readScope?.locked &&
          canReplace() &&
          !session.draft &&
          confirmed.current === doc &&
          !unverifiedPatch.current &&
          !staged,
        hasUnsavedInput: () => {
          const d = session.draft;
          return (
            lock.current ||
            inComposition.current ||
            metaHeld.current ||
            transfer.current ||
            copyNew ||
            (!!d &&
              (d.state !== "normal" || Object.keys(changes(d.base, d.title, d.body)).length > 0))
          );
        },
        requestLeave: (proceed) => requestCentralLeave(proceed, true),
      });
  });
  useLayoutEffect(
    () => () => {
      if (central) registerCentralControl?.(id, null);
    },
    [central, id, registerCentralControl],
  );
  const canPanelMove = () =>
    panelCurrent.current &&
    canReplace() &&
    !session.draft &&
    panelReadOK &&
    confirmed.current === doc &&
    !unverifiedPatch.current &&
    !staged;
  useLayoutEffect(() => {
    if (!panel) return;
    registerPanelControl?.(id, { canReplace, canMove: canPanelMove, movable: canPanelMove() });
  });
  useLayoutEffect(
    () => () => {
      if (panel) registerPanelControl?.(id, null);
    },
    [panel, id, registerPanelControl],
  );
  useLayoutEffect(() => {
    if (!scopedEditor || !readScope?.displayAllowed) return;
    if (data.error || observedDenial) {
      panelProof?.fail();
      return;
    }
    if (data.loading || projects.isLoading || verifiedRead.current !== readStamp) return;
    if (
      !panelReadOK ||
      confirmed.current !== doc ||
      unverifiedPatch.current ||
      (staged && (accessBlocked || readScope.locked))
    ) {
      if (staged || !panelReadOK) panelProof?.fail();
      return;
    }
    panelProof?.ready();
  }, [
    scopedEditor,
    readScope?.displayAllowed,
    readScope?.locked,
    data.error,
    data.loading,
    projects.isLoading,
    panelReadOK,
    readStamp,
    doc,
    staged,
    accessBlocked,
    panelProof,
    observedDenial,
  ]);

  // The move owner inspects this same session when the landing is temporarily hidden.
  const draftSlot = moveTarget?.draftSlot;
  useLayoutEffect(() => {
    if (!draftSlot) return;
    draftSlot.session = session;
    return () => {
      if (lock.current && session.draft) session.draft = { ...session.draft, state: "unknown" };
    };
  }, [draftSlot, session]);
  const register = copyPane ? undefined : content?.registerSaveHandler;
  useEffect(() => register?.(() => saveRef.current()), [register]);
  async function save(snapshot?: Detail, retry = false) {
    const current = session.draft;
    if (
      !current ||
      (scopedEditor && !panelCurrent.current) ||
      metaHeld.current ||
      readOnly ||
      data.error ||
      lock.current ||
      transfer.current ||
      copyNew ||
      inComposition.current ||
      !current.title.trim() ||
      current.state === "archived"
    )
      return false;
    if (
      !snapshot &&
      ((current.state !== "normal" && !(retry && current.state === "failed")) ||
        doc?.revision !== current.base.revision ||
        confirmed.current?.revision !== current.base.revision)
    )
      return false;
    const base = snapshot ?? current.base;
    if (
      snapshot &&
      (confirmed.current?.revision !== snapshot.revision || snapshot.doc_status === "archived")
    )
      return false;
    const payload = changes(base, current.title, current.body);
    if (!Object.keys(payload).length) {
      change(null);
      return true;
    }
    lock.current = true;
    B(true);
    M("");
    peek(null);
    let clean = false;
    try {
      const saved = await write(
        docPath(id),
        "PATCH",
        { expected_revision: base.revision, ...payload },
        id,
      );
      if (!live.current) return false;
      if (
        scopedEditor &&
        (!panelCurrent.current ||
          boundProject === undefined ||
          !isMovableNote(saved, { id, project: boundProject }))
      ) {
        if (boundProject === undefined || !isMovableNote(saved, { id, project: boundProject })) {
          panelCurrent.current = false;
          setDeniedAt({ serial: readsStarted.current, reason: "unknown" });
        }
        change({ ...(session.draft ?? current), state: "unknown" });
        return false;
      }
      // A response for a different revision or content is not proof of this save.
      if (
        saved.revision <= base.revision ||
        saved.title !== current.title ||
        saved.content_md !== current.body
      )
        throw new Error("保存した内容または版を照合できません");
      const observed = confirmed.current ?? base;
      const next = observed.revision > saved.revision ? observed : { ...observed, ...saved };
      confirmed.current = next;
      unverifiedPatch.current = true;
      data.adopt(next);
      const local = session.draft ?? current;
      if (observed.revision > saved.revision) {
        change({ ...local, state: "conflict" });
      } else if (local.title !== current.title || local.body !== current.body) {
        // Rebase only edits typed locally after dispatch, never clear or replay a remote change.
        change({ ...local, base: next, state: "normal" });
      } else {
        change(null);
        clean = true;
      }
      setSavedAt(saved.updated_at);
      if (ordinary)
        window.dispatchEvent(new CustomEvent("notes:document-updated", { detail: { id } }));
      M("保存しました");
    } catch (e) {
      if (!live.current) return false;
      const local = session.draft ?? current;
      if (scopedEditor && e instanceof Refusal && (e.status === 401 || e.status === 403)) {
        panelCurrent.current = false;
        setDeniedAt({ serial: readsStarted.current, reason: "forbidden" });
        const failed: Draft = { ...local, state: "failed" };
        refusedDraft.current = { from: local, failed };
        change(failed);
        return false;
      }
      if (scopedEditor && !panelCurrent.current) {
        change({ ...local, state: "unknown" });
        return false;
      }
      if (e instanceof Refusal && e.code === "revision_conflict") {
        change({ ...local, state: "conflict" });
        void data.refresh();
      } else if (e instanceof Refusal && e.code === "document_archived") {
        change({ ...local, state: "archived" });
        void data.refresh();
      } else if (e instanceof Refusal && e.status >= 400 && e.status < 500 && e.status !== 408) {
        change({ ...local, state: "failed" });
        M(`保存できませんでした：${e.code}`);
      } else {
        change({ ...local, state: "unknown" });
        M("保存できたか確認できません。最新の内容を確認してください");
      }
      return false;
    } finally {
      lock.current = false;
      if (live.current) B(false);
    }
    // GET only. A failed read must never turn a confirmed PATCH into a second PATCH.
    void data.refresh();
    return clean && !session.draft;
  }
  saveRef.current = () => save();
  const eligible =
    ordinary &&
    !metadataHeld &&
    dirty &&
    !readOnly &&
    !busy &&
    !composing &&
    !copyNew &&
    !data.error &&
    !data.loading &&
    savedDraft?.state === "normal" &&
    !!savedDraft.title.trim() &&
    savedDraft.base.revision === doc?.revision;
  useEffect(() => {
    const editedAt = savedDraft?.editedAt;
    if (!eligible || !editedAt) return;
    const scheduled = savedDraft;
    const timer = window.setTimeout(
      () => {
        if (live.current && !transfer.current && session.draft === scheduled)
          void saveRef.current();
      },
      Math.max(0, editedAt + 900 - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [eligible, savedDraft, session]);
  // This is the same DetailView that will remain mounted on adoption. Until then,
  // no DOM editor, action controls, or route/window transfer can be activated.
  if (staged) return null;
  if (scopedEditor && !panelReadOK) {
    // Preserve this instance's private draft, but no stale title/body, controls,
    // cached related data, or edit events are exposed while confirmation is pending.
    const returnOnly =
      returnToken !== undefined && readScope?.active && !readScope.locked ? returnButton : null;
    if (!readScope?.displayAllowed)
      return (
        <>
          {leave.dialog}
          {returnOnly}
        </>
      );
    const forbidden =
      (observedDenial && deniedAt?.reason === "forbidden") ||
      (data.error instanceof Refusal && (data.error.status === 401 || data.error.status === 403));
    return (
      <section aria-label="ノート確認">
        {leave.dialog}
        {returnOnly}
        <p role="status">
          {forbidden
            ? "このノートは閲覧できません"
            : observedDenial ||
                data.error ||
                (!data.loading && verifiedRead.current === readStamp && !projects.isLoading)
              ? "ノートの内容を確認できません"
              : "ノートを読み込み中…"}
        </p>
        {!data.loading && (
          <button type="button" onClick={() => void data.refresh()}>
            ノートを再確認
          </button>
        )}
      </section>
    );
  }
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
    if (scopedEditor || !doc || busy || metadataHeld) return;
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
  const noteChrome =
    (doc.doc_kind === "standalone" || doc.doc_kind === "project_note") &&
    (doc.doc_status === "draft" || doc.doc_status === "canonical") &&
    !notice &&
    !data.error &&
    !conflict &&
    !archived &&
    !doc.base_document &&
    !proposals?.length;
  const panelList = noteChrome && chrome === "panel" && !!onOpenNoteList;
  const companion = <div className={companionTarget ? "doc doc-companion" : "doc-companion"} />;
  const headingOwnsTitle = ordinary || (ordinaryKind && !!savedDraft);
  const startComposition = () => {
    inComposition.current = true;
    setComposing(true);
  };
  const endComposition = () => {
    inComposition.current = false;
    setComposing(false);
    if (session.draft) change({ ...session.draft, editedAt: Date.now() });
  };
  const headingTitle =
    headingOwnsTitle && draft ? (
      <h1 aria-label={draft.title || "タイトル"}>
        <input
          type="text"
          aria-label="タイトル"
          className="s18-heading-title"
          value={draft.title}
          readOnly={!!readOnly || !!archived}
          onCompositionStart={startComposition}
          onCompositionEnd={endComposition}
          onChange={(e) => {
            const current = session.draft ?? draft;
            change({ ...current, title: e.currentTarget.value, editedAt: Date.now() });
          }}
        />
      </h1>
    ) : (
      <h1 title={doc.title}>{doc.title}</h1>
    );
  const historyVisible =
    history && !data.error && (!scopedEditor || (panelReadOK && (!central || centralCanDisplay)));
  const historyButton = (
    <button
      type="button"
      aria-label="変更履歴"
      title="変更履歴"
      className="s18-note-nav-icon"
      style={{ color: "#1a73e8", order: 10 }}
      disabled={
        busy ||
        metadataHeld ||
        composing ||
        !!data.error ||
        data.loading ||
        !!conflict ||
        !!(savedDraft && archived)
      }
      onClick={async () => {
        if (lock.current || metaHeld.current || inComposition.current || transfer.current) return;
        if (session.draft && !(await save())) return;
        if (live.current && !session.draft && !transfer.current) setHistory(true);
      }}
    >
      <History size={17} aria-hidden="true" />
    </button>
  );
  const saveStatus =
    draft?.state === "unknown"
      ? "保存結果未確認"
      : archived && savedDraft
        ? "未保存（アーカイブ済み）"
        : conflict
          ? "保存失敗（競合）"
          : draft?.state === "failed"
            ? "保存失敗"
            : busy
              ? "保存中"
              : dirty
                ? draft?.title.trim()
                  ? "保存待ち"
                  : "未保存：タイトルを入力してください"
                : savedAt
                  ? `保存済み（${formatNoteDateTime(savedAt)}）`
                  : "変更なし";
  const footerStatus = (
    <span
      className="s18-note-save-status"
      data-tone={
        draft?.state === "unknown"
          ? "unknown"
          : conflict || draft?.state === "failed"
            ? "failed"
            : "normal"
      }
      role="status"
    >
      <span className="s18-note-save-text" title={saveStatus}>
        {saveStatus}
      </span>
      {draft?.state === "failed" && !conflict && !archived && (
        <button
          type="button"
          disabled={!!readOnly || busy || !!data.error || !draft.title.trim()}
          onClick={() => void save(undefined, true)}
        >
          再試行
        </button>
      )}
    </span>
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
            件は旧版に残ります。{notice.pinOmitted && "この正本のAI参照は OFF です。"}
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
              AI参照を再指定する
            </button>
          )}
        </aside>
      )}
      {noteChrome && (
        <header className="s18-note-header" data-chrome={chrome}>
          {panelList ? (
            <button
              type="button"
              className="s18-note-nav-icon"
              aria-label="ノート一覧を開く"
              onClick={() => {
                if (onOpenNoteList) leave.ask(onOpenNoteList);
              }}
            >
              <List size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
          ) : moveTarget ? (
            returnButton
          ) : scopedEditor ? null : (
            <Back project={doc.project_id} content={content} icon />
          )}
          {moveTarget && (
            <NoteGrip
              attrs={noteSource({
                id,
                project: doc.project_id,
                pane: "center",
                valid: () =>
                  !!moveTarget.adopted &&
                  live.current &&
                  !readOnly &&
                  !content &&
                  !data.loading &&
                  !data.error &&
                  !copyNew &&
                  !inComposition.current &&
                  !lock.current &&
                  !metaHeld.current &&
                  !transfer.current &&
                  !needsGuard &&
                  !session.draft &&
                  confirmed.current?.id === id &&
                  isMovableNote(doc, { id, project: moveTarget.project }),
                permit: (fn) => leave.ask(fn),
                release: moveTarget.close,
              })}
            />
          )}

          {headingTitle}
          <div className="s18-note-toggles" ref={setActionSlot}>
            {historyButton}
          </div>
        </header>
      )}
      {!noteChrome && (
        <div className="s18-note-toggles" ref={setActionSlot}>
          {historyButton}
        </div>
      )}
      {historyVisible && (
        <DocumentHistoryModal
          id={id}
          readOnly={!!readOnly}
          close={() => {
            setHistory(false);
            void data.refresh();
          }}
          canWrite={() =>
            !readOnly &&
            !session.draft &&
            !lock.current &&
            !metaHeld.current &&
            (!scopedEditor || panelCurrent.current)
          }
          accept={(next) => {
            if (
              !live.current ||
              session.draft ||
              next.id !== id ||
              next.project_id !== doc.project_id ||
              next.revision < (confirmed.current?.revision ?? doc.revision) ||
              (bound &&
                (boundProject === undefined ||
                  !isMovableNote(next, { id, project: boundProject }))) ||
              (scopedEditor && (!panelReadOK || (central && !centralCurrent.current)))
            )
              return false;
            confirmed.current = next;
            data.adopt(next);
            return true;
          }}
          restored={() => {
            setHistory(false);
            M("新しい版として復元しました");
            window.dispatchEvent(new CustomEvent("notes:document-updated", { detail: { id } }));
          }}
        />
      )}

      {!scopedEditor && (
        <nav>
          {(!noteChrome || panelList) && <Back project={doc.project_id} content={content} />}{" "}
          <button
            type="button"
            disabled={busy || metadataHeld}
            onClick={(e) => switchForm(e.currentTarget)}
          >
            {content ? "専用画面で開く" : "ペインで開く"}
          </button>
        </nav>
      )}
      <Feedback {...data} retry={() => void data.refresh()} />
      {doc.doc_status === "archived" && (
        <aside>
          この文書はアーカイブされています（本文は編集できません）{" "}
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
      {noteChrome ? (
        <div className="doc-meta-bar">
          <span className={`doc-badge ${doc.doc_status}`}>{statusNames[doc.doc_status]}</span>
          {!!doc.project_id && doc.doc_status === "canonical" && !!doc.is_pinned_context && (
            <span className="doc-pin">
              <Sparkles size={14} aria-hidden="true" /> AI参照中
            </span>
          )}
        </div>
      ) : (
        <header>
          <div className="doc-meta-bar">
            <span className={`doc-badge ${doc.doc_status}`}>{statusNames[doc.doc_status]}</span>
            <span>作成者：{authorText(doc.author)}</span>
            {!!doc.project_id && doc.doc_status === "canonical" && !!doc.is_pinned_context && (
              <span className="doc-pin">
                <Sparkles size={14} aria-hidden="true" /> AI参照中
              </span>
            )}
          </div>
          <div className="doc-title-row">
            {headingTitle}
            {proposals?.length === 1 && proposals[0] && (
              <Link
                className="doc-proposal-pill"
                to="/documents/$documentId/revision-review"
                params={{ documentId: proposals[0].id }}
              >
                改訂案 1件 <ChevronRight size={14} aria-hidden="true" />
              </Link>
            )}
            {proposals && proposals.length > 1 && (
              <details>
                <summary className="doc-proposal-pill">
                  改訂案 {proposals.length}件{" "}
                  <ChevronRight size={14} aria-hidden="true" className="inline-block" />
                </summary>
                <ul>
                  {proposals.map((p) => (
                    <li key={p.id}>
                      <Link
                        to="/documents/$documentId/revision-review"
                        params={{ documentId: p.id }}
                      >
                        {p.title}
                      </Link>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        </header>
      )}
      <small>
        {kindNames[doc.doc_kind]} · {project?.name ?? doc.project_id ?? "未所属"}
      </small>
      <p>
        作成 <FullDateTime value={doc.created_at} />
        {!noteChrome && (
          <>
            {" "}
            · 更新 <FullDateTime value={doc.updated_at} />
          </>
        )}
      </p>
      {doc.doc_status === "canonical" && doc.base_document && (
        <Related inside={!!content} id={doc.base_document.id}>
          改訂前の旧版（{statusNames[doc.base_document.doc_status]}）を開く
        </Related>
      )}
      <Actions
        doc={doc}
        readonly={
          !!readOnly || busy || dirty || !!archived || !!conflict || !!missing || !!data.error
        }
        refresh={data.refresh}
        headerSlot={actionSlot}
        onHold={holdMeta}
        showFavorite={ordinary || (ordinaryKind && doc.doc_status === "archived")}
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
          {(conflict || draft.state === "failed") && !archived && (
            <aside>
              {draft.state === "failed" && !conflict
                ? "保存に失敗しました。入力は保持されています。"
                : "この文書は編集中に別の操作で更新されたか、保存結果が未確認です。"}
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
          {!ordinary && !archived && (
            <>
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
              <button
                type="button"
                disabled={
                  busy ||
                  !dirty ||
                  !draft.title.trim() ||
                  !!readOnly ||
                  !!conflict ||
                  missing ||
                  !!data.error
                }
                onClick={() => void save(undefined, draft.state === "failed")}
              >
                保存
              </button>
            </>
          )}
          <div
            onCompositionStartCapture={startComposition}
            onCompositionEndCapture={endComposition}
          >
            <Editor
              disabled={!ordinary && busy}
              readOnly={!!readOnly || !!archived}
              showTitle={!headingOwnsTitle}
              title={draft.title}
              body={draft.body}
              position={session.pos}
              update={(title, body) => {
                const current = session.draft ?? draft;
                change({ ...current, title, body, editedAt: Date.now() });
              }}
            />
          </div>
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
      {!scopedEditor && (companionTarget ? createPortal(companion, companionTarget) : companion)}
      {headingOwnsTitle && <NoteFooter updatedAt={doc.updated_at}>{footerStatus}</NoteFooter>}
    </section>
  );
}
