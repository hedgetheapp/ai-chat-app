import { describe, expect, it } from "vitest";
import { DOCUMENT_SUMMARY_MAX_CODE_POINTS, extractDocumentSummary } from "./index.js";

describe("B6 §6 deterministic document summary extraction (B12 N-01)", () => {
  it("excludes ATX and Setext headings and extracts paragraphs, blockquotes, lists, and tables in order", () => {
    const md = [
      "# 大見出し",
      "",
      "最初の段落です。",
      "",
      "## 中見出し",
      "",
      "> 引用のテキストです。",
      "> > 入れ子の引用です。",
      "",
      "Setext 見出し",
      "===",
      "",
      "- リスト項目1",
      "- [x] タスク項目2",
      "1. 番号項目3",
      "",
      "| 列A | 列B |",
      "| --- | --- |",
      "| 値1 | 値2 |",
    ].join("\n");

    expect(extractDocumentSummary(md)).toBe(
      "最初の段落です。 引用のテキストです。 入れ子の引用です。 リスト項目1 タスク項目2 番号項目3 列A 列B 値1 値2",
    );
  });

  it("excludes inline code and fenced/indented code blocks", () => {
    const md = [
      "前文の `const x = 1;` と ``二重 `バッククォート` コード`` を除外する。",
      "",
      "```ts",
      "export function secret() { return 42; }",
      "```",
      "",
      "~~~bash",
      "echo hidden",
      "~~~",
      "",
      "    indented code block line 1",
      "    indented code block line 2",
      "",
      "後文のテキスト。",
    ].join("\n");

    expect(extractDocumentSummary(md)).toBe("前文の と を除外する。 後文のテキスト。");
  });

  it("excludes HTML blocks, inline HTML tags, and text between HTML tags", () => {
    const md = [
      "本文の前 <span>タグ間の文字</span> 本文の後。",
      "",
      "<div>",
      "ブロックHTMLタグ間の文字",
      "</div>",
      "",
      'ネスト例 <div class="box">外側<span>内側</span></div> 残る文。',
      "",
      "<script>alert('xss')</script>",
      "",
      "<!-- コメント内の文字 -->コメント後。",
      "",
      "比較記号 1 < 2 かつ 3 > 1 は保持する。",
    ].join("\n");

    expect(extractDocumentSummary(md)).toBe(
      "本文の前 本文の後。 ネスト例 残る文。 コメント後。 比較記号 1 < 2 かつ 3 > 1 は保持する。",
    );
  });

  it("inserts single-space separators between table cells, rows, and paragraphs", () => {
    const md = [
      "段落A",
      "",
      "段落B",
      "",
      "|項目|担当|備考|",
      "|---|---|---|",
      "|設計|AI|`code`なし|",
      "|実装|人間|<span>非表示</span>補足|",
    ].join("\n");

    expect(extractDocumentSummary(md)).toBe(
      "段落A 段落B 項目 担当 備考 設計 AI なし 実装 人間 補足",
    );
  });

  it("uses link labels and image alt texts, and strips emphasis markers", () => {
    const md = [
      "詳細は [設計書](https://example.com/spec) と ![構成図](https://example.com/arch.png) を参照。",
      "**太字** と *斜体* と ***両方*** と ~~打消し~~ と foo_bar_baz と <https://example.com>。",
      "リンク内画像 [![アイコン代替](icon.png)](https://example.com) と 空画像 ![](empty.png)。",
    ].join("\n");

    expect(extractDocumentSummary(md)).toBe(
      "詳細は 設計書 と 構成図 を参照。 太字 と 斜体 と 両方 と 打消し と foo_bar_baz と https://example.com。 リンク内画像 アイコン代替 と 空画像 。",
    );
  });

  it("returns null for empty results (empty, whitespace, headings only, code only, HTML only)", () => {
    expect(extractDocumentSummary("")).toBeNull();
    expect(extractDocumentSummary("   \n\t\r\n  ")).toBeNull();
    expect(extractDocumentSummary("# 見出しのみ\n\n## サブ見出し\n\nSetext\n---")).toBeNull();
    expect(extractDocumentSummary("```\ncode\n```\n\n`inline`")).toBeNull();
    expect(extractDocumentSummary("<div>HTMLのみ</div>\n\n<span>タグ間のみ</span>")).toBeNull();
    expect(extractDocumentSummary("![](https://example.com/a.png)")).toBeNull();
  });

  it("enforces exact 239 / 240 / 241 Unicode code point boundaries including surrogate pairs", () => {
    expect(DOCUMENT_SUMMARY_MAX_CODE_POINTS).toBe(240);

    // 1. ASCII
    const ascii239 = "a".repeat(239);
    const ascii240 = "a".repeat(240);
    const ascii241 = "a".repeat(241);
    expect(extractDocumentSummary(ascii239)).toBe(ascii239);
    expect(extractDocumentSummary(ascii240)).toBe(ascii240);
    const asciiTruncated = extractDocumentSummary(ascii241);
    expect(asciiTruncated).toBe(`${"a".repeat(239)}…`);
    expect(Array.from(asciiTruncated ?? "").length).toBe(240);

    // 2. Japanese BMP characters
    const ja239 = "あ".repeat(239);
    const ja240 = "あ".repeat(240);
    const ja241 = "あ".repeat(241);
    expect(extractDocumentSummary(ja239)).toBe(ja239);
    expect(extractDocumentSummary(ja240)).toBe(ja240);
    const jaTruncated = extractDocumentSummary(ja241);
    expect(jaTruncated).toBe(`${"あ".repeat(239)}…`);
    expect(Array.from(jaTruncated ?? "").length).toBe(240);

    // 3. Surrogate-pair Unicode characters (each is 2 UTF-16 code units, 1 Unicode code point)
    const emoji239 = "𠮷".repeat(239);
    const emoji240 = "𠮷".repeat(240);
    const emoji241 = "𠮷".repeat(241);
    expect(emoji240.length).toBe(480); // UTF-16 length is 480, code points = 240
    expect(extractDocumentSummary(emoji239)).toBe(emoji239);
    expect(extractDocumentSummary(emoji240)).toBe(emoji240);
    const emojiTruncated = extractDocumentSummary(emoji241);
    expect(emojiTruncated).toBe(`${"𠮷".repeat(239)}…`);
    expect(Array.from(emojiTruncated ?? "").length).toBe(240);
  });

  it("collapses multiple whitespace and newlines into single spaces and trims ends", () => {
    const md = "  \n  前   の\t\t文\r\n  中   の文  \n\n\n  後   の文  ";
    expect(extractDocumentSummary(md)).toBe("前 の 文 中 の文 後 の文");
  });
});
