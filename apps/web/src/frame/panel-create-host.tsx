import {
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import type { NoteScope } from "../conversation/thread-workspace";
import { CreateForm } from "../documents/document-create-form";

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
  access = (locked: boolean) => {
    if (locked !== this.value.locked) this.change({ locked });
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
  revoke = () => {
    this.keep = false;
    if (this.value.form || this.value.opened) this.change({ form: 0, opened: null });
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
function Owner({ slot, project }: { slot: PanelCreateSlot; project: string | null }) {
  const { form, target, locked } = usePanelCreateState(slot);
  if (!form) return null;
  return (
    <CreateForm
      key={form}
      project={project}
      ordinaryOnly
      name={project === null ? "未所属" : "このプロジェクト"}
      locked={locked}
      cancel={() => slot.end(form)}
      onOpenCreated={(id) => slot.end(form, id)}
      placement={{ target, retain: (keep) => slot.retain(form, keep) }}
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
      {scope && <Owner key={key} slot={slot} project={scope.project} />}
    </Context.Provider>
  );
}
