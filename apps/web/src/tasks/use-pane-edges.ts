import { useLayoutEffect, useRef } from "react";

/** Keep the FAB out of the actual app navigation, without coupling S15 to its implementation. */
export function usePaneEdges() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const pane = ref.current;
    if (!pane) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const rect = pane.getBoundingClientRect();
      const height = window.innerHeight;
      let lower = height;
      // Respect an independently scrolling frame even if shorter than the window.
      for (let el = pane.parentElement; el; el = el.parentElement) {
        if (
          el !== document.body &&
          /^(auto|scroll|hidden|clip)$/.test(getComputedStyle(el).overflowY)
        ) {
          const end = el.getBoundingClientRect().bottom;
          if (end > rect.top) lower = Math.min(lower, end);
        }
      }
      pane.style.setProperty("--t33-available", Math.max(0, lower - Math.max(0, rect.top)) + "px");
      let dock = 0;
      for (const nav of document.querySelectorAll<HTMLElement>("nav,[role=navigation]")) {
        if (pane.contains(nav) || nav.closest(".t25-page")) continue;
        const n = nav.getBoundingClientRect();
        if (
          n.width < innerWidth * 0.65 ||
          n.height <= 0 ||
          n.height > height / 3 ||
          n.top < height / 2 ||
          n.bottom < height - 2 ||
          n.top >= height
        )
          continue;
        dock = Math.max(dock, height - n.top);
      }
      if (dock > 0) pane.style.setProperty("--t33-dock-inset", dock + "px");
      else pane.style.removeProperty("--t33-dock-inset");
    };
    const queue = () => {
      if (!raf) raf = window.requestAnimationFrame(measure);
    };
    measure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(queue);
    for (const el of document.querySelectorAll("nav,[role=navigation],.t25-page,.v2-center > main"))
      ro?.observe(el);
    window.addEventListener("resize", queue);
    window.addEventListener("scroll", queue, true);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", queue);
      window.removeEventListener("scroll", queue, true);
      window.cancelAnimationFrame(raf);
    };
  }, []);
  return ref;
}
