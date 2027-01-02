import { listing } from "./documents-api";
import { current, type NoteMeta, type NoteScope, safeMeta } from "./note-reference";

const checked: unique symbol = Symbol("scoped listing");
export interface NoteIndex {
  readonly [checked]: true;
  readonly scope: NoteScope;
  readonly notes: readonly NoteMeta[];
}
/** Only this module constructs an index: one existing project listing, no global fallback.
 * It retains title-only rows and a revocable grant, never the document bodies. */
export async function readNoteIndex(
  scope: NoteScope,
  conversation: string,
  signal: AbortSignal,
): Promise<NoteIndex | null> {
  if (signal.aborted || !current(scope, conversation)) return null;
  const rows = await listing(scope.projectId, false, signal, { includeBody: false });
  if (signal.aborted || !current(scope, conversation)) return null;
  return { [checked]: true, scope, notes: safeMeta(rows, scope.projectId) };
}
