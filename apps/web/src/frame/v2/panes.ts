export const PANE_KEY = "ai-chat-app:ui-v2-panes:v1";
export const LEFT_RAIL_WIDTH = 56;
export const bounds = { left: [180, 232, 360], right: [300, 392, 560] } as const;
export type Side = keyof typeof bounds;
export interface Pref {
  width: number;
  open: boolean | null;
}
export type Prefs = Record<Side, Pref>;
export const defaults = (): Prefs => ({
  left: { width: 232, open: null },
  right: { width: 392, open: null },
});
export const clamp = (n: number, side: Side) =>
  Number.isFinite(n)
    ? Math.max(bounds[side][0], Math.min(bounds[side][2], Math.round(n)))
    : bounds[side][1];
type Store = Pick<Storage, "getItem" | "setItem">;
export function loadPanes(storage?: Store): Prefs {
  try {
    const raw = (storage ?? window.localStorage).getItem(PANE_KEY);
    if (raw === null) return defaults();
    const x = JSON.parse(raw);
    const result = defaults();
    if (x?.v !== 1) return result;
    for (const side of ["left", "right"] as const) {
      const p = x[side];
      if (
        !p ||
        typeof p !== "object" ||
        !Number.isFinite(p.width) ||
        (p.open !== null && typeof p.open !== "boolean")
      )
        return defaults();
      result[side] = { width: clamp(p.width, side), open: p.open };
    }
    return result;
  } catch {
    return defaults();
  }
}
export function savePanes(prefs: Prefs, storage?: Store) {
  try {
    (storage ?? window.localStorage).setItem(PANE_KEY, JSON.stringify({ v: 1, ...prefs }));
  } catch {
    /* The current session keeps its in-memory choice. */
  }
}
export function layout(viewport: number, p: Prefs, available = viewport) {
  const desktop = viewport >= 960;
  const leftExpanded = desktop && (p.left.open ?? true);
  let left = desktop ? (leftExpanded ? clamp(p.left.width, "left") : LEFT_RAIL_WIDTH) : 0;
  let right = desktop && (p.right.open ?? viewport >= 1200) ? clamp(p.right.width, "right") : 0;
  const leftRail = () => desktop && left === LEFT_RAIL_WIDTH;
  const handles = () => (left && !leftRail() ? 10 : 0) + (right ? 10 : 0);
  const short = () => Math.max(0, left + right + handles() + 360 - available);
  if (right) right -= Math.min(short(), right - bounds.right[0]);
  if (left && !leftRail()) left -= Math.min(short(), left - bounds.left[0]);
  if (right && short()) right = 0;
  if (left && short()) left = LEFT_RAIL_WIDTH; // compressed host; keep the rail, not a new preference
  return {
    desktop,
    left,
    leftRail: leftRail(),
    right,
    center: Math.max(0, available - left - right - handles()),
  };
}
