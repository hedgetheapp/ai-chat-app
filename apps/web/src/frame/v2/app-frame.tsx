import { Link, Outlet, useNavigate, useParams, useRouterState } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {ThreadPanels} from "../../conversation/thread-panels";
import {useThreadWorkspace} from "../../conversation/thread-workspace";
import {groupCards} from "../../conversation/thread-index-model";
import { useModalDialog } from "../../components/ui/use-modal-dialog";
import { WindowHost } from "../../windows";
import {
  ChatBubbleIcon,
  ChecklistIcon,
  ChevronDownIcon,
  FolderIcon,
  SettingsIcon,
} from "../nav-icons";
import { ProjectSwitcherSheet, SidebarProjectSwitcher } from "../project-switcher";
import { useProjects } from "../projects-context";
import { useFrameStatus } from "./app-status";
import { clamp, layout, loadPanes, type Side, savePanes } from "./panes";
import { Splitter } from "./splitter";
import "./app-frame.css";

function usePanes() {
  const outer = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(() => {
    const w = typeof window === "undefined" ? 960 : window.innerWidth;
    return { viewport: w, area: w };
  });
  useLayoutEffect(() => {
    const read = () => {
      const viewport = window.innerWidth,
        area = outer.current?.clientWidth || viewport;
      setSize((prev) =>
        prev.viewport === viewport && prev.area === area ? prev : { viewport, area },
      );
    };
    read();
    window.addEventListener("resize", read);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(read) : undefined;
    if (outer.current) ro?.observe(outer.current);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", read);
    };
  }, []);
  const [prefs, setPrefs] = useState(() => loadPanes());
  const current = useRef(prefs);
  const [drag, setDrag] = useState<{ side: Side; value: number } | null>(null);
  const view = layout(
    size.viewport,
    drag ? { ...prefs, [drag.side]: { ...prefs[drag.side], width: drag.value } } : prefs,
    size.area,
  );
  const update = (s: Side, change: { open?: boolean; width?: number }) => {
    const next = { ...current.current, [s]: { ...current.current[s], ...change } };
    current.current = next;
    setPrefs(next);
    savePanes(next);
  };
  useEffect(() => {
    if (drag && !view[drag.side]) setDrag(null);
  }, [drag, view]);

  const focusSide = useRef<Side | null>(null);
  useLayoutEffect(() => {
    const side = focusSide.current;
    if (side) {
      document.getElementById(`v2-toggle-${side}`)?.focus({ preventScroll: true });
      focusSide.current = null;
    }
  });

  const toggle = (side: Side) => (
    <button
      type="button"
      id={`v2-toggle-${side}`}
      className="v2-icon"
      aria-label={`${side === "left" ? "左" : "右"}ペインを${view[side] ? "閉じる" : "再表示"}`}
      aria-expanded={!!view[side]}
      aria-controls={view[side] ? `c1-${side}` : undefined}
      onClick={() => {
        focusSide.current = side;
        update(side, { open: !view[side] });
      }}
    >
      <span aria-hidden="true">{side === "left" ? "◧" : "◨"}</span>
    </button>
  );
  const seam = (s: Side) => (
    <Splitter
      side={s}
      width={view[s]}
      preview={(v) => setDrag(v === null ? null : { side: s, value: v })}
      commit={(v) => update(s, { width: clamp(v, s) })}
    />
  );
  const columns = [
    ...(view.left ? [`${view.left}px`, "10px"] : []),
    "minmax(0,1fr)",
    ...(view.right ? ["10px", `${view.right}px`] : []),
  ].join(" ");
  return { outer, view, columns, toggle, seam, openRight: () => update("right", {open:true}) };
}

export function AppFrame() {
  const pathname = useRouterState({
    select: (s) => s.location.pathname.replace(/\/+$/, "") || "/",
  });
  return pathname === "/login" ? <Outlet /> : <Workspace pathname={pathname} />;
}

function Workspace({ pathname }: { pathname: string }) {
  const { outer, view, columns, toggle, seam, openRight } = usePanes();
  const navigate = useNavigate();
  const { projectId } = useParams({ strict: false });
  const { currentProject, currentProjectId, setCurrentProjectId } = useProjects();
  const [expanded, setExpanded] = useState(true);
  const [overlay, setOverlay] = useState<"menu" | "projects" | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = () => setOverlay(null);
  const status = useFrameStatus(pathname, close);
  const mobile = !view.desktop;
  const inProject = !!projectId;
  const c=useThreadWorkspace();
  const chat=inProject||pathname==="/";
  const [sheet,setSheet]=useState(false);
  const currentProjectKey=projectId??null;
  const groups=groupCards(c?.snapshot?.items??[], "chat", currentProjectKey);
  const attention=c?.snapshot?.items?.filter(item=>item.state==='approval'||item.state==='attention').length;
  const rightAction=useRef(openRight);rightAction.current=openRight;
  const focusTarget=c?.target;
  useLayoutEffect(()=>{if(focusTarget&&!mobile)rightAction.current()},[focusTarget,mobile]);
  const priorPath=useRef(pathname);
  // Target release is pathname-bound in ThreadWorkspace (also for CommonFrame).
  useLayoutEffect(()=>{if(priorPath.current!==pathname){priorPath.current=pathname;setSheet(false)}},[pathname]);
  const panelActive=chat||pathname==="/threads"||!!focusTarget;
  const top = inProject || pathname === "/" || pathname === "/tasks";
  const title = inProject
    ? (currentProject?.name ?? "プロジェクト")
    : pathname === "/"
      ? "メイン会話"
      : pathname === "/tasks"
        ? "タスク"
        : pathname.startsWith("/settings")
          ? "設定"
          : pathname === "/outbox"
            ? "送信箱"
            : "議場";

  useEffect(() => {
    if (projectId) setCurrentProjectId(projectId);
  }, [projectId, setCurrentProjectId]);

  useEffect(() => {
    if (!mobile) setOverlay(null);
  }, [mobile]);

  useModalDialog({ open: mobile && overlay === "menu", containerRef: menu, onClose: close });

  const projects = () => {
    if (currentProjectId && (!mobile || !inProject)) {
      close();
      void navigate({ to: "/projects/$projectId", params: { projectId: currentProjectId } });
    } else if (mobile) {
      setOverlay("projects");
    } else {
      setExpanded(true);
    }
  };

  const navigation = (bottom: boolean) => (
    <nav
      aria-label={bottom ? "下部ナビ" : "主ナビゲーション"}
      data-testid={bottom ? "c1-bottomnav" : undefined}
      className={bottom ? "v2-bottom" : "v2-list"}
    >
      <Link className="v2-item" to="/" activeOptions={{ exact: true }} onClick={close}>
        <span>
          <ChatBubbleIcon className="size-5" />
        </span>
        メイン会話
      </Link>
      <div>
        <button
          type="button"
          className="v2-item"
          aria-current={inProject ? "page" : undefined}
          onClick={projects}
        >
          <span>
            <FolderIcon className="size-5" />
          </span>
          プロジェクト
        </button>
        {!mobile && (
          <SidebarProjectSwitcher
            isProjectRouteActive={inProject}
            expanded={expanded}
            onExpandedChange={setExpanded}
          />
        )}
      </div>
      {!bottom&&<Link className="v2-item" to="/threads" search={currentProjectKey?{chat:currentProjectKey}:{}} onClick={e=>{if(c?.close()===false)e.preventDefault();else close()}}>
        全スレッド <span aria-label="要対応件数" title={c?.snapshot?.as_of}>{attention===undefined?'—':c?.indexState==='ready'?attention:'—（前回 '+attention+'）'}</span>
      </Link>}
      <Link className="v2-item" to="/tasks" onClick={close}>
        <span>
          <ChecklistIcon className="size-5" />
        </span>
        タスク
      </Link>
      <Link className="v2-item" to="/settings" onClick={close}>
        <span>
          <SettingsIcon className="size-5" />
        </span>
        設定
      </Link>
      {!bottom && !mobile && (
        <div>
          <Link className="v2-item" to="/outbox" onClick={close}>
            送信箱
          </Link>
        </div>
      )}
    </nav>
  );

  return (
    <div
      ref={outer}
      className="v2-app"
      data-testid="ui-v2-app-frame"
      data-desktop={view.desktop}
      style={{ gridTemplateColumns: columns }}
    >
      {view.left > 0 && (
        <>
          <aside id="c1-left" aria-label="サイドバー" data-testid="c1-sidebar" className="v2-side">
            <header className="v2-bar">
              <strong className="flex-1">議場</strong>
              {toggle("left")}
            </header>
            {navigation(false)}
          </aside>
          {seam("left")}
        </>
      )}
      <div className="v2-center" data-testid="c1-work-area">
        <header className="v2-bar" data-testid="c1-topbar">
          {mobile ? (
            <button
              type="button"
              className="v2-icon"
              aria-label="メニューを開く"
              onClick={() => setOverlay("menu")}
            >
              ☰
            </button>
          ) : (
            !view.left && toggle("left")
          )}
          <h1 className="min-w-0 flex-1 truncate text-screen-title">
            {mobile && inProject ? (
              <button
                type="button"
                data-testid="android-project-title-button"
                className="flex min-h-11 max-w-full items-center gap-1"
                onClick={() => setOverlay("projects")}
              >
                <span className="truncate">{title}</span>
                <ChevronDownIcon className="size-4 shrink-0" />
              </button>
            ) : (
              title
            )}
          </h1>
          {inProject && currentProject?.status === "archived" && (
            <span className="text-xs">アーカイブ済み</span>
          )}
          {mobile&&chat&&<button type="button" aria-label={'スレッド一覧 進行中 '+(c?.indexState==='ready'?groups.active.length:'未確認')} title={c?.snapshot?.as_of} onClick={()=>{c?.setTab('list');setSheet(true)}}>💬 {c?.indexState==='ready'?groups.active.length:c?.snapshot?'—（前回 '+groups.active.length+'）':'—'}</button>}
          {!view.right && status.presence}
          {status.badge}
          {view.desktop && !view.right && toggle("right")}
        </header>
        {status.notices}
        <main className="min-h-0 flex-1 overflow-auto p-[var(--density-frame-padding)]">
          <Outlet />
        </main>
        <WindowHost />
        {mobile && top && navigation(true)}
      </div>
      {view.right > 0 && (
        <>
          {seam("right")}
          <aside id="c1-right" aria-label={panelActive?"会話コンパニオン":"稼働状態"} className="v2-side">
            <header className="v2-bar">
              <strong className="flex-1">{panelActive?"会話コンパニオン":"稼働状態"}</strong>
              {status.presence}
              {toggle("right")}
            </header>
            {panelActive?<><ThreadPanels project={currentProjectKey}/>{/* G3 temporary: remove only when G2 A-13 preserves this same status exit. */}<details className="shrink-0"><summary>稼働状態</summary>{status.details}</details></>:status.details}
          </aside>
        </>
      )}
      {((mobile&&(sheet||!!focusTarget))||(!mobile&&!view.right&&!!focusTarget))&&<ThreadPanels mobile project={currentProjectKey} onExit={()=>setSheet(false)}/>}
      {mobile && overlay === "menu" && (
        <div className="fixed inset-0 z-50 bg-foreground/40">
          <div
            ref={menu}
            role="dialog"
            aria-modal="true"
            aria-label="メニュー"
            className="h-full w-full max-w-[440px] overflow-auto bg-chrome"
          >
            <header className="v2-bar">
              <strong className="flex-1">議場</strong>
              {status.presence}
              <button
                type="button"
                className="v2-icon"
                aria-label="メニューを閉じる"
                onClick={close}
              >
                ×
              </button>
            </header>
            {navigation(false)}
            {status.details}
          </div>
        </div>
      )}
      {mobile && overlay === "projects" && (
        <div className="v2-sheet">
          <ProjectSwitcherSheet open onClose={close} isProjectRouteActive={inProject} />
        </div>
      )}
    </div>
  );
}
