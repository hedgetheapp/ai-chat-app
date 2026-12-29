import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ConversationApiError, fetchConversationDetail } from "../conversation/api";
import type { NoteScope } from "../conversation/thread-workspace";
import { CreateForm } from "../documents/document-create-form";
import { Refusal } from "../tasks/api";

const keyFor = (scope: NoteScope | null) =>
  scope && JSON.stringify([scope.project, scope.conversation]);

// One authenticated Workspace, one membership and one specific CreateForm instance.
// Only the DOM target belongs to the aside. Inputs, leave blocker and the in-flight
// operation stay in that form's React memory above it, never in browser storage.
class PanelCreateSlot {
  private seq = 0;
  private keep = false;
  private listeners = new Set<() => void>();
  private value = {
    form: 0,
    target: null as HTMLElement | null,
    locked: true,
    hidden: true,
    competing: false,
    refusals: 0,
    opened: null as string | null,
  };
  constructor(readonly scope: string | null) {}
  read = () => this.value;
  listen = (cb: () => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };
  private change(p: Partial<typeof this.value>) {
    this.value = { ...this.value, ...p };
    for (const cb of this.listeners) cb();
  }
  attach = (target: HTMLDivElement | null) => {
    if (target === this.value.target) return;
    this.change({
      target,
      ...(!target ? { locked: true, form: this.keep ? this.value.form : 0 } : {}),
    });
  };
  access = (locked: boolean, hidden: boolean, competing: boolean) => {
    if (
      locked !== this.value.locked ||
      hidden !== this.value.hidden ||
      competing !== this.value.competing
    )
      this.change({ locked, hidden, competing });
  };
  start = () => {
    if (this.value.form || !this.scope || !this.value.target || this.value.locked) return;
    this.keep = false;
    this.change({ form: ++this.seq, opened: null });
  };
  retain = (form: number, dirtyOrPending: boolean) => {
    if (form !== this.value.form) return;
    this.keep = dirtyOrPending;
    if (!dirtyOrPending && !this.value.target) this.end(form);
  };
  end = (form: number, opened: string | null = null) => {
    if (!form || form !== this.value.form) return;
    this.keep = false;
    this.change({ form: 0, opened });
  };
  revoke = (deniedByForm = false) => {
    this.keep = false;
    if (deniedByForm || this.value.form || this.value.opened)
      this.change({
        form: 0,
        opened: null,
        ...(deniedByForm ? { locked: true, refusals: this.value.refusals + 1 } : {}),
      });
  };
  takeOpen(id: string) {
    if (this.value.opened !== id) return false;
    this.change({ opened: null });
    return true;
  }
}
const Context = createContext<PanelCreateSlot | null>(null);
export function usePanelCreateSlot() {
  return useContext(Context);
}
export function usePanelCreateState(slot: PanelCreateSlot) {
  return useSyncExternalStore(slot.listen, slot.read, slot.read);
}
// A matching but unreadable/unknown response is not positive evidence of a lock
// (nor is it permission to save). Keep the three outcomes distinct.
async function readMembership(
  conversation: string,
  project: string | null,
  signal: AbortSignal,
): Promise<"writable" | "readOnly" | "unknown"> {
  const d = await fetchConversationDetail(conversation, signal);
  if (
    d.id !== conversation ||
    d.project_id !== project ||
    d.scope_type !== (project === null ? "main" : "project_stream")
  )
    return "unknown";
  if (
    d.is_archived === 1 ||
    (project !== null && (d.project_status === "archived" || d.project_is_archived === true))
  )
    return "readOnly";
  return d.is_archived === 0 &&
    (project === null
      ? d.project_status === null
      : d.project_status === "active" && d.project_is_archived === false)
    ? "writable"
    : "unknown";
}
function Owner({ slot, scope }: { slot: PanelCreateSlot; scope: NoteScope }) {
  const { form, target, locked } = usePanelCreateState(slot);
  const { project, conversation } = scope;
  const [lockedForm, setLockedForm] = useState<number | null>(null);
  const provedReadOnly = form !== 0 && lockedForm === form;
  const latest = useRef(scope);
  useLayoutEffect(() => {
    latest.current = scope;
  }, [scope]);
  const sameOwner = () => form !== 0 && slot.read().form === form;
  const canSaveHidden = () => {
    const state = slot.read();
    return (
      sameOwner() &&
      !provedReadOnly &&
      !latest.current.locked &&
      !scope.locked &&
      !state.competing &&
      (!state.target || state.hidden)
    );
  };
  // Merely reopening the pane or receiving a fresh *list* is not a write grant.
  // While the same form is visible again, renew the detail proof without a POST.
  useEffect(() => {
    if (!provedReadOnly || !target || locked || scope.locked) return;
    const ctl = new AbortController();
    const current = () => !ctl.signal.aborted && slot.read().form === form;
    void readMembership(conversation, project, ctl.signal).then(
      (proof) => {
        if (current() && !latest.current.locked && !slot.read().locked && proof === "writable")
          setLockedForm(null);
      },
      (e) => {
        if (
          current() &&
          e instanceof ConversationApiError &&
          (e.status === 401 || e.status === 403)
        )
          slot.revoke(true);
      },
    );
    return () => ctl.abort();
  }, [conversation, project, form, provedReadOnly, target, locked, scope.locked, slot]);
  if (!form) return null;
  return (
    <CreateForm
      key={form}
      project={project}
      ordinaryOnly
      name={project === null ? "未所属" : "このプロジェクト"}
      locked={locked || provedReadOnly}
      cancel={() => slot.end(form)}
      onOpenCreated={(id) => slot.end(form, id)}
      placement={{
        target,
        provedReadOnly,
        retain: (keep) => slot.retain(form, keep),
        refuse: () => {
          if (sameOwner()) slot.revoke(true);
        },
        canSaveHidden,
        confirmHidden: async (signal) => {
          if (!canSaveHidden()) return false;
          try {
            const proof = await readMembership(conversation, project, signal);
            if (signal.aborted || !sameOwner()) return false;
            if (proof === "readOnly") setLockedForm(form);
            return canSaveHidden() && proof === "writable";
          } catch (e) {
            if (e instanceof ConversationApiError && (e.status === 401 || e.status === 403))
              throw new Refusal(e.status, e.code ?? "forbidden", undefined);
            throw e;
          }
        },
      }}
    />
  );
}
export function PanelCreateHost({
  scope,
  children,
}: {
  scope: NoteScope | null;
  children: ReactNode;
}) {
  const key = keyFor(scope);
  const slot = useMemo(() => new PanelCreateSlot(key), [key]);
  useLayoutEffect(() => () => slot.revoke(), [slot]);
  return (
    <Context.Provider value={slot}>
      {children}
      {scope && <Owner key={key} slot={slot} scope={scope} />}
    </Context.Provider>
  );
}
