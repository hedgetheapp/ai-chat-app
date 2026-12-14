import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Markdown } from "../../components/markdown";
import { validateAndResolveLinkUrl } from "./url";

const TEST_BASE_URL = "https://app.example.com";

describe("Markdown sanitizer (B4s1 §1.6 / B12 S-06)", () => {
  it("escapes raw script tags and never creates executable script elements", () => {
    const { container } = render(
      <Markdown content={'before <script>alert("xss")</script> after'} baseUrl={TEST_BASE_URL} />,
    );

    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain('<script>alert("xss")</script>');
  });

  it("escapes raw HTML tags with event attributes and dangerous elements", () => {
    const payload = [
      '<img src="https://evil.example/x.png" onerror="alert(1)">',
      '<a href="https://evil.example" onclick="alert(2)">click</a>',
      '<svg onload="alert(3)"></svg>',
      '<iframe src="https://evil.example"></iframe>',
      '<form action="https://evil.example"><input type="text"></form>',
      "<style>body { display: none; }</style>",
    ].join("\n\n");

    const { container } = render(<Markdown content={payload} baseUrl={TEST_BASE_URL} />);

    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("form")).toBeNull();
    expect(container.querySelector("input")).toBeNull();
    expect(container.querySelector("style")).toBeNull();
    expect(container.textContent).toContain("onerror=");
  });

  it("rejects dangerous URL schemes including case, entities, whitespace, and control chars while keeping labels", () => {
    const payload = [
      "[js-lower](javascript:alert(1))",
      "[js-upper](JaVaScRiPt:alert(2))",
      "[js-entity](&#106;avascript:alert(3))",
      "[js-hex-entity](&#x6a;avascript:alert(4))",
      "[js-tab-entity](java&#x09;script:alert(5))",
      "[js-newline-entity](java&#x0a;script:alert(6))",
      "[js-leading-space](   javascript:alert(7))",
      "[data-uri](data:text/html,<script>alert(8)</script>)",
      "[vbscript-uri](vbscript:msgbox(9))",
      "[file-uri](file:///etc/passwd)",
      "[blob-uri](blob:https://app.example.com/1234)",
      "[scheme-relative](//evil.example/phish)",
      "[backslash-relative](\\\\evil.example/phish)",
    ].join("\n\n");

    const { container } = render(<Markdown content={payload} baseUrl={TEST_BASE_URL} />);

    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.textContent).toContain("js-lower");
    expect(container.textContent).toContain("js-upper");
    expect(container.textContent).toContain("js-entity");
    expect(container.textContent).toContain("js-hex-entity");
    expect(container.textContent).toContain("js-tab-entity");
    expect(container.textContent).toContain("js-newline-entity");
    expect(container.textContent).toContain("js-leading-space");
    expect(container.textContent).toContain("data-uri");
    expect(container.textContent).toContain("vbscript-uri");
    expect(container.textContent).toContain("file-uri");
    expect(container.textContent).toContain("blob-uri");
    expect(container.textContent).toContain("scheme-relative");
    expect(container.textContent).toContain("backslash-relative");
  });

  it("rejects URLs containing raw control characters in direct URL validation", () => {
    expect(validateAndResolveLinkUrl("java\tscript:alert(1)", TEST_BASE_URL)).toBeNull();
    expect(validateAndResolveLinkUrl("https://example.com/\u0000evil", TEST_BASE_URL)).toBeNull();
    expect(validateAndResolveLinkUrl("https://example.com/\nfoo", TEST_BASE_URL)).toBeNull();
  });

  it("replaces Markdown images (external and data URLs) with alt text and creates no img element", () => {
    const payload = [
      "![外部画像の代替](https://evil.example/tracker.png)",
      "![データ画像](data:image/png;base64,iVBORw0KGgo=)",
    ].join("\n\n");

    const { container } = render(<Markdown content={payload} baseUrl={TEST_BASE_URL} />);

    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("外部画像の代替");
    expect(container.textContent).toContain("データ画像");
    expect(container.textContent).not.toContain("tracker.png");
    expect(container.textContent).not.toContain("base64");
  });

  it("keeps tags and links inside inline code and fenced code blocks as plain text", () => {
    const payload = [
      "インライン `<script>alert(1)</script>` と `[link](https://example.com)`",
      "",
      "```html",
      '<script>alert("block")</script>',
      '<a href="javascript:alert(1)">bad</a>',
      "```",
      "",
      "```unknown-evil-class",
      "plain code",
      "```",
    ].join("\n");

    const { container } = render(<Markdown content={payload} baseUrl={TEST_BASE_URL} />);

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("a")).toBeNull();

    const codeBlocks = container.querySelectorAll("pre code");
    expect(codeBlocks).toHaveLength(2);
    expect(codeBlocks[0]?.className).toBe("language-html");
    expect(codeBlocks[0]?.textContent).toContain('<script>alert("block")</script>');
    expect(codeBlocks[1]?.className).toBe("");
  });

  it("preserves allowed syntax: headings, tables with alignment, lists, and internal/external links", () => {
    const payload = [
      "## 見出し",
      "",
      "本文 **強調** と *斜体*。",
      "",
      "3. 開始番号付き",
      "4. 次項目",
      "",
      "| 左 | 中央 | 右 |",
      "| :--- | :---: | ---: |",
      "| A | B | C |",
      "",
      '[外部リンク](https://example.org/docs "仕様書")',
      "[同一オリジン](/projects/123)",
      "[フラグメント](#section-1)",
    ].join("\n");

    const { container } = render(<Markdown content={payload} baseUrl={TEST_BASE_URL} />);

    expect(container.querySelector("h2")?.textContent).toBe("見出し");
    expect(container.querySelector("strong")?.textContent).toBe("強調");
    expect(container.querySelector("em")?.textContent).toBe("斜体");

    const ol = container.querySelector("ol");
    expect(ol?.getAttribute("start")).toBe("3");

    const headers = container.querySelectorAll("th");
    expect(headers).toHaveLength(3);
    expect(headers[0]?.getAttribute("align")).toBe("left");
    expect(headers[1]?.getAttribute("align")).toBe("center");
    expect(headers[2]?.getAttribute("align")).toBe("right");

    const links = container.querySelectorAll("a");
    expect(links).toHaveLength(3);

    expect(links[0]?.getAttribute("href")).toBe("https://example.org/docs");
    expect(links[0]?.getAttribute("title")).toBe("仕様書");
    expect(links[0]?.getAttribute("target")).toBe("_blank");
    expect(links[0]?.getAttribute("rel")).toBe("noopener noreferrer");

    expect(links[1]?.getAttribute("href")).toBe("https://app.example.com/projects/123");
    expect(links[1]?.getAttribute("target")).toBeNull();
    expect(links[1]?.getAttribute("rel")).toBeNull();

    expect(links[2]?.getAttribute("href")).toBe("https://app.example.com/#section-1");
    expect(links[2]?.getAttribute("target")).toBeNull();
  });

  it("strips GFM task list checkbox inputs so no form controls are rendered", () => {
    const { container } = render(
      <Markdown content={"- [x] 完了タスク\n- [ ] 未完了タスク"} baseUrl={TEST_BASE_URL} />,
    );

    expect(container.querySelector("input")).toBeNull();
    expect(container.textContent).toContain("完了タスク");
    expect(container.textContent).toContain("未完了タスク");
  });

  it("applies URL validation and link attributes to full, collapsed, and shortcut reference links", () => {
    const payload = [
      "[完全参照][ext-full]",
      "",
      "[省略参照][]",
      "",
      "[短縮参照]",
      "",
      "[同一オリジン参照][same-origin]",
      "",
      '[ext-full]: https://example.org/full "完全タイトル"',
      '[省略参照]: https://example.org/collapsed "省略タイトル"',
      '[短縮参照]: https://example.org/shortcut "短縮タイトル"',
      "[same-origin]: /projects/456",
    ].join("\n");

    const { container } = render(<Markdown content={payload} baseUrl={TEST_BASE_URL} />);

    const links = container.querySelectorAll("a");
    expect(links).toHaveLength(4);

    expect(links[0]?.textContent).toBe("完全参照");
    expect(links[0]?.getAttribute("href")).toBe("https://example.org/full");
    expect(links[0]?.getAttribute("title")).toBe("完全タイトル");
    expect(links[0]?.getAttribute("target")).toBe("_blank");
    expect(links[0]?.getAttribute("rel")).toBe("noopener noreferrer");

    expect(links[1]?.textContent).toBe("省略参照");
    expect(links[1]?.getAttribute("href")).toBe("https://example.org/collapsed");
    expect(links[1]?.getAttribute("title")).toBe("省略タイトル");
    expect(links[1]?.getAttribute("target")).toBe("_blank");
    expect(links[1]?.getAttribute("rel")).toBe("noopener noreferrer");

    expect(links[2]?.textContent).toBe("短縮参照");
    expect(links[2]?.getAttribute("href")).toBe("https://example.org/shortcut");
    expect(links[2]?.getAttribute("title")).toBe("短縮タイトル");
    expect(links[2]?.getAttribute("target")).toBe("_blank");
    expect(links[2]?.getAttribute("rel")).toBe("noopener noreferrer");

    expect(links[3]?.textContent).toBe("同一オリジン参照");
    expect(links[3]?.getAttribute("href")).toBe("https://app.example.com/projects/456");
    expect(links[3]?.getAttribute("target")).toBeNull();
    expect(links[3]?.getAttribute("rel")).toBeNull();
  });

  it("rejects dangerous schemes, scheme-relative hosts, and missing definitions in reference links", () => {
    const payload = [
      "[危険JS][bad-js]",
      "",
      "[危険DATA][bad-data]",
      "",
      "[別ホスト省略][bad-rel]",
      "",
      "[未定義参照][no-def]",
      "",
      "[bad-js]: javascript:alert(1)",
      "[bad-data]: data:text/html,<script>alert(2)</script>",
      "[bad-rel]: //evil.example/phish",
    ].join("\n");

    const { container } = render(<Markdown content={payload} baseUrl={TEST_BASE_URL} />);

    expect(container.querySelectorAll("a")).toHaveLength(0);
    expect(container.textContent).toContain("危険JS");
    expect(container.textContent).toContain("危険DATA");
    expect(container.textContent).toContain("別ホスト省略");
    expect(container.textContent).toContain("未定義参照");
  });

  it("renders undefined reference link syntax as plain text without creating an anchor element", () => {
    const { container } = render(
      <Markdown content="[未定義参照][no-def]" baseUrl={TEST_BASE_URL} />,
    );

    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe("[未定義参照][no-def]");
  });

  it("restores list markers and nested list styles on the Markdown wrapper while preserving start attribute", () => {
    const payload = [
      "3. 親番号1",
      "   1. 子番号a",
      "   2. 子番号b",
      "4. 親番号2",
      "   - 子箇条書き1",
      "     - 孫箇条書き1",
    ].join("\n");

    const { container } = render(<Markdown content={payload} baseUrl={TEST_BASE_URL} />);

    const wrapper = container.firstElementChild;
    expect(wrapper).not.toBeNull();
    const className = wrapper?.getAttribute("class") ?? "";
    expect(className).toContain("[&_ol]:list-decimal");
    expect(className).toContain("[&_ul]:list-disc");
    expect(className).toContain("[&_ol_ol]:list-[lower-alpha]");
    expect(className).toContain("[&_ul_ul]:list-[circle]");

    const topOl = container.querySelector("ol");
    expect(topOl?.getAttribute("start")).toBe("3");
    expect(container.querySelector("ol ol")).not.toBeNull();
    expect(container.querySelector("ol ul ul")).not.toBeNull();
  });
});
