import { parser } from "./documents-api";
export type Block = { start: number; end: number; text: string; blank: boolean };
export function blocks(value: string): Block[] {
  const out: Block[] = [];
  let prev = 0;
  const add = (a: number, b: number, blank: boolean) => {
    if (b > a) out.push({ start: a, end: b, text: value.slice(a, b), blank });
  };
  for (const n of parser.parse(value).children) {
    const a = n.position?.start.offset,
      b = n.position?.end.offset;
    if (a == null || b == null) continue;
    add(prev, a, true);
    add(a, b, false);
    prev = b;
  }
  add(prev, value.length, true);
  return out;
}
export function selected(b: Block, a: number, z: number) {
  return a === z ? a >= b.start && a <= b.end : a < b.end && z > b.start;
}
export const marks = [
  ["太字", "**", "**"],
  ["見出し1", "# ", ""],
  ["見出し2", "## ", ""],
  ["見出し3", "### ", ""],
  ["箇条書き", "- ", ""],
  ["番号付きリスト", "1. ", ""],
  ["チェックリスト", "- [ ] ", ""],
  ["引用", "> ", ""],
  ["インラインコード", "\x60", "\x60"],
  ["コードブロック", "\x60\x60\x60\n", "\n\x60\x60\x60"],
  ["リンク", "[", "](https://)"],
  ["区切り線", "\n---\n", ""],
] as const;
export function insertMark(el: HTMLTextAreaElement, left: string, right: string) {
  const a = el.selectionStart,
    z = el.selectionEnd;
  const v = el.value.slice(a, z);
  el.focus();
  el.setRangeText(left + v + right, a, z, "end");
  el.setSelectionRange(a + left.length, a + left.length + v.length);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}
