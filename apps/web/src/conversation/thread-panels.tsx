import { Link } from "@tanstack/react-router";
import { Columns3, MessageSquare, NotebookText } from "lucide-react";
import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from "react";
import { useModalDialog } from "../components/ui/use-modal-dialog";
import { BoardIcon, ChatBubbleIcon } from "../frame/nav-icons";
import { ThreadIndex } from "./thread-index";
import { useThreadWorkspace } from "./thread-workspace";

// 同じプロジェクトの既存表示が供給される場合だけ受け取る。
type ExistingBoardPresentation = {
  readonly projectId: string;
  readonly view: ReactNode;
  readonly confirmationCount?: number;
};

// Lucide icons via lucide-react (U-16: 線幅 1.75px・丸端で統一)。
function PanelIcon({ name }: { name: "thread" | "board" | "notes" }) {
  const Icon = name === "thread" ? MessageSquare : name === "board" ? Columns3 : NotebookText;
  return (
    <Icon aria-hidden="true" focusable="false" size={15} strokeWidth={1.75} className="shrink-0" />
  );
}

// ThreadWorkspace remains the sole owner of list/thread/board. Selecting Notes is a
// frame-local override, never a release of the thread target or an implicit close.
export function DesktopPanelTabs({
  project,
  notesSelected,
  onNotes,
  onLeaveNotes,
}: {
  project: string | null;
  notesSelected: boolean;
  onNotes: () => void;
  onLeaveNotes: () => void;
}) {
  const c = useThreadWorkspace();
  const board = c?.boardPresentation;
  const count =
    project !== null && board?.projectId === project ? board.confirmationCount : undefined;
  const hasCount = typeof count === "number" && Number.isSafeInteger(count) && count > 0;
  const button =
    "inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded px-1 py-1 text-xs aria-pressed:bg-accent aria-pressed:font-semibold focus-visible:outline";
  return (
    // biome-ignore lint/a11y/useSemanticElements: Preserve the existing button group and pressed semantics.
    <div
      role="group"
      aria-label="パネル"
      className="flex min-w-0 flex-1 items-center overflow-x-auto"
    >
      <button
        type="button"
        className={button}
        disabled={!c}
        aria-pressed={!notesSelected && (c?.tab === "thread" || c?.tab === "list")}
        onClick={() => {
          if (!c) return;
          onLeaveNotes();
          if (c.tab === "board")
            c.setTab(
              c.target?.path === c.path || c.pending?.local.binding.path === c.path
                ? "thread"
                : "list",
            );
        }}
      >
        <PanelIcon name="thread" />
        スレッド
      </button>
      <button
        type="button"
        className={button}
        disabled={!c}
        aria-pressed={!notesSelected && c?.tab === "board"}
        onClick={() => {
          if (!c) return;
          onLeaveNotes();
          c.setTab("board");
        }}
      >
        <PanelIcon name="board" />
        ボード
        {hasCount && (
          <span
            role="img"
            aria-label={`確認 ${count} 件`}
            title={`確認 ${count} 件`}
            className="rounded-full bg-[#FEF7E0] px-1 text-xs text-[#B06000] tabular-nums"
          >
            {count}
          </span>
        )}
      </button>
      <button type="button" className={button} aria-pressed={notesSelected} onClick={onNotes}>
        <PanelIcon name="notes" />
        ノート
      </button>
    </div>
  );
}

// Do not start hidden surfaces on first paint. Once visited, do not lose their DOM,
// local controls or scroll position on ordinary PC tab changes.
export function VisitedSurface({ visible, children }: { visible: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(false);
  useLayoutEffect(() => {
    if (visible && !visited) setVisited(true);
  }, [visible, visited]);
  if (!visible && !visited) return null;
  return (
    <div hidden={!visible} style={{ display: visible ? "contents" : "none" }}>
      {children}
    </div>
  );
}

export function ThreadPanels({
  project,
  mobile = false,
  headerInFrame = false,
  onExit,
  boardPresentation,
}: {
  project: string | null;
  mobile?: boolean;
  headerInFrame?: boolean;
  onExit?: () => void;
  boardPresentation?: ExistingBoardPresentation;
}) {
  const c = useThreadWorkspace(),
    ref = useRef<HTMLDivElement>(null);
  const hostOwner = useRef(Symbol("thread-panel-slot"));
  const attach = c?.setHost;
  const hostSlot = useCallback(
    (node: HTMLDivElement | null) => attach?.(hostOwner.current, node),
    [attach],
  );
  const close = () => {
    if (c?.close() !== false) onExit?.();
  };
  useModalDialog({ open: mobile, containerRef: ref, onClose: close });
  if (!c) return null;
  // 明示の供給が無い場合は、プロジェクト作業領域が公開した実ボード表示を使う。
  const suppliedBoard = boardPresentation ?? c.boardPresentation ?? undefined;
  const matchingBoard =
    project !== null && suppliedBoard?.projectId === project ? suppliedBoard : undefined;
  const count = matchingBoard?.confirmationCount;
  const showCount = typeof count === "number" && Number.isSafeInteger(count) && count > 0;
  const targetInPath =
    (!!c.target && c.target.path === c.path) || c.pending?.local.binding.path === c.path;
  const listVisible = c.tab === "list" || (c.tab === "thread" && !c.target && !c.pending);
  const contentsInFrame = headerInFrame && !mobile;
  const list = <ThreadIndex key={project ?? ""} origin="chat" project={project} />;
  const board = matchingBoard ? (
    matchingBoard.view
  ) : project ? (
    <Link
      to="/projects/$projectId"
      params={{ projectId: project }}
      search={{ tab: "board" }}
      onClick={(e) => {
        if (!c.close()) e.preventDefault();
        else onExit?.();
      }}
    >
      プロジェクトのボードを開く
    </Link>
  ) : (
    <p>ボードはプロジェクトを選ぶと開けます。</p>
  );
  const surfaceKey = JSON.stringify([c.path, project]);
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-modal はモバイル時（role="dialog"）にだけ付き、PC 時は region として aria-label のみを使うため
    <div
      ref={ref}
      className={"g3-panel" + (mobile ? " g3-sheet" : "")}
      role={mobile ? "dialog" : "region"}
      aria-modal={mobile || undefined}
      aria-label="スレッドパネル"
    >
      {!contentsInFrame && (
        // biome-ignore lint/a11y/useSemanticElements: 切替ボタンのグループで、fieldset 化すると既定スタイルと legend が必要になり表示が変わるため role="group" を使う
        <div className="g3-choices" role="group" aria-label="パネル">
          <button
            type="button"
            aria-pressed={c.tab === "thread" || c.tab === "list"}
            onClick={() => {
              if (c.tab === "board") c.setTab(targetInPath ? "thread" : "list");
            }}
          >
            <span
              aria-hidden="true"
              className="mr-1 inline-flex size-4 items-center justify-center"
            >
              <ChatBubbleIcon className="size-4" />
            </span>
            スレッド
          </button>
          <button type="button" aria-pressed={c.tab === "board"} onClick={() => c.setTab("board")}>
            <span
              aria-hidden="true"
              className="mr-1 inline-flex size-4 items-center justify-center"
            >
              <BoardIcon className="size-4" />
            </span>
            ボード
            {showCount && (
              <span
                role="img"
                className="ml-1 rounded-full bg-[#FEF7E0] px-2 text-xs text-[#B06000] tabular-nums"
                aria-label={`確認 ${count} 件`}
              >
                {count}
              </span>
            )}
          </button>
          {mobile && (
            <button type="button" onClick={close}>
              閉じる
            </button>
          )}
        </div>
      )}
      {c.tab === "thread" && targetInPath && (
        <button type="button" onClick={() => c.setTab("list")}>
          ← 一覧へ
        </button>
      )}
      {c.tab !== "thread" && targetInPath && (
        <button type="button" onClick={() => c.setTab("thread")}>
          開いているスレッドに戻る
        </button>
      )}
      {contentsInFrame ? (
        <>
          <VisitedSurface key={`list:${surfaceKey}`} visible={listVisible}>
            {list}
          </VisitedSurface>
          <VisitedSurface key={`board:${surfaceKey}`} visible={c.tab === "board"}>
            {board}
          </VisitedSurface>
        </>
      ) : listVisible ? (
        list
      ) : c.tab === "board" ? (
        board
      ) : null}
      {c.notice && <p role="alert">{c.notice}</p>}
      <div ref={hostSlot} className="g3-host" hidden={c.tab !== "thread" || !targetInPath} />
    </div>
  );
}
