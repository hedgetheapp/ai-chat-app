import { useLocation, useParams, useSearch } from "@tanstack/react-router";
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { BoardStore, BoardView, badge, useBoardLanding } from "../board";
import { BoardProject } from "../board/pane";
import { operationsFor } from "../board/store";
import { FetchErrorView } from "../components/anomaly";
import { Button } from "../components/ui/button";
import { NotesWorkspace } from "../documents/notes-workspace";
import { useOutboxEngine, useProjects } from "../frame";
import { cn } from "../lib/utils";
import { ProjectMembersScreen } from "../settings/project-members-screen";
import { ConversationApiError, fetchConversations, fetchMainConversation } from "./api";
import { ConversationView } from "./conversation-view";
import { conversationSessionStore } from "./store";
import { ThreadIndex } from "./thread-index";
import { VisitedSurface } from "./thread-panels";
import { useThreadWorkspace } from "./thread-workspace";
import type {
  ConversationDetail,
  LandingRequest,
  ProjectLayoutMode,
  ProjectViewTab,
} from "./types";

// message は既存のルート検索仕様のまま。追加の宛先と目的は hash に閉じ込める。
function useRouteLanding() {
  const { message } = useSearch({ strict: false }) as { message?: string };
  const location = useLocation();
  return useMemo<LandingRequest | null>(() => {
    if (typeof message !== "string" || !message) return null;
    const hash = location.hash.replace(/^#/, "");
    if (!hash.startsWith("outbox:")) return { messageId: message };
    const match = /^outbox:(409|403|acked):(.+)$/.exec(hash);
    if (!match?.[2]) return null;
    try {
      return {
        messageId: message,
        purpose: match[1] as "409" | "403" | "acked",
        targetConversationId: decodeURIComponent(match[2]),
      };
    } catch {
      return null;
    }
  }, [message, location]);
}

const PANE_CONVERSATION_MIN_PX = 340;
const PANE_BOARD_MIN_PX = 588;
const PANE_DIVIDER_PX = 1;
const LAYOUT_PANES_MIN_CONTENT_PX = PANE_CONVERSATION_MIN_PX + PANE_DIVIDER_PX + PANE_BOARD_MIN_PX;

const MOBILE_QUERY = "(max-width: 959px)";

function readMobile() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(MOBILE_QUERY).matches
  );
}

function subscribeMobile(notify: () => void) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const media = window.matchMedia(MOBILE_QUERY);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}

const desktopSnapshot = () => false;

/**
 * S8 メイン会話画面（ルート `/`、判断1・9・13）。
 */
export function MainConversationScreen() {
  const route = useRouteLanding();
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [landingRequest, setLandingRequest] = useState<LandingRequest | null>(route);

  useLayoutEffect(() => {
    setLandingRequest(route);
  }, [route]);

  const boardRoute = useBoardLanding(null, detail, route, setLandingRequest);

  const loadMain = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const conv = await fetchMainConversation(signal);
      if (signal?.aborted) return;
      if (conv.scope_type !== "main" || conv.project_id !== null) {
        setError("メイン会話を確認できませんでした");
        return;
      }
      setDetail(conv);
    } catch (err) {
      if (signal?.aborted) return;
      setError(
        err instanceof ConversationApiError ? err.message : "メイン会話を取得できませんでした",
      );
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadMain(controller.signal);
    return () => controller.abort();
  }, [loadMain]);

  const attachNoteScope = useThreadWorkspace()?.attachNoteScope;
  useLayoutEffect(() => {
    if (
      !attachNoteScope ||
      loading ||
      error ||
      !detail?.id ||
      detail.scope_type !== "main" ||
      detail.project_id !== null
    )
      return;
    return attachNoteScope({
      conversation: detail.id,
      project: null,
      locked: detail.is_archived === 1,
    });
  }, [attachNoteScope, loading, error, detail]);

  if (error && !detail) {
    return (
      <div
        data-testid="screen-s8-main-conversation"
        className="mx-auto max-w-[var(--container-conversation)]"
      >
        <FetchErrorView
          variant="initial"
          target="会話"
          detail={error}
          retrying={loading}
          onRetry={() => void loadMain()}
        />
      </div>
    );
  }

  if (!detail) {
    return (
      <div
        data-testid="screen-s8-main-conversation"
        className="mx-auto max-w-[var(--container-conversation)] py-8 text-center text-sm text-muted-foreground"
      >
        メイン会話を読み込み中…
      </div>
    );
  }

  return (
    <div
      ref={boardRoute.pane}
      data-testid="screen-s8-main-conversation"
      className="mx-auto flex h-full min-h-[420px] max-w-[var(--container-conversation)] flex-col"
    >
      {boardRoute.feedback}
      <ConversationView
        conversationId={detail.id}
        displayTitle="メイン会話"
        isMainConversation={true}
        projectId={null}
        isArchived={detail.is_archived === 1}
        landingRequest={landingRequest}
        onLandingHandled={(request) => {
          boardRoute.finish(request, true);
          setLandingRequest((prev) => (prev === request ? null : prev));
        }}
        onLandingFailed={(request) => {
          boardRoute.finish(request, false);
          setLandingRequest((prev) => (prev === request ? null : prev));
        }}
        className="flex-1"
      />
    </div>
  );
}

export const PROJECT_TABS: readonly { readonly id: ProjectViewTab; readonly label: string }[] = [
  { id: "conversation", label: "会話" },
  { id: "documents", label: "ノート" },
];

const LAYOUT_MODES: readonly { readonly id: ProjectLayoutMode; readonly label: string }[] = [
  { id: "auto", label: "自動" },
  { id: "panes", label: "左右ペイン" },
  { id: "tabs", label: "ビュー切替" },
];

/**
 * S9 プロジェクト作業領域＋A1 外枠（ルート `/projects/$projectId`、判断8・9・10）。
 */
export function ProjectWorkspaceScreen() {
  const { projectId = "" } = useParams({ strict: false }) as { projectId?: string };
  return <ProjectWorkspace key={projectId} projectId={projectId} />;
}

function ProjectWorkspace({ projectId }: { readonly projectId: string }) {
  const route = useRouteLanding();
  const { projects, error: projectLookupError, isLoading: projectsLoading } = useProjects();
  const threadWorkspace = useThreadWorkspace();
  const search = useSearch({ strict: false }) as { tab?: string; pinned?: number };
  const taskLandingHash = useLocation({ select: (loc) => loc.hash });
  useEffect(() => {
    if (
      taskLandingHash.startsWith("document-") ||
      search.tab === "documents" ||
      search.pinned === 1
    )
      conversationSessionStore.setActiveTab(projectId, "documents");
    else if (search.tab === "board") conversationSessionStore.setActiveTab(projectId, "board");
  }, [projectId, search.tab, search.pinned, taskLandingHash]);

  const workspace = useSyncExternalStore(
    (onStoreChange) => conversationSessionStore.subscribeWorkspace(projectId, onStoreChange),
    () => conversationSessionStore.getWorkspaceState(projectId),
  );

  const project = projects.find((p) => p.id === projectId) ?? null;
  const projectName = project?.name ?? `プロジェクト ${projectId.slice(0, 8)}`;

  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [landingRequest, setLandingRequest] = useState<LandingRequest | null>(route);

  const attachNoteScope = threadWorkspace?.attachNoteScope;
  useLayoutEffect(() => {
    if (
      !attachNoteScope ||
      loading ||
      error ||
      projectsLoading ||
      projectLookupError ||
      !project ||
      !detail?.id ||
      detail.scope_type !== "project_stream" ||
      detail.project_id !== projectId
    )
      return;
    return attachNoteScope({
      conversation: detail.id,
      project: projectId,
      locked: project.status !== "active" || detail.is_archived === 1,
    });
  }, [
    attachNoteScope,
    loading,
    error,
    projectsLoading,
    projectLookupError,
    project,
    detail,
    projectId,
  ]);

  // 作業領域の実効幅（ResizeObserver で計測・判断8）
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const conversationPaneRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(LAYOUT_PANES_MIN_CONTENT_PX);

  useLayoutEffect(() => {
    const el = workspaceRef.current;
    if (!el) return;
    const updateWidth = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0) {
        setContainerWidth(rect.width);
      }
    };
    updateWidth();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          setContainerWidth(entry.contentRect.width);
        }
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    setLandingRequest(route);
    if (route) conversationSessionStore.setActiveTab(projectId, "conversation");
  }, [route, projectId]);

  const engine = useOutboxEngine();
  const board = useMemo(
    () => new BoardStore(projectId, operationsFor(engine)),
    [projectId, engine],
  );
  useEffect(() => board.start(), [board]);
  const boardRoute = useBoardLanding(projectId, detail, route, setLandingRequest);

  // コンパニオン（右パネル／シート）のボードタブと確認バーへ、実ボード表示と
  // 要対応件数を供給する。件数はボードのバッジと同じ badge() を源にする。
  const boardState = useSyncExternalStore(board.subscribe, board.snapshot, board.snapshot);
  const boardConfirmationCount = badge(boardState);
  const companionBoardView = useMemo(() => <BoardView store={board} visible />, [board]);
  const publishBoardPresentation = threadWorkspace?.publishBoardPresentation;
  useEffect(() => {
    if (!publishBoardPresentation) return;
    publishBoardPresentation({
      projectId,
      view: companionBoardView,
      confirmationCount: boardConfirmationCount,
    });
    return () => publishBoardPresentation(null);
  }, [publishBoardPresentation, projectId, companionBoardView, boardConfirmationCount]);

  const loadOwner = useRef<AbortController | null>(null);
  const loadProjectConversation = useCallback(async () => {
    if (!projectId) return;
    loadOwner.current?.abort();
    const owner = new AbortController();
    loadOwner.current = owner;
    const { signal } = owner;
    setLoading(true);
    setError(null);
    try {
      const list = await fetchConversations({ projectId }, signal);
      if (signal?.aborted) return;
      const stream = list.find(
        (c) => c.scope_type === "project_stream" && c.project_id === projectId,
      );
      if (!stream) {
        setError("プロジェクト会話が見つかりませんでした");
        setDetail(null);
        return;
      }
      setDetail(stream);
    } catch (err) {
      if (signal?.aborted) return;
      setError(
        err instanceof ConversationApiError
          ? err.message
          : "プロジェクト会話を取得できませんでした",
      );
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
      }
    }
  }, [projectId]);

  useLayoutEffect(() => {
    void loadProjectConversation();
    return () => loadOwner.current?.abort();
  }, [loadProjectConversation]);

  const canUsePanes = containerWidth >= LAYOUT_PANES_MIN_CONTENT_PX;
  const isPanesLayout =
    canUsePanes &&
    workspace.layoutMode !== "tabs" &&
    (workspace.activeTab === "conversation" || workspace.activeTab === "board");
  const isMobile = useSyncExternalStore(subscribeMobile, readMobile, desktopSnapshot);

  // 中央ボードが実際に表示されない状態（showBoard 相当の !isPanesLayout && isMobile が偽）で
  // activeTab が board になったら、右コンパニオンのボードを開いて会話タブへ戻す。
  const requestBoardOpen = threadWorkspace?.requestBoardOpen;
  useEffect(() => {
    if (workspace.activeTab === "board" && (isPanesLayout || !isMobile)) {
      requestBoardOpen?.();
      conversationSessionStore.setActiveTab(projectId, "conversation");
    }
  }, [isPanesLayout, workspace.activeTab, isMobile, requestBoardOpen, projectId]);

  // 左右ペイン → 単独表示へ退避するときは最後に操作した側（記録なければ会話）を開く（判断8）
  const prevPanesRef = useRef(isPanesLayout);
  useEffect(() => {
    if (
      prevPanesRef.current &&
      !isPanesLayout &&
      (workspace.activeTab === "conversation" || workspace.activeTab === "board")
    ) {
      conversationSessionStore.setActiveTab(projectId, workspace.lastOperatedPane);
    }
    prevPanesRef.current = isPanesLayout;
  }, [isPanesLayout, projectId, workspace.activeTab, workspace.lastOperatedPane]);

  const dragCleanup = useRef<(() => void) | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: レイアウト・プロジェクト切替時にもドラッグ後片付けを走らせるため、依存に意図的に含める
  useEffect(() => () => dragCleanup.current?.(), [isPanesLayout, projectId]);

  // ペイン境界ドラッグ（会話下限 340px／ボード下限 588px、ダブルクリックで既定配分復帰・判断8）
  const handleDividerPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const area = workspaceRef.current;
    const pane = conversationPaneRef.current;
    if (!area || !pane || event.button !== 0) return;
    event.preventDefault();
    dragCleanup.current?.();
    const startX = event.clientX;
    const pointerId = event.pointerId;
    const initialWidth = pane.getBoundingClientRect().width;
    const handleMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return;
      const max = area.getBoundingClientRect().width - PANE_BOARD_MIN_PX - PANE_DIVIDER_PX;
      if (max < PANE_CONVERSATION_MIN_PX) return;
      const width = Math.max(PANE_CONVERSATION_MIN_PX, initialWidth + moveEvent.clientX - startX);
      conversationSessionStore.setConversationPaneWidth(projectId, Math.min(max, width));
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleUp);
      dragCleanup.current = null;
    };
    const handleUp = (end: PointerEvent) => {
      if (end.pointerId === pointerId) cleanup();
    };
    dragCleanup.current = cleanup;
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleUp);
  };

  // S11「スレッドを開く」遷移（判断9・仕上げ §4）
  const [visited, setVisited] = useState(workspace.activeTab === "replies");
  const replyPane = useRef<HTMLDivElement | null>(null);
  const savedTop = useRef(0);
  const showingReplies = workspace.activeTab === "replies";
  useLayoutEffect(() => {
    if (showingReplies) {
      setVisited(true);
      if (replyPane.current) replyPane.current.scrollTop = savedTop.current;
    }
  }, [showingReplies]);

  const cancelBoardRoute = boardRoute.cancel;
  const selectTab = useCallback(
    (tab: ProjectViewTab) => {
      if (tab === workspace.activeTab) return;
      cancelBoardRoute();
      if (showingReplies) savedTop.current = replyPane.current?.scrollTop ?? 0;
      setLandingRequest(null);
      conversationSessionStore.setActiveTab(projectId, tab);
    },
    [workspace.activeTab, cancelBoardRoute, showingReplies, projectId],
  );

  const publishTabSelect = threadWorkspace?.publishTabSelect;
  useEffect(() => {
    if (!publishTabSelect) return;
    publishTabSelect(selectTab);
    return () => publishTabSelect(null);
  }, [publishTabSelect, selectTab]);

  function finishLanding(request: LandingRequest, ok: boolean) {
    boardRoute.finish(request, ok);
    setLandingRequest((prev) => (prev === request ? null : prev));
  }

  const isArchived =
    project?.status !== "active" ||
    detail?.is_archived === 1 ||
    detail?.project_is_archived === true;

  const showBoard = !isPanesLayout && workspace.activeTab === "board" && isMobile;
  const showConversation =
    isPanesLayout ||
    workspace.activeTab === "conversation" ||
    (workspace.activeTab === "board" && !isMobile);

  return (
    <div
      data-testid="screen-s9-project-workspace"
      className="flex h-full min-h-[420px] flex-col gap-3"
    >
      {/* A1 レイアウト切替バー */}
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 rounded-[var(--radius-lg)] border border-border bg-surface px-3 py-2">
        {/* A1 表示方法切替（自動／左右ペイン／ビュー切替） */}
        <fieldset
          aria-label="表示方法"
          data-testid="a1-layout-switcher"
          className="m-0 flex items-center gap-1 border-0 p-0"
        >
          {LAYOUT_MODES.map((mode) => {
            const selected = workspace.layoutMode === mode.id;
            const disabled = mode.id === "panes" && !canUsePanes;
            return (
              <Button
                key={mode.id}
                variant={selected ? "default" : "outline"}
                size="sm"
                disabled={disabled}
                aria-pressed={selected}
                data-testid={`layout-mode-${mode.id}`}
                onClick={() => conversationSessionStore.setLayoutMode(projectId, mode.id)}
              >
                {mode.label}
              </Button>
            );
          })}
        </fieldset>
      </div>

      {/* メイン作業領域（会話コンポーネントは他タブ切替時もアンマウントせず状態を保持する・判断8） */}
      <div
        ref={workspaceRef}
        data-testid="a1-pane-area"
        className="relative flex min-h-0 min-w-0 flex-1"
      >
        {/* 会話ペイン（アンマウント禁止） */}
        <div
          ref={(node) => {
            conversationPaneRef.current = node;
            boardRoute.pane.current = node;
          }}
          data-testid="s9-conversation-pane"
          onPointerDownCapture={() =>
            conversationSessionStore.recordPaneInteraction(projectId, "conversation")
          }
          onClickCapture={() =>
            conversationSessionStore.recordPaneInteraction(projectId, "conversation")
          }
          onKeyDownCapture={() =>
            conversationSessionStore.recordPaneInteraction(projectId, "conversation")
          }
          onWheelCapture={() =>
            conversationSessionStore.recordPaneInteraction(projectId, "conversation")
          }
          style={
            isPanesLayout
              ? { flex: "1 1 0%", minWidth: `${PANE_CONVERSATION_MIN_PX}px` }
              : undefined
          }
          className={cn(
            "min-h-0 min-w-0 flex-col",
            showConversation ? "flex" : "hidden",
            !isPanesLayout && "mx-auto w-full max-w-[var(--container-conversation)]",
          )}
        >
          {boardRoute.feedback}
          {error && !detail ? (
            <FetchErrorView
              variant="initial"
              target="会話"
              detail={error}
              retrying={loading}
              onRetry={() => void loadProjectConversation()}
            />
          ) : !detail ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              プロジェクト会話を読み込み中…
            </div>
          ) : (
            <BoardProject.Provider value={projectId}>
              <ConversationView
                conversationId={detail.id}
                displayTitle={projectName}
                isMainConversation={false}
                projectId={projectId}
                isArchived={isArchived}
                landingRequest={landingRequest}
                visible={showConversation}
                onLandingHandled={(request) => finishLanding(request, true)}
                onLandingFailed={(request) => finishLanding(request, false)}
                className="flex-1"
              />
            </BoardProject.Provider>
          )}
        </div>

        {/* A1 ペイン境界ドラッグハンドル（左右ペインかつ中央ボード表示時のみ） */}
        {isPanesLayout && showBoard ? (
          // biome-ignore lint/a11y/noStaticElementInteractions: ペイン境界リサイズハンドル（ドラッグ＋ダブルクリック既定復帰）
          <div
            data-testid="a1-pane-divider"
            title="ドラッグで幅を調整（ダブルクリックで既定幅に戻す）"
            onPointerDown={handleDividerPointerDown}
            onDoubleClick={() => conversationSessionStore.setConversationPaneWidth(projectId, null)}
            style={{ width: PANE_DIVIDER_PX }}
            className="relative z-10 shrink-0 cursor-col-resize touch-none bg-border after:absolute after:inset-y-0 after:-inset-x-1.5 after:content-[''] hover:bg-accent"
          />
        ) : null}

        {/* ボードペイン（タブ切替表示かつモバイル幅時のみ表示。常時マウント＋hidden 切替） */}
        <div
          hidden={!showBoard}
          data-testid="s9-board-pane"
          onPointerDownCapture={() =>
            conversationSessionStore.recordPaneInteraction(projectId, "board")
          }
          onClickCapture={() => conversationSessionStore.recordPaneInteraction(projectId, "board")}
          onKeyDownCapture={() =>
            conversationSessionStore.recordPaneInteraction(projectId, "board")
          }
          onWheelCapture={() => conversationSessionStore.recordPaneInteraction(projectId, "board")}
          style={
            isPanesLayout && showBoard
              ? { flex: "1 1 0%", minWidth: `${PANE_BOARD_MIN_PX}px` }
              : undefined
          }
          className={cn("min-h-0 flex-1", !isPanesLayout && "w-full")}
        >
          <BoardView store={board} visible={showBoard} taskLandingHash={taskLandingHash} />
        </div>

        {/* S11 スレッド返信一覧 */}
        {visited || showingReplies ? (
          <div
            ref={replyPane}
            hidden={!showingReplies}
            className="min-h-0 w-full flex-1 overflow-y-auto"
          >
            <ThreadIndex
              key={projectId}
              origin="chat"
              project={projectId}
              visible={showingReplies}
            />
          </div>
        ) : null}

        {/* S17/S18: retain the visited surface across ordinary project tab switches.
            The bound workspace is removed when the existing scope proof is lost. */}
        <VisitedSurface visible={workspace.activeTab === "documents"}>
          <div className="min-h-0 w-full flex-1">
            <NotesWorkspace
              scope={
                !loading &&
                !error &&
                !projectsLoading &&
                !projectLookupError &&
                project &&
                detail?.id &&
                detail.scope_type === "project_stream" &&
                detail.project_id === projectId
                  ? { project: projectId, conversation: detail.id, locked: isArchived }
                  : null
              }
              name={projectName}
              visible={workspace.activeTab === "documents"}
            />
          </div>
        </VisitedSurface>

        {/* S6 メンバー編成 */}
        {workspace.activeTab === "members" ? (
          <div className="min-h-0 w-full flex-1">
            <ProjectMembersScreen
              projectName={projectName}
              isArchived={isArchived}
              projectId={projectId}
              onClose={() => selectTab("conversation")}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * S17 未所属ノート一覧。
 */
export function UnaffiliatedNotesPlaceholderScreen() {
  return <NotesWorkspace scope={{ project: null, conversation: null, locked: false }} />;
}
