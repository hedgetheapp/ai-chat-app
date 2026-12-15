export interface ScrollPosition {
  readonly key: string;
  readonly offset: number;
}

function candidates(viewport: HTMLElement) {
  return Array.from(
    viewport.querySelectorAll<HTMLElement>("[data-row-kind], [data-thread-scroll-anchor]"),
  )
    .filter((node) => node.closest("[data-sync-viewport]") === viewport)
    .flatMap((node) => {
      if (node.dataset.threadScrollAnchor) {
        return [{ key: JSON.stringify(["thread", node.dataset.threadScrollAnchor]), bounds: node }];
      }
      if (!node.dataset.messageId) return [];
      // The parent article includes the child thread, but its message content does not.
      const bounds = node.querySelector<HTMLElement>(":scope > [data-scroll-content]") ?? node;
      return [{ key: JSON.stringify([node.dataset.rowKind, node.dataset.messageId]), bounds }];
    });
}

export function captureScrollPosition(viewport: HTMLElement): ScrollPosition | null {
  const frame = viewport.getBoundingClientRect();
  const top = frame.top + viewport.clientTop;
  const bottom = Math.min(frame.bottom, top + viewport.clientHeight);
  for (const candidate of candidates(viewport)) {
    const rect = candidate.bounds.getBoundingClientRect();
    if (rect.bottom > top && rect.top < bottom) {
      return { key: candidate.key, offset: rect.top - top };
    }
  }
  return null;
}

export function restoreScrollPosition(viewport: HTMLElement, position: ScrollPosition) {
  const candidate = candidates(viewport).find(({ key }) => key === position.key);
  if (!candidate || viewport.clientHeight === 0) return false;
  const current =
    candidate.bounds.getBoundingClientRect().top -
    viewport.getBoundingClientRect().top -
    viewport.clientTop;
  if (Math.abs(current - position.offset) >= 1) viewport.scrollTop += current - position.offset;
  return true;
}
