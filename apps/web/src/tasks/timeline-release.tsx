import { Component, createRef, type ReactNode } from "react";
import type { Day, Task } from "./types";

type Props = { rows: readonly Task[]; day: Day; children: ReactNode };
type Tint = { top: number; left: number; width: number; height: number };

/** A completed row changes list owners. Paint only its departing tint, never a second interactive row. */
export class TimelineRelease extends Component<Props> {
  private host = createRef<HTMLDivElement>();
  private paint = createRef<HTMLDivElement>();
  override getSnapshotBeforeUpdate(prev: Props): Tint[] {
    const host = this.host.current;
    if (
      !host ||
      prev.day !== this.props.day ||
      prev.rows === this.props.rows ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    )
      return [];
    const old = new Set(prev.rows.filter((r) => r.status === "in_progress").map((r) => r.id));
    const moved = new Set(
      this.props.rows.filter((r) => old.has(r.id) && r.status === "done").map((r) => r.id),
    );
    if (!moved.size) return [];
    const bounds = host.getBoundingClientRect();
    const result: Tint[] = [];
    for (const el of host.querySelectorAll<HTMLElement>('[data-state="in_progress"]')) {
      if (!moved.has(el.dataset.taskId ?? "") || el.closest('[aria-hidden="true"]')) continue;
      const { top, left, width, height } = el.getBoundingClientRect();
      if (width && height)
        result.push({ top: top - bounds.top, left: left - bounds.left, width, height });
    }
    return result;
  }
  override componentDidUpdate(_prev: Props, _state: unknown, tints: Tint[]) {
    const layer = this.paint.current;
    if (!layer || typeof Element.prototype.animate !== "function") return;
    for (const t of tints) {
      const tint = document.createElement("span");
      Object.assign(tint.style, {
        position: "absolute",
        left: t.left + "px",
        top: t.top + "px",
        width: t.width + "px",
        height: t.height + "px",
        backgroundColor: "#F1FAF3",
        borderRadius: "8px",
        mixBlendMode: "multiply",
      });
      layer.append(tint);
      tint
        .animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: 120,
          easing: "cubic-bezier(0.2, 0, 0, 1)",
        })
        .finished.then(
          () => tint.remove(),
          () => tint.remove(),
        );
    }
  }
  override render() {
    return (
      <div ref={this.host} className="t33-release-host">
        {this.props.children}
        <div aria-hidden="true" inert ref={this.paint} className="t33-release-layer" />
      </div>
    );
  }
}
