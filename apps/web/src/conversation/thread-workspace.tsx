import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { fetchMembers } from "./api";
import type { PendingThreadBinding } from "./pending-thread-local";
import { PendingThreadSlot } from "./pending-thread-slot";
import { conversationSessionStore } from "./store";
import { ThreadCardDetail } from "./thread-card-detail";
import { type IndexSnapshot, requestIndex, type ThreadRef } from "./thread-index-model";
import type { ConversationMember, ProjectViewTab } from "./types";

export type ThreadWorkspaceDisplayMembers = {
  readonly projectId: string | null;
  readonly members: readonly ConversationMember[];
};

export type PanelTab = "thread" | "list" | "board";
/** プロジェクト作業領域が実ボード表示と確認件数をコンパニオン側へ供給する形。 */
export type BoardPresentation = {
  readonly projectId: string;
  readonly view: ReactNode;
  readonly confirmationCount?: number;
};
export type OriginThreadRef = {
  readonly id: string | null;
  readonly parent_id: string;
  readonly root_id: string;
  readonly project_id: string | null;
};
type TargetInput =
  | { kind: "card"; ref: ThreadRef }
  | {
      kind: "origin";
      ref: OriginThreadRef;
      owner: symbol;
      surface: symbol;
      mini: boolean;
      dismiss: () => void;
    };
type Target = TargetInput & { path: string; generation: number };
export type IndexState = "idle" | "loading" | "ready" | "error";
const sameOrigin = (a: OriginThreadRef, b: OriginThreadRef) =>
  a.parent_id === b.parent_id && a.root_id === b.root_id && a.project_id === b.project_id;
const equal = (a: OriginThreadRef, b: OriginThreadRef) => a.id === b.id && sameOrigin(a, b);
type PendingPresentation = {
  kind: "pending";
  path: string;
  owner: symbol;
  surface: symbol;
  ref: { id: null; parent_id: string; project_id: string | null; root_id: string };
};
export type NoteScope = Readonly<{ conversation: string; project: string | null; locked: boolean }>;
type Workspace = {
  noteScope: NoteScope | null;
  attachNoteScope: (scope: NoteScope) => () => void;
  slot: PendingThreadSlot;
  pending: ReturnType<PendingThreadSlot["get"]>;
  openPending: (b: PendingThreadBinding) => boolean;
  tab: PanelTab;
  setTab: (t: PanelTab) => void;
  target: Target | PendingPresentation | null;
  canOpenOrigin: (ref: OriginThreadRef) => boolean;
  open: (t: TargetInput) => boolean;
  release: (id: symbol) => void;
  close: () => boolean;
  closePath: (path: string) => void;
  path: string;
  host: HTMLDivElement | null;
  setHost: (owner: symbol, e: HTMLDivElement | null) => void;
  portal: HTMLDivElement | null;
  showLanding: (surface: symbol, parent: string, project: string | null, thread: string) => void;
  getLandingHost: (
    surface: symbol,
    parent: string,
    project: string | null,
    thread: string,
  ) => HTMLDivElement | null;
  snapshot: IndexSnapshot | null;
  indexState: IndexState;
  members: readonly ConversationMember[];
  error: string | null;
  reload: () => void;
  subscribeIndex: () => () => void;
  registerMemberSource: () => () => void;
  publishMembers: (members: readonly ConversationMember[]) => void;
  displayMembers: ThreadWorkspaceDisplayMembers | null;
  publishDisplayMembers: (display: ThreadWorkspaceDisplayMembers | null) => void;
  tabSelect: ((tab: ProjectViewTab) => void) | null;
  publishTabSelect: (handler: ((tab: ProjectViewTab) => void) | null) => void;
  boardPresentation: BoardPresentation | null;
  publishBoardPresentation: (presentation: BoardPresentation | null) => void;
  boardOpenSeq: number;
  requestBoardOpen: () => void;
  companionOpen: boolean;
  publishCompanionOpen: (open: boolean) => void;
  notice: string | null;
};
const Context = createContext<Workspace | null>(null);
export const useThreadWorkspace = () => useContext(Context);
export function useIndexConsumer(active: boolean) {
  const c = useThreadWorkspace(),
    subscribe = c?.subscribeIndex;
  useLayoutEffect(() => (active && subscribe ? subscribe() : undefined), [active, subscribe]);
}
/** Names for cards reuse the ordinary conversation's read; never a recipient/permission decision. */
export function useThreadMemberSource() {
  const c = useThreadWorkspace(),
    register = c?.registerMemberSource;
  useLayoutEffect(() => register?.(), [register]);
  return c?.publishMembers;
}
export function ThreadWorkspace({
  children,
  path = "/",
  dirty = false,
  isDirtyNow,
  authPaused = false,
  pendingSlot,
}: {
  children: ReactNode;
  path?: string;
  dirty?: boolean;
  isDirtyNow?: () => boolean;
  authPaused?: boolean;
  pendingSlot?: PendingThreadSlot;
}) {
  const [privateSlot] = useState(() => new PendingThreadSlot(conversationSessionStore, true));
  const slot = pendingSlot ?? privateSlot;
  const pending = useSyncExternalStore(slot.subscribe, slot.get);
  const [tab, setTab] = useState<PanelTab>("list"),
    [target, setTarget] = useState<Target | null>(null);
  const targetRef = useRef<Target | null>(null),
    generation = useRef(0);
  const pathRef = useRef(path),
    dirtyRef = useRef(dirty),
    dirtyNowRef = useRef(isDirtyNow);
  pathRef.current = path;
  dirtyRef.current = dirty;
  dirtyNowRef.current = isDirtyNow;
  const [host, setHostState] = useState<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null),
    hostOwner = useRef<symbol | null>(null);
  const [portal] = useState(() => {
    if (typeof document === "undefined") return null;
    const e = document.createElement("div");
    e.style.cssText = "display:flex;flex:1;min-width:0;min-height:0;flex-direction:column";
    return e;
  });
  const [noteScope, setNoteScope] = useState<NoteScope | null>(null);
  const attachNoteScope = useCallback((scope: NoteScope) => {
    setNoteScope(scope);
    return () => setNoteScope((current) => (current === scope ? null : current));
  }, []);
  const [notice, setNotice] = useState<string | null>(null);
  // The slot owns the attachment. Ref callbacks run before component layout effects.
  // The former delayed parent effect could leave a mounted child in a detached portal
  // while the landing lookup was trying to synchronise it. A late null callback from
  // the replaced desktop/sheet slot must not detach the new slot's portal.
  const setHost = useCallback(
    (owner: symbol, node: HTMLDivElement | null) => {
      if (node) {
        hostOwner.current = owner;
        hostRef.current = node;
        if (portal && portal.parentNode !== node) node.appendChild(portal);
        setHostState(node);
      } else if (hostOwner.current === owner) {
        if (portal?.parentNode === hostRef.current) portal?.remove();
        hostOwner.current = null;
        hostRef.current = null;
        setHostState(null);
      }
    },
    [portal],
  );
  const connected = !!host && !!portal && portal.parentNode === host && host.isConnected;
  const mountedCard = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (target?.kind !== "card") mountedCard.current = null;
    else if (connected) mountedCard.current = target.generation;
  }, [target, connected]);
  const [snapshot, setSnapshot] = useState<IndexSnapshot | null>(null);
  const [members, setMembers] = useState<readonly ConversationMember[]>([]);
  const [indexState, setIndexState] = useState<IndexState>("idle"),
    [error, setError] = useState<string | null>(null),
    [seq, setSeq] = useState(0);
  const [consumers, setConsumers] = useState(0),
    [memberSources, setMemberSources] = useState(0);
  const subscribeIndex = useCallback(() => {
    setConsumers((n) => n + 1);
    return () => setConsumers((n) => n - 1);
  }, []);
  const registerMemberSource = useCallback(() => {
    setMemberSources((n) => n + 1);
    return () => setMemberSources((n) => n - 1);
  }, []);
  const publishMembers = useCallback((m: readonly ConversationMember[]) => setMembers(m), []);
  const [displayMembers, setDisplayMembers] = useState<ThreadWorkspaceDisplayMembers | null>(null);
  const publishDisplayMembers = useCallback(
    (display: ThreadWorkspaceDisplayMembers | null) => setDisplayMembers(display),
    [],
  );
  const [tabSelect, setTabSelect] = useState<((tab: ProjectViewTab) => void) | null>(null);
  const publishTabSelect = useCallback(
    (handler: ((tab: ProjectViewTab) => void) | null) => setTabSelect(() => handler),
    [],
  );
  const [boardPresentation, setBoardPresentation] = useState<BoardPresentation | null>(null);
  const publishBoardPresentation = useCallback(
    (p: BoardPresentation | null) => setBoardPresentation(p),
    [],
  );
  const [boardOpenSeq, setBoardOpenSeq] = useState(0);
  const requestBoardOpen = useCallback(() => {
    setTab("board");
    setBoardOpenSeq((n) => n + 1);
  }, []);
  const [companionOpen, setCompanionOpen] = useState(false);
  const publishCompanionOpen = useCallback((open: boolean) => setCompanionOpen(open), []);
  const requestOwner = useRef<AbortController | null>(null);
  const reload = useCallback(() => {
    requestOwner.current?.abort();
    setSeq((n) => n + 1);
  }, []);
  const [available, setAvailable] = useState(
    () =>
      typeof document !== "undefined" && document.visibilityState !== "hidden" && navigator.onLine,
  );
  useEffect(() => {
    const read = () => setAvailable(document.visibilityState !== "hidden" && navigator.onLine);
    document.addEventListener("visibilitychange", read);
    window.addEventListener("online", read);
    window.addEventListener("offline", read);
    return () => {
      document.removeEventListener("visibilitychange", read);
      window.removeEventListener("online", read);
      window.removeEventListener("offline", read);
    };
  }, []);
  const reading = consumers > 0 && available && !authPaused;
  // One shared, all-scope snapshot. Each visible consumer filters it locally. No route-only requests.
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依存はレビュー通過時の形に固定する（不足分を足すと購読・取得の発火条件が変わるため、統合では追加しない）
  useLayoutEffect(() => {
    if (!reading) {
      setIndexState("idle");
      return;
    }
    const ac = new AbortController();
    requestOwner.current = ac;
    let timer: number | undefined;
    const read = async () => {
      setIndexState("loading");
      try {
        const next = await requestIndex(ac.signal);
        if (!ac.signal.aborted) {
          setSnapshot(next);
          setError(null);
          setIndexState("ready");
        }
      } catch (e) {
        if (!ac.signal.aborted) {
          setError(e instanceof Error ? e.message : "取得失敗");
          setIndexState("error");
        }
      } finally {
        if (!ac.signal.aborted) timer = window.setTimeout(read, 30000);
      }
    };
    void read();
    return () => {
      ac.abort();
      if (requestOwner.current === ac) requestOwner.current = null;
      window.clearTimeout(timer);
    };
  }, [reading, seq]);
  const needMembers = reading && memberSources === 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依存はレビュー通過時の形に固定する（不足分を足すと購読・取得の発火条件が変わるため、統合では追加しない）
  useEffect(() => {
    if (!needMembers) return;
    const ac = new AbortController();
    void fetchMembers(true, ac.signal).then(
      (m) => {
        if (!ac.signal.aborted) setMembers(m);
      },
      () => {
        /* Display identifiers only on failure; do not infer eligibility. */
      },
    );
    return () => ac.abort();
  }, [needMembers, seq]);
  const allowed = useCallback(() => {
    const current = targetRef.current;
    const binding = slot.get()?.local.binding;
    if (
      (current?.kind === "origin" &&
        current.ref.id === null &&
        conversationSessionStore.isPendingThreadSubmitting(
          current.ref.parent_id,
          current.ref.root_id,
        )) ||
      (binding &&
        conversationSessionStore.isPendingThreadSubmitting(binding.parentId, binding.rootMessageId))
    ) {
      setNotice("スレッド作成中です。完了するまで閉じたり切り替えたりできません。");
      setTab("thread");
      return false;
    }
    if (!slot.dirty() && !(dirtyNowRef.current?.() ?? dirtyRef.current)) return true;
    setNotice(
      "未保存の入力があります。元のスレッドで保存するか既存の編集操作で取り消してから切り替えてください。",
    );
    setTab("thread");
    return false;
  }, [slot]);
  const clear = useCallback((old: Target) => {
    if (targetRef.current !== old) return;
    targetRef.current = null;
    setTarget(null);
    setNotice(null);
    if (old.kind === "origin") old.dismiss();
  }, []);
  const close = useCallback(() => {
    const old = targetRef.current;
    if (slot.get()) {
      if (!allowed() || !slot.close(true)) return false;
      setTab("list");
      setNotice(null);
      return true;
    }
    if (!old) return true;
    if (!allowed()) return false;
    clear(old);
    setTab("list");
    return true;
  }, [allowed, clear, slot]);
  const closePath = useCallback(
    (oldPath: string) => {
      const old = targetRef.current;
      if (slot.get()?.local.binding.path === oldPath) {
        if (!allowed() || !slot.close(true)) return;
        setTab("list");
      }
      if (old?.path === oldPath) {
        if (!allowed()) return;
        clear(old);
        setTab("list");
      }
    },
    [allowed, clear, slot],
  );
  const previousPath = useRef(path);
  useLayoutEffect(() => {
    if (previousPath.current !== path) {
      const old = previousPath.current;
      previousPath.current = path;
      closePath(old);
    }
  }, [path, closePath]);
  const canOpenOrigin = useCallback(
    (ref: OriginThreadRef) => {
      const old = targetRef.current;
      if (slot.get()) return allowed();
      if (!old) return true;
      if (old.path === pathRef.current && equal(old.ref, ref)) return true;
      return allowed();
    },
    [allowed, slot],
  );
  const open = useCallback(
    (t: TargetInput) => {
      if (slot.get() && (!allowed() || !slot.close(true))) return false;
      const old = targetRef.current;
      if (
        old &&
        old.kind === "origin" &&
        t.kind === "origin" &&
        old.owner === t.owner &&
        old.path === pathRef.current &&
        old.ref.id === null &&
        t.ref.id !== null &&
        sameOrigin(old.ref, t.ref)
      ) {
        // Same origin owner promoted from pending to a real thread ID.
        // Keep the existing owner, generation, and mounted subtree intact.
        const next: Target = { ...t, path: pathRef.current, generation: old.generation };
        targetRef.current = next;
        setTarget(next);
        return true;
      }
      if (old && old.path === pathRef.current && equal(old.ref, t.ref)) {
        if (old.kind === "origin" && t.kind === "origin" && old.owner !== t.owner) {
          // Mini/window and main can share one expanded store. The existing owner is authoritative;
          // a second surface never replaces it merely because it rendered.
          if (!old.mini || t.mini) return false;
          if (!allowed()) return false;
          // Same public thread, now primary surface. Do not collapse the shared expansion.
          const next: Target = { ...t, path: pathRef.current, generation: ++generation.current };
          targetRef.current = next;
          setTarget(next);
          setTab("thread");
          setNotice(null);
          return true;
        }
        if (old.kind === t.kind || t.kind === "card") {
          setTab("thread");
          return true;
        }
      }
      if (old && !allowed()) return false;
      const next: Target = { ...t, path: pathRef.current, generation: ++generation.current };
      targetRef.current = next;
      setTarget(next);
      setTab("thread");
      setNotice(null);
      if (old?.kind === "origin" && (t.kind !== "origin" || old.owner !== t.owner)) old.dismiss();
      return true;
    },
    [allowed, slot],
  );
  const openPending = useCallback(
    (b: PendingThreadBinding) => {
      if (b.path !== pathRef.current) return false;
      const curr = slot.get();
      if (curr && curr.local.binding === b) {
        setTab("thread");
        return true;
      }
      if (!allowed()) return false;
      if (curr && !slot.close(true)) return false;
      if (!slot.open(b, true)) return false;
      const old = targetRef.current;
      if (old) clear(old);
      setTab("thread");
      setNotice(null);
      return true;
    },
    [allowed, clear, slot],
  );
  const release = useCallback((id: symbol) => {
    const old = targetRef.current;
    if (old?.kind === "origin" && old.owner === id) {
      targetRef.current = null;
      setTarget(null);
      setNotice(null);
      setTab("list");
    }
  }, []);
  // This is called after the landing lookup; no document-wide selector or mini-window alias.
  const showLanding = useCallback(
    (surface: symbol, parent: string, project: string | null, thread: string) => {
      const t = targetRef.current;
      if (
        t?.kind === "origin" &&
        t.path === pathRef.current &&
        t.surface === surface &&
        t.ref.parent_id === parent &&
        t.ref.project_id === project &&
        t.ref.id === thread
      )
        setTab("thread");
    },
    [],
  );
  const getLandingHost = useCallback(
    (surface: symbol, parent: string, project: string | null, thread: string) => {
      const t = targetRef.current,
        h = hostRef.current;
      if (
        !t ||
        t.kind !== "origin" ||
        t.path !== pathRef.current ||
        t.surface !== surface ||
        t.ref.parent_id !== parent ||
        t.ref.project_id !== project ||
        t.ref.id !== thread ||
        !h?.isConnected ||
        h.closest("[hidden]") !== null ||
        !portal ||
        portal.parentNode !== h
      )
        return null;
      const detail = Array.from(portal.children).find(
        (e): e is HTMLDivElement =>
          e instanceof HTMLDivElement &&
          e.dataset.g3Generation === String(t.generation) &&
          e.dataset.g3Verified === "true" &&
          e.dataset.g3Root === t.ref.root_id &&
          e.dataset.g3Parent === parent &&
          e.dataset.g3Thread === thread,
      );
      return detail && detail.closest("[hidden]") === null ? detail : null;
    },
    [portal],
  );
  const selectTab = useCallback(
    (next: PanelTab) => {
      const pendingState = slot.get();
      if (
        next !== "thread" &&
        pendingState &&
        (slot.busy() ||
          pendingState.phase === "unknown-create" ||
          pendingState.phase === "unknown-save")
      ) {
        setNotice(
          slot.busy()
            ? "スレッド作成中です。完了するまで切り替えられません。"
            : "結果未確認のため、スレッドの状態を保持しています。",
        );
        return;
      }
      setTab(next);
    },
    [slot],
  );
  const pb = pending?.local.binding;
  // The existing frame opens its actual desktop/mobile host on a truthy
  // target. This presentation is NOT a ThreadRef: it has no server id.
  const presented = useMemo<PendingPresentation | null>(
    () =>
      pb
        ? {
            kind: "pending",
            path: pb.path,
            owner: pb.owner,
            surface: pb.surface,
            ref: {
              id: null,
              parent_id: pb.parentId,
              project_id: pb.projectId,
              root_id: pb.rootMessageId,
            },
          }
        : null,
    [pb],
  );
  const effectiveNoteScope = authPaused ? null : noteScope;
  const v = useMemo(
    () => ({
      noteScope: effectiveNoteScope,
      attachNoteScope,
      slot,
      pending,
      openPending,
      tab,
      setTab: selectTab,
      target: presented ?? target,
      canOpenOrigin,
      open,
      release,
      close,
      closePath,
      path,
      host,
      setHost,
      portal,
      getLandingHost,
      showLanding,
      snapshot,
      indexState: reading ? indexState : ("idle" as const),
      members,
      error,
      reload,
      subscribeIndex,
      registerMemberSource,
      publishMembers,
      displayMembers,
      publishDisplayMembers,
      tabSelect,
      publishTabSelect,
      boardPresentation,
      publishBoardPresentation,
      boardOpenSeq,
      requestBoardOpen,
      companionOpen,
      publishCompanionOpen,
      notice,
    }),
    [
      effectiveNoteScope,
      attachNoteScope,
      presented,
      slot,
      pending,
      openPending,
      tab,
      selectTab,
      target,
      canOpenOrigin,
      open,
      release,
      close,
      closePath,
      path,
      host,
      setHost,
      portal,
      getLandingHost,
      showLanding,
      snapshot,
      indexState,
      reading,
      members,
      error,
      reload,
      subscribeIndex,
      registerMemberSource,
      publishMembers,
      displayMembers,
      publishDisplayMembers,
      tabSelect,
      publishTabSelect,
      boardPresentation,
      publishBoardPresentation,
      boardOpenSeq,
      requestBoardOpen,
      companionOpen,
      publishCompanionOpen,
      notice,
    ],
  );
  return (
    <Context.Provider value={v}>
      {children}
      {portal &&
        target?.kind === "card" &&
        (connected || mountedCard.current === target.generation) &&
        createPortal(
          <ThreadCardDetail
            key={target.generation}
            target={target.ref}
            visible={tab === "thread" && connected && target.path === path}
            onClose={close}
          />,
          portal,
        )}
    </Context.Provider>
  );
}

export function ThreadHandoff({
  thread,
  visible,
  dismiss,
  children,
  surface,
  mini = false,
  verified = true,
  claimSeq = 0,
}: {
  thread: OriginThreadRef;
  visible: boolean;
  dismiss: () => void;
  children: ReactNode | ((visible: boolean) => ReactNode);
  surface?: symbol;
  mini?: boolean;
  verified?: boolean;
  claimSeq?: number;
}) {
  const c = useThreadWorkspace(),
    owner = useRef(Symbol("origin")),
    callback = useRef(dismiss);
  const surfaceRef = useRef(surface ?? Symbol("surface"));
  useLayoutEffect(() => {
    callback.current = dismiss;
  }, [dismiss]);
  const { id, parent_id, root_id, project_id } = thread,
    open = c?.open,
    release = c?.release;
  // Register at activation; tab changes and temporary hiding do not release the owner.
  useLayoutEffect(() => {
    void claimSeq;
    if (!visible || !open) return;
    open({
      kind: "origin",
      ref: { id, parent_id, root_id, project_id },
      owner: owner.current,
      surface: surfaceRef.current,
      mini,
      dismiss: () => callback.current(),
    });
  }, [visible, id, parent_id, root_id, project_id, open, mini, claimSeq]);
  const prevIdRef = useRef<string | null>(id);
  useLayoutEffect(() => {
    const prevId = prevIdRef.current;
    prevIdRef.current = id;
    if (prevId !== null && prevId !== id) release?.(owner.current);
  }, [release, id]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 親・起点・プロジェクトの切替時にも cleanup で所有権を解放する必要があるため（pending -> confirmed 昇格時の id 変更だけ除外する）
  useLayoutEffect(() => {
    const token = owner.current;
    return () => release?.(token);
  }, [release, parent_id, root_id, project_id]);
  const t = c?.target,
    owned =
      t?.kind === "origin" &&
      t.owner === owner.current &&
      sameOrigin(t.ref, thread) &&
      (t.ref.id === thread.id || (t.ref.id === null && thread.id !== null));
  const connected = !!c?.host && !!c.portal && c.portal.parentNode === c.host && c.host.isConnected;
  // Mount the one native editor only once its host exists; keep the same subtree
  // across list/board and temporary slot handoff. Never start a new detached editor.
  const mounted = useRef(false);
  useLayoutEffect(() => {
    if (!owned) mounted.current = false;
    else if (connected) mounted.current = true;
  }, [owned, connected]);
  const shown = owned && connected && visible && t?.path === c?.path && c?.tab === "thread";
  return (
    <>
      {(!c || !connected || !owned) && visible && (
        <p role="status" className="g3-detail">
          専用スレッドパネルに接続できません。
          {c?.notice ?? "別の表示で開いている場合はそのパネルをご確認ください。"}
        </p>
      )}
      {owned &&
        c?.portal &&
        (connected || mounted.current) &&
        createPortal(
          <div
            className="g3-detail"
            data-g3-parent={parent_id}
            data-g3-thread={id ?? undefined}
            data-g3-root={root_id}
            data-g3-generation={t?.generation}
            data-g3-verified={id !== null && verified}
            hidden={!visible}
          >
            {typeof children === "function" ? children(!!shown) : children}
          </div>,
          c.portal,
        )}
    </>
  );
}
