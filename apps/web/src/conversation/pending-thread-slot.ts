import {
  type PendingThreadBinding as Binding,
  type PendingThreadLocal as Local,
  localInputRemaining,
  openLocalPending,
} from "./pending-thread-local";
import { observePendingOriginGrant, type PendingOriginGrant } from "./pending-thread-presentation";
import { ConversationSessionStore, type KnownPendingThread } from "./store";
import type { ComposerDraftState } from "./types";

export type BoundThread = Readonly<{ id: string; title: string; archived: boolean }>;
type Phase = "edit" | "creating" | "saving" | "unknown-create" | "unknown-save";
type Snapshot = Readonly<{
  /** The store-issued pending session, not a UI-generated epoch. */
  sessionId: string;
  local: Local;
  /** Read-only projection of the canonical quote, if there is one. */
  quote?: NonNullable<ComposerDraftState["quote"]>;
  phase: Phase;
  real: BoundThread | null;
  error: string | null;
}>;
type Ports = {
  eligible: (real: BoundThread | null) => boolean;
  create: () => Promise<BoundThread>;
  refused: (err: unknown) => boolean | string;
  remember: (t: BoundThread) => void;
  lock: (id: string) => (() => void) | null;
  enqueue: (
    id: string,
    text: string,
    member: string,
    quoteMessageId?: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  markUnknown: (id: string) => void;
  complete: (t: BoundThread) => void;
  canSave?: () => boolean;
  preflight?: (real: BoundThread | null) => boolean;
};
const key = (b: Binding) => JSON.stringify([b.projectId, b.parentId, b.rootMessageId]);
const asBound = (t: KnownPendingThread): BoundThread => ({
  id: t.threadConversationId,
  title: t.title,
  archived: t.isArchived,
});
const asKnown = (t: BoundThread): KnownPendingThread => ({
  threadConversationId: t.id,
  title: t.title,
  isArchived: t.archived,
});
const fromDraft = (d: ComposerDraftState): Local["draft"] => ({
  content: d.content,
  recipientMemberIds: d.recipientMemberIds,
});

/** Binding and cached projection only. No local draft, attempt generation,
 * create/queue operation, or recovery ownership. A workspace may use its
 * own store (AppWithThreads) or supply the shared store. */
export class PendingThreadSlot {
  private readonly token = Symbol("pending-surface");
  private binding: Binding | null = null;
  private session = "";
  private baseline: Local["baseline"] = { content: "", recipientMemberIds: [] };
  private snapshot: Snapshot | null = null;
  private draftRef: ComposerDraftState | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly mounted = new Set<symbol>();
  private unsubscribe: (() => void) | null = null;
  private originGrant: {
    activation: symbol;
    authority: object;
    grant: PendingOriginGrant;
  } | null = null;

  private readonly ownerStore: ConversationSessionStore;
  readonly handoffConfirmed: boolean;

  constructor(ownerStore = new ConversationSessionStore(false), handoffConfirmed = false) {
    this.ownerStore = ownerStore;
    this.handoffConfirmed = handoffConfirmed;
  }

  usesStore(store: ConversationSessionStore) {
    return this.ownerStore === store;
  }

  /** Only unconfirmed entrances belong to this lookup. Confirmed handoffs
   * are checked against the entry published to the shared store. */
  readPendingEntry(b: Binding) {
    const entry = this.ownerStore.getViewState(b.parentId).expandedThreads[b.rootMessageId];
    return entry?.threadConversationId === null ? entry : undefined;
  }

  observeOriginGrant(
    activation: symbol,
    authority: object,
    generation: number | null,
    stopped: boolean,
  ): PendingOriginGrant {
    if (this.binding?.activation !== activation) return { kind: "revoked" };
    const previous = this.originGrant;
    const grant =
      previous?.activation === activation
        ? previous.authority === authority
          ? observePendingOriginGrant(previous.grant, generation, stopped)
          : ({ kind: "revoked" } as const)
        : observePendingOriginGrant({ kind: "awaiting" }, generation, stopped);
    this.originGrant = { activation, authority, grant };
    return grant;
  }

  getOriginGrant(activation: symbol, authority: object): PendingOriginGrant | null {
    const current = this.originGrant;
    return current?.activation === activation && current.authority === authority
      ? current.grant
      : null;
  }

  attach(owner: symbol) {
    this.mounted.add(owner);
  }

  detach(owner: symbol) {
    this.mounted.delete(owner);
    if (this.binding?.owner === owner && !this.dirty()) this.close(true);
  }

  adopt(s: Snapshot, b: Binding) {
    const old = s.local.binding;
    if (
      s !== this.get() ||
      this.busy() ||
      this.mounted.has(old.owner) ||
      !this.mounted.has(b.owner) ||
      key(old) !== key(b) ||
      old.path !== b.path ||
      old.rootMemberId !== b.rootMemberId
    )
      return false;
    this.binding = { ...b };
    this.refresh();
    return true;
  }

  private clear() {
    if (this.binding)
      this.ownerStore.releasePendingSurface(
        this.binding.parentId,
        this.binding.rootMessageId,
        this.session,
        this.token,
      );
    this.binding = null;
    this.session = "";
    this.snapshot = null;
    this.draftRef = null;
    this.originGrant = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private refresh = () => {
    const before = this.snapshot;
    this.get();
    if (before !== this.snapshot) for (const listener of [...this.listeners]) listener();
  };

  get = (): Snapshot | null => {
    const b = this.binding;
    if (!b) return null;
    const entry = this.ownerStore.getViewState(b.parentId).expandedThreads[b.rootMessageId];
    if (
      !entry ||
      (entry.threadConversationId === null && entry.pendingSessionId !== this.session) ||
      (entry.threadConversationId !== null && this.handoffConfirmed)
    ) {
      this.clear();
      return null;
    }
    const confirmed = entry.threadConversationId !== null;
    const known = confirmed
      ? entry
      : this.ownerStore.getKnownThreadForPendingSession(b.parentId, b.rootMessageId, this.session);
    const real = known ? asBound(known) : null;
    const draft = confirmed
      ? this.ownerStore.getViewState(entry.threadConversationId).composerDraft
      : this.ownerStore.getPendingThreadDraft(b.parentId, b.rootMessageId);
    const phase = draft.saveOutcomeUnknown
      ? "unknown-save"
      : this.ownerStore.pendingPhase(b.parentId, b.rootMessageId);
    const prev = this.snapshot;
    const sameReal =
      prev?.real?.id === real?.id &&
      prev?.real?.title === real?.title &&
      prev?.real?.archived === real?.archived;
    if (
      prev &&
      this.draftRef === draft &&
      prev.local.binding === b &&
      prev.local.baseline === this.baseline &&
      sameReal &&
      prev.phase === phase
    )
      return prev;
    this.draftRef = draft;
    this.snapshot = {
      sessionId: this.session,
      ...(draft.quote == null ? {} : { quote: draft.quote }),
      local: {
        kind: "local_pending_thread",
        binding: b,
        draft: fromDraft(draft),
        baseline: this.baseline,
      },
      phase,
      real,
      error: draft.saveError,
    };
    return this.snapshot;
  };

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  dirty = () => {
    const s = this.get();
    return (
      !!s &&
      (localInputRemaining(s.local) ||
        s.quote != null ||
        this.busy() ||
        s.phase === "unknown-create" ||
        s.phase === "unknown-save" ||
        !!s.error)
    );
  };

  busy = () => {
    const b = this.binding;
    return !!b && this.ownerStore.isPendingThreadSubmitting(b.parentId, b.rootMessageId);
  };

  open(b: Binding, allowed: boolean) {
    if (this.ownerStore.pendingCreateUnknown(b.parentId, b.rootMessageId)) return false;
    const s = this.get();
    const t = openLocalPending(s?.local ?? null, b, allowed);
    if (!t.ok || !t.state) return false;
    if (s) return true;
    const existing = this.ownerStore.getViewState(b.parentId).expandedThreads[b.rootMessageId];
    if (existing?.threadConversationId != null) return false;
    if (!existing)
      this.ownerStore.expandThread(b.parentId, {
        threadConversationId: null,
        rootMessageId: b.rootMessageId,
        title: "スレッド",
        isArchived: false,
      });
    const entry = this.ownerStore.getViewState(b.parentId).expandedThreads[b.rootMessageId];
    if (entry?.threadConversationId !== null || !entry.pendingSessionId) return false;
    if (
      !this.ownerStore.claimPendingSurface(
        b.parentId,
        b.rootMessageId,
        entry.pendingSessionId,
        this.token,
      )
    )
      return false;
    this.binding = t.state.binding;
    this.session = entry.pendingSessionId;
    this.baseline = { content: "", recipientMemberIds: [] };
    this.unsubscribe = this.ownerStore.subscribePendingSurface(this.refresh);
    this.refresh();
    return true;
  }

  applyInitialRecipient(expected: Snapshot, memberId: string) {
    if (
      this.get() !== expected ||
      expected.phase !== "edit" ||
      expected.local.binding.rootMemberId !== memberId
    )
      return false;
    const b = expected.local.binding;
    const previous = this.baseline;
    this.baseline = { content: "", recipientMemberIds: [memberId] };
    if (
      !this.ownerStore.seedPendingRecipient(b.parentId, b.rootMessageId, this.session, memberId)
    ) {
      this.baseline = previous;
      this.refresh();
      return false;
    }
    return true;
  }

  update(expected: Snapshot, patch: Partial<Local["draft"]>) {
    const s = this.get();
    if (s !== expected || s.phase === "unknown-create" || s.phase === "unknown-save") return false;
    const b = s.local.binding;
    const entry = this.ownerStore.getViewState(b.parentId).expandedThreads[b.rootMessageId];
    if (entry?.threadConversationId !== null) {
      if (!entry || this.busy()) return false;
      this.ownerStore.setComposerDraft(entry.threadConversationId, { ...patch, saveError: null });
    } else {
      this.ownerStore.setPendingThreadDraft(b.parentId, b.rootMessageId, {
        ...patch,
        saveError: null,
      });
    }
    return true;
  }

  clearQuote(expected: Snapshot): boolean {
    const s = this.get();
    if (s !== expected || !s.quote || s.phase !== "edit" || this.busy()) return false;
    const b = s.local.binding;
    const entry = this.ownerStore.getViewState(b.parentId).expandedThreads[b.rootMessageId];
    if (!entry) return false;
    if (entry.threadConversationId !== null)
      this.ownerStore.setComposerDraft(entry.threadConversationId, { quote: null });
    else this.ownerStore.setPendingThreadDraft(b.parentId, b.rootMessageId, { quote: null });
    return true;
  }

  close(allowed: boolean) {
    const s = this.get();
    if (!s) return true;
    if (!allowed || this.dirty()) return false;
    return this.discard(s);
  }

  discard(s: Snapshot) {
    if (s !== this.get() || this.busy()) return false;
    const b = s.local.binding;
    const entry = this.ownerStore.getViewState(b.parentId).expandedThreads[b.rootMessageId];
    this.clear();
    if (entry?.threadConversationId === null)
      this.ownerStore.collapseThread(b.parentId, b.rootMessageId);
    for (const listener of [...this.listeners]) listener();
    return true;
  }

  send(s: Snapshot, p: Ports) {
    if (s !== this.get() || s.phase !== "edit") return Promise.resolve();
    const b = s.local.binding;
    const session = this.session;
    const entry = this.ownerStore.getViewState(b.parentId).expandedThreads[b.rootMessageId];
    const confirmed = entry && entry.threadConversationId !== null ? entry : undefined;
    const sameBinding = () => this.binding === b && this.session === session;
    return this.ownerStore.submitPending(
      b.parentId,
      b.rootMessageId,
      session,
      {
        current: sameBinding,
        eligible: (t) => p.eligible(t ? asBound(t) : null),
        preflight: p.preflight ? (t) => !!p.preflight?.(t ? asBound(t) : null) : undefined,
        canSave: p.canSave ?? (() => true),
        create: async () => asKnown(await p.create()),
        refused: (error) => {
          const refused = p.refused(error);
          return typeof refused === "string"
            ? refused
            : refused
              ? "スレッド作成は拒否されました。入力を保持しました。"
              : null;
        },
        remember: (t) => p.remember(asBound(t)),
        lock: p.lock,
        enqueue: p.enqueue,
        markUnknown: p.markUnknown,
        complete: (t) => {
          if (sameBinding()) {
            this.clear();
            for (const listener of [...this.listeners]) listener();
          }
          p.complete(asBound(t));
        },
      },
      confirmed,
    );
  }
}
