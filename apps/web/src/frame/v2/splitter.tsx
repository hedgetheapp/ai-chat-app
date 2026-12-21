import { useRef } from "react";
import { bounds, clamp, type Side } from "./panes";
export function Splitter({
  side,
  width,
  preview,
  commit,
}: {
  side: Side;
  width: number;
  preview: (value: number | null) => void;
  commit: (value: number) => void;
}) {
  const drag = useRef<{ id: number; x: number; start: number } | null>(null);
  const sign = side === "left" ? 1 : -1;
  return (
    // biome-ignore lint/a11y/useSemanticElements: 可動ペインの操作ハンドル。値・キーボード・関連先を持つ。
    <div
      className="c1-splitter"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={side === "left" ? "左ペインの幅" : "右ペインの幅"}
      aria-controls={"c1-" + side}
      aria-valuemin={bounds[side][0]}
      aria-valuemax={bounds[side][2]}
      aria-valuenow={width}
      aria-valuetext={width + "ピクセル"}
      onDoubleClick={() => {
        preview(null);
        commit(bounds[side][1]);
      }}
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End")
          return;
        e.preventDefault();
        const step = e.shiftKey ? 32 : 8;
        commit(
          e.key === "Home"
            ? bounds[side][0]
            : e.key === "End"
              ? bounds[side][2]
              : clamp(width + (e.key === "ArrowRight" ? step : -step) * sign, side),
        );
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 || !e.isPrimary || drag.current) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, x: e.clientX, start: width };
        e.currentTarget.focus();
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (d?.id === e.pointerId) preview(clamp(d.start + (e.clientX - d.x) * sign, side));
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        if (d?.id !== e.pointerId) return;
        drag.current = null;
        preview(null);
        commit(clamp(d.start + (e.clientX - d.x) * sign, side));
      }}
      onPointerCancel={() => {
        drag.current = null;
        preview(null);
      }}
      onLostPointerCapture={() => {
        if (drag.current) {
          drag.current = null;
          preview(null);
        }
      }}
    >
      <span aria-hidden="true" />
    </div>
  );
}
