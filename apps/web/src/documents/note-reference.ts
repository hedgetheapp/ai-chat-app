/** This is a UI binding to CURRENT authorized conversation state, never an authorization source.
 * The caller must revoke/replace it on logout, project switch or access invalidation.
 * Never derive it from a URL, the draft, a note link, or a guessed project ID. */
export interface NoteScope {
  readonly conversationId: string;
  readonly projectId: string;
  readonly revision: string;
  readonly subscribe: (onChange: () => void) => () => void;
  readonly isCurrent: () => boolean;
}
export function current(scope: NoteScope | undefined, conversation: string): scope is NoteScope {
  return !!scope && !!conversation && scope.conversationId === conversation &&
    !!scope.projectId.trim() && !!scope.revision && scope.isCurrent();
}
// The supplied code creates UUIDv7s; other historical doc IDs are intentionally inactive.
export const validNoteId = (v: string) =>
  v.length === 36 && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
export type NoteMeta = {id: string; title: string; pinned: boolean};
type ListRow = {id: string; title: string; project_id: string | null; doc_status: string; is_pinned_context: 0 | 1};
export function safeMeta(rows: readonly ListRow[], project: string): NoteMeta[] {
  if (!project || rows.some(r => r.project_id !== project) || new Set(rows.map(r => r.id)).size !== rows.length) return [];
  return rows.filter(r => validNoteId(r.id) && r.doc_status !== "archived")
    .map(r => ({id:r.id, title:r.title.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu," ").trim(), pinned:r.is_pinned_context === 1}))
    .filter(r => !!r.title);
}
export function hits(rows: readonly NoteMeta[], query: string) {
  const key = query.normalize("NFKC").toLowerCase();
  return rows.filter(r => r.title.normalize("NFKC").toLowerCase().includes(key))
    .sort((a,b) => Number(b.pinned)-Number(a.pinned) || a.title.localeCompare(b.title,"ja") || a.id.localeCompare(b.id));
}
export function trigger(text: string, start: number, end: number) {
  if (!Number.isSafeInteger(start) || start !== end || start < 1 || start > text.length) return null;
  const m = /(?:^|\s)\/([^\s/]*)(?![\s\S])/u.exec(text.slice(0,start));
  const query=m?.[1];
  return query===undefined ? null : {start:start-query.length-1,end:start,query};
}
export function insert(text: string, start: number, end: number, row: NoteMeta) {
  const t = trigger(text,start,end);
  if (!t || !validNoteId(row.id)) return null;
  // Escape ASCII Markdown punctuation including entities, angle brackets and closing brackets.
  const label = row.title.replace(/[!-/:-@[-\x60{-~]/g, c => "\\"+c);
  const token = "[📄 "+label+"](note:"+row.id+")";
  return {text:text.slice(0,t.start)+token+text.slice(t.end), caret:t.start+token.length};
}
