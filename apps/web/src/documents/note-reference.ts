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
// "pinned" is the existing local name for AI-reference (is_pinned_context).
// Keep it for existing callers; favorite is a separate user-list flag, optional for old metadata.
export type NoteMeta = {id: string; title: string; pinned: boolean; favorite?: boolean};
type ListRow = {id: string; title: string; project_id: string | null; doc_status: string; is_pinned_context: 0 | 1; is_favorite?: 0 | 1};
export function safeMeta(rows: readonly ListRow[], project: string): NoteMeta[] {
  if (!project || rows.some(r => r.project_id !== project) || new Set(rows.map(r => r.id)).size !== rows.length) return [];
  return rows.filter(r => validNoteId(r.id) && r.doc_status !== "archived")
    .map(r => ({id:r.id, title:r.title.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu," ").trim(), pinned:r.is_pinned_context === 1, favorite:r.is_favorite === 1}))
    .filter(r => !!r.title);
}
// Either flag gives one priority class; no extra rank when both are set.
const priority = (row: NoteMeta) => Number(row.pinned === true || row.favorite === true);
export function hits(rows: readonly NoteMeta[], query: string) {
  const key = query.normalize("NFKC").toLowerCase();
  return rows.filter(r => r.title.normalize("NFKC").toLowerCase().includes(key))
    .sort((a,b) => priority(b)-priority(a) || a.title.localeCompare(b.title,"ja") || a.id.localeCompare(b.id));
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

// Offsets match the native textarea (UTF-16), not bytes or code points. Only the
// canonical escape form produced by insert() is interpreted as an editable chip.
export type NoteRun = { rawStart:number; rawEnd:number; start:number; end:number; label:string };
export function noteProjection(raw:string) {
  const runs:NoteRun[]=[]; let text="", pos=0;
  for (const m of raw.matchAll(/\[📄 ((?:\\[!-/:-@\[-\x60{-~]|[^!-/:-@\[-\x60{-~\r\n])+)\]\(note:([0-9a-f-]{36})\)/gi)) {
    const startRaw=m.index!, label=m[1]!.replace(/\\([!-/:-@\[-\x60{-~])/g,"$1");
    if (!validNoteId(m[2]!) || label.replace(/[!-/:-@[-\x60{-~]/g,c=>"\\"+c)!==m[1]) continue;
    text+=raw.slice(pos,startRaw); const start=text.length;
    text+="📄 "+label; pos=startRaw+m[0].length;
    runs.push({rawStart:startRaw,rawEnd:pos,start,end:text.length,label});
  }
  return {raw,text:text+raw.slice(pos),runs};
}
export type NoteProjection = ReturnType<typeof noteProjection>;
export function rawOffset(p:NoteProjection,i:number,edge:"left"|"right") {
  let delta=0;
  for(const t of p.runs) {
    if(i<=t.start)break;
    if(i<t.end)return edge==="left"?t.rawStart:t.rawEnd;
    delta=t.rawEnd-t.end;
  }
  return i+delta;
}
export function editorOffset(p:NoteProjection,i:number) {
  let delta=0;
  for(const t of p.runs) {
    if(i<=t.rawStart)break;
    if(i<t.rawEnd)return t.end;
    delta=t.rawEnd-t.end;
  }
  return i-delta;
}
export function editNotes(p:NoteProjection,a:number,b:number,add:string) {
  // Typing at an interior caret inserts after the chip. Any nonempty
  // range touching it expands outward, including cut and native deletion.
  const start=rawOffset(p,a,a===b?"right":"left"),end=rawOffset(p,b,"right");
  return {text:p.raw.slice(0,start)+add+p.raw.slice(end),caret:start+add.length};
}
// Anchor native edits on the pre-input selection where possible (identical
// labels can refer to different IDs). The diff fallback handles paste,
// autocorrect and engines without a usable beforeinput event.
export function changedRange(old:string,next:string,a?:number,b?:number) {
  if(a!==undefined && b!==undefined){
    const add=next.length-old.length+b-a;
    if(add>=0 && next.startsWith(old.slice(0,a)) && next.endsWith(old.slice(b)))
      return {a,b,add:next.slice(a,a+add)};
  }
  let l=0,r=0;
  while(l<Math.min(old.length,next.length)&&old[l]===next[l])l++;
  while(r<Math.min(old.length,next.length)-l&&old[old.length-r-1]===next[next.length-r-1])r++;
  return {a:l,b:old.length-r,add:next.slice(l,next.length-r)};
}
