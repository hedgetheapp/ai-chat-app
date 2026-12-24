import { Link } from "@tanstack/react-router";
import { useCallback, useRef } from "react";
import { useModalDialog } from "../components/ui/use-modal-dialog";
import { ThreadIndex } from "./thread-index";
import { useThreadWorkspace } from "./thread-workspace";

export function ThreadPanels({
  project,
  mobile = false,
  onExit,
}: {
  project: string | null;
  mobile?: boolean;
  onExit?: () => void;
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
        {(["thread", "list", "board"] as const).map((k, i) => (
          <button type="button" key={k} aria-pressed={c.tab === k} onClick={() => c.setTab(k)}>
            {["スレッド", "スレッド一覧", "ボード"][i]}
          </button>
        ))}
        {mobile && (
          <button type="button" onClick={close}>
            閉じる
          </button>
        )}
      </div>
      {c.tab === "list" ? (
        <ThreadIndex key={project ?? ""} origin="chat" project={project} />
      ) : c.tab === "board" ? (
        project ? (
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
      {c.tab === "thread" && !c.target && <p>開くスレッドを選んでください。</p>}
      <div
        ref={hostSlot}
        className="g3-host"
        hidden={c.tab !== "thread" || (!!c.target && c.target.path !== c.path)}
      />
    </div>
  );
}
