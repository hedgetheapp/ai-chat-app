import {
  applyInitialRecipient,
  type PendingThreadBinding as Binding,
  closeLocalPending,
  type PendingThreadLocal as Local,
  localInputRemaining,
  openLocalPending,
  updateLocalPending,
} from "./pending-thread-local";

export type BoundThread = Readonly<{
  id: string;
  title: string;
  archived: boolean;
}>;
type Phase = "edit" | "creating" | "saving" | "unknown-create" | "unknown-save";
type Snapshot = Readonly<{
  local: Local;
  phase: Phase;
  real: BoundThread | null;
  error: string | null;
}>;
type Ports = {
  eligible: (real: BoundThread | null) => boolean;
  create: () => Promise<BoundThread>;
  refused: (err: unknown) => boolean;
  remember: (t: BoundThread) => void;
  lock: (id: string) => (() => void) | null;
  enqueue: (
    id: string,
    text: string,
    member: string,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  markUnknown: (id: string) => void;
  complete: (t: BoundThread) => void;
};
const key = (b: Binding) => JSON.stringify([b.projectId, b.parentId, b.rootMessageId]);
/** One live draft per workspace. No synthetic conversation identity or storage key. */
export class PendingThreadSlot {
  private state: Snapshot | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly ambiguous = new Set<string>();
  private readonly mounted = new Set<symbol>();
  attach(owner: symbol) {
    this.mounted.add(owner);
  }
  detach(owner: symbol) {
    this.mounted.delete(owner);
    if (this.state?.local.binding.owner === owner && !this.dirty()) this.close(true);
  }
  // A forcibly unmounted editor never transfers an in-flight operation. A
  // dirty draft can be reclaimed only at the same verified root/path.
  adopt(s: Snapshot, b: Binding) {
    const old = s.local.binding;
    if (
      s !== this.state ||
      this.busy() ||
      this.mounted.has(old.owner) ||
      !this.mounted.has(b.owner) ||
      key(old) !== key(b) ||
      old.path !== b.path ||
      old.rootMemberId !== b.rootMemberId
    )
      return false;
    this.set({ ...s, local: { ...s.local, binding: b } });
    return true;
  }
  get = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  private set(s: Snapshot | null) {
    this.state = s;
    for (const f of this.listeners) f();
  }
  dirty = () => !!this.state && (localInputRemaining(this.state.local) || this.busy());
  busy = () => this.state?.phase === "creating" || this.state?.phase === "saving";
  open(b: Binding, allowed: boolean) {
    if (this.ambiguous.has(key(b))) return false;
    const s = this.state,
      t = openLocalPending(s?.local ?? null, b, allowed);
    if (!t.ok || !t.state) return false;
    if (!s) this.set({ local: t.state, phase: "edit", real: null, error: null });
    return true;
  }
  applyInitialRecipient(expected: Snapshot, memberId: string) {
    if (this.state !== expected || expected.phase !== "edit") return false;
    const t = applyInitialRecipient(
      expected.local,
      expected.local,
      expected.local.binding,
      memberId,
    );
    if (!t.ok || !t.state) return false;
    this.set({ ...expected, local: t.state });
    return true;
  }
  update(expected: Snapshot, patch: Partial<Local["draft"]>) {
    if (this.state !== expected || this.busy() || expected.phase !== "edit") return false;
    const t = updateLocalPending(expected.local, expected.local, expected.local.binding, patch);
    if (!t.ok || !t.state) return false;
    this.set({ ...expected, local: t.state, error: null });
    return true;
  }
  close(allowed: boolean) {
    const s = this.state;
    if (!s) return true;
    if (this.busy() || !closeLocalPending(s.local, s.local, s.local.binding, allowed).ok)
      return false;
    this.set(null);
    return true;
  }
  // Explicit abandonment is distinct from an ordinary close. Do not unlock an
  // ambiguous create, even when the UI stops displaying that draft.
  discard(s: Snapshot) {
    if (s !== this.state || this.busy()) return false;
    this.set(null);
    return true;
  }
  async send(s: Snapshot, p: Ports) {
    const { draft, binding } = s.local,
      ids = draft.recipientMemberIds;
    if (
      s !== this.state ||
      s.phase !== "edit" ||
      !draft.content.trim() ||
      ids.length !== 1 ||
      !ids[0] ||
      !p.eligible(s.real)
    )
      return;
    const member = ids[0];
    let real = s.real;
    const owns = () => this.state?.local === s.local;
    const change = (phase: Phase, error: string | null) => {
      if (owns()) this.set({ ...s, real, phase, error });
    };
    if (!real) {
      change("creating", null);
      try {
        real = await p.create();
      } catch (err) {
        if (p.refused(err)) change("edit", "スレッド作成は拒否されました。入力を保持しました。");
        else {
          this.ambiguous.add(key(binding));
          change(
            "unknown-create",
            "作成結果が未確認です。再作成せず、スレッド一覧で確認してください。",
          );
        }
        return;
      }
      // A verified create is durable, even if eligibility changed in flight.
      change("saving", null);
      p.remember(real);
    } else change("saving", null);
    if (!owns() || !p.eligible(real)) {
      change("edit", "送信条件が変わりました。作成済みの同じスレッドと入力を保持しています。");
      return;
    }
    const release = p.lock(real.id);
    if (!release) {
      change("edit", "同じスレッドで送信中です。入力を保持しました。");
      return;
    }
    try {
      if (!owns() || !p.eligible(real)) {
        change("edit", "送信条件を再確認してください。");
        return;
      }
      let result: Awaited<ReturnType<Ports["enqueue"]>>;
      try {
        result = await p.enqueue(real.id, draft.content, member);
      } catch {
        p.markUnknown(real.id);
        change(
          "unknown-save",
          "送信箱への保存結果が未確認です。送信箱を確認するまで再送しません。",
        );
        return;
      }
      if (!result.ok) {
        change("edit", result.message || "送信箱への保存に失敗しました。");
        return;
      }
      if (owns()) {
        this.set(null);
        p.complete(real);
      }
    } finally {
      release();
    }
  }
}
