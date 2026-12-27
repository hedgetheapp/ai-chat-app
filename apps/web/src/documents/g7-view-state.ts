import { DEFAULT_EDITOR_ROW } from "./g7-layout";

/** Local view decisions only. No write, server query or identifier synthesis. */
export type ViewRect = { top: number; bottom: number; height: number; width: number };
export type Slot = { top: number; height: number; width: number };
export type NaturalSize = { height: number; width: number };

// A collapsed marker may have zero width but a real physical line box.
export function cursorBand(
  baseTop: number,
  rects: readonly ViewRect[],
  lineHeight = DEFAULT_EDITOR_ROW,
) {
  const rows = rects.filter(
    (r) =>
      Number.isFinite(r.top) &&
      Number.isFinite(r.bottom) &&
      Number.isFinite(r.height) &&
      r.height > 0 &&
      r.bottom > r.top,
  );
  if (!rows.length || !Number.isFinite(baseTop)) return null;
  const top = Math.min(...rows.map((r) => r.top));
  const bottom = Math.max(...rows.map((r) => r.bottom));
  return { top: top - baseTop, height: Math.max(lineHeight, bottom - top) };
}

// The native textarea geometry is not variable-height. Only substitute a
// measured preview if all pixels fit; otherwise keep original text in the
// textarea's coordinate system and put the full preview in normal flow.
export function fitsSlot(slot: Slot | undefined, size: NaturalSize | undefined): boolean {
  return (
    !!slot &&
    !!size &&
    Number.isFinite(slot.height) &&
    Number.isFinite(slot.width) &&
    Number.isFinite(size.height) &&
    Number.isFinite(size.width) &&
    slot.height > 0 &&
    slot.width > 0 &&
    size.height > 0 &&
    size.width >= 0 &&
    size.height <= slot.height &&
    size.width <= slot.width
  );
}

type Identity = { id: string; project_id: string | null; revision: number; doc_status: string };
type Pair = { base: Identity; proposal: Identity & { base_document_id: string | null } };
export type PeekExpectation = {
  baseId: string;
  baseRevision: number;
  projectId: string | null;
  proposalId: string;
};
export function matchingPeek(expected: PeekExpectation, pair: Pair): boolean {
  return (
    pair.base.id === expected.baseId &&
    pair.base.revision === expected.baseRevision &&
    pair.base.project_id === expected.projectId &&
    pair.base.doc_status === "canonical" &&
    pair.proposal.id === expected.proposalId &&
    pair.proposal.base_document_id === expected.baseId &&
    pair.proposal.project_id === expected.projectId &&
    pair.proposal.doc_status === "proposal"
  );
}

export function countView(
  value: readonly unknown[] | null | undefined,
  state: { stale: boolean; loading: boolean; error: boolean; busy: boolean; online: boolean },
) {
  const current =
    value != null && !state.stale && !state.loading && !state.error && !state.busy && state.online;
  return {
    current,
    count: current && value != null ? value.length : null,
    retained: !current && value != null,
  };
}
