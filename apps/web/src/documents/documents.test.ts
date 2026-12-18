import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderMarkdownToReact } from "../lib/markdown/pipeline";
import {
  authorText,
  changes,
  type Doc,
  detail,
  docPath,
  excerpt,
  listing,
  visible,
} from "./documents-api";
import { blocks, insertMark, marks, selected } from "./live-preview";

const doc: Doc = {
  id: "a",
  project_id: "p",
  doc_kind: "project_note",
  title: "題名",
  content_md: "文",
  doc_status: "draft",
  is_pinned_context: 0,
  revision: 2,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  base_document_id: null,
  base_document_revision: null,
  author: {
    type: "user",
    member_id: null,
    display_name: null,
    model_snapshot: null,
    effort_snapshot: null,
  },
};
const all = { archived: false, status: "", kind: "", pinned: false };
afterEach(() => vi.unstubAllGlobals());
describe("B6 §6 / N-01", () => {
  it.each([
    ["# 見出し\n\n段落\n\n> 引用", "段落 引用"],
    ["段落 `非表示`\n\n```\nコード\n```\n\n次", "段落 次"],
    ["前 <i>内側</i> 後", "前 後"],
    ["左 | 右\n--- | ---\n1 | 2", "左 右 1 2"],
    ["[ラベル](https://example.invalid) ![代替](pic)", "ラベル 代替"],
    ["# 見出し\n\n<div>無し</div>", ""],
  ])("%s", (a, b) => expect(excerpt(a)).toBe(b));
  it.each([239, 240, 241])("コードポイント %i", (n) =>
    expect(excerpt("🍇".repeat(n))).toBe(n > 240 ? `${"🍇".repeat(239)}…` : "🍇".repeat(n)),
  );
});
describe("一覧・契約", () => {
  const pinned: Doc = { ...doc, id: "b", doc_status: "canonical", is_pinned_context: 1 };
  const recent: Doc = {
    ...doc,
    id: "c",
    updated_at: "2026-01-02T00:00:00Z",
    doc_kind: "ai_artifact",
  };
  const ar: Doc = { ...doc, id: "d", doc_status: "archived" };
  it("server pin順を更新日時・id順に直す", () =>
    expect(visible([pinned, doc, recent, ar], all).map((d) => d.id)).toEqual(["c", "a", "b"]));
  it.each([
    [{ ...all, pinned: true }, ["b"]],
    [{ ...all, status: "draft", kind: "ai_artifact" }, ["c"]],
    [{ ...all, archived: true, pinned: true, status: "canonical" }, ["d"]],
  ] as const)("filter %#", (f, ids) =>
    expect(visible([pinned, doc, recent, ar], f).map((d) => d.id)).toEqual(ids),
  );
  it("表示名とモデル・推論不明・退会した作成者を区別", () => {
    expect(authorText(doc.author)).toBe("清志");
    expect(
      authorText({
        ...doc.author,
        type: "ai_member",
        member_id: "m",
        display_name: "担当",
        model_snapshot: "A",
      }),
    ).toContain("担当（モデル：A／推論レベル：記録なし）");
    expect(authorText({ ...doc.author, type: "ai_member", member_id: "m" })).toContain("ID：m");
  });
  it("一覧の範囲を検証し archived は再取得", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ documents: [doc] })));
    vi.stubGlobal("fetch", fetch);
    await listing("p", true, new AbortController().signal);
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/v1/projects/p/documents?include_archived=true");
  });
  it("foreign scope 拒否", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ documents: [doc] })));
    await expect(listing(null, false, new AbortController().signal)).rejects.toThrow();
  });
  it("不完全な詳細応答を拒否", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ document: doc })));
    await expect(detail("a")).rejects.toThrow();
  });
  it("PATCH は変更分のみ", () => {
    expect(changes(doc, doc.title, "新")).toEqual({ content_md: "新" });
    expect(changes(doc, "変", doc.content_md)).toEqual({ title: "変" });
    expect(changes(doc, doc.title, doc.content_md)).toEqual({});
    expect(docPath("x/y")).toBe("documents/x%2Fy");
  });
});
describe("編集ソース", () => {
  const s =
    "# h\n\n- 材料A\n- 材料B\n\n> 結論\n\n```\n一行\n二行\n```\n\n列 | 値\n--- | ---\nA | B\n";
  it("空白・表・コードを含め元文字列と位置が可逆", () => {
    const a = blocks(s);
    expect(blocks(s)).toEqual(a);
    expect(a.map((b) => b.text).join("")).toBe(s);
    for (const b of a) expect(s.slice(b.start, b.end)).toBe(b.text);
    expect(a.filter((b) => !b.blank)).toHaveLength(5);
  });
  it("P5 の参照定義はコード例を拾わず位置と入力原文を保つ", () => {
    const md =
      "[仕様][example]\n\n```md\n[example]: https://wrong.invalid\n```\n\n> [example]: https://right.invalid/path\n\n原稿";
    const parts = blocks(md);
    expect(parts.map((b) => b.text).join("")).toEqual(md);
    expect(parts[0]?.preview).toContain("https://right.invalid/path");
    expect(parts[0]?.preview).not.toContain("https://wrong.invalid");
  });
  it.each([String.raw`a\]b`, "a&amp;b", "MiXeD Key"])(
    "P5: ラベル %s は全文と同一のリンク・属性・最初の定義",
    (label) => {
      const md = `[設計][${label}]\n\n> [${label}]: <https://example.com/?a&amp;b> "title &amp; quote"\n\n[${label}]: /wrong\n\n**別の段落**`;
      const anchor = (source: string) => {
        const container = document.createElement("div");
        container.innerHTML = renderToStaticMarkup(
          renderMarkdownToReact(source, { baseUrl: "https://local.invalid" }),
        );
        return container.querySelector("a")?.outerHTML;
      };
      const detailLink = anchor(md);
      expect(detailLink).toContain("https://example.com/");
      expect(anchor(blocks(md)[0]?.preview ?? "")).toEqual(detailLink);
    },
  );
  it("選択が跨ぐ全ブロックを原文にする", () => {
    const a = blocks(s).filter((b) => !b.blank);
    expect(
      a.filter((b) => selected(b, s.indexOf("材料"), s.indexOf("結論") + 1)).map((b) => b.text),
    ).toEqual(["- 材料A\n- 材料B", "> 結論"]);
  });
  it.each(marks)("記法 %s は textarea の選択を保持", (name, l, r) => {
    const el = document.createElement("textarea");
    el.value = "前本文後";
    el.setSelectionRange(1, 3);
    const spy = vi.spyOn(el, "setRangeText"),
      input = vi.fn();
    el.addEventListener("input", input);
    insertMark(el, l, r);
    expect(spy).toHaveBeenCalledOnce();
    expect(input).toHaveBeenCalledOnce();
    expect(el.value).toBe(`前${l}本文${r}後`);
    expect(el.value.slice(el.selectionStart, el.selectionEnd)).toBe("本文");
    expect(name).toBeTruthy();
  });
});
