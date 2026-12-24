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
  ["見出し2", "## ", ""],
  ["太字", "**", "**"],
  ["チェックリスト", "- [ ] ", ""],
  ["内部リンク", "[[", "]]"],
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
export function sourceLine(text: string, offset: number) {
  const pos = Math.max(0, Math.min(text.length, offset));
  const after = text.indexOf("\n", pos);
  return {
    start: pos === 0 ? 0 : text.lastIndexOf("\n", pos - 1) + 1,
    end: after < 0 ? text.length : after,
  };
}
// Keep document-level reference definitions and the syntax context of tables,
// code fences, and inline markup spanning lines. Never rewrite the editor value.
export function editUnits(value: string): Block[] {
  const source = blocks(value);
  const out: Block[] = [];
  for (const b of source) {
    if (b.blank || !b.text.includes("\n")) {
      out.push(b);
      continue;
    }
    const node = parser.parse(b.text).children[0];
    if (
      node?.type !== "paragraph" ||
      b.preview ||
      node.children.some(
        (x) => x.type !== "text" && x.position?.start.line !== x.position?.end.line,
      )
    ) {
      out.push(b);
      continue;
    }
    const rows = b.text.split("\n");
    if (rows.some((row) => row && parser.parse(row).children[0]?.type !== "paragraph")) {
      out.push(b);
      continue;
    }
    let at = b.start;
    for (const row of rows) {
      if (at !== b.start) {
        out.push({ start: at, end: at + 1, text: "\n", blank: true });
        at++;
      }
      if (row.length) out.push({ start: at, end: at + row.length, text: row, blank: false });
      at += row.length;
    }
  }
  return out;
}
