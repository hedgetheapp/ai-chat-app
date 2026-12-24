import type { ScrollPosition } from "./scroll-position";
import type {
  ComposerDraftState,
  ConversationViewState,
  ExpandedThreadEntry,
  ProjectLayoutMode,
  ProjectViewTab,
  ProjectWorkspaceState,
} from "./types";

const STORAGE_KEY_EXPANDED_THREADS = "ai_chat_app:v1:expanded_threads";
const STORAGE_KEY_LAST_CONVERSATION = "ai_chat_app:v1:last_conversation";

export function selectedRecipientIds(draft: ComposerDraftState): readonly string[] {
  if (draft.recipientMemberIds === undefined) {
    return draft.recipientMemberId ? [draft.recipientMemberId] : [];
  }
  const expected = draft.recipientMemberIds.length === 1 ? draft.recipientMemberIds[0] : "";
  return draft.recipientMemberId === expected ? draft.recipientMemberIds : [];
}

/** Merge both legacy single writers and the display-only multi selection without ever adopting a stale ID. */
function normalizeRecipients(
  prev: ComposerDraftState,
  next: ComposerDraftState,
): ComposerDraftState {
  const scalarChanged = next.recipientMemberId !== prev.recipientMemberId;
  const listChanged = next.recipientMemberIds !== prev.recipientMemberIds;
  let ids: readonly string[];
  if (!listChanged || next.recipientMemberIds === undefined) {
    ids =
      scalarChanged || next.recipientMemberIds === undefined
        ? next.recipientMemberId
          ? [next.recipientMemberId]
          : []
        : selectedRecipientIds(next);
  } else {
    const expected = next.recipientMemberIds.length === 1 ? next.recipientMemberIds[0] : "";
    // A changed list must agree with its scalar projection. In particular,
    // an unchanged legacy scalar is not permission to adopt a conflicting list.
    ids = next.recipientMemberId === expected ? next.recipientMemberIds : [];
  }
  return {
    ...next,
    recipientMemberIds: [...ids],
    recipientMemberId: ids.length === 1 ? (ids[0] ?? "") : "",
    // An uncertain write is not cleared just by changing the text/recipient.
    saveOutcomeUnknown: prev.saveOutcomeUnknown === true || next.saveOutcomeUnknown === true,
  };
}

const DEFAULT_COMPOSER_DRAFT: ComposerDraftState = {
  content: "",
  recipientMemberId: "",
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
  layoutMode: "auto",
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
class ConversationSessionStore {
  private readonly views = new Map<string, ConversationViewState>();
  private readonly threadPositions = new Map<string, ScrollPosition>();
  private readonly workspaces = new Map<string, ProjectWorkspaceState>();
  private readonly viewListeners = new Map<string, Set<() => void>>();
  private readonly workspaceListeners = new Map<string, Set<() => void>>();

  constructor() {
    this.hydratePersistedThreads();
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
    if (typeof window === "undefined") return;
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
          if (entry) {
            inner[rootMsgId] = {
              threadConversationId: entry.threadConversationId,
              isArchived: entry.isArchived,
            };
          }
        }
        payload[parentId] = inner;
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
            composerDraft: normalizeRecipients(prev.composerDraft, next.composerDraft),
          };
    this.views.set(conversationId, normalized);
    if (next.expandedThreads !== prev.expandedThreads) {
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
      const nextDraft =
        typeof patch === "function"
          ? patch(oldDraft)
          : {
              ...oldDraft,
              ...patch,
              ...("recipientMemberId" in patch && !("recipientMemberIds" in patch)
                ? { recipientMemberIds: patch.recipientMemberId ? [patch.recipientMemberId] : [] }
                : {}),
              ...("recipientMemberIds" in patch && !("recipientMemberId" in patch)
                ? {
                    recipientMemberId:
                      patch.recipientMemberIds?.length === 1
                        ? (patch.recipientMemberIds[0] ?? "")
                        : "",
                  }
                : {}),
            };
      return { ...prev, composerDraft: nextDraft };
    });
  }

  expandThread(parentConversationId: string, entry: ExpandedThreadEntry): void {
    this.updateViewState(parentConversationId, (prev) => ({
      ...prev,
      expandedThreads: {
        ...prev.expandedThreads,
        [entry.rootMessageId]: entry,
      },
    }));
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

  private emitView(conversationId: string): void {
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

  setLayoutMode(projectId: string, layoutMode: ProjectLayoutMode): void {
    this.updateWorkspaceState(projectId, (prev) => ({ ...prev, layoutMode }));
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

  /** テスト用リセット */
  resetForTest(): void {
    this.sends.clear();
    this.threadPositions.clear();
    this.views.clear();
    this.workspaces.clear();
  }
}

export const conversationSessionStore = new ConversationSessionStore();
