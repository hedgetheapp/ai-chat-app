export type NoteKey = { id: string; project: string | null };
export function ordinary(
  d: { id: string; project_id: string | null; doc_kind: string; doc_status: string },
  k: NoteKey,
) {
  return (
    d.id === k.id &&
    d.project_id === k.project &&
    d.doc_kind === (k.project === null ? "standalone" : "project_note") &&
    (d.doc_status === "draft" || d.doc_status === "canonical")
  );
}
export type Pane = "center" | "panel";
type Eligible = {
  pane: Pane;
  valid: () => boolean;
  id: string;
  project: string | null;
  permit: (f: () => void) => void;
  release: () => void;
};
export function createMove<T extends Eligible>(ports: {
  scope: () => string | null;
  token: () => string;
  check: (s: T, signal: AbortSignal) => Promise<boolean>;
  stage: (p: Pane, s: T, t: string) => void;
  cancel: (t: string) => void;
  changed: (p: Pane | null) => void;
  commit: (p: Pane, s: T, t: string) => void;
  reject: () => void;
}) {
  type Tx = {
    s: T;
    t: string;
    key: string;
    p: Pane;
    phase: "drag" | "checking" | "staged";
    ctl: AbortController;
  };
  let tx: Tx | undefined;
  const valid = (a: Tx) =>
    tx === a && a.key === ports.scope() && !a.ctl.signal.aborted && a.s.valid();
  const clear = () => {
    const a = tx;
    tx = undefined;
    if (a) {
      a.ctl.abort();
      ports.cancel(a.t);
    }
    ports.changed(null);
  };
  const fail = (a: Tx) => {
    if (tx === a) {
      clear();
      ports.reject();
    }
  };
  return {
    start(s: T) {
      clear();
      const key = ports.scope();
      if (!key || !s.valid()) return null;
      const t = ports.token(),
        p = s.pane === "center" ? "panel" : "center";
      tx = { s, t, p, key, phase: "drag", ctl: new AbortController() };
      ports.changed(p);
      return t;
    },
    over(p: Pane) {
      return !!tx && tx.phase === "drag" && tx.p === p && valid(tx);
    },
    async drop(p: Pane, t: string) {
      const a = tx;
      if (!a || a.phase !== "drag" || a.p !== p || t !== a.t) return;
      if (!valid(a)) {
        fail(a);
        return;
      }
      a.phase = "checking";
      ports.changed(null);
      try {
        if (!(await ports.check(a.s, a.ctl.signal)) || !valid(a)) {
          fail(a);
          return;
        }
        // The source remains in place through destination verification.
        a.phase = "staged";
        ports.stage(p, a.s, a.t);
      } catch {
        fail(a);
      }
    },
    ready(t: string) {
      const a = tx;
      if (!a || a.phase !== "staged" || a.t !== t) return;
      if (!valid(a)) {
        fail(a);
        return;
      }
      a.s.permit(() => {
        if (!valid(a)) {
          fail(a);
          return;
        }
        tx = undefined;
        a.ctl.abort();
        ports.commit(a.p, a.s, a.t);
        a.s.release();
        ports.changed(null);
      });
    },
    refused(t: string) {
      if (tx?.t === t) fail(tx);
    },
    end() {
      if (tx?.phase === "drag") clear();
    },
    clear,
  };
}
export const transferType = "application/x-u21-local-handle";
// The same handler is used by both receiving DOM panes. Ordinary editor text drops remain native.
type Incoming = {
  isTrusted: boolean;
  dataTransfer: { types: readonly string[]; getData: (k: string) => string; dropEffect: string };
  preventDefault: () => void;
};
export function receive(
  kind: "over" | "drop",
  pane: Pane,
  e: Incoming,
  editable: boolean,
  ops: { over: (p: Pane) => boolean; drop: (p: Pane, t: string) => Promise<void> },
) {
  if (!e.isTrusted) return;
  const types = e.dataTransfer.types,
    internal = types.includes(transferType);
  if (!internal || !ops.over(pane)) {
    if (internal || (!editable && (types.includes("Files") || types.includes("text/uri-list"))))
      e.preventDefault();
    return;
  }
  e.preventDefault();
  if (kind === "over") e.dataTransfer.dropEffect = "move";
  else void ops.drop(pane, e.dataTransfer.getData(transferType));
}
