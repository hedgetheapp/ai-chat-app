/** Canonical top-four visibility. Exact known top-level routes only.
 * S11, S19, settings, outbox and unknown descendants never inherit a parent top tab.
 * G3/G5 must set data-frame-child on dedicated S10/S11/S13 shells until their routes are final.
 */
export type TopTab = "chat" | "tasks" | "board" | "notes";
export function topTabFor(path: string, tab: unknown): TopTab | null {
  if (path === "/") return "chat";
  if (path === "/tasks") return "tasks";
  if (/^\/projects\/[^/]+$/.test(path))
    return tab === "board" ? "board" : tab === "documents" ? "notes" : "chat";
  if (/^\/documents\/[^/]+$/.test(path)) return "notes"; // S17/S18; E-25
  return null;
}
export function showBottomNav(
  tab: TopTab | null,
  mobile: boolean,
  overlay: boolean,
  detail: boolean,
) {
  return mobile && tab !== null && !overlay && !detail;
}
