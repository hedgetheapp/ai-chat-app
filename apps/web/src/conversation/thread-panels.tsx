import { Link } from "@tanstack/react-router";
import { type ReactNode, useCallback, useRef } from "react";
import { useModalDialog } from "../components/ui/use-modal-dialog";
import { ThreadIndex } from "./thread-index";
import { useThreadWorkspace } from "./thread-workspace";

// 同じプロジェクトの既存表示が供給される場合だけ受け取る。
type ExistingBoardPresentation = {
  readonly projectId: string;
  readonly view: ReactNode;
  readonly confirmationCount?: number;
};

export function ThreadPanels({
  project,
  mobile = false,
  onExit,
  boardPresentation,
}: {
  project: string | null;
  mobile?: boolean;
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
  const targetInPath = (!!c.target && c.target.path === c.path) || c.pending?.local.binding.path === c.path;
  const listVisible = c.tab === "list" || (c.tab === "thread" && !c.target && !c.pending);
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-modal はモバイル時（role="dialog"）にだけ付き、PC 時は region として aria-label のみを使うため
    <div
      ref={ref}
      className={"g3-panel" + (mobile ? " g3-sheet" : "")}
      role={mobile ? "dialog" : "region"}
      aria-modal={mobile || undefined}
      aria-label="スレッドパネル"
    >
      {/* biome-ignore lint/a11y/useSemanticElements: 切替ボタンのグループで、fieldset 化すると既定スタイルと legend が必要になり表示が変わるため role="group" を使う */}
      <div className="g3-choices" role="group" aria-label="パネル">
        <button
          type="button"
          aria-pressed={c.tab === "thread" || c.tab === "list"}
          onClick={() => {
            if (c.tab === "board") c.setTab(targetInPath ? "thread" : "list");
          }}
        >
          <span aria-hidden="true" className="mr-1 inline-flex size-4 items-center justify-center">
            💬
          </span>
          スレッド
        </button>
        <button type="button" aria-pressed={c.tab === "board"} onClick={() => c.setTab("board")}>
          <span aria-hidden="true" className="mr-1 inline-flex size-4 items-center justify-center">
            ▤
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
      {c.tab === "thread" && targetInPath && (
        <button type="button" onClick={() => c.setTab("list")}>
          ← 一覧へ
        </button>
      )}
      {c.tab !== "thread" && targetInPath && <button type="button" onClick={()=>c.setTab("thread")}>開いているスレッドに戻る</button>}
      {listVisible ? (
        <ThreadIndex key={project ?? ""} origin="chat" project={project} />
      ) : c.tab === "board" ? (
        matchingBoard ? (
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
        )
      ) : null}
      {c.notice && <p role="alert">{c.notice}</p>}
      <div ref={hostSlot} className="g3-host" hidden={c.tab !== "thread" || !targetInPath} />
    </div>
  );
}
