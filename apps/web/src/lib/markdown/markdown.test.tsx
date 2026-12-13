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
});
