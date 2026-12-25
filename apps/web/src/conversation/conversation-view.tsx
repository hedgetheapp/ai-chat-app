import { Link } from "@tanstack/react-router";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useOpenJobDetail } from "../board";
import { FetchErrorView, StatusBanner } from "../components/anomaly";
import { Button } from "../components/ui/button";
import { useOutboxEngine, useProjects, useProvidersStatus } from "../frame";
import { cn } from "../lib/utils";
import { useWindows } from "../windows";
import {
  ConversationApiError,
  createOrOpenThread,
  fetchConversationDetail,
  fetchConversations,
  fetchMainConversation,
  fetchMembers,
  fetchProjectMembers,
} from "./api";
import { ConversationComposer, storageBlocked } from "./composer";
import { ConversationStopBar } from "./conversation-stop";
import "./stage-one.css";
import { InlineThread } from "./inline-thread";
import { originalRecipient } from "./job-status-bar";
import { isPublicThreadRoot, locate, matchesThread, reach } from "./landing";
import {
  type ApprovalLandingFailure,
  isBoardApprovalRequest,
  reportApprovalLanding,
} from "./landing-feedback";
import { MessageRow } from "./message-row";
import { captureScrollPosition, restoreScrollPosition } from "./scroll-position";
import {
  CompletionPills,
  holdNew,
  LiveMembers,
  previousOrigin,
  scopedThreadInfo,
  shortTime,
} from "./stage-one";
import { conversationSessionStore } from "./store";
import { conversationSession, useConversationSyncSession } from "./sync-session";
import { SyncTools, useNoticeJump } from "./sync-tools";
import { ThreadHandoff, useThreadMemberSource, useThreadWorkspace } from "./thread-workspace";
import type {
  ConversationDetail,
  ConversationMember,
  LandingRequest,
  SyncJobSnapshot,
} from "./types";

/**
 * S8/S9 の着地対象。ルート側が同じ依頼を新しいオブジェクトで描画し直しても、
 * 読み取りの所有者・失敗表示を無効化しない。同一性に必要な公開会話情報だけを使う。
 */
export function landingIdentity(
  conversationId: string,
  projectId: string | null,
  request: LandingRequest | null,
): string | null {
  if (!request) return null;
  const detail = request.threadDetail;
  return JSON.stringify([
    conversationId,
    projectId,
    request.messageId,
    request.purpose,
    request.targetConversationId,
    request.threadConversationId,
    request.rootMessageId,
    request.archivedHint,
    request.titleHint,
    detail?.id,
    detail?.scope_type,
    detail?.parent_conversation_id,
    detail?.root_message_id,
    detail?.project_id,
    detail?.is_archived,
    detail?.project_is_archived,
    detail?.project_status,
    detail?.updated_at,
  ]);
}

// 小窓は開いた時点の詳細を引き継ぐ。一覧と詳細が矛盾した場合だけ、同じ会話を再照合する。
/** Do not use document-wide row selectors: same message can also be visible in a mini window. */
async function dedicatedLandingViewport(
  get: () => HTMLDivElement | null,
  signal: AbortSignal,
): Promise<HTMLDivElement | null> {
  const end = Date.now() + 5000;
  while (!signal.aborted && Date.now() < end) {
    const host = get();
    if (host) return host;
    await new Promise((resolve) => setTimeout(resolve, 32));
  }
  return null;
}
function MiniConversation({
  initial,
  title,
}: {
  readonly initial: ConversationDetail;
  readonly title: string;
}) {
  const { projects } = useProjects();
  const status = projects.find((p) => p.id === initial.project_id)?.status;
  const [checked, setChecked] = useState<{
    source: ConversationDetail;
    detail: ConversationDetail;
  } | null>(null);
  const detail = checked?.source === initial ? checked.detail : initial;
  const archivedProject = detail.project_is_archived || detail.project_status === "archived";
  useEffect(() => {
    if (!initial.project_id || !status || (status === "archived") === archivedProject) return;
    const owner = new AbortController();
    void fetchConversationDetail(initial.id, owner.signal).then(
      (next) => {
        if (
          owner.signal.aborted ||
          next.id !== initial.id ||
          next.scope_type !== "project_stream" ||
          next.project_id !== initial.project_id
        )
          return;
        setChecked({ source: initial, detail: next });
      },
      () => {
        /* 不明なら肯定情報を捨てず、読み取りのまま。 */
      },
    );
    return () => owner.abort();
  }, [initial, status, archivedProject]);

  return (
    <ConversationView
      conversationId={detail.id}
      displayTitle={title}
      isMainConversation={detail.scope_type === "main"}
      projectId={detail.project_id}
      isArchived={detail.is_archived === 1 || archivedProject}
      isInWindow={true}
      className="h-full border-0 rounded-none"
    />
  );
}

export interface ConversationViewProps {
  readonly conversationId: string;
  readonly displayTitle: string;
  readonly isMainConversation: boolean;
  readonly projectId: string | null;
  readonly isArchived: boolean;
  /** 小窓内で描画されている場合は true（ヘッダの未所属ノート導線等を調整） */
  readonly isInWindow?: boolean;
  readonly landingRequest?: LandingRequest | null;
  readonly visible?: boolean;
  readonly onKnownThreadJobs?: (threadId: string, jobs: readonly SyncJobSnapshot[] | null) => void;
  readonly onLandingHandled?: (request: LandingRequest) => void;
  readonly onLandingFailed?: (request: LandingRequest) => void;
  readonly className?: string;
}

/**
 * S8・S9・会話小窓で共用する会話本体コンポーネント（判断1・3・4・5・6・7・9・12）。
 */
export function ConversationView({
  conversationId,
  displayTitle,
  isMainConversation,
  projectId,
  isArchived: archived,
  visible = true,
  isInWindow = false,
  landingRequest = null,
  onKnownThreadJobs,
  onLandingHandled,
  onLandingFailed,
  className,
}: ConversationViewProps) {
  const openJob = useOpenJobDetail();
  const engine = useOutboxEngine();
  const workspace = useThreadWorkspace();
  const publishMembers = useThreadMemberSource();
  const surface = useRef(Symbol("conversation-surface"));
  const getLandingHost = workspace?.getLandingHost,
    showLanding = workspace?.showLanding;
  const activeWorkspace = useRef(workspace);
  activeWorkspace.current = workspace;
  const { projects } = useProjects();
  const { hasZeroEnabledProviders } = useProvidersStatus(conversationId);
  const { open: openWindow } = useWindows();

  const currentProject = projects.find((p) => p.id === projectId);
  const isArchived = archived || (!!projectId && currentProject?.status !== "active");
  const sectionRef = useRef<HTMLElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const session = useConversationSyncSession(conversationId, {
    visible,
    list: scrollContainerRef,
  });
  const jump = useNoticeJump(session, scrollContainerRef);
  const { syncNow, onViewportScroll } = session;
  // 同じ描画バッチで複数の子が開いても親への要求は一つ。
  const refreshScheduled = useRef<number | null>(null);
  const refreshCount = useCallback(() => {
    if (refreshScheduled.current !== null) return;
    refreshScheduled.current = window.requestAnimationFrame(() => {
      refreshScheduled.current = null;
      void syncNow();
    });
  }, [syncNow]);
  useLayoutEffect(
    () => () => {
      if (refreshScheduled.current !== null) window.cancelAnimationFrame(refreshScheduled.current);
      refreshScheduled.current = null;
    },
    [],
  );

  const viewState = useSyncExternalStore(
    (onStoreChange) => conversationSessionStore.subscribeView(conversationId, onStoreChange),
    () => conversationSessionStore.getViewState(conversationId),
  );

  // メンバー一覧取得（名前解決用の全メンバー＋指名先候補）
  const [allMembers, setAllMembers] = useState<readonly ConversationMember[]>([]);
  const [projectCandidates, setProjectCandidates] = useState<readonly ConversationMember[]>([]);
  const [membersLoading, setMembersLoading] = useState(true);
  const [membersError, setMembersError] = useState<string | null>(null);

  const [liveRoster, setLiveRoster] = useState<{
    project: string;
    members: readonly ConversationMember[];
  } | null>(null);
  const memberOwner = useRef<AbortController | null>(null);
  const loadMembers = useCallback(async () => {
    memberOwner.current?.abort();
    const owner = new AbortController();
    memberOwner.current = owner;
    const { signal } = owner;
    setProjectCandidates([]);
    setMembersLoading(true);
    setMembersError(null);
    try {
      const members = await fetchMembers(true, signal);
      if (signal?.aborted) return;
      setAllMembers(members);
      publishMembers?.(members);
      if (projectId) {
        const assignments = await fetchProjectMembers(projectId, signal);
        if (signal?.aborted) return;
        const roster = assignments
          .filter(
            (a) =>
              a.project_id === projectId &&
              a.is_active &&
              a.member_id === a.member.id &&
              !a.member.is_archived,
          )
          .map((a) => a.member);
        setProjectCandidates(roster);
        setLiveRoster({ project: projectId, members: roster });
      } else {
        setProjectCandidates(members.filter((m) => !m.is_archived));
      }
    } catch (err) {
      if (signal?.aborted) return;
      setMembersError(
        err instanceof ConversationApiError ? err.message : "メンバー一覧を取得できませんでした",
      );
    } finally {
      if (!signal?.aborted) {
        setMembersLoading(false);
      }
    }
  }, [projectId, publishMembers]);

  useLayoutEffect(() => {
    void loadMembers();
    return () => memberOwner.current?.abort();
  }, [loadMembers]);

  // 開いた会話を記録（メイン面表示時のみ・判断7）
  useEffect(() => {
    if (!isInWindow) {
      conversationSessionStore.recordOpenedConversation(conversationId);
    }
  }, [conversationId, isInWindow]);

  const membersById = useMemo(() => {
    const map = new Map<string, ConversationMember>();
    for (const m of allMembers) {
      map.set(m.id, m);
    }
    return map;
  }, [allMembers]);

  const candidateMembers = useMemo(
    () => (membersLoading || membersError ? [] : projectCandidates),
    [membersLoading, membersError, projectCandidates],
  );

  const jobsByOrigin = useMemo(() => {
    const map = new Map<string, SyncJobSnapshot[]>();
    for (const job of session.jobSnapshots) {
      let list = map.get(job.message_id);
      if (!list) {
        list = [];
        map.set(job.message_id, list);
      }
      list.push(job);
    }
    return map;
  }, [session.jobSnapshots]);

  const activeOrigins = new Set(
    session.jobSnapshots.filter((j) => j.status === "running").map((j) => j.message_id),
  );
  const working = new Set<string>();
  let paused = 0;
  for (const row of session.displayState.rows) {
    if (row.kind === "local") {
      if (row.entry.conversation_id === conversationId && row.entry.state === "paused_auth")
        paused++;
    } else if (
      row.message.conversation_id === conversationId &&
      activeOrigins.has(row.message_id)
    ) {
      const member = originalRecipient(row.message.structured_actions_json);
      if (member) working.add(member);
    }
  }
  const composerBusy = useCallback(
    () =>
      !!sectionRef.current?.querySelector("[data-cv-composer]:focus-within") ||
      !!conversationSessionStore.getViewState(conversationId).composerDraft.content,
    [conversationId],
  );

  // スクロール位置管理（末尾追従・過去ログ閲覧時の基準メッセージ保持・新着案内）

  const unreadBaseline = useRef<{
    conversation: string;
    count: number;
    loaded: boolean;
  } | null>(null);
  const [hasUnreadNew, setHasUnreadNew] = useState(false);
  const [retryLanding, setRetryLanding] = useState(0);
  const landingKey = landingIdentity(conversationId, projectId, landingRequest);
  const requestRef = useRef(landingRequest);
  useLayoutEffect(() => {
    requestRef.current = landingRequest;
  }, [landingRequest]);
  // Board-side requests may carry a distinct approval/landing identity. Keep
  // their existing reference-based invalidation; never coalesce those requests.
  const boardApprovalLanding = !!landingRequest && isBoardApprovalRequest(landingRequest);
  const boardRequest =
    boardApprovalLanding ||
    (landingRequest && "fromBoard" in landingRequest && landingRequest.fromBoard === true)
      ? landingRequest
      : null;
  // S11 explicit retry fetches a new verified thread detail. Its ownership
  // is distinct even if the returned thread and message identifiers match.
  const selectedThreadDetail = landingRequest?.threadDetail ?? null;
  const [failedLandingKey, setFailedLandingKey] = useState<string | null>(null);
  const landingError =
    landingKey !== null && failedLandingKey === landingKey
      ? "指定されたメッセージを取得できませんでした"
      : null;
  const positioning = useRef(false);
  const landingChild = useRef<string | null>(null);
  const initialPositionedRef = useRef(false);
  const restore = useRef<number | null>(null);
  const cancelRestore = useCallback(() => {
    if (restore.current !== null) window.cancelAnimationFrame(restore.current);
    restore.current = null;
  }, []);
  useLayoutEffect(() => cancelRestore, [cancelRestore]);
  const callbacks = useRef({ onLandingHandled, onLandingFailed });
  useLayoutEffect(() => {
    callbacks.current = { onLandingHandled, onLandingFailed };
  });

  useLayoutEffect(() => {
    void retryLanding;
    setFailedLandingKey(null);
    const request = requestRef.current;
    if (!request || !visible || landingKey === null) return;
    const owner = new AbortController();
    const { signal } = owner;
    const currentRequest = () => {
      const latest = requestRef.current;
      if (
        signal.aborted ||
        !latest ||
        (latest.threadDetail ?? null) !== selectedThreadDetail ||
        (boardRequest
          ? latest !== boardRequest
          : landingIdentity(conversationId, projectId, latest) !== landingKey)
      ) {
        return null;
      }
      return latest;
    };
    positioning.current = true;
    landingChild.current = request.threadConversationId ?? request.targetConversationId ?? null;
    cancelRestore();
    initialPositionedRef.current = true;
    const boardApproval = isBoardApprovalRequest(request);
    const requestPath = activeWorkspace.current?.path;
    const ownsSurface = () =>
      currentRequest() !== null && activeWorkspace.current?.path === requestPath;
    // locate may need the child to mount/synchronise before it resolves. Wake only
    // the currently owned matching surface as soon as that child is identified;
    // this does not open or confirm a different/unknown thread.
    const markChild = (id: string | null) => {
      if (!id || !ownsSurface()) return;
      landingChild.current = id;
      if (id !== conversationId) showLanding?.(surface.current, conversationId, projectId, id);
    };
    if (landingChild.current) markChild(landingChild.current);
    const publicRoot = (id: string) =>
      engine
        .getConversationDisplay(conversationId)
        .rows.some(
          (row) =>
            row.kind === "confirmed" &&
            row.message_id === id &&
            isPublicThreadRoot(row.message, conversationId, projectId),
        );
    // An existing verified expansion is sufficient, but direct-URL landing may
    // resolve a child before the ordinary reply-count projection exists. In that
    // case re-read the existing authenticated parent-scoped list; do NOT waive
    // verifiedParent or create a thread. The original public root must be present.
    const ensureVerifiedExpansion = async (child: string) => {
      const known = Object.entries(
        conversationSessionStore.getViewState(conversationId).expandedThreads,
      ).filter(
        ([root, t]) =>
          t.threadConversationId === child && t.rootMessageId === root && publicRoot(root),
      );
      if (known.length === 1 && known[0]?.[1].verifiedParent === true) return true;
      const list = await fetchConversations({ parentConversationId: conversationId }, signal);
      if (!ownsSurface()) return false;
      const matches = list.filter(
        (t) =>
          t.id === child &&
          !!t.root_message_id &&
          matchesThread(t, conversationId, projectId, t.root_message_id),
      );
      if (matches.length !== 1) return false;
      const verified = matches[0];
      if (!verified?.root_message_id || !publicRoot(verified.root_message_id)) return false;
      if (known.length > 0 && (known.length !== 1 || known[0]?.[0] !== verified.root_message_id))
        return false;
      // This only expands an existing, read-verified child under its public root.
      // Workspace still owns selection; its dirty/owner checks cannot be bypassed.
      conversationSessionStore.expandThread(conversationId, {
        threadConversationId: verified.id,
        rootMessageId: verified.root_message_id,
        title: verified.title,
        isArchived: verified.is_archived === 1,
        verifiedParent: true,
      });
      return true;
    };
    const run = async () => {
      let failure: ApprovalLandingFailure = "not_found";
      try {
        const target = await locate(
          engine,
          conversationId,
          projectId,
          request,
          signal,
          markChild,
          boardApproval
            ? (reason) => {
                failure = reason;
              }
            : undefined,
        );
        if (!ownsSurface()) return;
        const child = target && target.id !== conversationId ? target.id : null;
        const requested = request.threadConversationId ?? request.targetConversationId ?? null;
        const announced = landingChild.current;
        const consistent =
          !!target &&
          (!requested || target.id === requested) &&
          (!announced || announced === conversationId || announced === target.id);
        if (child && consistent) {
          const verified = await ensureVerifiedExpansion(child);
          if (!ownsSurface()) return;
          if (!verified) throw Error("分岐元を確認できません");
          markChild(child);
        }
        const currentHost = () =>
          child && getLandingHost
            ? getLandingHost(surface.current, conversationId, projectId, child)
            : null;
        const viewport = consistent
          ? child
            ? await dedicatedLandingViewport(currentHost, signal)
            : scrollContainerRef.current
          : null;
        const generation = child ? viewport?.dataset.g3Generation : null;
        // Only the current verified owner host and generation can witness reach.
        if (
          target &&
          viewport &&
          consistent &&
          ownsSurface() &&
          (await reach(viewport, target, signal)) &&
          ownsSurface() &&
          (!child ||
            (viewport === currentHost() &&
              !!generation &&
              viewport.dataset.g3Generation === generation &&
              Array.from(
                viewport.querySelectorAll<HTMLElement>("[data-message-id][data-conversation]"),
              ).some(
                (row) =>
                  row.dataset.messageId === target.messageId &&
                  row.dataset.conversation === target.id &&
                  row.closest("[hidden]") === null &&
                  row.contains(document.activeElement),
              ))) &&
          (!!child || viewport === scrollContainerRef.current)
        ) {
          const latest = currentRequest();
          if (!latest) return;
          if ("fromBoard" in latest && latest.fromBoard === true)
            reportApprovalLanding(latest, "proposal");
          landingChild.current = null;
          positioning.current = false;
          callbacks.current.onLandingHandled?.(latest);
          return;
        }
        // The ID was resolved, but we could not present the requested target.
        if (target) failure = "lookup_failed";
      } catch (error) {
        // 同一対象の取得拒否と、取得できた集合に見つからない場合を分ける。
        failure =
          error instanceof ConversationApiError && error.status === 404
            ? "not_found"
            : "lookup_failed";
      }
      const latest = currentRequest();
      if (!latest) return;
      landingChild.current = null;
      positioning.current = false;
      if (boardApproval && callbacks.current.onLandingFailed) {
        reportApprovalLanding(latest, failure);
        callbacks.current.onLandingFailed(latest);
      } else if (latest.threadDetail && callbacks.current.onLandingFailed) {
        callbacks.current.onLandingFailed(latest);
      } else {
        setFailedLandingKey(landingKey);
      }
    };
    void run();
    return () => {
      owner.abort();
      landingChild.current = null;
      positioning.current = false;
    };
  }, [
    landingKey,
    boardRequest,
    selectedThreadDetail,
    retryLanding,
    visible,
    cancelRestore,
    engine,
    conversationId,
    projectId,
    getLandingHost,
    showLanding,
  ]);

  const [threadActionError, setThreadActionError] = useState<string | null>(null);
  const [threadComposerRequest, setThreadComposerRequest] = useState<{
    rootId: string;
  } | null>(null);
  const threadComposerOwner = useRef(0);
  const continuing = useRef(new Set<string>());
  // biome-ignore lint/correctness/useExhaustiveDependencies: 会話・可視の切替時にも cleanup で継続要求を無効化する必要があるため、依存に意図的に含める
  useLayoutEffect(
    () => () => {
      threadComposerOwner.current++;
    },
    [conversationId, visible],
  );

  // 「別の会話を小窓で開く」メニュー（判断12）
  const [miniWindowMenuOpen, setMiniWindowMenuOpen] = useState(false);
  const [miniWindowBusy, setMiniWindowBusy] = useState(false);
  const [miniWindowError, setMiniWindowError] = useState<string | null>(null);

  const scrollToBottom = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setHasUnreadNew(false);
    conversationSessionStore.updateViewState(conversationId, (prev) => ({
      ...prev,
      followTail: true,
      anchorMessageId: null,
      anchorOffsetPx: 0,
    }));
  }, [conversationId]);

  // 行数増加時の末尾追従／新着案内
  useEffect(() => {
    const currentCount = session.displayState.rows.length;

    const before = unreadBaseline.current;
    unreadBaseline.current = {
      conversation: conversationId,
      count: currentCount,
      loaded: session.hasLoadedOnce,
    };
    if (!before || before.conversation !== conversationId) {
      setHasUnreadNew(false);
      return;
    }
    if (positioning.current || !before.loaded) return;
    // 完了通知は独立した下端ピルが元の対象行へ移動する。通知だけの変化で
    // 通常新着の自動スクロールを再発火しない（行増加は従来どおり扱う）。
    if (currentCount > before.count) {
      if (
        !holdNew(
          viewState.followTail,
          !isInWindow && composerBusy(),
          false,
          !isInWindow && !!session.syncError,
        )
      ) {
        cancelRestore();
        restore.current = window.requestAnimationFrame(() => {
          restore.current = null;
          if (positioning.current) return;
          if (!isInWindow && composerBusy()) {
            setHasUnreadNew(true);
            return;
          }
          const el = scrollContainerRef.current;
          if (el) {
            el.scrollTop = el.scrollHeight;
          }
        });
      } else {
        setHasUnreadNew(true);
      }
    }
  }, [
    session.displayState.rows.length,
    session.hasLoadedOnce,
    session.syncError,
    viewState.followTail,
    cancelRestore,
    isInWindow,
    composerBusy,
    conversationId,
  ]);

  // 初回の位置復元は明示的な移動を追い越さない。
  useEffect(() => {
    if (!session.hasLoadedOnce || initialPositionedRef.current || positioning.current) return;
    initialPositionedRef.current = true;

    const el = scrollContainerRef.current;
    if (!el) return;

    if (viewState.followTail || !viewState.anchorMessageId) {
      cancelRestore();
      restore.current = window.requestAnimationFrame(() => {
        restore.current = null;
        if (!positioning.current && scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
        }
      });
    } else {
      restoreScrollPosition(el, {
        key: viewState.anchorMessageId,
        offset: viewState.anchorOffsetPx,
      });
    }
  }, [
    session.hasLoadedOnce,
    cancelRestore,
    viewState.followTail,
    viewState.anchorMessageId,
    viewState.anchorOffsetPx,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 行・同期状態の変化でも位置復元を再実行する起動条件として依存に意図的に含める
  useLayoutEffect(() => {
    const viewport = scrollContainerRef.current;
    if (!viewport || !visible || viewState.followTail || !viewState.anchorMessageId) return;
    const key = viewState.anchorMessageId;
    const restoreAnchor = () => {
      if (!positioning.current) {
        restoreScrollPosition(viewport, {
          key,
          offset: viewState.anchorOffsetPx,
        });
      }
    };
    restoreAnchor();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(restoreAnchor);
    observer.observe(viewport);
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild);
    return () => observer.disconnect();
  }, [
    session.displayState.rows,
    session.syncError,
    viewState.followTail,
    viewState.anchorMessageId,
    viewState.anchorOffsetPx,
    visible,
  ]);

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    onViewportScroll();
    cancelRestore();
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= 36;

    if (nearBottom) {
      if (isInWindow || (!composerBusy() && !session.syncError)) setHasUnreadNew(false);
      if (!viewState.followTail) {
        conversationSessionStore.updateViewState(conversationId, (prev) => ({
          ...prev,
          followTail: true,
          anchorMessageId: null,
          anchorOffsetPx: 0,
        }));
      }
      return;
    }

    const position = captureScrollPosition(el);
    conversationSessionStore.updateViewState(conversationId, (prev) => ({
      ...prev,
      followTail: false,
      anchorMessageId: position?.key ?? prev.anchorMessageId,
      anchorOffsetPx: position?.offset ?? prev.anchorOffsetPx,
    }));
  }, [
    conversationId,
    viewState.followTail,
    cancelRestore,
    onViewportScroll,
    isInWindow,
    composerBusy,
    session.syncError,
  ]);

  // スレッド展開／作成（判断6）
  const handleToggleThread = useCallback(
    async (rootMessageId: string, openOnly = false): Promise<string | null> => {
      setThreadActionError(null);
      if (conversationSessionStore.getViewState(conversationId).expandedThreads[rootMessageId]) {
        const existing =
          conversationSessionStore.getViewState(conversationId).expandedThreads[rootMessageId];
        const w = activeWorkspace.current;
        const active = w?.target?.ref;
        const owns =
          existing &&
          active?.id === existing.threadConversationId &&
          active.parent_id === conversationId &&
          active.root_id === rootMessageId &&
          active.project_id === projectId;
        if (openOnly) {
          if (owns) w?.setTab("thread");
          return null;
        }
        if (owns && w?.close() === false) return "未保存の入力があります";
        threadComposerOwner.current++;
        setThreadComposerRequest(null);
        conversationSessionStore.collapseThread(conversationId, rootMessageId);
        return null;
      }

      const known = session.threadReplyCounts[rootMessageId];
      if (known && !scopedThreadInfo(known, conversationId, rootMessageId)) {
        const message = "スレッドの分岐元を確認できません";
        setThreadActionError(message);
        return message;
      }
      if (known) {
        conversationSessionStore.expandThread(conversationId, {
          threadConversationId: known.conversation_id,
          rootMessageId,
          title: "スレッド",
          isArchived: false,
        });
        return null;
      }

      if (isArchived) {
        const msg = "アーカイブ済みのためスレッドを作成できません";
        setThreadActionError(msg);
        return msg;
      }

      try {
        const threadDetail = await createOrOpenThread(conversationId, rootMessageId);
        if (!matchesThread(threadDetail, conversationId, projectId, rootMessageId)) {
          setThreadActionError("スレッドの分岐元を確認できません");
          return "スレッドの分岐元を確認できません";
        }
        conversationSessionStore.expandThread(conversationId, {
          verifiedParent: true,
          threadConversationId: threadDetail.id,
          rootMessageId,
          title: threadDetail.title,
          isArchived: threadDetail.is_archived === 1,
        });
        return null;
      } catch (err) {
        const msg =
          err instanceof ConversationApiError
            ? err.code === "root_not_branchable"
              ? "この発言からはスレッドを作成できません"
              : err.code === "conversation_archived"
                ? "アーカイブ済みのためスレッドを作成できません"
                : err.message
            : "スレッドを開けませんでした";
        setThreadActionError(msg);
        return msg;
      }
    },
    [conversationId, isArchived, projectId, session.threadReplyCounts],
  );
  const handleContinueThread = async (rootId: string) => {
    if (continuing.current.has(rootId)) return null;
    continuing.current.add(rootId);
    const owner = ++threadComposerOwner.current;
    try {
      const error = await handleToggleThread(rootId, true);
      if (!error && owner === threadComposerOwner.current) setThreadComposerRequest({ rootId });
      return error;
    } finally {
      continuing.current.delete(rootId);
    }
  };

  // S8 unresumable 絞り込み再実行（判断13）
  const rerunRead = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => rerunRead.current?.abort(), []);
  const rerunState = useRef({
    projects,
    candidateMembers,
    isArchived,
    hasZeroEnabledProviders,
  });
  useLayoutEffect(() => {
    rerunState.current = {
      projects,
      candidateMembers,
      isArchived,
      hasZeroEnabledProviders,
    };
  });
  const handleRerunWithProject = useCallback(
    async (params: {
      readonly originId: string;
      readonly contentMd: string;
      readonly recipientMemberId: string;
      readonly projectId: string;
    }): Promise<string | null> => {
      if (
        storageBlocked(engine.getSnapshot()) ||
        conversationSessionStore.getViewState(conversationId).composerDraft.saveOutcomeUnknown ||
        !isMainConversation ||
        projectId !== null ||
        isArchived ||
        hasZeroEnabledProviders ||
        !projects.some((p) => p.id === params.projectId && p.status === "active") ||
        !candidateMembers.some((m) => m.id === params.recipientMemberId && !m.is_archived) ||
        !session.displayState.rows.some(
          (row) =>
            row.kind === "confirmed" &&
            row.message_id === params.originId &&
            row.message.sender_type === "user" &&
            row.message.content_md === params.contentMd &&
            originalRecipient(row.message.structured_actions_json) === params.recipientMemberId,
        )
      ) {
        return "元の指名先または対象プロジェクトが無効です";
      }
      const release = conversationSessionStore.beginSend(conversationId);
      if (!release) return "送信中です";
      try {
        const controller = new AbortController();
        rerunRead.current = controller;
        const members = await fetchMembers(true, controller.signal);
        const current = rerunState.current;
        const recipient = members.filter((m) => m.id === params.recipientMemberId);
        const latest = conversationSession(engine, conversationId).snapshot();
        if (
          controller.signal.aborted ||
          storageBlocked(engine.getSnapshot()) ||
          conversationSessionStore.getViewState(conversationId).composerDraft.saveOutcomeUnknown ||
          current.isArchived ||
          current.hasZeroEnabledProviders ||
          !latest.displayState.rows.some(
            (row) =>
              row.kind === "confirmed" &&
              row.message_id === params.originId &&
              row.message.sender_type === "user" &&
              row.message.content_md === params.contentMd &&
              originalRecipient(row.message.structured_actions_json) === params.recipientMemberId,
          ) ||
          !latest.jobSnapshots.some(
            (job) => job.message_id === params.originId && job.status === "unresumable",
          ) ||
          recipient.length !== 1 ||
          recipient[0]?.is_archived !== false ||
          !current.candidateMembers.some((m) => m.id === params.recipientMemberId) ||
          !current.projects.some((p) => p.id === params.projectId && p.status === "active")
        ) {
          return "元の指名先または対象プロジェクトが無効です";
        }
        const result = await engine
          .enqueue({
            conversation_id: conversationId,
            content_md: params.contentMd,
            recipients: [{ member_id: params.recipientMemberId }],
            cross_reference_project_id: params.projectId,
          })
          .catch(() => {
            conversationSessionStore.setComposerDraft(conversationId, {
              saveError:
                "送信箱への保存結果が未確認です。既存の送信箱記録を確認するまで再送しません。",
              saveOutcomeUnknown: true,
            });
            return null;
          });
        if (result === null) return "送信箱への保存結果が未確認です";
        if (!result.ok) {
          return result.message || "再実行の送信に失敗しました";
        }
        return null;
      } finally {
        rerunRead.current = null;
        release();
      }
    },
    [
      conversationId,
      engine,
      session.displayState.rows,
      projects,
      candidateMembers,
      isArchived,
      hasZeroEnabledProviders,
      isMainConversation,
      projectId,
    ],
  );

  // 別の会話を小窓で開く（判断12）
  const openConversationInMiniWindow = async (
    target:
      | { readonly kind: "main" }
      | {
          readonly kind: "project";
          readonly projectId: string;
          readonly name: string;
        },
    triggerElement: HTMLElement | null,
  ) => {
    if (miniWindowBusy) return;
    setMiniWindowBusy(true);
    setMiniWindowError(null);
    try {
      let targetDetail: ConversationDetail | null = null;
      let title = "メイン会話";
      if (target.kind === "main") {
        const main = await fetchMainConversation();
        if (main.scope_type === "main" && main.project_id === null) targetDetail = main;
        title = "メイン会話";
      } else {
        const list = await fetchConversations({ projectId: target.projectId });
        targetDetail =
          list.find(
            (c) => c.scope_type === "project_stream" && c.project_id === target.projectId,
          ) ?? null;
        title = target.name;
      }
      if (!targetDetail) {
        setMiniWindowError("対象の会話が見つかりませんでした");
        return;
      }
      const resolvedDetail = targetDetail;
      const resolvedTitle = title;
      setMiniWindowMenuOpen(false);
      openWindow({
        target: { kind: "conversation", id: resolvedDetail.id },
        title: resolvedTitle,
        triggerElement,
        renderContent: () => <MiniConversation initial={resolvedDetail} title={resolvedTitle} />,
      });
    } catch {
      setMiniWindowError("会話を開けませんでした");
    } finally {
      setMiniWindowBusy(false);
    }
  };

  const miniWindowTargets = useMemo(() => {
    const items: Array<
      | { readonly key: string; readonly kind: "main"; readonly label: string }
      | {
          readonly key: string;
          readonly kind: "project";
          readonly projectId: string;
          readonly label: string;
        }
    > = [];
    if (!isMainConversation) {
      items.push({ key: "main", kind: "main", label: "メイン会話" });
    }
    for (const p of projects) {
      if (p.id === projectId) continue;
      items.push({
        key: `project:${p.id}`,
        kind: "project",
        projectId: p.id,
        label: p.status === "archived" ? `${p.name}（アーカイブ済み）` : p.name,
      });
    }
    return items;
  }, [isMainConversation, projects, projectId]);

  return (
    <section
      ref={sectionRef}
      data-cv-pane={!isInWindow || undefined}
      data-testid={`conversation-view-${conversationId}`}
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-col rounded-[var(--radius-lg)] border border-border bg-surface",
        isInWindow ? "overflow-x-hidden overflow-y-auto" : "overflow-hidden",
        className,
      )}
    >
      {!isInWindow && paused > 0 && (
        <div className="cv-warning" role="alert">
          認証が期限切れのため送信を停止しています（未達 {paused}件）{" "}
          <Link to="/login">再ログイン</Link>
        </div>
      )}
      {/* 会話ヘッダ */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-4 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {isArchived ? (
            <span className="text-xs font-medium text-muted-foreground">アーカイブ済み</span>
          ) : null}
          {/* 同期中表示は出さない（2026-12-25 本人指示）：応答待ちポーリングのたびに
              出入りしてヘッダー高さが変わり、ページ全体がカクつくため。
              同期処理（session.isSyncing・ポーリング）自体は従来どおり動かす。 */}
        </div>

        <div className="relative flex flex-wrap items-center gap-2">
          {isMainConversation && !isInWindow ? (
            <Button variant="ghost" size="sm" asChild>
              <Link to="/documents/unaffiliated" data-testid="s8-unaffiliated-notes-link">
                未所属ノート
              </Link>
            </Button>
          ) : null}

          {miniWindowTargets.length > 0 ? (
            <div className="relative">
              <Button
                variant="outline"
                size="sm"
                aria-expanded={miniWindowMenuOpen}
                data-testid={`open-mini-window-menu-${conversationId}`}
                onClick={() => {
                  setMiniWindowMenuOpen((prev) => !prev);
                  setMiniWindowError(null);
                }}
              >
                別の会話を小窓で開く
              </Button>
            </div>
          ) : null}
        </div>
      </header>

      {miniWindowMenuOpen ? (
        <div
          role="menu"
          data-testid="mini-window-menu"
          aria-label="小窓で開く会話"
          className="mx-3 mt-1 max-h-[min(7rem,30dvh)] shrink-0 overflow-y-auto overscroll-contain rounded-[var(--radius-md)] border border-border-strong bg-surface p-1 shadow-sm"
        >
          {miniWindowTargets.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              disabled={miniWindowBusy}
              onClick={(event) =>
                void openConversationInMiniWindow(
                  item.kind === "main"
                    ? { kind: "main" }
                    : {
                        kind: "project",
                        projectId: item.projectId,
                        name: item.label,
                      },
                  event.currentTarget,
                )
              }
              className="flex min-h-9 w-full items-center rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-background disabled:opacity-50"
            >
              <span className="truncate">{item.label}</span>
            </button>
          ))}
          {miniWindowError ? (
            <p role="alert" className="px-2.5 py-1 text-xs text-state-failed-foreground">
              {miniWindowError}
            </p>
          ) : null}
        </div>
      ) : null}

      <SyncTools session={session} />

      {/* 着地失敗・スレッド操作エラー */}
      {landingError ? (
        <div className="shrink-0 px-4 pt-2">
          <StatusBanner
            role="alert"
            title={landingError}
            titleTone="failed"
            className="rounded-[var(--radius-md)]"
            actions={
              <Button variant="outline" size="sm" onClick={() => setRetryLanding((n) => n + 1)}>
                再試行
              </Button>
            }
          />
        </div>
      ) : null}

      {threadActionError ? (
        <div className="shrink-0 px-4 pt-2">
          <StatusBanner
            role="alert"
            title={threadActionError}
            titleTone="failed"
            className="rounded-[var(--radius-md)]"
            actions={
              <Button variant="ghost" size="sm" onClick={() => setThreadActionError(null)}>
                閉じる
              </Button>
            }
          />
        </div>
      ) : null}

      {!isInWindow && session.syncError && !boardApprovalLanding && session.hasLoadedOnce && (
        <div className="cv-sync" role="status">
          最新状態の取得に失敗
          {session.lastFetchedAtMs !== null && `（最終取得 ${shortTime(session.lastFetchedAtMs)}）`}
          <button type="button" onClick={() => void session.syncNow()}>
            再試行
          </button>
        </div>
      )}
      {!isInWindow && !isMainConversation && projectId && liveRoster?.project === projectId && (
        <LiveMembers
          members={liveRoster.members}
          working={working}
          jobs={session.jobSnapshots}
          navigateTo={(_memberId, job, trigger) => {
            if (job) openJob(job.job_id, "", trigger);
            else conversationSessionStore.setActiveTab(projectId, "board");
          }}
          stale={!!membersError || !!session.syncError}
        />
      )}
      {/* メッセージ列 */}
      <div
        data-sync-viewport=""
        ref={scrollContainerRef}
        onScroll={handleScroll}
        data-testid={`message-list-${conversationId}`}
        className={cn(
          "flex-1 overflow-y-auto overscroll-contain px-4 py-4 [overflow-anchor:none] [overflow-x:clip]",
          isInWindow ? "min-h-16" : "min-h-0",
        )}
      >
        {!boardApprovalLanding &&
        session.syncError &&
        !session.hasLoadedOnce &&
        session.displayState.rows.length === 0 ? (
          <FetchErrorView
            variant="initial"
            target="会話"
            detail={session.syncError}
            retrying={session.isSyncing}
            onRetry={() => void session.syncNow()}
          />
        ) : (
          <div
            data-cv-column={!isInWindow || undefined}
            className="cv-message-list flex flex-col gap-[var(--density-message-gap)]"
          >
            {!boardApprovalLanding &&
            session.syncError &&
            (isInWindow || !session.hasLoadedOnce) ? (
              <FetchErrorView
                variant={session.hasLoadedOnce ? "update" : "initial"}
                target="会話"
                lastFetchedAt={session.lastFetchedAt}
                detail={session.syncError}
                retrying={session.isSyncing}
                onRetry={() => void session.syncNow()}
              />
            ) : null}

            {session.displayState.rows.length === 0 ? (
              <p
                data-testid={`conversation-empty-${conversationId}`}
                className="py-8 text-center text-sm text-muted-foreground"
              >
                {session.hasLoadedOnce
                  ? isArchived
                    ? "閲覧専用です（メッセージはありません）"
                    : "まだ発言はありません。"
                  : "会話を読み込み中…"}
              </p>
            ) : (
              session.displayState.rows.map((row) => {
                if (
                  !isInWindow &&
                  (row.kind === "confirmed"
                    ? row.message.conversation_id
                    : row.entry.conversation_id) !== conversationId
                )
                  return null;
                const expandedThread =
                  row.kind === "confirmed"
                    ? (viewState.expandedThreads[row.message_id] ?? null)
                    : null;
                const threadInfo =
                  row.kind === "confirmed"
                    ? scopedThreadInfo(
                        session.threadReplyCounts[row.message_id],
                        row.message.conversation_id,
                        row.message_id,
                        expandedThread?.threadConversationId,
                        session.hasCaughtUpToBoundary && session.syncError === null,
                      )
                    : null;

                return (
                  <MessageRow
                    key={`${row.kind}:${row.message_id}`}
                    stageOne={!isInWindow}
                    completion={
                      !isInWindow
                        ? previousOrigin(
                            row,
                            session.displayState.rows,
                            session.jobSnapshots,
                            conversationId,
                          )
                        : null
                    }
                    row={row}
                    allRows={session.displayState.rows}
                    jobsForOrigin={
                      row.kind === "confirmed" ? (jobsByOrigin.get(row.message_id) ?? []) : []
                    }
                    membersById={membersById}
                    projects={projects}
                    isMainConversation={isMainConversation}
                    viewProjectId={projectId}
                    isThread={false}
                    isArchived={isArchived}
                    hasZeroEnabledProviders={hasZeroEnabledProviders}
                    hasCaughtUpToBoundary={session.hasCaughtUpToBoundary}
                    hasSyncError={session.syncError !== null}
                    frozenNowMs={session.lastFetchedAtMs}
                    threadInfo={threadInfo}
                    isThreadExpanded={expandedThread !== null}
                    onToggleThread={(rootId) => void handleToggleThread(rootId)}
                    onSyncNow={session.syncNow}
                    onRerunWithProject={isMainConversation ? handleRerunWithProject : undefined}
                    onOpenThreadForOrigin={handleContinueThread}
                    threadSlot={
                      row.kind === "confirmed" && expandedThread ? (
                        <ThreadHandoff
                          surface={surface.current}
                          mini={isInWindow}
                          verified={
                            isPublicThreadRoot(row.message, conversationId, projectId) &&
                            (threadInfo?.conversation_id === expandedThread.threadConversationId ||
                              expandedThread.verifiedParent === true)
                          }
                          thread={{
                            id: expandedThread.threadConversationId,
                            parent_id: conversationId,
                            root_id: row.message_id,
                            project_id: projectId,
                          }}
                          visible={visible}
                          dismiss={() =>
                            conversationSessionStore.collapseThread(conversationId, row.message_id)
                          }
                        >
                          {(panelVisible) => (
                            <InlineThread
                              key={expandedThread.threadConversationId}
                              stageOne={!isInWindow}
                              limitState={threadInfo?.baton_limit_state}
                              landingChild={landingChild}
                              verifiedParent={
                                threadInfo?.conversation_id ===
                                  expandedThread.threadConversationId ||
                                expandedThread.verifiedParent === true
                              }
                              visible={panelVisible}
                              threadConversationId={expandedThread.threadConversationId}
                              title={expandedThread.title}
                              threadIsArchived={expandedThread.isArchived}
                              parentIsArchived={isArchived}
                              isMainConversation={isMainConversation}
                              viewProjectId={projectId}
                              rootMessage={row.message}
                              membersById={membersById}
                              candidateMembers={candidateMembers}
                              membersLoading={membersLoading}
                              membersError={membersError}
                              projects={projects}
                              hasZeroEnabledProviders={hasZeroEnabledProviders}
                              onClose={() => {
                                const w = activeWorkspace.current;
                                if (w?.close() !== false)
                                  conversationSessionStore.collapseThread(
                                    conversationId,
                                    row.message_id,
                                  );
                              }}
                              onReplyCountSync={refreshCount}
                              onKnownJobs={onKnownThreadJobs}
                              composerRequest={
                                threadComposerRequest?.rootId === row.message_id
                                  ? threadComposerRequest
                                  : null
                              }
                              onComposerRequestHandled={(request) =>
                                setThreadComposerRequest((pending) =>
                                  pending === request ? null : pending,
                                )
                              }
                            />
                          )}
                        </ThreadHandoff>
                      ) : null
                    }
                  />
                );
              })
            )}
          </div>
        )}
      </div>

      {/* 新着案内（メッセージ列の下端、コンポーザの直上・骨格 §3） */}
      <div data-cv-bottom={!isInWindow || undefined}>
        <CompletionPills
          notices={session.completedNotices}
          ownerConversationId={conversationId}
          isWindow={isInWindow}
          jobs={session.jobSnapshots}
          members={membersById}
          jump={(notice) => void jump(notice)}
          dismiss={(id) => session.dismissCompletedNotice(id)}
        />
        {hasUnreadNew ? (
          <div className="flex shrink-0 justify-center border-t border-border bg-background py-1.5">
            <Button
              variant="outline"
              size="sm"
              data-testid={`jump-to-latest-${conversationId}`}
              onClick={scrollToBottom}
            >
              新着へ移動
            </Button>
          </div>
        ) : null}

        {/* 会話全体で1個の共通停止（考え中表示の契約。待機中が無ければ出ない） */}
        {!isInWindow ? (
          <ConversationStopBar
            conversationId={conversationId}
            jobs={session.jobSnapshots}
            hasCaughtUpToBoundary={session.hasCaughtUpToBoundary}
            hasSyncError={session.syncError !== null}
            onSyncNow={session.syncNow}
          />
        ) : null}

        {/* コンポーザ */}
        <ConversationComposer
          stageOne={!isInWindow}
          conversationId={conversationId}
          targetLabel={displayTitle}
          candidateMembers={candidateMembers}
          membersLoading={membersLoading}
          membersError={membersError}
          onRetryMembers={() => void loadMembers()}
          isArchived={isArchived}
          hasZeroEnabledProviders={hasZeroEnabledProviders}
          onEnqueued={() => {
            if (viewState.followTail) {
              scrollToBottom();
            }
          }}
        />
      </div>
    </section>
  );
}
