import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderMarkdownToReact } from "../lib/markdown/pipeline";
import { changePositions, diffLines, diffParts } from "./diff";
import {
  authorText,
  changes,
  type Doc,
  detail,
  docPath,
  excerpt,
  linkedRequest,
  listing,
  validPending,
  visible,
} from "./documents-api";
import { blocks, editUnits, insertMark, marks, selected, sourceLine } from "./live-preview";
import { revisionIssue } from "./revision-state";

const doc: Doc = {
  id: "a",
  project_id: "p",
  doc_kind: "project_note",
  title: "題名",
  content_md: "文",
  doc_status: "draft",
  is_pinned_context: 0,
  is_favorite: 0,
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
const all = { archived: false, query: "" };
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
  const fav: Doc = { ...doc, id: "e", is_favorite: 1 };
  const recent: Doc = {
    ...doc,
    id: "c",
    updated_at: "2026-01-02T00:00:00Z",
    doc_kind: "ai_artifact",
  };
  const ar: Doc = { ...doc, id: "d", doc_status: "archived" };
  it("お気に入りを先頭にし、更新日時・id順に並べる", () =>
    expect(visible([pinned, doc, recent, fav, ar], all).map((d) => d.id)).toEqual([
      "e",
      "c",
      "a",
      "b",
    ]));
  it.each([
    [{ ...all, query: "題名" }, ["e", "c", "a", "b"]],
    [{ ...all, query: "存在しない" }, []],
    [{ ...all, archived: true }, ["d"]],
  ] as const)("filter %#", (f, ids) =>
    expect(visible([pinned, doc, recent, fav, ar], f).map((d) => d.id)).toEqual(ids),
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

describe("T28 S19 差分・競合優先", () => {
  it("行追加、削除、終端改行、差分ゼロを失わない", () => {
    expect(diffLines("上\n旧\n下", "上\n新\n下")).toEqual([
      { kind: "same", text: "上" },
      { kind: "remove", text: "旧" },
      { kind: "add", text: "新" },
      { kind: "same", text: "下" },
    ]);
    expect(diffLines("", "本文\n")).toEqual([
      { kind: "add", text: "本文" },
      { kind: "add", text: "" },
    ]);
    expect(changePositions(diffLines("同じ", "同じ"))).toEqual([]);
    expect(changePositions(diffLines("題名A", "題名B"))).toEqual([0]);
  });
  it("未変更区間の境界と長文の変更位置", () => {
    const center = Array.from({ length: 20 }, (_, i) => "行" + i).join("\n");
    const lines = diffLines("初\n" + center + "\n末", "置換\n" + center + "\n後");
    expect(
      diffParts(lines)
        .filter((p) => p.kind === "collapsed")
        .map((p) => p.lines.length),
    ).toEqual([14]);
    expect(changePositions(lines)).toEqual([0, 22]);
    const long = Array.from({ length: 5500 }, (_, i) => "行" + i);
    expect(
      changePositions(diffLines(long.join("\n"), long.toSpliced(3350, 1, "変更").join("\n"))),
    ).toEqual([3350]);
  });
  it("5区分と信頼できる上位の観測を優先", () => {
    const pair = {
      proposal: { ...doc, doc_status: "proposal" as const, base_document_revision: doc.revision },
      base: { ...doc, doc_status: "canonical" as const },
    };
    expect(revisionIssue(pair)).toBeUndefined();
    expect(revisionIssue(pair, "revision_conflict")).toBe("updated");
    expect(revisionIssue(pair, "base_revision_mismatch")).toBe("mismatch");
    expect(
      revisionIssue(
        { ...pair, proposal: { ...pair.proposal, base_document_revision: null } },
        "base_revision_mismatch",
      ),
    ).toBe("missing");
    expect(
      revisionIssue(
        { ...pair, base: { ...pair.base, doc_status: "archived" } },
        "base_revision_missing",
      ),
    ).toBe("archived");
    expect(
      revisionIssue(
        { ...pair, proposal: { ...pair.proposal, doc_status: "canonical" } },
        "base_not_canonical",
      ),
    ).toBe("processed");
  });
  it("明示した別作成だけが別IDと別の要求を作る", () => {
    const first = linkedRequest(" 題名 ", "初稿", 2);
    expect(first).toMatchObject({
      title: "題名",
      content_md: "初稿",
      expected_revision: 2,
      document_id: expect.stringMatching(/^\w{8}-\w{4}-7/),
    });
    expect(linkedRequest("題名", "別稿", 2).document_id).not.toEqual(first.document_id);
  });
});

it("FIX1 I3: distant edits in a long note preserve the shared middle and both anchors", () => {
  const old = Array.from({ length: 1500 }, (_, i) => "line " + i);
  const next = [...old];
  next[0] = "new first";
  next[1499] = "new last";
  const diff = diffLines(old.join("\n"), next.join("\n"));
  expect(diff.filter((x) => x.kind === "same").map((x) => x.text)).toEqual(old.slice(1, -1));
  expect(changePositions(diff)).toHaveLength(2);
  expect(diff.filter((x) => x.kind !== "add").map((x) => x.text)).toEqual(old);
  expect(diff.filter((x) => x.kind !== "remove").map((x) => x.text)).toEqual(next);
});

it("FIX1 I3: swapping the end lines must not swallow the common middle", () => {
  const rows = Array.from({ length: 1500 }, (_, i) => String(i));
  const moved = [rows[1499], ...rows.slice(1, -1), rows[0]];
  const diff = diffLines(rows.join("\n"), moved.join("\n"));
  expect(diff.filter((x) => x.kind === "same").map((x) => x.text)).toEqual(rows.slice(1, -1));
  expect(changePositions(diff)).toHaveLength(2);
});

it("FIX2 I3: 750 paragraphs retain every unchanged blank separator", () => {
  const paragraphs = Array.from({ length: 750 }, (_, i) => `段落 ${i + 1}`);
  const before = [...paragraphs.flatMap((line) => ["", line]), "旧末"];
  const after = ["# 見出し", ...before.slice(1, -1), "新末"];
  expect(before).toHaveLength(1501);
  const diff = diffLines(before.join("\n"), after.join("\n"));
  expect(changePositions(diff)).toHaveLength(2);
  expect(diff.filter((line) => line.kind === "same" && line.text === "")).toHaveLength(749);
  expect(diff.filter((line) => line.kind !== "add").map((line) => line.text)).toEqual(before);
  expect(diff.filter((line) => line.kind !== "remove").map((line) => line.text)).toEqual(after);
});
describe("G7 E05–E11", () => {
  it("validates a complete proposal list; missing, duplicate, or self ID is not an empty list", () => {
    expect(validPending([], "b")).toBe(true);
    expect(validPending(undefined, "b")).toBe(false);
    expect(validPending([{ id: "p", title: "新案" }], "b")).toBe(true);
    expect(
      validPending(
        [
          { id: "p", title: "X" },
          { id: "p", title: "Y" },
        ],
        "b",
      ),
    ).toBe(false);
    expect(validPending([{ id: "b", title: "self" }], "b")).toBe(false);
  });
  it("edits physical lines without modifying the source or breaking a multiline construct", () => {
    const s = "甲\n乙\n\n```ts\nconst n = 1;\n```";
    const parts = editUnits(s);
    expect(parts.filter((p) => !p.blank).map((p) => p.text)).toEqual([
      "甲",
      "乙",
      "```ts\nconst n = 1;\n```",
    ]);
    expect(parts.map((p) => p.text).join("")).toBe(s);
    expect(sourceLine(s, 2)).toEqual({ start: 2, end: 3 });
    expect(sourceLine("\n", 0)).toEqual({ start: 0, end: 0 });
    expect(sourceLine("x\n", 2)).toEqual({ start: 2, end: 2 });
  });
  it("keeps the four insertion buttons and wraps wiki text, not an external URL", () => {
    expect(marks.map((m) => m[0])).toEqual(["見出し2", "太字", "チェックリスト", "内部リンク"]);
    const n = document.createElement("textarea");
    n.value = "私のノート";
    n.setSelectionRange(2, 5);
    insertMark(n, "[[", "]]");
    expect(n.value).toBe("私の[[ノート]]");
  });
});
