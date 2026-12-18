import { parser } from "./documents-api";
export type Block = { start: number; end: number; text: string; preview?: string; blank: boolean };
export function blocks(value: string): Block[] {
  const out: Block[] = [];
  let prev = 0;
  const add = (a: number, b: number, blank: boolean) => {
    if (b > a) out.push({ start: a, end: b, text: value.slice(a, b), blank });
  };
  const tree = parser.parse(value);
  // Resolve links with the same first definition as the whole document, including
  // definitions inside lists or quotations. Do not treat examples in code as definitions.
  type Node = {
    type: string;
    children?: Node[];
    identifier?: string;
    url?: string;
    title?: string | null;
  };
  const definitions: string[] = [];
  function collect(n: Node) {
    if (n.type === "definition" && n.identifier && typeof n.url === "string") {
      const escaped = (s: string) => s.replace(/[&\\<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
      const title = n.title ? ` "${escaped(n.title)}"` : "";
      definitions.push(`[${n.identifier}]: <${escaped(n.url)}>${title}`);
    } else n.children?.forEach(collect);
  }
  collect(tree);
  const usesReference = (node: Node): boolean =>
    node.type === "linkReference" ||
    node.type === "imageReference" ||
    !!node.children?.some(usesReference);
  const prefix = definitions.length ? `${definitions.join("\n")}\n\n` : "";
  for (const n of tree.children) {
    const a = n.position?.start.offset,
      b = n.position?.end.offset;
    if (a == null || b == null) continue;
    add(prev, a, true);
    add(a, b, false);
    const part = out.at(-1);
    if (part && prefix && usesReference(n)) part.preview = prefix + part.text;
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
