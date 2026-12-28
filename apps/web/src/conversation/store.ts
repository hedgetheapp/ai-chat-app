import type { ScrollPosition } from "./scroll-position";
import type {
  ComposerDraftState,
  ConversationViewState,
  ExpandedThreadEntry,
  PendingSendRecoveryRecord,
  ProjectViewTab,
  ProjectWorkspaceState,
} from "./types";

const STORAGE_KEY_EXPANDED_THREADS = "ai_chat_app:v1:expanded_threads";
const STORAGE_KEY_LAST_CONVERSATION = "ai_chat_app:v1:last_conversation";

export function selectedRecipientIds(draft: ComposerDraftState): readonly string[] {
  return draft.recipientMemberIds;
}

/** Accept a new draft with store-owned recipients; edits cannot clear an uncertain save. */
function snapshotDraft(prev: ComposerDraftState, next: ComposerDraftState): ComposerDraftState {
  const { quote, ...rest } = next;
  return {
    ...rest,
    ...(quote == null ? {} : { quote }),
    recipientMemberIds: [...next.recipientMemberIds],
    saveOutcomeUnknown: prev.saveOutcomeUnknown === true || next.saveOutcomeUnknown === true,
  };
}

function isDraftEmptyAndClean(draft: ComposerDraftState): boolean {
  return (
    draft.quote == null &&
    draft.content === "" &&
    draft.recipientMemberIds.length === 0 &&
    draft.saveError === null &&
    draft.saveOutcomeUnknown !== true
  );
}

function sameRecipients(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

type DraftQuote = NonNullable<ComposerDraftState["quote"]>;

function sameQuote(a: ComposerDraftState["quote"], b: ComposerDraftState["quote"]): boolean {
  if (a == null || b == null) return a == null && b == null;
  return (
    a.messageId === b.messageId &&
    a.authorName === b.authorName &&
    a.excerpt === b.excerpt &&
    a.memberColor === b.memberColor
  );
}

/** Recovery data is an operation snapshot, not a live draft/presentation object. */
function recoveryQuote(quote: ComposerDraftState["quote"]): { quote?: DraftQuote } {
  return quote == null ? {} : { quote: { ...quote } };
}

function isSameDraftContent(
  draft: ComposerDraftState,
  target: Pick<ComposerDraftState, "content" | "recipientMemberIds" | "quote">,
): boolean {
  return (
    draft.content === target.content &&
    sameRecipients(draft.recipientMemberIds, target.recipientMemberIds) &&
    sameQuote(draft.quote, target.quote)
  );
}

export interface KnownPendingThread {
  readonly threadConversationId: string;
  readonly title: string;
  readonly isArchived: boolean;
}

type PendingPhase = "edit" | "creating" | "saving" | "unknown-create" | "unknown-save";

export interface PendingSendPorts {
  current: () => boolean;
  eligible: (real: KnownPendingThread | null) => boolean;
  preflight?: (real: KnownPendingThread | null) => boolean;
  canSave: () => boolean;
  create: () => Promise<KnownPendingThread>;
  refused: (error: unknown) => string | null;
  remember?: (real: KnownPendingThread) => void;
  lock?: (id: string) => (() => void) | null;
  enqueue: (
    id: string,
    content: string,
    member: string,
    quoteMessageId?: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  complete?: (real: KnownPendingThread) => void;
  markUnknown?: (id: string) => void;
}

export interface RecordRecoveryOptions {
  readonly preservedThreadDraft?: boolean;
}

export type PromotePendingResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "locked" | "existing_draft" | "save_outcome_unknown" | "stale_session";
    };

export type ResumeRecoveryResult =
  | {
      readonly ok: true;
      readonly mode: "transferred_to_thread" | "transferred_to_pending" | "reopened";
      readonly threadConversationId: string | null;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "not_found"
        | "thread_locked"
        | "thread_has_draft"
        | "thread_save_outcome_unknown"
        | "pending_locked"
        | "pending_has_draft";
      readonly message: string;
    };

const EMPTY_RECOVERIES: readonly PendingSendRecoveryRecord[] = [];

const DEFAULT_COMPOSER_DRAFT: ComposerDraftState = {
  content: "",
  recipientMemberIds: [],
  saveError: null,
};

const DEFAULT_VIEW_STATE: ConversationViewState = {
  followTail: true,
  anchorMessageId: null,
  anchorOffsetPx: 0,
  expandedThreads: {},
  composerDraft: DEFAULT_COMPOSER_DRAFT,
};

const DEFAULT_PROJECT_WORKSPACE_STATE: ProjectWorkspaceState = {
  activeTab: "conversation",
  lastOperatedPane: "conversation",
  conversationPaneWidthPx: null,
  boardScrollLeft: 0,
  boardScrollTop: 0,
};

/**
 * 画面セッション内（メモリ上）の会話表示状態・プロジェクト作業領域状態ストア（判断7・8）。
 * - リロード時にこのストアが読むのは展開中スレッドの ID 組のみ。
 * - 最終会話 ID は記録のみ。URL からの復元とは独立し、別入口の遷移先には使わない。
 * - コンポーザ未送信入力・手動レイアウト選好・ペイン配分はセッション内メモリのみ。
 */
export class ConversationSessionStore {
  private readonly pendingObservers = new Set<() => void>();
  private readonly uncertainCreates = new Set<string>();
  private readonly pendingPhases = new Map<string, "creating" | "saving">();
  private readonly pendingEdited = new Set<string>();
  private readonly pendingSurfaceOwners = new Map<string, { session: string; token: symbol }>();
  private readonly views = new Map<string, ConversationViewState>();
  private readonly pendingThreadDrafts = new Map<string, ComposerDraftState>();
  private readonly pendingThreadDraftListeners = new Map<string, Set<() => void>>();
  private readonly pendingThreadSends = new Map<string, symbol>();
  private pendingSessionSeq = 0;
  private readonly knownPendingThreads = new Map<string, KnownPendingThread>();
  private readonly pendingSendRecoveries = new Map<string, PendingSendRecoveryRecord>();
  private readonly recoveryPendingDraftRefs = new Map<string, ComposerDraftState>();
  private readonly recoveryPreservedThreadDraftRefs = new Map<
    string,
    { readonly threadId: string; readonly draft: ComposerDraftState }
  >();
  private readonly recoveryResumedSessions = new Map<
    string,
    {
      readonly parentConversationId: string;
      readonly rootMessageId: string;
      readonly pendingSessionId: string;
    }
  >();
  private readonly recoveryListeners = new Map<string, Set<() => void>>();
  private readonly recoverySnapshots = new Map<string, readonly PendingSendRecoveryRecord[]>();
  private recoverySeq = 0;
  private readonly threadPositions = new Map<string, ScrollPosition>();
  private readonly workspaces = new Map<string, ProjectWorkspaceState>();
  private readonly viewListeners = new Map<string, Set<() => void>>();
  private readonly workspaceListeners = new Map<string, Set<() => void>>();

  private readonly persist: boolean;

  constructor(persist = true) {
    this.persist = persist;
    if (persist) this.hydratePersistedThreads();
  }

  private hydratePersistedThreads(): void {
    if (typeof window === "undefined") return;
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY_EXPANDED_THREADS);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      for (const [parentId, entries] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof entries !== "object" || entries === null || Array.isArray(entries)) continue;
        const restored: Record<string, ExpandedThreadEntry> = {};
        for (const [rootMsgId, item] of Object.entries(entries as Record<string, unknown>)) {
          if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
          const rec = item as Record<string, unknown>;
          if (typeof rec.threadConversationId === "string" && rec.threadConversationId.length > 0) {
            restored[rootMsgId] = {
              threadConversationId: rec.threadConversationId,
              rootMessageId: rootMsgId,
              title: typeof rec.title === "string" ? rec.title : "スレッド",
              isArchived: rec.isArchived === true,
            };
          }
        }
        if (Object.keys(restored).length > 0) {
          this.views.set(parentId, {
            ...DEFAULT_VIEW_STATE,
            expandedThreads: restored,
          });
        }
      }
    } catch {
      // 端末ストレージが利用不可でも閲覧を止めない
    }
  }

  private persistExpandedThreads(): void {
    if (!this.persist || typeof window === "undefined") return;
    try {
      const payload: Record<
        string,
        Record<string, { threadConversationId: string; isArchived: boolean }>
      > = {};
      for (const [parentId, state] of this.views.entries()) {
        const keys = Object.keys(state.expandedThreads);
        if (keys.length === 0) continue;
        const inner: Record<string, { threadConversationId: string; isArchived: boolean }> = {};
        for (const rootMsgId of keys) {
          const entry = state.expandedThreads[rootMsgId];
          if (
            entry &&
            typeof entry.threadConversationId === "string" &&
            entry.threadConversationId.length > 0
          ) {
            inner[rootMsgId] = {
              threadConversationId: entry.threadConversationId,
              isArchived: entry.isArchived,
            };
          }
        }
        if (Object.keys(inner).length > 0) {
          payload[parentId] = inner;
        }
      }
      window.localStorage.setItem(STORAGE_KEY_EXPANDED_THREADS, JSON.stringify(payload));
    } catch {
      // ignore storage errors
    }
  }

  recordOpenedConversation(conversationId: string): void {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(STORAGE_KEY_LAST_CONVERSATION, conversationId);
    } catch {
      // ignore storage errors
    }
  }

  getThreadPosition(threadId: string) {
    return this.threadPositions.get(threadId);
  }

  clearThreadPosition(threadId: string) {
    this.threadPositions.delete(threadId);
  }

  setThreadPosition(threadId: string, position: ScrollPosition) {
    this.threadPositions.set(threadId, position);
  }

  getViewState(conversationId: string): ConversationViewState {
    return this.views.get(conversationId) ?? DEFAULT_VIEW_STATE;
  }

  updateViewState(
    conversationId: string,
    updater: (prev: ConversationViewState) => ConversationViewState,
  ): void {
    const prev = this.getViewState(conversationId);
    const next = updater(prev);
    if (next === prev) return;
    const normalized =
      next.composerDraft === prev.composerDraft
        ? next
        : {
            ...next,
            composerDraft: snapshotDraft(prev.composerDraft, next.composerDraft),
          };
    this.views.set(conversationId, normalized);
    if (next.expandedThreads !== prev.expandedThreads) {
      for (const [rootMsgId, prevEntry] of Object.entries(prev.expandedThreads)) {
        const nextEntry = next.expandedThreads[rootMsgId];
        if (
          prevEntry.threadConversationId === null &&
          (!nextEntry ||
            (nextEntry.threadConversationId === null &&
              nextEntry.pendingSessionId !== prevEntry.pendingSessionId))
        ) {
          this.pendingSurfaceOwners.delete(this.pendingThreadKey(conversationId, rootMsgId));
          this.clearPendingThreadDraft(conversationId, rootMsgId);
          if (prevEntry.pendingSessionId) {
            this.knownPendingThreads.delete(
              this.pendingSessionKey(conversationId, rootMsgId, prevEntry.pendingSessionId),
            );
          }
        }
      }
      this.persistExpandedThreads();
    }
    this.emitView(conversationId);
  }

  setComposerDraft(
    conversationId: string,
    patch: Partial<ComposerDraftState> | ((prev: ComposerDraftState) => ComposerDraftState),
  ): void {
    this.updateViewState(conversationId, (prev) => {
      const oldDraft = prev.composerDraft;
      const nextDraft = typeof patch === "function" ? patch(oldDraft) : { ...oldDraft, ...patch };
      return { ...prev, composerDraft: nextDraft };
    });
  }

  private nextPendingSessionId(): string {
    return `pending-${++this.pendingSessionSeq}`;
  }

  expandThread(parentConversationId: string, entry: ExpandedThreadEntry): boolean {
    const previous = this.getViewState(parentConversationId).expandedThreads[entry.rootMessageId];
    if (previous?.threadConversationId === null) {
      if (entry.threadConversationId === null) {
        return (
          entry.pendingSessionId === undefined ||
          entry.pendingSessionId === previous.pendingSessionId
        );
      }
      if (
        this.isPendingThreadSubmitting(parentConversationId, entry.rootMessageId) ||
        this.pendingCreateUnknown(parentConversationId, entry.rootMessageId) ||
        !isDraftEmptyAndClean(this.getPendingThreadDraft(parentConversationId, entry.rootMessageId))
      )
        return false;
      this.pendingSurfaceOwners.delete(
        this.pendingThreadKey(parentConversationId, entry.rootMessageId),
      );
      this.clearPendingThreadDraft(parentConversationId, entry.rootMessageId);
    }
    const normalized: ExpandedThreadEntry =
      entry.threadConversationId === null
        ? {
            ...entry,
            pendingSessionId: entry.pendingSessionId ?? this.nextPendingSessionId(),
          }
        : entry;
    this.updateViewState(parentConversationId, (prev) => ({
      ...prev,
      expandedThreads: {
        ...prev.expandedThreads,
        [normalized.rootMessageId]: normalized,
      },
    }));
    return true;
  }

  collapseThread(parentConversationId: string, rootMessageId: string): void {
    this.updateViewState(parentConversationId, (prev) => {
      if (!(rootMessageId in prev.expandedThreads)) return prev;
      const next = { ...prev.expandedThreads };
      delete next[rootMessageId];
      return { ...prev, expandedThreads: next };
    });
  }

  subscribeView(conversationId: string, listener: () => void): () => void {
    let set = this.viewListeners.get(conversationId);
    if (!set) {
      set = new Set();
      this.viewListeners.set(conversationId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.viewListeners.delete(conversationId);
      }
    };
  }

  claimPendingSurface(parent: string, root: string, session: string, token: symbol): boolean {
    const key = this.pendingThreadKey(parent, root);
    const entry = this.getViewState(parent).expandedThreads[root];
    if (entry?.threadConversationId !== null || entry.pendingSessionId !== session) return false;
    const owner = this.pendingSurfaceOwners.get(key);
    if (owner && (owner.token !== token || owner.session !== session)) return false;
    this.pendingSurfaceOwners.set(key, { session, token });
    return true;
  }

  releasePendingSurface(parent: string, root: string, session: string, token: symbol): void {
    const key = this.pendingThreadKey(parent, root);
    const current = this.pendingSurfaceOwners.get(key);
    if (current?.session === session && current.token === token)
      this.pendingSurfaceOwners.delete(key);
  }

  subscribePendingSurface(listener: () => void): () => void {
    this.pendingObservers.add(listener);
    return () => {
      this.pendingObservers.delete(listener);
    };
  }

  private emitPendingSurfaces(): void {
    for (const listener of [...this.pendingObservers]) listener();
  }

  private emitView(conversationId: string): void {
    this.emitPendingSurfaces();
    const set = this.viewListeners.get(conversationId);
    if (!set) return;
    for (const listener of set) {
      listener();
    }
  }

  getWorkspaceState(projectId: string): ProjectWorkspaceState {
    return this.workspaces.get(projectId) ?? DEFAULT_PROJECT_WORKSPACE_STATE;
  }

  updateWorkspaceState(
    projectId: string,
    updater: (prev: ProjectWorkspaceState) => ProjectWorkspaceState,
  ): void {
    const prev = this.getWorkspaceState(projectId);
    const next = updater(prev);
    if (next === prev) return;
    this.workspaces.set(projectId, next);
    this.emitWorkspace(projectId);
  }

  setActiveTab(projectId: string, activeTab: ProjectViewTab): void {
    this.updateWorkspaceState(projectId, (prev) => ({
      ...prev,
      activeTab,
    }));
  }

  recordPaneInteraction(projectId: string, pane: ProjectWorkspaceState["lastOperatedPane"]): void {
    this.updateWorkspaceState(projectId, (prev) =>
      prev.lastOperatedPane === pane ? prev : { ...prev, lastOperatedPane: pane },
    );
  }

  setConversationPaneWidth(projectId: string, widthPx: number | null): void {
    this.updateWorkspaceState(projectId, (prev) => ({
      ...prev,
      conversationPaneWidthPx: widthPx,
    }));
  }

  setBoardScroll(projectId: string, scrollLeft: number, scrollTop: number): void {
    this.updateWorkspaceState(projectId, (prev) => ({
      ...prev,
      boardScrollLeft: scrollLeft,
      boardScrollTop: scrollTop,
    }));
  }

  subscribeWorkspace(projectId: string, listener: () => void): () => void {
    let set = this.workspaceListeners.get(projectId);
    if (!set) {
      set = new Set();
      this.workspaceListeners.set(projectId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.workspaceListeners.delete(projectId);
      }
    };
  }

  private emitWorkspace(projectId: string): void {
    const set = this.workspaceListeners.get(projectId);
    if (!set) return;
    for (const listener of set) {
      listener();
    }
  }

  // 全表示面で同じ所有権を使う。閉じる／再マウントでは解除しない。
  private readonly sends = new Map<string, symbol>();

  isSubmitting(id: string): boolean {
    return this.sends.has(id);
  }

  beginSend(id: string): (() => void) | null {
    if (this.sends.has(id)) return null;
    const owner = Symbol(id);
    this.sends.set(id, owner);
    this.emitView(id);
    return () => {
      if (this.sends.get(id) !== owner) return;
      this.sends.delete(id);
      this.emitView(id);
    };
  }

  /** The only pending-create/enqueue transaction. The surface supplies current
   * eligibility and IO; the store owns the session, revision, locks and recovery. */
  async submitPending(
    parent: string,
    root: string,
    session: string,
    ports: PendingSendPorts,
    retryReal?: KnownPendingThread,
  ): Promise<void> {
    const key = this.pendingThreadKey(parent, root);
    const entry = () => this.getViewState(parent).expandedThreads[root];
    const pending = () => {
      const active = entry();
      return active?.threadConversationId === null && active.pendingSessionId === session;
    };
    const draft = () =>
      retryReal
        ? this.getViewState(retryReal.threadConversationId).composerDraft
        : this.getPendingThreadDraft(parent, root);
    const latest = draft();
    const member = latest.recipientMemberIds[0];
    const current = () =>
      ports.current() &&
      (retryReal ? entry()?.threadConversationId === retryReal.threadConversationId : pending());
    let real = retryReal ?? this.getKnownThreadForPendingSession(parent, root, session);
    if (
      !current() ||
      this.pendingCreateUnknown(parent, root) ||
      latest.saveOutcomeUnknown ||
      !latest.content.trim() ||
      latest.recipientMemberIds.length !== 1 ||
      !member ||
      !ports.eligible(real)
    )
      return;
    const releasePending = this.beginPendingThreadSend(parent, root);
    if (!releasePending) return;
    let releaseReal: (() => void) | null = null;
    const phase = (value: "creating" | "saving") => {
      this.pendingPhases.set(key, value);
      this.emitPendingThreadDraft(key);
    };
    const record = (info: KnownPendingThread | null, reason: string, preserved = false) =>
      this.recordPendingSendRecovery(
        {
          generation: Number(session.replace(/^pending-/, "")) || 0,
          parentConversationId: parent,
          rootMessageId: root,
          pendingSessionId: session,
          threadConversationId: info?.threadConversationId ?? null,
          threadTitle: info?.title ?? null,
          threadIsArchived: info?.isArchived ?? false,
          content: latest.content,
          recipientMemberIds: [member],
          ...recoveryQuote(latest.quote),
          reason,
        },
        preserved ? { preservedThreadDraft: true } : undefined,
      );
    const recover = (reason: string) => {
      if (retryReal) {
        this.setComposerDraft(retryReal.threadConversationId, { saveError: reason });
      } else if (!pending()) {
        const preserved =
          !!real &&
          this.preservePendingDraftForRecovery(
            real.threadConversationId,
            latest.content,
            [member],
            reason,
            latest.quote,
          );
        record(real, reason, preserved);
      } else {
        const rec = record(real, reason);
        this.bindRecoveryPendingDraft(rec.id, latest);
      }
    };
    const preflight = (info: KnownPendingThread | null) =>
      current() && draft() === latest && ports.canSave() && (ports.preflight?.(info) ?? true);
    try {
      if (!preflight(real)) return;
      if (!real) {
        phase("creating");
        if (!preflight(null)) return;
        try {
          real = await ports.create();
        } catch (err) {
          const refusal = ports.refused(err);
          if (refusal !== null) {
            if (pending() && current() && draft() === latest)
              this.setPendingThreadDraft(parent, root, { saveError: refusal });
            else recover(refusal + "（編集状態が変わったため内容を保持しました）");
          } else {
            this.uncertainCreates.add(key);
            const reason = "作成結果が未確認です。再作成せず、スレッド一覧で確認してください。";
            const unchanged = pending() && draft() === latest;
            if (pending()) this.setPendingThreadDraft(parent, root, { saveError: reason });
            if (!unchanged) record(null, reason);
            this.emitPendingThreadDraft(key);
          }
          return;
        }
        this.bindConfirmedThreadToPendingSession(parent, root, session, real);
        ports.remember?.(real);
      }
      phase("saving");
      if (!current()) {
        recover(
          "送信前に編集状態が変わったため自動送信を停止しました。内容を確認して再送してください。",
        );
        return;
      }
      if (draft() !== latest || !ports.eligible(real) || real.isArchived) {
        recover("送信条件を満たさないため送信を停止しています");
        return;
      }
      const id = real.threadConversationId;
      releaseReal = ports.lock ? ports.lock(id) : this.beginSend(id);
      if (!releaseReal) {
        recover("このスレッドは別の表示で送信中です。完了後に確認して再送してください。");
        return;
      }
      if (!preflight(real)) {
        recover("送信条件を満たさないため送信を停止しています");
        return;
      }
      if (!retryReal) {
        const promoted = this.promotePendingThreadDraft(parent, root, id, session, real);
        if (!promoted.ok) {
          if (promoted.reason === "stale_session") {
            releaseReal();
            releaseReal = null;
          }
          recover(
            promoted.reason === "save_outcome_unknown"
              ? "既存スレッドの送信結果が未確認のため自動統合を停止しました。"
              : promoted.reason === "stale_session"
                ? "送信前に編集状態が変わったため自動送信を停止しました。"
                : "既存スレッドに未送信の下書きがあるため自動統合を停止しました。",
          );
          return;
        }
      }
      // Promotion may unmount the old editor. Auth/storage must still be
      // checked independently of that deliberate presentation transition.
      const promotedDraft = this.getViewState(id).composerDraft;
      if (
        !ports.canSave() ||
        promotedDraft.saveOutcomeUnknown ||
        promotedDraft.content !== latest.content ||
        promotedDraft.quote !== latest.quote ||
        !sameRecipients(promotedDraft.recipientMemberIds, latest.recipientMemberIds)
      ) {
        if (!promotedDraft.saveOutcomeUnknown)
          this.setComposerDraft(id, {
            saveError: "送信条件を満たさないため送信を停止しています",
          });
        return;
      }
      try {
        const result = await (latest.quote
          ? ports.enqueue(id, latest.content, member, latest.quote.messageId)
          : ports.enqueue(id, latest.content, member));
        if (!result.ok) {
          this.setComposerDraft(id, {
            saveError: result.message || "送信箱への保存に失敗しました。",
          });
          return;
        }
        this.setComposerDraft(id, (prev) => {
          // Remove only the exact acknowledged quote object. A later edit
          // (even another selection of the same message) is a different input.
          const clearQuote = latest.quote != null && prev.quote === latest.quote;
          const next = clearQuote ? { ...prev, quote: null } : prev;
          if (!sameRecipients(prev.recipientMemberIds, [member])) return next;
          return {
            ...next,
            content:
              prev.content === latest.content
                ? ""
                : prev.content.startsWith(latest.content)
                  ? prev.content.slice(latest.content.length)
                  : prev.content,
            saveError: null,
          };
        });
        ports.complete?.(real);
      } catch {
        this.setComposerDraft(id, {
          saveError: "送信箱への保存結果が未確認です。送信箱を確認するまで再送しません。",
          saveOutcomeUnknown: true,
        });
        ports.markUnknown?.(id);
      }
    } finally {
      releaseReal?.();
      this.pendingPhases.delete(key);
      releasePending();
      this.emitPendingThreadDraft(key);
    }
  }

  private pendingThreadKey(parentConversationId: string, rootMessageId: string): string {
    return JSON.stringify([parentConversationId, rootMessageId]);
  }

  private pendingSessionKey(
    parentConversationId: string,
    rootMessageId: string,
    pendingSessionId: string,
  ): string {
    return JSON.stringify([parentConversationId, rootMessageId, pendingSessionId]);
  }

  /**
   * 同一の pending セッションで既に作成POSTが成功している確定スレッド情報を返す。
   * ロック失敗等で同一面から通常送信をやり直す際に再度の作成POSTを避けるために使う。
   */
  getKnownThreadForPendingSession(
    parentConversationId: string,
    rootMessageId: string,
    pendingSessionId: string | undefined,
  ): KnownPendingThread | null {
    if (!pendingSessionId) return null;
    return (
      this.knownPendingThreads.get(
        this.pendingSessionKey(parentConversationId, rootMessageId, pendingSessionId),
      ) ?? null
    );
  }

  /**
   * pending セッションの作成POSTが成功して実スレッドIDが確定した際に、
   * セッション自身およびそのセッションへ再開・対応付けされた未確定回復レコードへ実IDを結び付ける。
   */
  bindConfirmedThreadToPendingSession(
    parentConversationId: string,
    rootMessageId: string,
    pendingSessionId: string,
    thread: KnownPendingThread,
  ): void {
    if (pendingSessionId) {
      this.knownPendingThreads.set(
        this.pendingSessionKey(parentConversationId, rootMessageId, pendingSessionId),
        thread,
      );
      this.emitPendingThreadDraft(this.pendingThreadKey(parentConversationId, rootMessageId));
    }
    let changed = false;
    for (const [id, rec] of this.pendingSendRecoveries.entries()) {
      if (
        rec.threadConversationId !== null ||
        rec.parentConversationId !== parentConversationId ||
        rec.rootMessageId !== rootMessageId
      ) {
        continue;
      }
      const resumed = this.recoveryResumedSessions.get(id);
      const matchesResumed =
        resumed !== undefined &&
        resumed.parentConversationId === parentConversationId &&
        resumed.rootMessageId === rootMessageId &&
        resumed.pendingSessionId === pendingSessionId;
      const matchesOriginal =
        pendingSessionId !== "" &&
        rec.resumedAt === null &&
        rec.pendingSessionId === pendingSessionId;
      if (!matchesResumed && !matchesOriginal) continue;
      this.pendingSendRecoveries.set(id, {
        ...rec,
        threadConversationId: thread.threadConversationId,
        threadTitle: thread.title,
        threadIsArchived: thread.isArchived,
      });
      changed = true;
    }
    if (changed) {
      this.emitRecoveries(parentConversationId);
    }
  }

  getPendingThreadDraft(parentConversationId: string, rootMessageId: string): ComposerDraftState {
    return (
      this.pendingThreadDrafts.get(this.pendingThreadKey(parentConversationId, rootMessageId)) ??
      DEFAULT_COMPOSER_DRAFT
    );
  }

  setPendingThreadDraft(
    parentConversationId: string,
    rootMessageId: string,
    patch: Partial<ComposerDraftState> | ((prev: ComposerDraftState) => ComposerDraftState),
  ): void {
    const key = this.pendingThreadKey(parentConversationId, rootMessageId);
    const oldDraft = this.pendingThreadDrafts.get(key) ?? DEFAULT_COMPOSER_DRAFT;
    const nextDraft = typeof patch === "function" ? patch(oldDraft) : { ...oldDraft, ...patch };
    const normalized = snapshotDraft(oldDraft, nextDraft);
    this.pendingEdited.add(key);
    this.pendingThreadDrafts.set(key, normalized);
    this.emitPendingThreadDraft(key);
  }

  clearPendingThreadDraft(parentConversationId: string, rootMessageId: string): void {
    const key = this.pendingThreadKey(parentConversationId, rootMessageId);
    this.pendingEdited.delete(key);
    if (!this.pendingThreadDrafts.delete(key)) return;
    this.emitPendingThreadDraft(key);
  }

  pendingCreateUnknown(parent: string, root: string): boolean {
    return this.uncertainCreates.has(this.pendingThreadKey(parent, root));
  }

  pendingPhase(parent: string, root: string): PendingPhase {
    if (this.pendingCreateUnknown(parent, root)) return "unknown-create";
    return this.pendingPhases.get(this.pendingThreadKey(parent, root)) ?? "edit";
  }

  seedPendingRecipient(parent: string, root: string, session: string, memberId: string): boolean {
    const key = this.pendingThreadKey(parent, root);
    const entry = this.getViewState(parent).expandedThreads[root];
    const draft = this.getPendingThreadDraft(parent, root);
    if (
      !memberId ||
      entry?.threadConversationId !== null ||
      entry.pendingSessionId !== session ||
      this.pendingEdited.has(key) ||
      this.isPendingThreadSubmitting(parent, root) ||
      this.pendingCreateUnknown(parent, root) ||
      !isDraftEmptyAndClean(draft)
    )
      return false;
    this.pendingThreadDrafts.set(
      key,
      snapshotDraft(draft, {
        ...draft,
        recipientMemberIds: [memberId],
      }),
    );
    this.emitPendingThreadDraft(key);
    return true;
  }

  promotePendingThreadDraft(
    parentConversationId: string,
    rootMessageId: string,
    threadConversationId: string,
    expectedPendingSessionId?: string,
    confirmed?: KnownPendingThread,
  ): PromotePendingResult {
    if (expectedPendingSessionId !== undefined) {
      const currentEntry = this.getViewState(parentConversationId).expandedThreads[rootMessageId];
      if (
        !currentEntry ||
        currentEntry.threadConversationId !== null ||
        currentEntry.pendingSessionId !== expectedPendingSessionId
      ) {
        return { ok: false, reason: "stale_session" };
      }
    }
    const targetDraft = this.getViewState(threadConversationId).composerDraft;
    if (targetDraft.saveOutcomeUnknown === true) {
      return { ok: false, reason: "save_outcome_unknown" };
    }
    if (!isDraftEmptyAndClean(targetDraft)) {
      return { ok: false, reason: "existing_draft" };
    }
    const key = this.pendingThreadKey(parentConversationId, rootMessageId);
    const pending = this.pendingThreadDrafts.get(key);
    this.pendingThreadDrafts.delete(key);
    this.pendingEdited.delete(key);
    if (confirmed && pending) {
      // Commit the draft and expansion together, before any observer can
      // render or edit an intermediate empty/duplicated draft.
      const target = this.getViewState(threadConversationId);
      this.views.set(threadConversationId, {
        ...target,
        composerDraft: snapshotDraft(target.composerDraft, { ...pending, saveError: null }),
      });
      const parent = this.getViewState(parentConversationId);
      this.views.set(parentConversationId, {
        ...parent,
        expandedThreads: {
          ...parent.expandedThreads,
          [rootMessageId]: {
            verifiedParent: true,
            threadConversationId,
            rootMessageId,
            title: confirmed.title,
            isArchived: confirmed.isArchived,
          },
        },
      });
      this.pendingSurfaceOwners.delete(key);
      this.persistExpandedThreads();
      this.emitView(threadConversationId);
      this.emitView(parentConversationId);
    } else if (pending) {
      this.setComposerDraft(threadConversationId, (prev) => ({
        ...pending,
        saveError: null,
        saveOutcomeUnknown: prev.saveOutcomeUnknown === true || pending.saveOutcomeUnknown === true,
      }));
    }
    this.emitPendingThreadDraft(key);
    return { ok: true };
  }

  /**
   * 作成POST中に編集世代が変わった場合でも、実スレッドがロックされておらず
   * 既存下書きが空であれば元本文・宛先・エラー理由を回復先へ退避する。
   */
  preservePendingDraftForRecovery(
    threadConversationId: string,
    content: string,
    recipientMemberIds: readonly string[],
    saveError: string,
    quote?: ComposerDraftState["quote"],
  ): boolean {
    if (this.sends.has(threadConversationId)) return false;
    const existing = this.getViewState(threadConversationId).composerDraft;
    if (!isDraftEmptyAndClean(existing)) return false;
    this.setComposerDraft(threadConversationId, {
      content,
      recipientMemberIds: [...recipientMemberIds],
      ...recoveryQuote(quote),
      saveError,
    });
    return true;
  }

  subscribePendingThreadDraft(
    parentConversationId: string,
    rootMessageId: string,
    listener: () => void,
  ): () => void {
    const key = this.pendingThreadKey(parentConversationId, rootMessageId);
    let set = this.pendingThreadDraftListeners.get(key);
    if (!set) {
      set = new Set();
      this.pendingThreadDraftListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.pendingThreadDraftListeners.delete(key);
      }
    };
  }

  private emitPendingThreadDraft(key: string): void {
    this.emitPendingSurfaces();
    const set = this.pendingThreadDraftListeners.get(key);
    if (!set) return;
    for (const listener of set) {
      listener();
    }
  }

  isPendingThreadSubmitting(parentConversationId: string, rootMessageId: string): boolean {
    return this.pendingThreadSends.has(this.pendingThreadKey(parentConversationId, rootMessageId));
  }

  beginPendingThreadSend(parentConversationId: string, rootMessageId: string): (() => void) | null {
    const key = this.pendingThreadKey(parentConversationId, rootMessageId);
    if (this.pendingThreadSends.has(key)) return null;
    const owner = Symbol(key);
    this.pendingThreadSends.set(key, owner);
    this.emitPendingThreadDraft(key);
    return () => {
      if (this.pendingThreadSends.get(key) !== owner) return;
      this.pendingThreadSends.delete(key);
      this.emitPendingThreadDraft(key);
    };
  }

  /**
   * 作成POST中に編集世代が変わった場合や作成後に昇格・ロック取得・ゲート検証で止まった場合に、
   * pending 下書きや実IDの composerDraft とは独立した操作単位の回復レコードを保持する。
   * 明示的に dismissPendingSendRecovery が呼ばれるまで削除されない。
   */
  recordPendingSendRecovery(
    input: Omit<PendingSendRecoveryRecord, "id" | "createdAt" | "resumedAt">,
    options?: RecordRecoveryOptions,
  ): PendingSendRecoveryRecord {
    const bindPreservedThreadDraft = (record: PendingSendRecoveryRecord): void => {
      if (options?.preservedThreadDraft !== true || record.threadConversationId === null) return;
      const targetDraft = this.getViewState(record.threadConversationId).composerDraft;
      if (
        targetDraft.saveOutcomeUnknown !== true &&
        isSameDraftContent(targetDraft, record) &&
        targetDraft.saveError === record.reason
      ) {
        this.recoveryPreservedThreadDraftRefs.set(record.id, {
          threadId: record.threadConversationId,
          draft: targetDraft,
        });
      }
    };

    for (const existing of this.pendingSendRecoveries.values()) {
      if (
        existing.resumedAt === null &&
        existing.parentConversationId === input.parentConversationId &&
        existing.rootMessageId === input.rootMessageId &&
        existing.pendingSessionId === input.pendingSessionId &&
        existing.generation === input.generation &&
        existing.threadConversationId === input.threadConversationId &&
        existing.content === input.content &&
        sameRecipients(existing.recipientMemberIds, input.recipientMemberIds) &&
        sameQuote(existing.quote, input.quote)
      ) {
        const updated: PendingSendRecoveryRecord = {
          ...existing,
          threadTitle: input.threadTitle ?? existing.threadTitle,
          threadIsArchived: input.threadIsArchived,
          reason: input.reason,
        };
        this.pendingSendRecoveries.set(existing.id, updated);
        bindPreservedThreadDraft(updated);
        this.emitRecoveries(existing.parentConversationId);
        return updated;
      }
    }
    const record: PendingSendRecoveryRecord = {
      id: `recovery-${++this.recoverySeq}`,
      generation: input.generation,
      parentConversationId: input.parentConversationId,
      rootMessageId: input.rootMessageId,
      pendingSessionId: input.pendingSessionId,
      threadConversationId: input.threadConversationId,
      threadTitle: input.threadTitle,
      threadIsArchived: input.threadIsArchived,
      content: input.content,
      recipientMemberIds: [...input.recipientMemberIds],
      ...recoveryQuote(input.quote),
      reason: input.reason,
      createdAt: Date.now(),
      resumedAt: null,
    };
    this.pendingSendRecoveries.set(record.id, record);
    bindPreservedThreadDraft(record);
    this.emitRecoveries(record.parentConversationId);
    return record;
  }

  /**
   * 停止直後の pending 下書きへエラー理由を書き込む。
   * 書き込み直前の参照が POST 開始時の版（expectedDraft）と同一かつ未編集（結果不明でない）だった場合だけ、
   * 書き込み直後のオブジェクト参照を当該操作のものとして記録する。
   * POST 待機中の編集（同内容へ戻す A→B→A を含む）や以後の編集は別参照となり保護される。
   */
  bindRecoveryPendingDraft(id: string, expectedDraft: ComposerDraftState): void {
    const rec = this.pendingSendRecoveries.get(id);
    if (!rec || rec.resumedAt !== null) return;
    const currentEntry =
      this.getViewState(rec.parentConversationId).expandedThreads[rec.rootMessageId] ?? null;
    if (
      currentEntry?.threadConversationId !== null ||
      currentEntry.pendingSessionId !== rec.pendingSessionId
    ) {
      return;
    }
    const key = this.pendingThreadKey(rec.parentConversationId, rec.rootMessageId);
    const oldDraft = this.getPendingThreadDraft(rec.parentConversationId, rec.rootMessageId);
    if (oldDraft.saveOutcomeUnknown === true) return;
    const canBind = oldDraft === expectedDraft && isSameDraftContent(oldDraft, rec);
    const normalized = snapshotDraft(oldDraft, {
      ...oldDraft,
      saveError: rec.reason,
    });
    if (canBind) {
      this.recoveryPendingDraftRefs.set(rec.id, normalized);
    }
    this.pendingThreadDrafts.set(key, normalized);
    this.emitPendingThreadDraft(key);
  }

  private isOwnPendingDraft(
    rec: PendingSendRecoveryRecord,
    pendingSessionId: string | undefined,
    draft: ComposerDraftState,
  ): boolean {
    const bound = this.recoveryPendingDraftRefs.get(rec.id);
    return (
      bound !== undefined &&
      pendingSessionId === rec.pendingSessionId &&
      draft === bound &&
      draft.saveOutcomeUnknown !== true &&
      isSameDraftContent(draft, rec)
    );
  }

  private isOwnPreservedThreadDraft(
    rec: PendingSendRecoveryRecord,
    threadId: string,
    draft: ComposerDraftState,
  ): boolean {
    const preserved = this.recoveryPreservedThreadDraftRefs.get(rec.id);
    return (
      preserved !== undefined &&
      preserved.threadId === threadId &&
      preserved.draft === draft &&
      draft.saveOutcomeUnknown !== true &&
      isSameDraftContent(draft, rec)
    );
  }

  getPendingSendRecoveries(parentConversationId?: string): readonly PendingSendRecoveryRecord[] {
    if (parentConversationId === undefined) {
      return Array.from(this.pendingSendRecoveries.values());
    }
    const cached = this.recoverySnapshots.get(parentConversationId);
    if (cached) return cached;
    const list: PendingSendRecoveryRecord[] = [];
    for (const rec of this.pendingSendRecoveries.values()) {
      if (rec.parentConversationId === parentConversationId) list.push(rec);
    }
    const snapshot = list.length === 0 ? EMPTY_RECOVERIES : list;
    this.recoverySnapshots.set(parentConversationId, snapshot);
    return snapshot;
  }

  subscribePendingSendRecoveries(parentConversationId: string, listener: () => void): () => void {
    let set = this.recoveryListeners.get(parentConversationId);
    if (!set) {
      set = new Set();
      this.recoveryListeners.set(parentConversationId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.recoveryListeners.delete(parentConversationId);
      }
    };
  }

  private emitRecoveries(parentConversationId: string): void {
    this.recoverySnapshots.delete(parentConversationId);
    const set = this.recoveryListeners.get(parentConversationId);
    if (!set) return;
    for (const listener of set) {
      listener();
    }
  }

  /** 本人の明示的な破棄操作でのみ回復レコードを削除する。 */
  dismissPendingSendRecovery(id: string): boolean {
    const existing = this.pendingSendRecoveries.get(id);
    if (!existing) return false;
    this.pendingSendRecoveries.delete(id);
    this.recoveryPendingDraftRefs.delete(id);
    this.recoveryPreservedThreadDraftRefs.delete(id);
    this.recoveryResumedSessions.delete(id);
    this.emitRecoveries(existing.parentConversationId);
    return true;
  }

  /**
   * 回復レコードから再開する。
   * - 確定済み実IDがある場合は再度の作成POSTを要求せず実IDへ直接結び付ける。
   * - 実ID側が空・未ロックの時だけ内容をその下書きへ移し、それ以外はレコードを保持したまま拒否する。
   * - 自動送信やレコードの自動削除は行わない（明示破棄まで保持）。
   */
  resumePendingSendRecovery(id: string): ResumeRecoveryResult {
    const rec = this.pendingSendRecoveries.get(id);
    if (!rec) {
      return {
        ok: false,
        reason: "not_found",
        message: "回復レコードが見つかりませんでした。",
      };
    }
    if (this.pendingCreateUnknown(rec.parentConversationId, rec.rootMessageId)) {
      return {
        ok: false,
        reason: "pending_has_draft",
        message: "作成結果が未確認のため再開できません。",
      };
    }
    const currentEntry =
      this.getViewState(rec.parentConversationId).expandedThreads[rec.rootMessageId] ?? null;
    const confirmedThreadId =
      rec.threadConversationId ??
      (currentEntry && currentEntry.threadConversationId !== null
        ? currentEntry.threadConversationId
        : null);

    if (confirmedThreadId !== null) {
      if (
        currentEntry?.threadConversationId === null &&
        this.isPendingThreadSubmitting(rec.parentConversationId, rec.rootMessageId)
      ) {
        return {
          ok: false,
          reason: "pending_locked",
          message: "この起点はスレッド作成中です。完了後に再開してください。",
        };
      }

      let ownPreservedDraft = false;
      if (rec.resumedAt === null) {
        if (this.sends.has(confirmedThreadId)) {
          return {
            ok: false,
            reason: "thread_locked",
            message:
              "このスレッドは別の表示で送信中です。完了後に確認して再開してください（内容は回復先に保持しています）。",
          };
        }
        const targetDraft = this.getViewState(confirmedThreadId).composerDraft;
        if (targetDraft.saveOutcomeUnknown === true) {
          return {
            ok: false,
            reason: "thread_save_outcome_unknown",
            message: "既存スレッドの送信結果が未確認のため、内容は回復先に保持したままです。",
          };
        }
        ownPreservedDraft = this.isOwnPreservedThreadDraft(rec, confirmedThreadId, targetDraft);
        if (!isDraftEmptyAndClean(targetDraft) && !ownPreservedDraft) {
          return {
            ok: false,
            reason: "thread_has_draft",
            message:
              "既存スレッドに未送信の下書きまたはエラーがあるため、内容は回復先に保持したままです。",
          };
        }
      }

      if (currentEntry?.threadConversationId === null) {
        const pendingDraft = this.getPendingThreadDraft(
          rec.parentConversationId,
          rec.rootMessageId,
        );
        if (pendingDraft.saveOutcomeUnknown === true) {
          return {
            ok: false,
            reason: "pending_has_draft",
            message: "現在の入力の送信結果が未確認のため、内容は回復先に保持したままです。",
          };
        }
        const canReplacePending =
          isDraftEmptyAndClean(pendingDraft) ||
          (rec.resumedAt === null &&
            this.isOwnPendingDraft(rec, currentEntry.pendingSessionId, pendingDraft));
        if (!canReplacePending) {
          return {
            ok: false,
            reason: "pending_has_draft",
            message:
              "この起点に別の未送信入力があるため、内容は回復先に保持したままです。先に現在の入力を整理してください。",
          };
        }
      } else if (currentEntry && currentEntry.threadConversationId !== confirmedThreadId) {
        return {
          ok: false,
          reason: "pending_has_draft",
          message: "この起点は別スレッドとして開かれているため、内容は回復先に保持したままです。",
        };
      }

      if (rec.resumedAt === null) {
        if (ownPreservedDraft) {
          this.recoveryPreservedThreadDraftRefs.delete(rec.id);
        } else {
          this.setComposerDraft(confirmedThreadId, {
            content: rec.content,
            recipientMemberIds: [...rec.recipientMemberIds],
            ...recoveryQuote(rec.quote),
            saveError: null,
          });
        }
        this.recoveryPendingDraftRefs.delete(rec.id);
        this.recoveryResumedSessions.delete(rec.id);
        this.pendingSendRecoveries.set(rec.id, {
          ...rec,
          threadConversationId: confirmedThreadId,
          resumedAt: Date.now(),
        });
        this.emitRecoveries(rec.parentConversationId);
      } else if (rec.threadConversationId === null) {
        const currentConfirmed =
          currentEntry?.threadConversationId === confirmedThreadId ? currentEntry : null;
        this.recoveryPendingDraftRefs.delete(rec.id);
        this.recoveryResumedSessions.delete(rec.id);
        this.pendingSendRecoveries.set(rec.id, {
          ...rec,
          threadConversationId: confirmedThreadId,
          threadTitle: rec.threadTitle ?? currentConfirmed?.title ?? null,
          threadIsArchived: currentConfirmed?.isArchived ?? rec.threadIsArchived,
        });
        this.emitRecoveries(rec.parentConversationId);
      }

      if (currentEntry?.threadConversationId === null) {
        this.clearPendingThreadDraft(rec.parentConversationId, rec.rootMessageId);
        if (currentEntry.pendingSessionId) {
          this.knownPendingThreads.delete(
            this.pendingSessionKey(
              rec.parentConversationId,
              rec.rootMessageId,
              currentEntry.pendingSessionId,
            ),
          );
        }
      }
      if (!currentEntry || currentEntry.threadConversationId !== confirmedThreadId) {
        this.expandThread(rec.parentConversationId, {
          verifiedParent: true,
          threadConversationId: confirmedThreadId,
          rootMessageId: rec.rootMessageId,
          title: rec.threadTitle ?? currentEntry?.title ?? "スレッド",
          isArchived: rec.threadIsArchived,
        });
      }
      return {
        ok: true,
        mode: rec.resumedAt === null && !ownPreservedDraft ? "transferred_to_thread" : "reopened",
        threadConversationId: confirmedThreadId,
      };
    }

    const expectedResumedSessionId =
      this.recoveryResumedSessions.get(rec.id)?.pendingSessionId ?? rec.pendingSessionId;
    if (currentEntry?.threadConversationId === null) {
      if (this.isPendingThreadSubmitting(rec.parentConversationId, rec.rootMessageId)) {
        return {
          ok: false,
          reason: "pending_locked",
          message: "この起点はスレッド作成中です。完了後に再開してください。",
        };
      }
      if (
        rec.resumedAt !== null &&
        currentEntry.pendingSessionId !== expectedResumedSessionId &&
        !isDraftEmptyAndClean(
          this.getPendingThreadDraft(rec.parentConversationId, rec.rootMessageId),
        )
      ) {
        return {
          ok: false,
          reason: "pending_has_draft",
          message:
            "この起点に別の未送信入力があるため、内容は回復先に保持したままです。先に現在の入力を整理してください。",
        };
      }
    }

    if (rec.resumedAt === null) {
      const pendingDraft = this.getPendingThreadDraft(rec.parentConversationId, rec.rootMessageId);
      if (pendingDraft.saveOutcomeUnknown === true) {
        return {
          ok: false,
          reason: "pending_has_draft",
          message: "現在の入力の送信結果が未確認のため、内容は回復先に保持したままです。",
        };
      }
      const canReplacePending =
        isDraftEmptyAndClean(pendingDraft) ||
        (currentEntry?.threadConversationId === null &&
          this.isOwnPendingDraft(rec, currentEntry.pendingSessionId, pendingDraft));
      if (!canReplacePending) {
        return {
          ok: false,
          reason: "pending_has_draft",
          message: "この起点に別の未送信入力があるため、内容は回復先に保持したままです。",
        };
      }
      if (!currentEntry) {
        this.expandThread(rec.parentConversationId, {
          threadConversationId: null,
          rootMessageId: rec.rootMessageId,
          title: "スレッド",
          isArchived: false,
        });
      }
      const activeEntry =
        this.getViewState(rec.parentConversationId).expandedThreads[rec.rootMessageId] ?? null;
      if (activeEntry?.threadConversationId === null && activeEntry.pendingSessionId) {
        this.recoveryResumedSessions.set(rec.id, {
          parentConversationId: rec.parentConversationId,
          rootMessageId: rec.rootMessageId,
          pendingSessionId: activeEntry.pendingSessionId,
        });
      }
      this.setPendingThreadDraft(rec.parentConversationId, rec.rootMessageId, {
        content: rec.content,
        recipientMemberIds: [...rec.recipientMemberIds],
        ...recoveryQuote(rec.quote),
        saveError: null,
      });
      this.recoveryPendingDraftRefs.delete(rec.id);
      this.pendingSendRecoveries.set(rec.id, {
        ...rec,
        resumedAt: Date.now(),
      });
      this.emitRecoveries(rec.parentConversationId);
    } else if (!currentEntry) {
      this.expandThread(rec.parentConversationId, {
        threadConversationId: null,
        rootMessageId: rec.rootMessageId,
        title: "スレッド",
        isArchived: false,
      });
      const activeEntry =
        this.getViewState(rec.parentConversationId).expandedThreads[rec.rootMessageId] ?? null;
      if (activeEntry?.threadConversationId === null && activeEntry.pendingSessionId) {
        this.recoveryResumedSessions.set(rec.id, {
          parentConversationId: rec.parentConversationId,
          rootMessageId: rec.rootMessageId,
          pendingSessionId: activeEntry.pendingSessionId,
        });
      }
    } else if (currentEntry.threadConversationId === null && currentEntry.pendingSessionId) {
      this.recoveryResumedSessions.set(rec.id, {
        parentConversationId: rec.parentConversationId,
        rootMessageId: rec.rootMessageId,
        pendingSessionId: currentEntry.pendingSessionId,
      });
    }

    return {
      ok: true,
      mode: rec.resumedAt === null ? "transferred_to_pending" : "reopened",
      threadConversationId: null,
    };
  }

  /** テスト用リセット */
  resetForTest(): void {
    this.uncertainCreates.clear();
    this.pendingPhases.clear();
    this.pendingEdited.clear();
    this.pendingSurfaceOwners.clear();
    this.sends.clear();
    this.pendingThreadSends.clear();
    this.pendingSessionSeq = 0;
    this.knownPendingThreads.clear();
    this.pendingSendRecoveries.clear();
    this.recoveryPendingDraftRefs.clear();
    this.recoveryPreservedThreadDraftRefs.clear();
    this.recoveryResumedSessions.clear();
    this.recoveryListeners.clear();
    this.recoverySnapshots.clear();
    this.recoverySeq = 0;
    this.pendingThreadDrafts.clear();
    this.pendingThreadDraftListeners.clear();
    this.threadPositions.clear();
    this.views.clear();
    this.workspaces.clear();
  }
}

export const conversationSessionStore = new ConversationSessionStore();
