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
import { useBoundNoteTitle } from "../components/markdown";
import { memberThemePaintFor } from "../components/member/member-theme-color";
import { Button } from "../components/ui/button";
import { noteConversationKnown, useNoteReferenceView } from "../documents/use-note-reference-view";
import { useOpenNote } from "../documents/use-open-note";
import { useOutboxEngine, useProjects, useProvidersStatus } from "../frame";
import {
  NOTE_PLACEHOLDER,
  type NoteTitleLookup,
  prepareVisibleNoteText,
} from "../lib/markdown/pipeline";
import type { ConversationDisplayRow } from "../lib/outbox";
import { cn } from "../lib/utils";
import {
  ConversationApiError,
  createOrOpenThread,
  fetchConversations,
  fetchMembers,
  fetchProjectMembers,
} from "./api";
import { ConversationComposer, type PendingThreadCreateResult, storageBlocked } from "./composer";
import { ConfirmBar } from "./confirm-bar";
import { ConversationStopBar } from "./conversation-stop";
import { openPendingFromMessage } from "./pending-thread-entry";
import { verifiedPendingInitialRecipient, verifiedPendingOrigin } from "./pending-thread-origin";
import { PendingThreadPanel } from "./pending-thread-panel";
import "./stage-one.css";
import { InlineThread } from "./inline-thread";
import { originalRecipient } from "./job-status-bar";
import { isPublicThreadRoot, locate, matchesThread, reach } from "./landing";
import {
  type ApprovalLandingFailure,
  isBoardApprovalRequest,
  reportApprovalLanding,
} from "./landing-feedback";
import { type LocalDisplayRow, MessageRow } from "./message-row";
import { captureScrollPosition, restoreScrollPosition } from "./scroll-position";
import { CompletionPills, holdNew, previousOrigin, scopedThreadInfo, shortTime } from "./stage-one";
import { conversationSessionStore } from "./store";
import { conversationSession, useConversationSyncSession } from "./sync-session";
import { SyncTools, useNoticeJump } from "./sync-tools";
import { ThreadHandoff, useThreadMemberSource, useThreadWorkspace } from "./thread-workspace";
import type {
  ComposerDraftState,
  ConversationMember,
  LandingRequest,
  PendingSendRecoveryRecord,
  SyncJobSnapshot,
} from "./types";

type LocalQuote = NonNullable<ComposerDraftState["quote"]>;

function ordinaryQuoteRow(row: ConversationDisplayRow, conversation: string) {
  return (
    row.kind === "confirmed" &&
    row.display_category === "normal" &&
    row.message.conversation_id === conversation &&
    row.message.id === row.message_id &&
    row.message.delivery_status === "accepted" &&
    (row.message.sender_type === "user" || row.message.sender_type === "ai_member")
  );
}

/** Only build from this surface's existing rendered-row input. Ambiguous IDs fail closed. */
export function indexDisplayedQuotes(
  rows: readonly ConversationDisplayRow[],
  conversation: string,
  members: ReadonlyMap<string, ConversationMember>,
  noteTitle?: NoteTitleLookup,
): Map<string, LocalQuote> {
  const found = new Map<string, LocalQuote>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "confirmed" || row.message.conversation_id !== conversation) continue;
    if (seen.has(row.message_id)) {
      found.delete(row.message_id);
      continue;
    }
    seen.add(row.message_id);
    if (!ordinaryQuoteRow(row, conversation)) continue;
    const m = row.message;
    const ai = m.sender_type === "ai_member";
    const sender = ai && m.sender_member_id ? members.get(m.sender_member_id) : undefined;
    found.set(m.id, {
      messageId: m.id,
      authorName: ai ? (sender?.name ?? m.sender_member_id?.slice(0, 8) ?? "AI メンバー") : "清志",
      excerpt: prepareVisibleNoteText(m.content_md)(noteTitle).split(/\r\n|\r|\n/, 1)[0] ?? "",
      memberColor: ai
        ? memberThemePaintFor(sender?.theme_color, m.sender_member_id ?? "").color
        : null,
    });
  }
  return found;
}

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
export interface ConversationViewProps {
  readonly conversationId: string;
  readonly displayTitle: string;
  readonly isMainConversation: boolean;
  readonly projectId: string | null;
  readonly isArchived: boolean;
  /** 小窓内の既存表示契約を使用する場合は true。 */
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
  const openNote = useOpenNote();
  const engine = useOutboxEngine();
  const workspace = useThreadWorkspace();
  const publishMembers = useThreadMemberSource();
  const publishDisplayMembers = workspace?.publishDisplayMembers;
  const surface = useRef(Symbol("conversation-surface"));
  const pendingOwner = useMemo(
    () => Symbol(JSON.stringify(["pending-owner", conversationId, projectId])),
    [conversationId, projectId],
  );
  const slot = workspace?.slot;
  useLayoutEffect(() => {
    slot?.attach(pendingOwner);
    return () => slot?.detach(pendingOwner);
  }, [slot, pendingOwner]);
  const getLandingHost = workspace?.getLandingHost,
    showLanding = workspace?.showLanding;
  const activeWorkspace = useRef(workspace);
  activeWorkspace.current = workspace;
  const { projects } = useProjects();
  const { hasZeroEnabledProviders } = useProvidersStatus(conversationId);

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

  // U-24: project の存在と既存の会話同期状態は失効の信号として使う。
  // 会話同期の成功そのものをノートの新しい認可とは扱わない。
  const readLiveNoteConversation = useCallback(
    () =>
      noteConversationKnown(conversationSession(engine, conversationId).snapshot(), conversationId),
    [engine, conversationId],
  );
  const { noteScope, noteView } = useNoteReferenceView(
    engine,
    conversationId,
    projectId,
    !!currentProject && noteConversationKnown(session, conversationId),
    readLiveNoteConversation,
  );
  const noteTitle = useBoundNoteTitle(noteView, conversationId);

  // メンバー一覧取得（名前解決用の全メンバー＋指名先候補）
  const [allMembers, setAllMembers] = useState<readonly ConversationMember[]>([]);
  const [projectCandidates, setProjectCandidates] = useState<readonly ConversationMember[]>([]);
  const [membersLoading, setMembersLoading] = useState(true);
  const [membersError, setMembersError] = useState<string | null>(null);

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
        const seen = new Set<string>();
        const roster: ConversationMember[] = [];
        for (const a of assignments) {
          if (
            a.project_id === projectId &&
            a.is_active &&
            a.member_id === a.member.id &&
            !a.member.is_archived &&
            !seen.has(a.member.id)
          ) {
            seen.add(a.member.id);
            roster.push(a.member);
          }
        }
        setProjectCandidates(roster);
        publishDisplayMembers?.({ projectId, members: roster });
      } else {
        const activeMembers = members.filter((m) => !m.is_archived);
        setProjectCandidates(activeMembers);
        publishDisplayMembers?.({ projectId: null, members: activeMembers });
      }
    } catch (err) {
      if (signal?.aborted) return;
      setMembersError(
        err instanceof ConversationApiError ? err.message : "メンバー一覧を取得できませんでした",
      );
      publishDisplayMembers?.({ projectId: projectId ?? null, members: [] });
    } finally {
      if (!signal?.aborted) {
        setMembersLoading(false);
      }
    }
  }, [projectId, publishMembers, publishDisplayMembers]);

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

  let paused = 0;
  for (const row of session.displayState.rows) {
    if (row.kind === "local") {
      if (row.entry.conversation_id === conversationId && row.entry.state === "paused_auth")
        paused++;
    }
  }
  const quotes = useMemo(
    () =>
      !visible || isInWindow || session.syncError || !session.hasCaughtUpToBoundary
        ? new Map<string, LocalQuote>()
        : indexDisplayedQuotes(session.displayState.rows, conversationId, membersById, noteTitle),
    [
      visible,
      isInWindow,
      session.syncError,
      session.hasCaughtUpToBoundary,
      session.displayState.rows,
      conversationId,
      membersById,
      noteTitle,
    ],
  );

  // Only the local presentation string is refreshed: never change quote identity, body,
  // recipients, permission state, or an outbound operation. Re-read before writing so a
  // newer draft selection isn't replaced. If the original row cannot be proven, never
  // replay the cached label; when the source is visible again, derive the excerpt anew.
  const savedQuote = viewState.composerDraft.quote;
  useLayoutEffect(() => {
    if (!visible || isInWindow || !savedQuote) return;
    const latest = conversationSessionStore.getViewState(conversationId).composerDraft.quote;
    if (
      !latest ||
      latest.messageId !== savedQuote.messageId ||
      latest.excerpt !== savedQuote.excerpt
    )
      return;
    const excerpt = quotes.get(latest.messageId)?.excerpt ?? NOTE_PLACEHOLDER;
    if (latest.excerpt !== excerpt)
      conversationSessionStore.setComposerDraft(conversationId, { quote: { ...latest, excerpt } });
  }, [visible, isInWindow, conversationId, savedQuote, quotes]);

  // A quote never changes the draft's text, recipients, uncertainty, or any outbound action.
  const writeShownQuote = (id: string) => {
    if (
      !visible ||
      isInWindow ||
      isArchived ||
      hasZeroEnabledProviders ||
      paused ||
      membersLoading ||
      membersError ||
      !quotes.has(id) ||
      storageBlocked(engine.getSnapshot()) ||
      conversationSessionStore.getViewState(conversationId).composerDraft.saveOutcomeUnknown
    )
      return;
    const fresh = conversationSession(engine, conversationId).snapshot();
    if (
      fresh.syncError ||
      !fresh.hasCaughtUpToBoundary ||
      fresh.displayState.rows.some(
        (r) =>
          r.kind === "local" &&
          r.entry.conversation_id === conversationId &&
          r.entry.state === "paused_auth",
      )
    )
      return;
    const q = indexDisplayedQuotes(
      fresh.displayState.rows,
      conversationId,
      membersById,
      noteTitle,
    ).get(id);
    const rendered = quotes.get(id);
    if (
      !q ||
      !rendered ||
      q.authorName !== rendered.authorName ||
      q.excerpt !== rendered.excerpt ||
      q.memberColor !== rendered.memberColor
    )
      return;
    conversationSessionStore.setComposerDraft(conversationId, { quote: q });
  };
  const quoteFlash = useRef<{
    conversationId: string;
    visible: boolean;
    node: HTMLElement;
    timer: number;
  } | null>(null);
  useLayoutEffect(
    () => () => {
      const flash = quoteFlash.current;
      if (flash && flash.conversationId === conversationId && flash.visible === visible) {
        window.clearTimeout(flash.timer);
        delete flash.node.dataset.quoteFlash;
        quoteFlash.current = null;
      }
    },
    [conversationId, visible],
  );
  const jumpToShownQuote = (id: string) => {
    if (!quotes.has(id) || !scrollContainerRef.current) return;
    const nodes = Array.from(
      scrollContainerRef.current.querySelectorAll<HTMLElement>(
        'article[data-row-kind="confirmed"]',
      ),
    ).filter(
      (n) =>
        n.dataset.messageId === id &&
        n.dataset.conversation === conversationId &&
        n.closest("[data-sync-viewport]") === scrollContainerRef.current &&
        !n.closest("[data-cv-thread]"),
    );
    if (nodes.length !== 1) return;
    const node = nodes[0];
    if (!node) return;
    if (quoteFlash.current) {
      window.clearTimeout(quoteFlash.current.timer);
      delete quoteFlash.current.node.dataset.quoteFlash;
    }
    node.scrollIntoView({
      block: "nearest",
      behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
    node.dataset.quoteFlash = "true";
    quoteFlash.current = {
      conversationId,
      visible,
      node,
      timer: window.setTimeout(() => {
        delete node.dataset.quoteFlash;
        quoteFlash.current = null;
      }, 600),
    };
  };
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
  const [threadClaimSeq, setThreadClaimSeq] = useState<Readonly<Record<string, number>>>({});
  const [recoveryNotice, setRecoveryNotice] = useState<string | null>(null);
  const recoveries = useSyncExternalStore(
    (notify) => conversationSessionStore.subscribePendingSendRecoveries(conversationId, notify),
    () => conversationSessionStore.getPendingSendRecoveries(conversationId),
  );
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
      if (!visible) return "表示中の会話を確認できません";
      const live = activeWorkspace.current,
        current = live?.slot.get();
      if (
        live &&
        current?.local.binding.parentId === conversationId &&
        current.local.binding.rootMessageId === rootMessageId &&
        current.local.binding.projectId === projectId
      ) {
        const prev = current.local.binding;
        if (prev.owner !== pendingOwner) {
          if (
            !live.slot.adopt(current, {
              ...prev,
              owner: pendingOwner,
              surface: surface.current,
              activation: Symbol(),
              path: live.path,
            })
          )
            return "このスレッドは別の表示が所有しています";
        }
        if (openOnly) {
          live.setTab("thread");
          return null;
        }
        return live.close() ? null : "未保存の入力があります";
      }
      const existing =
        conversationSessionStore.getViewState(conversationId).expandedThreads[rootMessageId];
      if (existing) {
        const w = activeWorkspace.current;
        const active = w?.target?.ref;
        const owns =
          w?.target?.kind === "origin" &&
          active?.id === existing.threadConversationId &&
          active.parent_id === conversationId &&
          active.root_id === rootMessageId &&
          active.project_id === projectId;
        if (openOnly) {
          if (owns) {
            w?.setTab("thread");
            return null;
          }
          if (
            w &&
            !w.canOpenOrigin({
              id: existing.threadConversationId,
              parent_id: conversationId,
              root_id: rootMessageId,
              project_id: projectId,
            })
          ) {
            return "スレッドを切り替えられません";
          }
          setThreadClaimSeq((prev) => ({
            ...prev,
            [rootMessageId]: (prev[rootMessageId] ?? 0) + 1,
          }));
          return null;
        }
        if (
          existing?.threadConversationId === null &&
          conversationSessionStore.isPendingThreadSubmitting(conversationId, rootMessageId)
        ) {
          const msg = "スレッド作成中です。完了するまで閉じられません";
          setThreadActionError(msg);
          return msg;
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
        const w = activeWorkspace.current;
        if (
          w &&
          !w.canOpenOrigin({
            id: known.conversation_id,
            parent_id: conversationId,
            root_id: rootMessageId,
            project_id: projectId,
          })
        ) {
          return "スレッドを切り替えられません";
        }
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

      const root = session.displayState.rows.find(
        (r) => r.kind === "confirmed" && r.message_id === rootMessageId,
      );
      if (!live || !visible || !root || root.kind !== "confirmed")
        return "表示中の分岐元を確認できません";
      if (
        !live.canOpenOrigin({
          id: null,
          parent_id: conversationId,
          root_id: rootMessageId,
          project_id: projectId,
        })
      )
        return "スレッドを切り替えられません";
      const opened = openPendingFromMessage(
        root.message,
        {
          parentId: conversationId,
          projectId,
          rootMessageId,
          path: live.path,
          owner: pendingOwner,
          surface: surface.current,
        },
        live.openPending,
      );
      if (!opened) {
        const msg =
          "未保存の入力または未確認の作成結果があります。既存のパネルと一覧を確認してください。";
        setThreadActionError(msg);
        return msg;
      }
      return null;
    },
    [
      conversationId,
      isArchived,
      projectId,
      session.threadReplyCounts,
      session.displayState.rows,
      visible,
      pendingOwner,
    ],
  );
  const handleCreateThreadForRoot = useCallback(
    async (rootMessageId: string): Promise<PendingThreadCreateResult> => {
      // Explicit main recovery only. The normal U-26 entry is PendingThreadPanel.
      const w = activeWorkspace.current;
      const latest = conversationSession(engine, conversationId).snapshot();
      const target = w?.target;
      const existing =
        conversationSessionStore.getViewState(conversationId).expandedThreads[rootMessageId];
      if (
        !visible ||
        !w ||
        w.slot.get() ||
        target?.kind !== "origin" ||
        target.ref.id !== null ||
        target.ref.parent_id !== conversationId ||
        target.ref.root_id !== rootMessageId ||
        target.ref.project_id !== projectId ||
        target.path !== w.path ||
        w.tab !== "thread" ||
        existing?.threadConversationId !== null ||
        latest.syncError ||
        !latest.hasCaughtUpToBoundary ||
        !latest.displayState.rows.some(
          (r) =>
            r.kind === "confirmed" &&
            r.message_id === rootMessageId &&
            isPublicThreadRoot(r.message, conversationId, projectId),
        )
      ) {
        return { ok: false, message: "回復先または分岐元を確認できません" };
      }
      if (isArchived) {
        return { ok: false, message: "アーカイブ済みのためスレッドを作成できません" };
      }
      try {
        const threadDetail = await createOrOpenThread(conversationId, rootMessageId);
        if (!matchesThread(threadDetail, conversationId, projectId, rootMessageId)) {
          return { ok: false, message: "スレッドの分岐元を確認できません" };
        }
        return {
          ok: true,
          threadConversationId: threadDetail.id,
          title: threadDetail.title,
          isArchived:
            threadDetail.is_archived === 1 ||
            threadDetail.project_is_archived === true ||
            threadDetail.project_status === "archived",
        };
      } catch (err) {
        const msg =
          err instanceof ConversationApiError
            ? err.code === "root_not_branchable"
              ? "この発言からはスレッドを作成できません"
              : err.code === "conversation_archived"
                ? "アーカイブ済みのためスレッドを作成できません"
                : err.message
            : "スレッドを開けませんでした";
        return { ok: false, message: msg };
      }
    },
    [conversationId, isArchived, projectId, engine, visible],
  );
  const handleResumeRecovery = useCallback(
    (rec: PendingSendRecoveryRecord) => {
      // Never apply an old recovery to another displayed conversation or overwrite a local slot.
      const latest = conversationSession(engine, conversationId).snapshot();
      if (
        !visible ||
        rec.parentConversationId !== conversationId ||
        conversationSessionStore.isPendingThreadSubmitting(conversationId, rec.rootMessageId) ||
        latest.syncError ||
        !latest.hasCaughtUpToBoundary ||
        !latest.displayState.rows.some(
          (r) =>
            r.kind === "confirmed" &&
            r.message_id === rec.rootMessageId &&
            isPublicThreadRoot(r.message, conversationId, projectId),
        ) ||
        !conversationSessionStore
          .getPendingSendRecoveries(conversationId)
          .some((r) => r.id === rec.id)
      ) {
        setRecoveryNotice("回復先の分岐元を確認できないため、記録を保持したままです。");
        return;
      }
      const w = activeWorkspace.current;
      const activeRef = w?.target?.ref;
      const sameTarget =
        w?.target?.kind === "origin" &&
        activeRef?.id === rec.threadConversationId &&
        activeRef?.parent_id === rec.parentConversationId &&
        activeRef.root_id === rec.rootMessageId &&
        activeRef.project_id === projectId;
      if (!w) {
        setRecoveryNotice("スレッドパネルを確認できないため、記録を保持したままです。");
        return;
      }
      if (!sameTarget) {
        const nextRef = {
          id: rec.threadConversationId,
          parent_id: rec.parentConversationId,
          root_id: rec.rootMessageId,
          project_id: projectId,
        };
        if (!w.canOpenOrigin(nextRef)) {
          setRecoveryNotice(
            "別のスレッドが作成中または未保存の入力があるため、内容は回復先に保持したままです。",
          );
          return;
        }
      }
      if (w.slot.get() && !w.close()) {
        setRecoveryNotice("既存の下書きまたは未確認の作成結果を保持しています。");
        return;
      }
      const result = conversationSessionStore.resumePendingSendRecovery(rec.id);
      if (!result.ok) {
        setRecoveryNotice(result.message);
        return;
      }
      setRecoveryNotice(null);
      setThreadClaimSeq((prev) => ({
        ...prev,
        [rec.rootMessageId]: (prev[rec.rootMessageId] ?? 0) + 1,
      }));
      w?.setTab("thread");
    },
    [projectId, conversationId, engine, visible],
  );
  const handleDismissRecovery = useCallback((id: string) => {
    conversationSessionStore.dismissPendingSendRecovery(id);
    setRecoveryNotice(null);
  }, []);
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

  const handleResendLocal = useCallback(
    (row: LocalDisplayRow) => {
      const { entry } = row;
      void engine.replaceFailed(entry.message_id, {
        content_md: entry.request.content_md,
        recipients: entry.request.recipients,
        job_type: entry.request.job_type,
        target_date: entry.request.target_date,
        cross_reference_project_id: entry.request.cross_reference_project_id,
      });
    },
    [engine],
  );

  // Both consumers require the same rendered and current evidence. Re-read
  // inside each callback so a value from a prior paint is never reused.
  function readPendingOriginEvidence(): Parameters<typeof verifiedPendingOrigin> | null {
    const w = activeWorkspace.current,
      b = workspace?.pending?.local.binding;
    if (
      !w ||
      !b ||
      !visible ||
      b.parentId !== conversationId ||
      b.projectId !== projectId ||
      b.owner !== pendingOwner ||
      b.surface !== surface.current ||
      w.slot.get()?.local.binding !== b ||
      w.tab !== "thread" ||
      w.path !== b.path ||
      w.portal?.parentNode !== w.host ||
      !w.host?.isConnected ||
      w.host.closest("[hidden]")
    )
      return null;
    const snapshot = conversationSession(engine, conversationId).snapshot();
    if (
      snapshot.syncError ||
      !snapshot.hasCaughtUpToBoundary ||
      snapshot.displayState.conversation_id !== conversationId ||
      session.displayState.conversation_id !== conversationId ||
      session.syncError ||
      !session.hasCaughtUpToBoundary ||
      snapshot.displayState.rows.some((r) => r.kind === "local" && r.entry.state === "paused_auth")
    )
      return null;
    return [b, session.displayState.rows, snapshot.displayState.rows, allMembers, candidateMembers];
  }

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
      {workspace &&
        workspace.pending &&
        workspace.portal &&
        workspace.pending.local.binding.owner === pendingOwner &&
        workspace.pending.local.binding.path === workspace.path && (
          <PendingThreadPanel
            slot={workspace.slot}
            state={workspace.pending}
            portal={workspace.portal}
            visible={visible && workspace.tab === "thread" && !!workspace.host?.isConnected}
            members={candidateMembers}
            blocked={
              isArchived ||
              paused > 0 ||
              hasZeroEnabledProviders ||
              membersLoading ||
              !!membersError
            }
            eligibleRoot={() => {
              const w = activeWorkspace.current,
                b = workspace.pending?.local.binding;
              if (
                !w ||
                !b ||
                !visible ||
                w.slot.get()?.local.binding !== b ||
                w.tab !== "thread" ||
                w.path !== b.path ||
                w.portal?.parentNode !== w.host ||
                !w.host?.isConnected ||
                w.host.closest("[hidden]")
              )
                return false;
              const snapshot = conversationSession(engine, conversationId).snapshot();
              if (
                snapshot.syncError ||
                !snapshot.hasCaughtUpToBoundary ||
                snapshot.displayState.rows.some(
                  (r) => r.kind === "local" && r.entry.state === "paused_auth",
                )
              )
                return false;
              return snapshot.displayState.rows.some(
                (r) =>
                  r.kind === "confirmed" &&
                  r.message_id === b.rootMessageId &&
                  r.message.id === b.rootMessageId &&
                  r.message.sender_member_id === b.rootMemberId &&
                  isPublicThreadRoot(r.message, conversationId, projectId),
              );
            }}
            readOrigin={() => {
              const evidence = readPendingOriginEvidence();
              return evidence && verifiedPendingOrigin(...evidence);
            }}
            readInitialRecipient={() => {
              const evidence = readPendingOriginEvidence();
              return evidence && verifiedPendingInitialRecipient(...evidence);
            }}
            close={() => workspace.close()}
            onSent={() => {
              refreshCount();
            }}
          />
        )}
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
      </header>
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

      {recoveries.length > 0 ? (
        <section
          aria-label="未完了の送信の回復"
          data-testid="pending-send-recoveries"
          className="shrink-0 space-y-2 px-4 pt-2"
        >
          {recoveryNotice ? (
            <p role="status" className="text-xs font-medium text-state-failed-foreground">
              {recoveryNotice}
            </p>
          ) : null}
          {recoveries.map((rec) => {
            const recipientLabels = rec.recipientMemberIds
              .map((id) => membersById.get(id)?.name ?? id)
              .join("、");
            return (
              <div
                key={rec.id}
                data-testid="pending-send-recovery-item"
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-border-strong bg-surface px-3 py-2 text-xs text-foreground"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="font-medium text-state-failed-foreground">
                    {rec.resumedAt !== null ? "再開済み（保持中）：" : "未完了の送信を保持中："}
                    {rec.reason}
                  </p>
                  <p className="text-muted-foreground">
                    {rec.threadConversationId !== null
                      ? `確定済みスレッド：${rec.threadTitle?.trim() || rec.threadConversationId}`
                      : "スレッド未作成（再開時は作成からやり直します）"}
                    {recipientLabels ? ` ／ 宛先：${recipientLabels}` : ""}
                  </p>
                  <p className="break-words text-foreground">
                    {prepareVisibleNoteText(rec.content)(noteTitle)}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    type="button"
                    data-testid={`recovery-resume-${rec.id}`}
                    onClick={() => handleResumeRecovery(rec)}
                  >
                    {rec.resumedAt !== null ? "開く" : "確認して再開"}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    data-testid={`recovery-dismiss-${rec.id}`}
                    onClick={() => handleDismissRecovery(rec.id)}
                  >
                    破棄
                  </Button>
                </div>
              </div>
            );
          })}
        </section>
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
                        expandedThread?.threadConversationId ?? undefined,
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
                    replyToDisplayed={
                      quotes.has(row.message_id) &&
                      !isArchived &&
                      !hasZeroEnabledProviders &&
                      !paused &&
                      !membersLoading &&
                      !membersError &&
                      !viewState.composerDraft.saveOutcomeUnknown &&
                      !storageBlocked(engine.getSnapshot())
                        ? writeShownQuote
                        : undefined
                    }
                    quotedSource={
                      row.kind === "confirmed" &&
                      quotes.has(row.message_id) &&
                      "quote_message_id" in row.message &&
                      typeof row.message.quote_message_id === "string" &&
                      row.message.quote_message_id !== row.message_id
                        ? quotes.get(row.message.quote_message_id)
                        : undefined
                    }
                    jumpToQuote={jumpToShownQuote}
                    allRows={session.displayState.rows}
                    jobsForOrigin={
                      row.kind === "confirmed" ? (jobsByOrigin.get(row.message_id) ?? []) : []
                    }
                    membersById={membersById}
                    noteView={noteView}
                    onNoteOpen={openNote}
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
                    isThreadExpanded={
                      expandedThread !== null ||
                      (workspace?.pending?.local.binding.parentId === conversationId &&
                        workspace.pending.local.binding.rootMessageId === row.message_id &&
                        workspace.pending.local.binding.projectId === projectId)
                    }
                    onToggleThread={(rootId, openOnly) => void handleToggleThread(rootId, openOnly)}
                    onResendLocal={handleResendLocal}
                    onSyncNow={session.syncNow}
                    onRerunWithProject={isMainConversation ? handleRerunWithProject : undefined}
                    onOpenThreadForOrigin={handleContinueThread}
                    threadSlot={
                      row.kind === "confirmed" &&
                      expandedThread &&
                      !(
                        workspace?.pending?.local.binding.rootMessageId === row.message_id &&
                        workspace.pending.local.binding.parentId === conversationId
                      ) ? (
                        <ThreadHandoff
                          surface={surface.current}
                          mini={isInWindow}
                          claimSeq={threadClaimSeq[row.message_id] ?? 0}
                          verified={
                            expandedThread.threadConversationId !== null &&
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
                          {(panelVisible) =>
                            expandedThread.threadConversationId === null ? (
                              // Only the main recovery store can have a null expandedThreads entry.
                              // Newly opened pending slots have their own panel above.
                              <div
                                data-cv-thread=""
                                data-testid={`inline-thread-pending-${row.message_id}`}
                                className="flex min-h-0 flex-col gap-2"
                              >
                                <header className="flex items-center justify-between px-3 py-2">
                                  <strong>未完了のスレッドを回復</strong>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    aria-label="スレッドを閉じる"
                                    onClick={() => {
                                      if (
                                        conversationSessionStore.isPendingThreadSubmitting(
                                          conversationId,
                                          row.message_id,
                                        )
                                      ) {
                                        setThreadActionError(
                                          "スレッド作成中です。完了するまで閉じられません",
                                        );
                                        return;
                                      }
                                      const w = activeWorkspace.current;
                                      if (w?.close() !== false)
                                        conversationSessionStore.collapseThread(
                                          conversationId,
                                          row.message_id,
                                        );
                                    }}
                                  >
                                    閉じる
                                  </Button>
                                </header>
                                <p className="cv-body whitespace-pre-wrap px-3">
                                  {prepareVisibleNoteText(row.message.content_md)(noteTitle)}
                                </p>
                                <ConversationComposer
                                  conversationId={null}
                                  pendingThread={{
                                    parentConversationId: conversationId,
                                    rootMessageId: row.message_id,
                                    onCreateThread: () => handleCreateThreadForRoot(row.message_id),
                                  }}
                                  targetLabel={expandedThread.title}
                                  candidateMembers={candidateMembers}
                                  membersLoading={membersLoading}
                                  membersError={membersError}
                                  onRetryMembers={() => void loadMembers()}
                                  isArchived={isArchived || expandedThread.isArchived}
                                  hasZeroEnabledProviders={
                                    hasZeroEnabledProviders ||
                                    !panelVisible ||
                                    !!paused ||
                                    !!session.syncError ||
                                    !session.hasCaughtUpToBoundary ||
                                    !isPublicThreadRoot(row.message, conversationId, projectId)
                                  }
                                  stageOne={!isInWindow}
                                  thread
                                  compact
                                  onEnqueued={refreshCount}
                                />
                              </div>
                            ) : (
                              <InlineThread
                                key={expandedThread.threadConversationId}
                                stageOne={!isInWindow}
                                limitState={threadInfo?.baton_limit_state}
                                landingChild={landingChild}
                                verifiedParent={
                                  expandedThread.threadConversationId !== null &&
                                  (threadInfo?.conversation_id ===
                                    expandedThread.threadConversationId ||
                                    expandedThread.verifiedParent === true)
                                }
                                visible={panelVisible}
                                threadConversationId={expandedThread.threadConversationId}
                                title={expandedThread.title}
                                threadIsArchived={expandedThread.isArchived}
                                parentIsArchived={isArchived}
                                isMainConversation={isMainConversation}
                                viewProjectId={projectId}
                                rootMessage={row.message}
                                rootNoteView={noteView}
                                onNoteOpen={openNote}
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
                            )
                          }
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

      {/* 未読ジャンプは1枠。入力操作領域を覆わないよう、その直上を基準に置く。
          完了通知は末尾追従中でも出す（従来契約）。未読のみの表示は hasUnreadNew
          （最下部では立たない）側で絞る。 */}
      {visible ? (
        <div style={{ position: "relative", height: 0, flexShrink: 0, minWidth: 0, zIndex: 1 }}>
          <CompletionPills
            notices={session.completedNotices}
            ownerConversationId={conversationId}
            isWindow={isInWindow}
            jobs={session.jobSnapshots}
            members={membersById}
            jump={(notice) => void jump(notice)}
            dismiss={(id) => session.dismissCompletedNotice(id)}
            floatingUnread={{ hasUnreadNew, jumpLatest: scrollToBottom }}
          />
        </div>
      ) : null}
      <div data-cv-bottom={!isInWindow || undefined}>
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

        {/* 確認バー（U-13）：右パネル閉時のみ、入力欄の6px上。件数はボードの要対応件数と同一源 */}
        {!isInWindow &&
          projectId &&
          workspace?.boardPresentation?.projectId === projectId &&
          !workspace.companionOpen && (
            <ConfirmBar
              count={workspace.boardPresentation.confirmationCount ?? 0}
              onOpen={() => workspace.requestBoardOpen()}
            />
          )}

        {/* コンポーザ */}
        <ConversationComposer
          stageOne={!isInWindow}
          conversationId={conversationId}
          noteScope={noteScope}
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
