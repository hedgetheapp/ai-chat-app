import { useLayoutEffect, useRef } from "react";
import { Markdown } from "../components/markdown";

// Decorate existing safe text only. A label is not a document ID and is never a URL.
// Keep the application Markdown renderer (its sanitizer, URL policy, and event handlers)
// intact. Do not wrap, move, or replace React-owned DOM.
type Marks = { add: (range: Range) => unknown; delete: (range: Range) => boolean; size: number };
type MarkWindow = { CSS?: { highlights?: Map<string, Marks> }; Highlight?: new () => Marks };
const markName = "g7-document-wiki";

export function wikiRanges(container: HTMLElement): Range[] {
  const found: Range[] = [];
  const walk = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let n = walk.nextNode();
  while (n) {
    if (!n.parentElement?.closest("a, code, pre, textarea, script, style, input, button")) {
      const value = n.textContent ?? "";
      for (const match of value.matchAll(/\[\[([^[\]\r\n]{1,256})\]\]/g)) {
        if (!match[1]?.trim() || match.index === undefined) continue;
        const r = document.createRange();
        r.setStart(n, match.index);
        r.setEnd(n, match.index + match[0].length);
        found.push(r);
      }
    }
    n = walk.nextNode();
  }
  return found;
}

export function DocumentMarkdown({ content }: { content: string }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!box.current || !content.includes("[[")) return;
    const w = window as unknown as MarkWindow,
      registry = w.CSS?.highlights;
    if (!registry || !w.Highlight) return;
    const ranges = wikiRanges(box.current);
    if (!ranges.length) return;
    const marks = registry.get(markName) ?? new w.Highlight();
    for (const r of ranges) marks.add(r);
    registry.set(markName, marks);
    return () => {
      for (const r of ranges) marks.delete(r);
      if (!marks.size && registry.get(markName) === marks) registry.delete(markName);
    };
  }, [content]);
  return (
    <div className="doc-md" ref={box}>
      <Markdown content={content} />
    </div>
  );
}
