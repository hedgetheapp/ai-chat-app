import { Link, useParams, useSearch } from "@tanstack/react-router";
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { FetchErrorView } from "../components/anomaly";
import { Button } from "../components/ui/button";
import { useProjects } from "../frame";
import { cn } from "../lib/utils";
import {
  ConversationApiError,
  fetchConversationDetail,
  fetchConversations,
  fetchMainConversation,
} from "./api";
import { ConversationView } from "./conversation-view";
import { conversationSessionStore } from "./store";
import { ThreadRepliesView } from "./thread-replies-view";
import type {
  ConversationDetail,
  LandingRequest,
  ProjectLayoutMode,
  ProjectViewTab,
  ThreadReplyListItem,
} from "./types";

const PANE_CONVERSATION_MIN_PX = 340;
const PANE_BOARD_MIN_PX = 588;
const LAYOUT_PANES_MIN_CONTENT_PX = 929;
const PANE_DIVIDER_PX = 1;

/**
 * S8 メイン会話画面（ルート `/`、判断1・9・13）。
 */
export function MainConversationScreen() {
  const search = useSearch({ strict: false }) as { message?: string };
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [landingRequest, setLandingRequest] = useState<LandingRequest | null>(() =>
    search.message ? { messageId: search.message } : null,
  );

  useEffect(() => {
    if (search.message) {
      setLandingRequest({ messageId: search.message });
    }
  }, [search.message]);

  const loadMain = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const conv = await fetchMainConversation(signal);
      if (signal?.aborted) return;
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
      data-testid="screen-s8-main-conversation"
      className="mx-auto flex h-[calc(100dvh-var(--size-header)-var(--density-frame-padding)*2-1rem)] min-h-[420px] max-w-[var(--container-conversation)] flex-col"
    >
      <ConversationView
        conversationId={detail.id}
        displayTitle="メイン会話"
        isMainConversation={true}
        projectId={null}
        isArchived={detail.is_archived === 1}
        landingRequest={landingRequest}
        onLandingHandled={() => setLandingRequest(null)}
        className="flex-1"
      />
    </div>
  );
}

const PROJECT_TABS: readonly { readonly id: ProjectViewTab; readonly label: string }[] = [
  { id: "conversation", label: "会話" },
  { id: "board", label: "ボード" },
  { id: "replies", label: "スレッド返信" },
  { id: "documents", label: "ドキュメント" },
  { id: "members", label: "メンバー編成" },
];

const LAYOUT_MODES: readonly { readonly id: ProjectLayoutMode; readonly label: string }[] = [
  { id: "auto", label: "自動" },
  { id: "panes", label: "左右ペイン" },
  { id: "tabs", label: "ビュー切替" },
];

function ProjectPlaceholderPane({
  testId,
  title,
  taskRef,
  projectId,
  preserveBoardScroll = false,
}: {
  readonly testId: string;
  readonly title: string;
  readonly taskRef: string;
  readonly projectId: string;
  readonly preserveBoardScroll?: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!preserveBoardScroll || !scrollRef.current) return;
    const saved = conversationSessionStore.getWorkspaceState(projectId);
    scrollRef.current.scrollLeft = saved.boardScrollLeft;
    scrollRef.current.scrollTop = saved.boardScrollTop;
  }, [preserveBoardScroll, projectId]);

  return (
    <section
      ref={scrollRef}
      data-testid={testId}
      onScroll={
        preserveBoardScroll
          ? (event) => {
              conversationSessionStore.setBoardScroll(
                projectId,
                event.currentTarget.scrollLeft,
                event.currentTarget.scrollTop,
              );
            }
          : undefined
      }
      className="h-full overflow-auto rounded-[var(--radius-lg)] border border-border bg-surface p-6 text-foreground"
    >
      <h3 className="text-base font-semibold text-foreground">{title}</h3>
      <p className="mt-2 text-sm text-muted-foreground">
        {taskRef} で実装予定のプレースホルダ領域です。
      </p>
    </section>
  );
}

/**
 * S9 プロジェクト作業領域＋A1 外枠（ルート `/projects/$projectId`、判断8・9・10）。
 */
export function ProjectWorkspaceScreen() {
  const { projectId = "" } = useParams({ strict: false }) as { projectId?: string };
  const search = useSearch({ strict: false }) as { message?: string };
  const { projects } = useProjects();

  const workspace = useSyncExternalStore(
    (onStoreChange) => conversationSessionStore.subscribeWorkspace(projectId, onStoreChange),
    () => conversationSessionStore.getWorkspaceState(projectId),
  );

  const project = projects.find((p) => p.id === projectId) ?? null;
  const projectName = project?.name ?? `プロジェクト ${projectId.slice(0, 8)}`;

  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [landingRequest, setLandingRequest] = useState<LandingRequest | null>(() =>
    search.message ? { messageId: search.message } : null,
  );

  // 作業領域の実効幅（ResizeObserver で計測・判断8）
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(LAYOUT_PANES_MIN_CONTENT_PX);

  useEffect(() => {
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

  useEffect(() => {
    if (search.message) {
      setLandingRequest({ messageId: search.message });
      conversationSessionStore.setActiveTab(projectId, "conversation");
    }
  }, [search.message, projectId]);

  const loadProjectConversation = useCallback(
    async (signal?: AbortSignal) => {
      if (!projectId) return;
      setLoading(true);
      setError(null);
      try {
        const list = await fetchConversations({ projectId }, signal);
        if (signal?.aborted) return;
        const stream = list.find((c) => c.scope_type === "project_stream") ?? list[0] ?? null;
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
    },
    [projectId],
  );

  useEffect(() => {
    setDetail(null);
    const controller = new AbortController();
    void loadProjectConversation(controller.signal);
    return () => controller.abort();
  }, [loadProjectConversation]);

  const canUsePanes = containerWidth >= LAYOUT_PANES_MIN_CONTENT_PX;
  const isPanesLayout =
    canUsePanes &&
    workspace.layoutMode !== "tabs" &&
    (workspace.activeTab === "conversation" || workspace.activeTab === "board");

  // 左右ペイン → 単独表示へ退避するときは最後に操作した側（記録なければ会話）を開く（判断8）
  const prevPanesRef = useRef(isPanesLayout);
  useEffect(() => {
    if (
      prevPanesRef.current &&
      !isPanesLayout &&
      (workspace.activeTab === "conversation" || workspace.activeTab === "board")
    ) {
      conversationSessionStore.setActiveTab(projectId, workspace.lastSinglePaneTab);
    }
    prevPanesRef.current = isPanesLayout;
  }, [isPanesLayout, projectId, workspace.activeTab, workspace.lastSinglePaneTab]);

  // ペイン境界ドラッグ（会話下限 340px／ボード下限 588px、ダブルクリックで既定配分復帰・判断8）
  const handleDividerPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!workspaceRef.current) return;
    event.preventDefault();
    const containerRect = workspaceRef.current.getBoundingClientRect();
    const totalWidth = containerRect.width;
    const maxConversationWidth = Math.max(
      PANE_CONVERSATION_MIN_PX,
      totalWidth - PANE_BOARD_MIN_PX - PANE_DIVIDER_PX,
    );

    const handleMove = (moveEvent: PointerEvent) => {
      const rawWidth = moveEvent.clientX - containerRect.left;
      const clamped = Math.min(maxConversationWidth, Math.max(PANE_CONVERSATION_MIN_PX, rawWidth));
      conversationSessionStore.setConversationPaneWidth(projectId, Math.round(clamped));
    };

    const handleUp = () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
    };

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
  };

  // S11「スレッドを開く」遷移（判断9・仕上げ §4）
  const handleOpenThreadReply = useCallback(
    async (item: ThreadReplyListItem): Promise<boolean> => {
      try {
        const threadDetail = await fetchConversationDetail(item.conversation_id);
        const rootMsgId = item.root_message_id ?? threadDetail.root_message_id;
        if (!rootMsgId) {
          return false;
        }
        setLandingRequest({
          messageId: item.id,
          threadConversationId: threadDetail.id,
          rootMessageId: rootMsgId,
        });
        conversationSessionStore.setActiveTab(projectId, "conversation");
        return true;
      } catch {
        return false;
      }
    },
    [projectId],
  );

  const isArchived =
    project?.status === "archived" ||
    detail?.is_archived === 1 ||
    detail?.project_is_archived === true;

  const showConversation = isPanesLayout || workspace.activeTab === "conversation";
  const showBoard = isPanesLayout || workspace.activeTab === "board";

  const effectiveConversationPaneWidth =
    workspace.conversationPaneWidthPx !== null
      ? Math.min(
          Math.max(PANE_CONVERSATION_MIN_PX, workspace.conversationPaneWidthPx),
          Math.max(PANE_CONVERSATION_MIN_PX, containerWidth - PANE_BOARD_MIN_PX - PANE_DIVIDER_PX),
        )
      : null;

  return (
    <div
      ref={workspaceRef}
      data-testid="screen-s9-project-workspace"
      className="flex h-[calc(100dvh-var(--size-header)-var(--density-frame-padding)*2-1rem)] min-h-[420px] flex-col gap-3"
    >
      {/* 上部ビュー切替＋A1 レイアウト切替バー */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-[var(--radius-lg)] border border-border bg-surface px-3 py-2">
        <div
          role="tablist"
          aria-label="プロジェクトビュー切替"
          className="flex flex-wrap items-center gap-1"
        >
          {PROJECT_TABS.map((tab) => {
            const active = workspace.activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`project-tab-${tab.id}`}
                onClick={() => conversationSessionStore.setActiveTab(projectId, tab.id)}
                className={cn(
                  "inline-flex min-h-9 items-center rounded-[var(--radius-md)] px-3 py-1.5 text-sm font-medium transition-colors duration-[var(--duration-short)] ease-[var(--ease-ui)]",
                  active
                    ? "bg-accent text-accent-foreground"
                    : "text-foreground hover:bg-background",
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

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
      <div className="relative flex min-h-0 flex-1">
        {/* 会話ペイン（アンマウント禁止） */}
        <div
          data-testid="s9-conversation-pane"
          style={
            isPanesLayout
              ? effectiveConversationPaneWidth !== null
                ? { width: `${effectiveConversationPaneWidth}px`, flexShrink: 0 }
                : { flex: "1 1 0%", minWidth: `${PANE_CONVERSATION_MIN_PX}px` }
              : undefined
          }
          className={cn(
            "min-h-0 flex-col",
            showConversation ? "flex" : "hidden",
            !isPanesLayout && "mx-auto w-full max-w-[var(--container-conversation)]",
          )}
        >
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
            <ConversationView
              conversationId={detail.id}
              displayTitle={projectName}
              isMainConversation={false}
              projectId={projectId}
              isArchived={isArchived}
              landingRequest={landingRequest}
              onLandingHandled={() => setLandingRequest(null)}
              className="flex-1"
            />
          )}
        </div>

        {/* A1 ペイン境界ドラッグハンドル（左右ペイン表示時のみ） */}
        {isPanesLayout ? (
          // biome-ignore lint/a11y/noStaticElementInteractions: ペイン境界リサイズハンドル（ドラッグ＋ダブルクリック既定復帰）
          <div
            data-testid="a1-pane-divider"
            title="ドラッグで幅を調整（ダブルクリックで既定幅に戻す）"
            onPointerDown={handleDividerPointerDown}
            onDoubleClick={() => conversationSessionStore.setConversationPaneWidth(projectId, null)}
            className="mx-1 w-1.5 shrink-0 cursor-col-resize rounded-[var(--radius-full)] bg-border transition-colors hover:bg-accent"
          />
        ) : null}

        {/* ボードペイン（左右ペインまたはボードタブ時） */}
        {showBoard ? (
          <div
            data-testid="s9-board-pane"
            style={
              isPanesLayout ? { flex: "1 1 0%", minWidth: `${PANE_BOARD_MIN_PX}px` } : undefined
            }
            className={cn("min-h-0 flex-1", !isPanesLayout && "w-full")}
          >
            <ProjectPlaceholderPane
              testId="placeholder-s14-board"
              title="議場ボード（S14）"
              taskRef="T-24"
              projectId={projectId}
              preserveBoardScroll={true}
            />
          </div>
        ) : null}

        {/* S11 スレッド返信一覧 */}
        {workspace.activeTab === "replies" ? (
          <div className="min-h-0 w-full flex-1 overflow-y-auto">
            <ThreadRepliesView
              projectId={projectId}
              projectName={projectName}
              onOpenThreadReply={handleOpenThreadReply}
            />
          </div>
        ) : null}

        {/* S17 ドキュメント（プレースホルダ） */}
        {workspace.activeTab === "documents" ? (
          <div className="min-h-0 w-full flex-1">
            <ProjectPlaceholderPane
              testId="placeholder-s17-documents"
              title="ドキュメント（S17）"
              taskRef="T-27"
              projectId={projectId}
            />
          </div>
        ) : null}

        {/* S6 メンバー編成（プレースホルダ） */}
        {workspace.activeTab === "members" ? (
          <div className="min-h-0 w-full flex-1">
            <ProjectPlaceholderPane
              testId="placeholder-s6-members"
              title="メンバー編成（S6）"
              taskRef="T-26"
              projectId={projectId}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 未所属ノート仮画面（`/documents/unaffiliated`、判断1：T-27 で実画面に置換する仮ルート）。
 */
export function UnaffiliatedNotesPlaceholderScreen() {
  return (
    <section
      data-testid="placeholder-unaffiliated-notes"
      className="mx-auto max-w-[var(--container-conversation)] space-y-3 rounded-[var(--radius-lg)] border border-border bg-surface p-6 text-foreground"
    >
      <h2 className="text-lg font-semibold text-foreground">未所属ノート（仮画面）</h2>
      <p className="text-sm text-muted-foreground">
        このルート（/documents/unaffiliated）は T-23 で設けた仮ルートです。実画面（S17
        未所属一覧）および確定ルートは T-27 で実装・置換されます。
      </p>
      <div>
        <Button variant="outline" size="sm" asChild>
          <Link to="/">メイン会話へ戻る</Link>
        </Button>
      </div>
    </section>
  );
}
