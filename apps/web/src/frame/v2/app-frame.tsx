import { Link, Outlet, useNavigate, useParams, useRouterState } from "@tanstack/react-router";
import { Folder, MessageSquareText, PanelLeft, PanelRight } from "lucide-react";
import type { DragEvent } from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useModalDialog } from "../../components/ui/use-modal-dialog";
import { CompanionNotes } from "../../conversation/companion-notes";
import { MemberStack } from "../../conversation/member-stack";
import { PROJECT_TABS } from "../../conversation/screens";
import { conversationSessionStore } from "../../conversation/store";
import { groupCards } from "../../conversation/thread-index-model";
import { DesktopPanelTabs, ThreadPanels, VisitedSurface } from "../../conversation/thread-panels";
import { useThreadWorkspace } from "../../conversation/thread-workspace";
import { DocumentDetail } from "../../documents/document-detail-screen";
import { detail, listing } from "../../documents/documents-api";
import { DropHint, NoteMove, noteMime, type Pane, type Source } from "../../documents/note-move";
import { createMove, ordinary, receive } from "../../documents/note-move-core";
import { cn } from "../../lib/utils";
import { useWindows, WindowHost } from "../../windows";
import { APP_DISPLAY_NAME } from "../display-name";
import {
  BoardIcon,
  ChatBubbleIcon,
  ChecklistIcon,
  ChevronDownIcon,
  FolderIcon,
  SettingsIcon,
} from "../nav-icons";
import { ProjectIcon } from "../project-icon-presets";
import { ProjectListContent, ProjectSwitcherSheet } from "../project-switcher";
import { useProjects } from "../projects-context";
import { useUnsavedChanges } from "../unsaved-changes-context";
import { useFrameStatus } from "./app-status";
import { showBottomNav, topTabFor } from "./frame-screen";
import { clamp, layout, loadPanes, type Side, savePanes } from "./panes";
import { Splitter } from "./splitter";
import "./app-frame.css";

type PublishedNoteScope = {
  readonly project: string | null;
  readonly conversation: string;
  readonly locked: boolean;
};
function isPublishedNoteScope(value: unknown): value is PublishedNoteScope {
  return (
    typeof value === "object" &&
    value !== null &&
    "project" in value &&
    (value.project === null || typeof value.project === "string") &&
    "conversation" in value &&
    typeof value.conversation === "string" &&
    value.conversation.length > 0 &&
    "locked" in value &&
    typeof value.locked === "boolean"
  );
}

function usePanes() {
  const outer = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(() => {
    const w = typeof window === "undefined" ? 960 : window.innerWidth;
    return { viewport: w, area: w };
  });
  useLayoutEffect(() => {
    const read = () => {
      const viewport = window.innerWidth,
        area = outer.current?.clientWidth || viewport;
      setSize((prev) =>
        prev.viewport === viewport && prev.area === area ? prev : { viewport, area },
      );
    };
    read();
    window.addEventListener("resize", read);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(read) : undefined;
    if (outer.current) ro?.observe(outer.current);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", read);
    };
  }, []);
  const [prefs, setPrefs] = useState(() => loadPanes());
  const current = useRef(prefs);
  const [drag, setDrag] = useState<{ side: Side; value: number } | null>(null);
  const view = layout(
    size.viewport,
    drag ? { ...prefs, [drag.side]: { ...prefs[drag.side], width: drag.value } } : prefs,
    size.area,
  );
  const update = (s: Side, change: { open?: boolean; width?: number }) => {
    const next = { ...current.current, [s]: { ...current.current[s], ...change } };
    current.current = next;
    setPrefs(next);
    savePanes(next);
  };
  useEffect(() => {
    if (drag && !view[drag.side]) setDrag(null);
  }, [drag, view]);

  const focusSide = useRef<Side | null>(null);
  useLayoutEffect(() => {
    const side = focusSide.current;
    if (side) {
      document.getElementById(`v2-toggle-${side}`)?.focus({ preventScroll: true });
      focusSide.current = null;
    }
  });

  const toggle = (side: Side) => {
    const expanded = side === "left" ? view.left > 0 && !view.leftRail : view[side] > 0;
    return (
      <button
        type="button"
        id={`v2-toggle-${side}`}
        className="v2-icon"
        aria-label={`${side === "left" ? "左" : "右"}ペインを${expanded ? "閉じる" : "再表示"}`}
        aria-expanded={expanded}
        aria-controls={view[side] ? `c1-${side}` : undefined}
        onClick={() => {
          focusSide.current = side;
          update(side, { open: !expanded });
        }}
      >
        <span aria-hidden="true">
          {side === "left" ? (
            <PanelLeft size={16} strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <PanelRight size={16} strokeWidth={1.75} aria-hidden="true" />
          )}
        </span>
      </button>
    );
  };
  const seam = (s: Side) => (
    <Splitter
      side={s}
      width={view[s]}
      preview={(v) => setDrag(v === null ? null : { side: s, value: v })}
      commit={(v) => update(s, { width: clamp(v, s) })}
    />
  );
  const columns = [
    ...(view.left ? [`${view.left}px`] : []),
    ...(view.left && !view.leftRail ? ["10px"] : []),
    "minmax(0,1fr)",
    ...(view.right ? ["10px", `${view.right}px`] : []),
  ].join(" ");
  return {
    outer,
    view,
    columns,
    dragging: drag !== null,
    toggle,
    seam,
    openRight: () => update("right", { open: true }),
  };
}

/** Mobile-only S11 shortcut. Unknown data must never appear as a current count. */
export function MobileThreadShortcut({
  ready,
  activeCount,
  asOf,
  onOpen,
}: {
  readonly ready: boolean;
  readonly activeCount: number;
  readonly asOf: string | undefined;
  readonly onOpen: () => void;
}) {
  return (
    <button
      type="button"
      className="v2-mobile-header-action"
      aria-label={"スレッド一覧 進行中 " + (ready ? activeCount : "未確認")}
      title={asOf}
      onClick={onOpen}
    >
      <span aria-hidden="true">
        <ChatBubbleIcon className="size-[1em]" />
      </span>
      {ready && activeCount > 0 && (
        <span
          aria-hidden="true"
          className="v2-mobile-thread-badge"
          data-testid="frame-thread-count-badge"
        >
          {activeCount}
        </span>
      )}
    </button>
  );
}

function VmStatusDot({ presence, stale }: { presence: unknown; stale?: boolean }) {
  // 既存の公開表示が直接3状態を示す場合のみ対応付ける。
  const state =
    presence === "オンライン" || presence === "オフライン" || presence === "エラー"
      ? presence
      : null;
  const color =
    state === "オンライン"
      ? "#1E8E3E"
      : state === "オフライン"
        ? "#5F6368"
        : state === "エラー"
          ? "#C5221F"
          : undefined;
  const isStale = !!stale && state !== null;
  // 未確認はオフライン（灰の塗りつぶし）とも区別する。
  const label = state
    ? isStale
      ? `前回確認：VM ${state}（最新状態は未取得）`
      : "VM " + state
    : "VM状態 未確認";
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-testid="frame-vm-status-dot"
      style={{
        display: "inline-block",
        width: 8,
        height: 8,
        flexShrink: 0,
        boxSizing: "border-box",
        borderRadius: "50%",
        backgroundColor: color ?? "transparent",
        border: state ? (isStale ? `1px dashed ${color}` : 0) : "1px solid #5F6368",
        ...(isStale ? { opacity: 0.55 } : undefined),
      }}
    />
  );
}

function FrameChatTitle({
  title,
  presence,
  stale,
  showVm,
}: {
  title: string;
  presence: unknown;
  stale?: boolean;
  showVm: boolean;
}) {
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1">
      <span className="min-w-0 truncate">{title}</span>
      {showVm && <VmStatusDot presence={presence} stale={stale} />}
    </span>
  );
}

export function AppFrame() {
  const pathname = useRouterState({
    select: (s) => s.location.pathname.replace(/\/+$/, "") || "/",
  });
  return pathname === "/login" ? <Outlet /> : <Workspace pathname={pathname} />;
}

function Workspace({ pathname }: { pathname: string }) {
  const { outer, view, columns, dragging, toggle, seam, openRight } = usePanes();
  const navigate = useNavigate();
  const { projectId } = useParams({ strict: false });
  const { activeProjects, currentProject, currentProjectId, setCurrentProjectId } = useProjects();
  const [projectTab, setProjectTab] = useState<"board" | "documents" | undefined>();
  const center = useRef<HTMLElement>(null);
  const { windows, pendingClose, setHostSize } = useWindows();
  const hasWindow = windows.length > 0 || pendingClose !== null;
  // Legacy windows may still be opened until G3/G5 finish migration. Keep the geometry
  // budget even with no mounted WindowHost, and do not drop a pending-close dialog.
  useLayoutEffect(() => {
    const node = center.current;
    if (!node || hasWindow) return;
    const read = () => {
      const rect = node.getBoundingClientRect();
      setHostSize({ width: rect.width, height: rect.height });
    };
    read();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(read) : null;
    observer?.observe(node);
    return () => observer?.disconnect();
  }, [hasWindow, setHostSize]);
  const [overlay, setOverlay] = useState<"menu" | "projects" | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = () => setOverlay(null);
  const status = useFrameStatus(pathname);
  const mobile = !view.desktop;
  const inProject = !!projectId;
  const isProjectStack = inProject;
  const isMainConversation = pathname === "/";
  const c = useThreadWorkspace();
  const displayMembers = c?.displayMembers ?? null;
  const stackMembers = isProjectStack
    ? displayMembers?.projectId === projectId
      ? displayMembers.members
      : []
    : isMainConversation && displayMembers?.projectId === null
      ? displayMembers.members
      : [];
  const subscribeProjectWorkspace = useCallback(
    (onStoreChange: () => void) =>
      projectId ? conversationSessionStore.subscribeWorkspace(projectId, onStoreChange) : () => {},
    [projectId],
  );
  const projectWorkspace = useSyncExternalStore(subscribeProjectWorkspace, () =>
    projectId ? conversationSessionStore.getWorkspaceState(projectId) : null,
  );
  const chat = inProject || pathname === "/";
  const [sheet, setSheet] = useState(false);
  const currentProjectKey = projectId ?? null;
  const groups = groupCards(c?.snapshot?.items ?? [], "chat", currentProjectKey);
  const attention = c?.snapshot?.items?.filter(
    (item) => item.state === "approval" || item.state === "attention",
  ).length;
  const attentionByProject =
    c?.indexState === "ready" && c?.snapshot?.items
      ? c.snapshot.items.reduce((map, item) => {
          if (item.project_id && (item.state === "approval" || item.state === "attention")) {
            map.set(item.project_id, (map.get(item.project_id) ?? 0) + 1);
          }
          return map;
        }, new Map<string, number>())
      : undefined;
  const rightAction = useRef(openRight);
  rightAction.current = openRight;
  const focusTarget = c?.target;
  useLayoutEffect(() => {
    if (focusTarget && !mobile) rightAction.current();
  }, [focusTarget, mobile]);
  const priorPath = useRef(pathname);
  // Target release is pathname-bound in ThreadWorkspace.
  useLayoutEffect(() => {
    if (priorPath.current !== pathname) {
      priorPath.current = pathname;
      setSheet(false);
    }
  }, [pathname]);
  // Keep only confirmed note IDs across switches; listing and document contents never enter this map.
  const noteChoices = useRef(new Map<string, string>());
  const [notesVisit, visitNotes] = useState<string | null>(null);
  const requestKey = JSON.stringify([
    pathname,
    focusTarget?.kind === "pending"
      ? [
          "pending",
          focusTarget.path,
          focusTarget.ref.parent_id,
          focusTarget.ref.root_id,
          focusTarget.ref.project_id,
        ]
      : (focusTarget?.generation ?? null),
    c?.boardOpenSeq ?? 0,
  ]);
  const pendingPresentation = focusTarget?.kind === "pending" ? focusTarget : null;
  const showingNotes = notesVisit === requestKey;
  // Do not derive a note permission from the route. Accept only the workspace's
  // published, structurally bound scope; older/missing publishers fail closed.
  const suppliedScope = c && "noteScope" in c ? c.noteScope : null;
  const noteScope =
    (isMainConversation || inProject) &&
    isPublishedNoteScope(suppliedScope) &&
    suppliedScope.project === currentProjectKey
      ? suppliedScope
      : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: A change of requestKey itself resets the visit; dropping it would keep a stale selection.
  useLayoutEffect(() => {
    visitNotes(null);
  }, [requestKey, pendingPresentation]);
  const panelActive = chat || pathname === "/threads" || !!focusTarget;
  type Destination = {
    id: string;
    project: string | null;
    t: string;
    key: string;
    owner: string;
    adopted: boolean;
    minimumRevision: number;
    draftSlot: import("../../documents/document-detail-screen").MoveDraftSlot;
  };
  const [mc, moveCenter] = useState<Destination | null>(null),
    [mp, movePanel] = useState<Destination | null>(null);
  const [opposite, highlight] = useState<Pane | null>(null),
    [moveError, notifyMove] = useState(false);
  const { dirtyIds } = useUnsavedChanges();
  const originKey = noteScope
    ? JSON.stringify([requestKey, noteScope.project, noteScope.conversation])
    : null;
  const ownerKey = noteScope
    ? JSON.stringify([pathname, noteScope.project, noteScope.conversation])
    : null;
  const moveKey =
    view.desktop && view.right > 0 && !hasWindow && !overlay && !noteScope?.locked && panelActive
      ? originKey
      : null;
  const moveLive = useRef({ moveKey, originKey, ownerKey, mc, mp, dirtyIds });
  useLayoutEffect(() => {
    moveLive.current = { moveKey, originKey, ownerKey, mc, mp, dirtyIds };
  });
  const proofRevisions = useRef(new WeakMap<Source, number>());
  const [moves] = useState(() =>
    createMove<Source>({
      token: () => crypto.randomUUID(),
      scope: () => moveLive.current.moveKey,
      changed: highlight,
      reject: () => notifyMove(true),
      check: async (s, signal) => {
        if (s.pane === "panel" && (moveLive.current.mc || moveLive.current.dirtyIds.size))
          return false;
        const docs = await listing(s.project, false, signal);
        if (
          signal.aborted ||
          docs.some((d) => d.project_id !== s.project) ||
          docs.filter((d) => ordinary(d, s)).length !== 1
        )
          return false;
        const listed = docs.find((row) => ordinary(row, s));
        const checked = await detail(s.id, signal);
        if (
          signal.aborted ||
          !listed ||
          !ordinary(checked, s) ||
          checked.revision < listed.revision
        )
          return false;
        proofRevisions.current.set(s, checked.revision);
        return true;
      },
      stage: (pane, s, t) => {
        const key = moveLive.current.moveKey;
        const owner = moveLive.current.ownerKey;
        if (!key || !owner) return;
        const minimumRevision = proofRevisions.current.get(s);
        proofRevisions.current.delete(s);
        if (minimumRevision === undefined) return;
        const d = {
          id: s.id,
          project: s.project,
          key,
          owner,
          t,
          adopted: false,
          draftSlot: {},
          minimumRevision,
        };
        if (pane === "center") moveCenter(d);
        else movePanel(d);
      },
      cancel: (t) => {
        moveCenter((d) => (d?.t === t && !d.adopted ? null : d));
        movePanel((d) => (d?.t === t && !d.adopted ? null : d));
      },
      commit: (p, _s, t) => {
        (p === "center" ? moveCenter : movePanel)((d) =>
          d?.t === t ? { ...d, adopted: true } : d,
        );
      },
    }),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: A changed moveKey must clean up the old move and clear the new scope even when moves stays the same.
  useLayoutEffect(() => {
    moves.clear();
    notifyMove(false);
    return () => moves.clear();
  }, [moves, moveKey, pendingPresentation]);
  // A move, unlike a user edit, must not silently dispose a dirty editor when switching panes.
  // On ownership loss the editor is removed; its normal draft is retained locally by DetailView.
  useLayoutEffect(() => {
    moveCenter((d) =>
      d &&
      ((!d.adopted && d.key !== moveKey) ||
        (d.adopted && d.owner !== ownerKey && !d.draftSlot.session?.draft))
        ? null
        : d,
    );
    movePanel((d) => (d && d.key !== moveKey ? null : d));
  }, [ownerKey, moveKey]);
  useLayoutEffect(() => {
    if (!mc || mc.adopted) return;
    if (dirtyIds.size) moves.refused(mc.t);
  }, [dirtyIds, mc, moves]);
  const moveApi =
    moveKey && noteScope
      ? {
          project: noteScope.project,
          opposite,
          begin: (s: Source, e: DragEvent) => {
            if (
              !e.isTrusted ||
              s.project !== noteScope.project ||
              (s.pane === "panel" && (mc || dirtyIds.size))
            ) {
              e.preventDefault();
              return;
            }
            const t = moves.start(s);
            if (!t) {
              e.preventDefault();
              return;
            }
            notifyMove(false);
            try {
              e.dataTransfer.clearData();
              e.dataTransfer.setData(noteMime, t);
              e.dataTransfer.effectAllowed = "move";
            } catch {
              moves.clear();
              e.preventDefault();
            }
          },
          end: () => moves.end(),
          over: (p: Pane, e: DragEvent) =>
            receive(
              "over",
              p,
              e,
              e.target instanceof Element &&
                !!e.target.closest("input,textarea,[contenteditable=true]"),
              moves,
            ),
          drop: (p: Pane, e: DragEvent) =>
            receive(
              "drop",
              p,
              e,
              e.target instanceof Element &&
                !!e.target.closest("input,textarea,[contenteditable=true]"),
              moves,
            ),
        }
      : null;
  const centerMove =
    !mobile &&
    noteScope &&
    !noteScope.locked &&
    mc &&
    (mc.adopted ? mc.owner === ownerKey : mc.key === moveKey)
      ? mc
      : null;
  const panelMove = mp && mp.key === moveKey ? mp : null;
  const stagedToken = mc && !mc.adopted ? mc.t : mp && !mp.adopted ? mp.t : null;
  useEffect(() => {
    if (!stagedToken) return;
    const tid = window.setTimeout(() => moves.refused(stagedToken), 20000);
    return () => window.clearTimeout(tid);
  }, [stagedToken, moves]);
  const notesVisible = !!panelMove || showingNotes;
  const onMoveReady = (token: string) => {
    if (moveLive.current.mc?.t === token && moveLive.current.dirtyIds.size) {
      moves.refused(token);
      return;
    }
    moves.ready(token);
  };

  // 確認バー（U-13）の表示条件は「右パネルが閉じていること」。実状態を会話画面へ公開する。
  const companionOpen = view.right > 0 && panelActive;
  const publishCompanionOpen = c?.publishCompanionOpen;
  useEffect(() => {
    publishCompanionOpen?.(companionOpen);
    return () => publishCompanionOpen?.(false);
  }, [publishCompanionOpen, companionOpen]);
  // 確認バーの押下で来る「ボードを開く」要求を受ける（PC は右パネル、モバイルはボード画面／選択シート）。
  const boardOpenSeq = c?.boardOpenSeq ?? 0;
  const handledBoardOpenSeq = useRef(boardOpenSeq);
  const goBoardAction = useRef(goBoard);
  goBoardAction.current = goBoard;
  useEffect(() => {
    if (boardOpenSeq === handledBoardOpenSeq.current) return;
    handledBoardOpenSeq.current = boardOpenSeq;
    if (mobile) goBoardAction.current();
    else rightAction.current();
  }, [boardOpenSeq, mobile]);
  const boardPresentation = c?.boardPresentation;
  const boardConfirmationCount =
    projectId && boardPresentation?.projectId === projectId
      ? boardPresentation.confirmationCount
      : undefined;
  const showBoardConfirmationCount =
    typeof boardConfirmationCount === "number" &&
    Number.isSafeInteger(boardConfirmationCount) &&
    boardConfirmationCount > 0;
  const searchTab = useRouterState({ select: (s) => (s.location.search as { tab?: unknown }).tab });
  const topTab = topTabFor(pathname, searchTab);
  // U-23/24: the chat/notes body owns its mobile inset; board/replies keep the frame padding.
  const flushMainOnMobile =
    topTab === "notes" ||
    (topTab === "chat" &&
      (!inProject ||
        (projectWorkspace?.activeTab !== "board" && projectWorkspace?.activeTab !== "replies")));
  const bottomVisible = showBottomNav(topTab, mobile, overlay !== null, hasWindow);
  const title = inProject
    ? (currentProject?.name ?? "プロジェクト")
    : pathname === "/"
      ? "メイン会話"
      : pathname === "/tasks"
        ? "今日のタスク"
        : pathname.startsWith("/settings")
          ? "設定"
          : pathname === "/outbox"
            ? "送信箱"
            : topTab === "notes"
              ? "ノート"
              : APP_DISPLAY_NAME;

  useEffect(() => {
    if (projectId) setCurrentProjectId(projectId);
  }, [projectId, setCurrentProjectId]);

  useEffect(() => {
    if (!mobile) setOverlay(null);
  }, [mobile]);

  useModalDialog({ open: mobile && overlay === "menu", containerRef: menu, onClose: close });

  function projectPicker(tab?: "board" | "documents") {
    setProjectTab(tab);
    setOverlay("projects");
  }
  function selectProject(project: { id: string }, tab?: "board" | "documents") {
    setCurrentProjectId(project.id);
    close();
    void navigate({
      to: "/projects/$projectId",
      params: { projectId: project.id },
      search: tab ? { tab } : {},
    });
  }
  function goBoard() {
    if (currentProjectId && currentProject?.id === currentProjectId)
      selectProject(currentProject, "board");
    else projectPicker("board");
  }
  function goNotes() {
    if (currentProjectId && currentProject?.id === currentProjectId)
      selectProject(currentProject, "documents");
    else {
      close();
      void navigate({ to: "/documents/unaffiliated" });
    }
  }
  const statusFold = (
    <div className="v2-nav-status">
      <p className="text-xs">指揮官 Lv. 未取得</p>
      <details>
        <summary>VM 状態</summary>
        {status.details}
      </details>
    </div>
  );
  // A-12: the project-creation entry position is reserved (route not supplied).
  // The S11 entry navigates to the /threads route supplied by G3.
  const navigation = (drawer: boolean) => (
    <nav className="v2-list" aria-label={drawer ? "ドロワーメニュー" : "主ナビゲーション"}>
      <Link className="v2-item" to="/" activeOptions={{ exact: true }} onClick={close}>
        <span>
          <ChatBubbleIcon className="size-5" />
        </span>
        メイン会話
      </Link>
      <Link
        className="v2-item"
        to="/threads"
        search={currentProjectKey ? { chat: currentProjectKey } : {}}
        data-testid="frame-s11-entry"
        onClick={(e) => {
          if (c?.close() === false) e.preventDefault();
          else close();
        }}
      >
        全スレッド{" "}
        <span
          role="img"
          aria-label={
            "要対応件数 " +
            (attention === undefined
              ? "—"
              : c?.indexState === "ready"
                ? String(attention)
                : "—（前回 " + attention + "）")
          }
          title={c?.snapshot?.as_of}
        >
          {attention === undefined
            ? "—"
            : c?.indexState === "ready"
              ? attention
              : "—（前回 " + attention + "）"}
        </span>
      </Link>
      <section aria-label="プロジェクト">
        <h2 className="flex items-center gap-1 px-3 py-1 text-meta">
          <Folder size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
          プロジェクト
        </h2>
        <ProjectListContent
          showAttention
          attentionByProject={attentionByProject}
          isProjectRouteActive={inProject}
          onSelectProject={(p) => selectProject(p)}
        />
        <button className="v2-item" type="button" disabled data-testid="frame-s12-create">
          ＋ プロジェクトを作成（接続待ち）
        </button>
      </section>
      {!drawer && (
        <Link className="v2-item" to="/tasks" onClick={close}>
          <span>
            <ChecklistIcon className="size-5" />
          </span>
          今日のタスク
        </Link>
      )}
      <Link className="v2-item" to="/settings" onClick={close}>
        <span>
          <SettingsIcon className="size-5" />
        </span>
        設定
      </Link>
    </nav>
  );

  const bottomNav = (
    <nav className="v2-bottom" aria-label="下部ナビ" data-testid="c1-bottomnav">
      <button
        type="button"
        className="v2-item"
        aria-current={topTab === "chat" ? "page" : undefined}
        onClick={() => {
          if (inProject && currentProject?.id === projectId) selectProject(currentProject);
          else {
            close();
            void navigate({ to: "/" });
          }
        }}
      >
        <span>
          <ChatBubbleIcon className="size-5" />
        </span>
        会話
      </button>
      <Link to="/tasks" className="v2-item" aria-current={topTab === "tasks" ? "page" : undefined}>
        <span>
          <ChecklistIcon className="size-5" />
        </span>
        タスク
      </Link>
      <button
        type="button"
        className="v2-item"
        aria-current={topTab === "board" ? "page" : undefined}
        onClick={goBoard}
      >
        <span aria-hidden="true">
          <BoardIcon className="size-5" />
        </span>
        ボード
        {showBoardConfirmationCount && (
          <span
            role="img"
            aria-label={`確認 ${boardConfirmationCount} 件`}
            className="ml-1 rounded-full bg-[#FEF7E0] px-2 text-xs text-[#B06000] tabular-nums"
          >
            {boardConfirmationCount}
          </span>
        )}
      </button>
      <button
        type="button"
        className="v2-item"
        aria-current={topTab === "notes" ? "page" : undefined}
        onClick={goNotes}
      >
        <span>
          <FolderIcon className="size-5" />
        </span>
        ノート
      </button>
    </nav>
  );

  const railNavigation = (
    <>
      <header className="v2-bar v2-rail-bar">{toggle("left")}</header>
      <nav className="v2-rail-nav" aria-label="主ナビゲーション">
        <Link
          className="v2-rail-item"
          to="/"
          activeOptions={{ exact: true }}
          title="メイン会話"
          aria-label="メイン会話"
          onClick={close}
        >
          <ChatBubbleIcon className="size-4" />
        </Link>
        <Link
          className="v2-rail-item"
          to="/threads"
          search={currentProjectKey ? { chat: currentProjectKey } : {}}
          data-testid="frame-s11-entry"
          title="全スレッド"
          aria-label="全スレッド"
          onClick={(e) => {
            if (c?.close() === false) e.preventDefault();
            else close();
          }}
        >
          <MessageSquareText size={16} strokeWidth={1.75} aria-hidden="true" />
        </Link>
        <Link
          className="v2-rail-item"
          to="/tasks"
          title="今日のタスク"
          aria-label="今日のタスク"
          onClick={close}
        >
          <ChecklistIcon className="size-4" />
        </Link>
        {activeProjects.length > 0 && (
          <section className="v2-rail-projects" aria-label="プロジェクト">
            {activeProjects.map((project) => {
              const selected = project.id === currentProjectId && inProject;
              const count = attentionByProject?.get(project.id);
              const hasAttention =
                typeof count === "number" && Number.isSafeInteger(count) && count > 0;
              return (
                <button
                  key={project.id}
                  type="button"
                  className="v2-rail-item"
                  title={project.name}
                  aria-label={hasAttention ? `${project.name}（要対応 ${count}件）` : project.name}
                  aria-current={selected ? "page" : undefined}
                  data-testid={`project-item-${project.id}`}
                  onClick={() => selectProject(project)}
                >
                  <ProjectIcon
                    settings={{
                      icon_preset_id: project.icon_preset_id ?? null,
                      icon_image_data: project.icon_image_data ?? null,
                    }}
                    mini
                  />
                  {hasAttention && <span aria-hidden="true" className="v2-rail-attention-dot" />}
                </button>
              );
            })}
          </section>
        )}
        <Link
          className="v2-rail-item mt-auto"
          to="/settings"
          title="設定"
          aria-label="設定"
          onClick={close}
        >
          <SettingsIcon className="size-4" />
        </Link>
      </nav>
    </>
  );

  return (
    <NoteMove.Provider value={moveApi}>
      <div
        ref={outer}
        className="v2-app"
        data-testid="ui-v2-app-frame"
        data-desktop={view.desktop}
        data-dragging={dragging ? "true" : undefined}
        style={{ gridTemplateColumns: columns }}
      >
        {view.left > 0 && (
          <>
            <aside
              id="c1-left"
              aria-label="サイドバー"
              data-testid="c1-sidebar"
              data-rail={view.leftRail ? "true" : undefined}
              className={cn("v2-side", view.leftRail && "v2-side-rail")}
            >
              {view.leftRail ? (
                railNavigation
              ) : (
                <>
                  <header className="v2-bar">
                    <strong className="flex-1">{APP_DISPLAY_NAME}</strong>
                    {toggle("left")}
                  </header>
                  {navigation(false)}
                  {statusFold}
                </>
              )}
            </aside>
            {!view.leftRail && seam("left")}
          </>
        )}
        <section
          ref={center}
          aria-label="中央作業領域"
          onDragOver={(e) => moveApi?.over("center", e)}
          onDrop={(e) => moveApi?.drop("center", e)}
          className={moveApi ? "v2-center u21-zone" : "v2-center"}
          data-testid="c1-work-area"
        >
          <header className="v2-bar" data-testid="c1-topbar">
            {mobile ? (
              <button
                type="button"
                className="v2-icon"
                aria-label="メニューを開く"
                onClick={() => setOverlay("menu")}
              >
                ☰
              </button>
            ) : (
              !view.left && toggle("left")
            )}
            {mobile && pathname === "/" ? (
              <div className="v2-mobile-main-title">
                {/* VMドット（role=img）のラベルが見出し名に混ざらないよう、名前はタイトルだけに固定する */}
                <h1 className="min-w-0 text-screen-title" aria-label={title}>
                  <FrameChatTitle
                    title={title}
                    presence={status.vmState}
                    stale={status.vmStale}
                    showVm
                  />
                </h1>
                <div className="v2-mobile-main-subtitle" data-testid="frame-main-cross-ref-pill">
                  <span aria-hidden="true" className="v2-mobile-main-subtitle-dot" />
                  <span className="truncate">全プロジェクト横断参照</span>
                </div>
              </div>
            ) : mobile && inProject && topTab === "chat" ? (
              <div className="v2-mobile-main-title min-w-0">
                <h1 className="min-w-0 truncate text-screen-title" aria-label={title}>
                  <button
                    type="button"
                    data-testid="android-project-title-button"
                    aria-label={title}
                    className="flex min-h-11 w-full min-w-0 max-w-full items-center gap-1 text-left"
                    onClick={() => projectPicker()}
                  >
                    <span className="flex min-w-0 flex-1 flex-col">
                      <FrameChatTitle
                        title={title}
                        presence={status.vmState}
                        stale={status.vmStale}
                        showVm
                      />
                      <span className="v2-mobile-main-subtitle min-w-0">
                        <span aria-hidden="true" className="v2-mobile-main-subtitle-dot shrink-0" />
                        <span className="truncate">プロジェクト会話</span>
                      </span>
                    </span>
                    <ChevronDownIcon className="size-4 shrink-0" />
                  </button>
                </h1>
              </div>
            ) : (
              <h1 className="min-w-0 flex-1 truncate text-screen-title" aria-label={title}>
                {mobile && inProject ? (
                  <button
                    type="button"
                    data-testid="android-project-title-button"
                    aria-label={title}
                    className="flex min-h-11 max-w-full items-center gap-1"
                    onClick={() => projectPicker()}
                  >
                    <FrameChatTitle
                      title={title}
                      presence={status.vmState}
                      stale={status.vmStale}
                      showVm={chat}
                    />
                    <ChevronDownIcon className="size-4 shrink-0" />
                  </button>
                ) : (
                  <FrameChatTitle
                    title={title}
                    presence={status.vmState}
                    stale={status.vmStale}
                    showVm={chat}
                  />
                )}
              </h1>
            )}
            {!mobile && pathname === "/" && (
              <span className="v2-topbar-pill" data-testid="frame-main-cross-ref-pill">
                全プロジェクト横断参照
              </span>
            )}
            {inProject && currentProject?.status === "archived" && (
              <span className="text-xs">アーカイブ済み</span>
            )}
            {(isProjectStack || isMainConversation) && (
              <MemberStack
                members={stackMembers}
                onCompose={() => {
                  if (projectId) {
                    conversationSessionStore.setActiveTab(projectId, "members");
                  } else {
                    void navigate({ to: "/settings/members" });
                  }
                }}
              />
            )}
            {!mobile && isProjectStack && (
              <div
                role="tablist"
                aria-label="プロジェクトビュー切替"
                className="flex shrink-0 items-center gap-1"
              >
                {PROJECT_TABS.map((tab) => {
                  const active = projectWorkspace?.activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-testid={`project-tab-${tab.id}`}
                      onClick={() => {
                        if (c?.tabSelect) c.tabSelect(tab.id);
                        else if (projectId)
                          conversationSessionStore.setActiveTab(projectId, tab.id);
                      }}
                      className={cn(
                        "inline-flex min-h-9 shrink-0 items-center whitespace-nowrap rounded-[var(--radius-md)] px-3 py-1.5 text-sm font-medium transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
                        active
                          ? "bg-accent text-accent-foreground"
                          : "text-foreground hover:bg-background",
                      )}
                    >
                      {tab.id === "conversation" ? (
                        <ChatBubbleIcon className="mr-1 size-4 shrink-0" />
                      ) : (
                        <FolderIcon className="mr-1 size-4 shrink-0" />
                      )}
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            )}
            {!view.left && status.presence}
            {status.badge}
            {mobile && chat && (
              <>
                <MobileThreadShortcut
                  ready={c?.indexState === "ready"}
                  activeCount={groups.active.length}
                  asOf={c?.snapshot?.as_of}
                  onOpen={() => {
                    c?.setTab("list");
                    setSheet(true);
                  }}
                />
                <button
                  type="button"
                  className="v2-mobile-header-action"
                  aria-label="検索"
                  disabled
                >
                  <svg
                    aria-hidden="true"
                    width="20"
                    height="20"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                  >
                    <circle cx="11" cy="11" r="7" />
                    <path d="m16 16 4 4" />
                  </svg>
                </button>
              </>
            )}
            {view.desktop && !view.right && toggle("right")}
          </header>
          {status.notices}
          <main
            className={cn(
              "min-h-0 flex-1 overflow-auto p-[var(--density-frame-padding)]",
              flushMainOnMobile && "max-[959px]:px-0 max-[959px]:pb-0",
            )}
          >
            <div
              hidden={!!centerMove?.adopted}
              style={{ display: centerMove?.adopted ? "none" : "contents" }}
            >
              <Outlet />
            </div>
            {centerMove && noteScope && (
              <div hidden={!centerMove.adopted} inert={!centerMove.adopted} className="u21-landing">
                <DocumentDetail
                  key={centerMove.t}
                  id={centerMove.id}
                  surface="central"
                  readScope={{
                    project: centerMove.project,
                    conversation: noteScope.conversation,
                    minimumRevision: centerMove.minimumRevision,
                    revision: centerMove.minimumRevision,
                    generation: centerMove.t,
                    displayAllowed: true,
                    locked: false,
                    staged: !centerMove.adopted,
                    active: centerMove.adopted,
                  }}
                  moveTarget={{
                    ...centerMove,
                    ready: onMoveReady,
                    refuse: (t) => moves.refused(t),
                    close: () => moveCenter(null),
                  }}
                />
              </div>
            )}
            {moveError && <p role="status">移動先を確認できません。元の表示は保持しています。</p>}
          </main>
          <DropHint pane="center" />
          {hasWindow && <WindowHost canonicalDrawer />}
          {bottomVisible && bottomNav}
        </section>
        {view.right > 0 && (
          <>
            {seam("right")}
            <aside
              id="c1-right"
              aria-label="コンパニオン"
              className={moveApi ? "v2-side u21-zone" : "v2-side"}
              onDragOver={(e) => moveApi?.over("panel", e)}
              onDrop={(e) => moveApi?.drop("panel", e)}
            >
              <DropHint pane="panel" />
              <header className="v2-bar">
                {panelActive ? (
                  <DesktopPanelTabs
                    project={currentProjectKey}
                    notesSelected={notesVisible}
                    onNotes={() => visitNotes(requestKey)}
                    onLeaveNotes={() => {
                      moves.clear();
                      movePanel(null);
                      visitNotes(null);
                    }}
                  />
                ) : (
                  <span aria-hidden="true" className="flex-1" />
                )}
                {toggle("right")}
              </header>
              {/* G3 companion content. The operating-status exit lives in the left-nav
                A-13 fold (statusFold), so the G3 provisional details copy is not kept. */}
              {panelActive ? (
                <>
                  <div
                    hidden={notesVisible}
                    style={{ display: notesVisible ? "none" : "contents" }}
                  >
                    <ThreadPanels project={currentProjectKey} headerInFrame />
                  </div>
                  <VisitedSurface key={ownerKey ?? "unbound"} visible={notesVisible}>
                    <CompanionNotes
                      visible={notesVisible}
                      incoming={panelMove}
                      ready={onMoveReady}
                      refuse={(t) => moves.refused(t)}
                      consume={() => {
                        visitNotes(requestKey);
                        movePanel(null);
                      }}
                      scope={noteScope}
                      choices={noteChoices.current}
                      onOpenCreateArea={() => {
                        if (!noteScope || noteScope.locked) return;
                        if (noteScope.project !== null) {
                          void navigate({
                            to: "/projects/$projectId",
                            params: { projectId: noteScope.project },
                            search: { tab: "documents" },
                          });
                        } else {
                          void navigate({ to: "/documents/unaffiliated" });
                        }
                      }}
                    />
                  </VisitedSurface>
                </>
              ) : (
                <div data-frame-companion-slot="" />
              )}
            </aside>
          </>
        )}
        {((mobile && (sheet || !!focusTarget)) || (!mobile && !view.right && !!focusTarget)) && (
          <ThreadPanels mobile project={currentProjectKey} onExit={() => setSheet(false)} />
        )}
        {mobile && overlay === "menu" && (
          <div className="fixed inset-0 z-50 bg-foreground/40">
            <div
              ref={menu}
              role="dialog"
              aria-modal="true"
              aria-label="メニュー"
              className="h-full w-[260px] max-w-[74vw] overflow-auto bg-chrome"
            >
              <header className="v2-bar">
                <strong className="flex-1">{APP_DISPLAY_NAME}</strong>
                <button
                  type="button"
                  className="v2-icon"
                  aria-label="メニューを閉じる"
                  onClick={close}
                >
                  ×
                </button>
              </header>
              {navigation(true)}
              {statusFold}
            </div>
          </div>
        )}
        {mobile && overlay === "projects" && (
          <div className="v2-sheet">
            <ProjectSwitcherSheet
              open
              targetTab={projectTab}
              onClose={close}
              isProjectRouteActive={inProject}
            />
          </div>
        )}
      </div>
    </NoteMove.Provider>
  );
}
