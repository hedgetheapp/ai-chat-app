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
  return (
    !!scope &&
    !!conversation &&
    scope.conversationId === conversation &&
    !!scope.projectId.trim() &&
    !!scope.revision &&
    scope.isCurrent()
  );
}
// The supplied code creates UUIDv7s; other historical doc IDs are intentionally inactive.
export const validNoteId = (v: string) =>
  v.length === 36 &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
// "pinned" is the existing local name for AI-reference (is_pinned_context).
// Keep it for existing callers; favorite is a separate user-list flag, optional for old metadata.
export type NoteMeta = { id: string; title: string; pinned: boolean; favorite?: boolean };
type ListRow = {
  id: string;
  title: string;
  project_id: string | null;
  doc_status: string;
  is_pinned_context: 0 | 1;
  is_favorite?: 0 | 1;
};
export function safeMeta(rows: readonly ListRow[], project: string): NoteMeta[] {
  if (
    !project ||
    rows.some((r) => r.project_id !== project) ||
    new Set(rows.map((r) => r.id)).size !== rows.length
  )
    return [];
  return rows
    .filter((r) => validNoteId(r.id) && r.doc_status !== "archived")
    .map((r) => ({
      id: r.id,
      title: r.title.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ").trim(),
      pinned: r.is_pinned_context === 1,
      favorite: r.is_favorite === 1,
    }))
    .filter((r) => !!r.title);
}
// Either flag gives one priority class; no extra rank when both are set.
const priority = (row: NoteMeta) => Number(row.pinned === true || row.favorite === true);
export function hits(rows: readonly NoteMeta[], query: string) {
  const key = query.normalize("NFKC").toLowerCase();
  return rows
    .filter((r) => r.title.normalize("NFKC").toLowerCase().includes(key))
    .sort(
      (a, b) =>
        priority(b) - priority(a) ||
        a.title.localeCompare(b.title, "ja") ||
        a.id.localeCompare(b.id),
    );
}
export function trigger(text: string, start: number, end: number) {
  if (!Number.isSafeInteger(start) || start !== end || start < 1 || start > text.length)
    return null;
  const m = /(?:^|\s)\/([^\s/]*)(?![\s\S])/u.exec(text.slice(0, start));
  const query = m?.[1];
  return query === undefined ? null : { start: start - query.length - 1, end: start, query };
}
export function insert(text: string, start: number, end: number, row: NoteMeta) {
  const t = trigger(text, start, end);
  if (!t || !validNoteId(row.id)) return null;
  // Escape ASCII Markdown punctuation including entities, angle brackets and closing brackets.
  const label = row.title.replace(/[!-/:-@[-\x60{-~]/g, (c) => "\\" + c);
  const token = "[📄 " + label + "](note:" + row.id + ")";
  return {
    text: text.slice(0, t.start) + token + text.slice(t.end),
    caret: t.start + token.length,
  };
}

// Offsets match the native textarea (UTF-16), not bytes or code points. Only the
// canonical escape form produced by insert() is interpreted as an editable chip.
export type NoteRun = {
  rawStart: number;
  rawEnd: number;
  start: number;
  end: number;
  label: string;
};
// Find literal code spans in UTF-16 source coordinates. Fence recognition is
// performed before inline backtick matching, so an unmatched inline run cannot
// swallow a subsequent fenced block. Ordinary unmatched backticks stay literal.
type LiteralRange = { start: number; end: number };
type Fence = { start: number; mark: string; count: number; quotes: number; indent: number };

// Only the structural working copy uses visual columns. All published offsets
// still index the untouched UTF-16 source (including tabs and CRLF).
function expandBlockTabs(text: string, column = 0) {
  let extra = 0;
  return text.replace(/\t/g, (_tab, at: number) => {
    const width = 4 - ((column + at + extra) % 4);
    extra += width - 1;
    return " ".repeat(width);
  });
}
function quotePrefix(line: string, limit = Number.MAX_SAFE_INTEGER) {
  let text = line,
    depth = 0;
  while (depth < limit) {
    const m = /^ {0,3}>[ \t]?/.exec(text);
    if (!m) break;
    text = text.slice(m[0].length);
    depth++;
  }
  if (text.includes("\t")) {
    const prefix = line.slice(0, line.length - text.length);
    text = expandBlockTabs(text, expandBlockTabs(prefix).length);
  }
  return { text, depth };
}
function fenceOpen(text: string, start: number, quotes: number, indent: number): Fence | null {
  const m = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(text.slice(indent));
  const fenceMark = m?.[1],
    fenceRest = m?.[2];
  if (
    !m ||
    fenceMark === undefined ||
    fenceRest === undefined ||
    (fenceMark.startsWith("\x60") && fenceRest.includes("\x60"))
  )
    return null;
  return { start, mark: fenceMark.charAt(0), count: fenceMark.length, quotes, indent };
}
function thematicBreak(text: string) {
  return /^ {0,3}(?:(?:- *){3,}|(?:\* *){3,}|(?:_ *){3,})$/.test(text);
}
function blockCodeRanges(raw: string): LiteralRange[] {
  const spans: LiteralRange[] = [];
  let active: Fence | null = null,
    start = 0;
  type ListContext = { quotes: number; indent: number; base: number; delimiter: string };
  const lists: ListContext[] = [];
  let indented: { start: number; quotes: number; indent: number } | null = null;
  // Only an ordinary paragraph can prevent the next line from starting a block.
  let paragraphQuotes: number | null = null;
  while (start < raw.length) {
    let end = start;
    while (end < raw.length && raw[end] !== "\n" && raw[end] !== "\r") end++;
    const line = raw.slice(start, end);
    let next = end;
    if (raw[next] === "\r") next++;
    if (raw[next] === "\n") next++;
    if (active) {
      const q = quotePrefix(line, active.quotes);
      const indentation = q.text.match(/^ */)?.[0].length ?? 0;
      // A fence inside a quote/list cannot claim the following outside paragraph.
      if (q.depth !== active.quotes || (q.text.trim() && indentation < active.indent)) {
        spans.push({ start: active.start, end: start });
        active = null;
      } else {
        const close = /^ {0,3}(\x60{3,}|~{3,})[ \t]*$/.exec(q.text.slice(active.indent));
        const closeMark = close?.[1];
        if (
          close &&
          closeMark !== undefined &&
          closeMark.charAt(0) === active.mark &&
          closeMark.length >= active.count
        ) {
          spans.push({ start: active.start, end: next });
          active = null;
        }
        start = next;
        continue;
      }
    }
    const q = quotePrefix(line);
    const leading = q.text.match(/^ */)?.[0].length ?? 0;
    const blank = leading === q.text.length;
    const inParagraph: boolean = paragraphQuotes !== null && q.depth <= paragraphQuotes;
    paragraphQuotes = null; // code, blank lines and headings never carry a paragraph forward
    if (indented) {
      if (q.depth === indented.quotes && (blank || leading >= indented.indent)) {
        start = next;
        continue;
      }
      spans.push({ start: indented.start, end: start });
      indented = null; // reconsider this same line outside the block
    }
    // Keep the containing items on descent. On dedent, the last item removed
    // is at the reopened level; deeper descendants cannot authorize a sibling.
    let previousAtLevel: ListContext | undefined;
    if (lists.length && lists[lists.length - 1]!.quotes !== q.depth) lists.length = 0;
    while (!blank && lists.length && leading < lists[lists.length - 1]!.indent) {
      previousAtLevel = lists.pop();
    }
    const inherited: number = lists.length ? lists[lists.length - 1]!.indent : 0;
    if (!inParagraph && !blank && leading >= inherited + 4) {
      indented = { start, quotes: q.depth, indent: inherited + 4 };
      start = next;
      continue; // marker-like text here is code, not a new list or fence
    }
    const content = q.text.slice(inherited);
    // A thematic break has precedence over a same-looking list marker (e.g. "- - -").
    if (blank || thematicBreak(content)) {
      start = next;
      continue;
    }
    // List padding uses visual columns, but a marker alone cannot manufacture a
    // container inside a paragraph. A sibling of an existing ordered list is
    // continuing that list, not interrupting the item to start a new list.
    const marker = /^ {0,3}([-+*]|\d{1,9}[.)]) +/.exec(content);
    const tag = marker?.[1] ?? "",
      delimiter = tag.slice(-1);
    const sibling =
      previousAtLevel !== undefined &&
      previousAtLevel.base === inherited &&
      previousAtLevel.delimiter === delimiter;
    const mayInterrupt = tag.length === 1 || tag === "1." || tag === "1)";
    const list =
      marker && (!inParagraph || sibling || (mayInterrupt && content.length > marker[0].length))
        ? marker
        : null;
    const indent: number = inherited + (list?.[0].length ?? 0);
    if (list) lists.push({ quotes: q.depth, indent, base: inherited, delimiter });
    active = fenceOpen(q.text, start, q.depth, indent);
    const body = q.text.slice(indent);
    const atx = /^ {0,3}#{1,6}(?: |$)/.test(body);
    const setext = inParagraph && !list && /^ {0,3}(?:=+|-+) *$/.test(body);
    if (!active && !atx && !setext && !(list && thematicBreak(body)) && /[^ ]/.test(body))
      paragraphQuotes = q.depth;
    start = next;
  }
  if (active) spans.push({ start: active.start, end: raw.length });
  if (indented) spans.push({ start: indented.start, end: raw.length });
  return spans;
}
function escapedAt(raw: string, at: number) {
  let n = 0;
  while (at > 0 && raw[--at] === "\\") n++;
  return n % 2 === 1;
}
function inlineRanges(raw: string, start: number, end: number): LiteralRange[] {
  const ranges: LiteralRange[] = [];
  // Code spans may cross ordinary line endings, but not a blank paragraph.
  const body = raw.slice(start, end);
  const blank = /\r?\n[ \t>]*\r?\n|\r[ \t>]*\r/g;
  let paragraphStart = 0;
  const scan = (a: number, b: number) => {
    const runs = Array.from(body.slice(a, b).matchAll(/\x60+/g), (m) => ({
      at: start + a + m.index!,
      count: m[0].length,
    }));
    const nearest = new Map<number, number>(),
      closes: number[] = [];
    for (let i = runs.length - 1; i >= 0; i--) {
      const r = runs[i]!,
        length = r.count - (escapedAt(raw, r.at) ? 1 : 0);
      closes[i] = nearest.get(length) ?? -1;
      nearest.set(r.count, i); // backslashes inside a code span do not escape its closer
    }
    for (let i = 0; i < runs.length; i++) {
      const first = runs[i]!,
        escaped = escapedAt(raw, first.at) ? 1 : 0;
      const close = closes[i]!;
      if (close === -1) continue;
      const last = runs[close]!;
      ranges.push({ start: first.at + escaped, end: last.at + last.count });
      i = close;
    }
  };
  for (const m of body.matchAll(blank)) {
    scan(paragraphStart, m.index!);
    paragraphStart = m.index! + m[0].length;
  }
  scan(paragraphStart, body.length);
  return ranges;
}
function literalCodeRanges(raw: string) {
  const blocks = blockCodeRanges(raw);
  const spans: LiteralRange[] = [];
  let pos = 0;
  for (const block of blocks) {
    spans.push(...inlineRanges(raw, pos, block.start), block);
    pos = block.end;
  }
  spans.push(...inlineRanges(raw, pos, raw.length));
  return spans;
}
export function noteProjection(raw: string) {
  const runs: NoteRun[] = [];
  let text = "",
    pos = 0;
  const literals = literalCodeRanges(raw);
  let literal = 0;
  for (const m of raw.matchAll(
    /\[📄 ((?:\\[!-/:-@[-\x60{-~]|[^!-/:-@[-\x60{-~\r\n])+)\]\(note:([0-9a-f-]{36})\)/gi,
  )) {
    const startRaw = m.index!,
      label = m[1]!.replace(/\\([!-/:-@[-\x60{-~])/g, "$1");
    while (literal < literals.length && literals[literal]!.end <= startRaw) literal++;
    if (literal < literals.length && literals[literal]!.start < startRaw + m[0].length) continue;
    if (!validNoteId(m[2]!) || label.replace(/[!-/:-@[-\x60{-~]/g, (c) => "\\" + c) !== m[1])
      continue;
    text += raw.slice(pos, startRaw);
    const start = text.length;
    text += "📄 " + label;
    pos = startRaw + m[0].length;
    runs.push({ rawStart: startRaw, rawEnd: pos, start, end: text.length, label });
  }
  return { raw, text: text + raw.slice(pos), runs };
}
export type NoteProjection = ReturnType<typeof noteProjection>;
/** A nonempty displayed selection that touches a chip visibly selects all of it. */
export function wholeNoteSelection(p: NoteProjection, a: number, b: number) {
  if (a === b) return { a, b };
  let start = a,
    end = b;
  for (const t of p.runs)
    if (a < t.end && b > t.start) {
      start = Math.min(start, t.start);
      end = Math.max(end, t.end);
    }
  return { a: start, b: end };
}
export function rawOffset(p: NoteProjection, i: number, edge: "left" | "right") {
  let delta = 0;
  for (const t of p.runs) {
    if (i <= t.start) break;
    if (i < t.end) return edge === "left" ? t.rawStart : t.rawEnd;
    delta = t.rawEnd - t.end;
  }
  return i + delta;
}
export function editorOffset(p: NoteProjection, i: number) {
  let delta = 0;
  for (const t of p.runs) {
    if (i <= t.rawStart) break;
    if (i < t.rawEnd) return t.end;
    delta = t.rawEnd - t.end;
  }
  return i - delta;
}
export function editNotes(p: NoteProjection, a: number, b: number, add: string) {
  // Typing at an interior caret inserts after the chip. Any nonempty
  // range touching it expands outward, including cut and native deletion.
  const start = rawOffset(p, a, a === b ? "right" : "left"),
    end = rawOffset(p, b, "right");
  return { text: p.raw.slice(0, start) + add + p.raw.slice(end), caret: start + add.length };
}
// Anchor native edits on the pre-input selection where possible (identical
// labels can refer to different IDs). The diff fallback handles paste,
// autocorrect and engines without a usable beforeinput event.
export function changedRange(old: string, next: string, a?: number, b?: number) {
  if (a !== undefined && b !== undefined) {
    const add = next.length - old.length + b - a;
    if (add >= 0 && next.startsWith(old.slice(0, a)) && next.endsWith(old.slice(b)))
      return { a, b, add: next.slice(a, a + add) };
  }
  let l = 0,
    r = 0;
  while (l < Math.min(old.length, next.length) && old[l] === next[l]) l++;
  while (
    r < Math.min(old.length, next.length) - l &&
    old[old.length - r - 1] === next[next.length - r - 1]
  )
    r++;
  return { a: l, b: old.length - r, add: next.slice(l, next.length - r) };
}
