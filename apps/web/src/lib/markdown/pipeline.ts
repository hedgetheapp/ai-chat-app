import type { Root as HastRoot, Properties } from "hast";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import type { Nodes as MdastNode, Parent as MdastParent, Root as MdastRoot } from "mdast";
import type { ReactNode } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import rehypeSanitize, { type Options as SanitizeSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { resolveDefaultBaseUrl, validateAndResolveLinkUrl } from "./url";

/**
 * 表示側が認識するコードブロック言語識別子のホワイトリスト（B4s1 §1.6）。
 * 入力値をそのまま class に出さず、認識する値だけを `language-<lang>` として生成する。
 */
export const ALLOWED_CODE_LANGUAGES = [
  "bash",
  "c",
  "cpp",
  "css",
  "diff",
  "go",
  "html",
  "http",
  "java",
  "javascript",
  "js",
  "json",
  "jsx",
  "markdown",
  "md",
  "plaintext",
  "py",
  "python",
  "rust",
  "sh",
  "shell",
  "sql",
  "text",
  "toml",
  "ts",
  "tsx",
  "typescript",
  "xml",
  "yaml",
  "yml",
] as const;

const ALLOWED_CODE_LANGUAGE_SET = new Set<string>(ALLOWED_CODE_LANGUAGES);
const ALLOWED_CODE_CLASS_NAMES = ALLOWED_CODE_LANGUAGES.map((lang) => `language-${lang}`);

const STRICT_SANITIZE_SCHEMA: SanitizeSchema = {
  tagNames: [
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "p",
    "br",
    "hr",
    "blockquote",
    "ol",
    "ul",
    "li",
    "em",
    "strong",
    "del",
    "code",
    "pre",
    "a",
    "table",
    "thead",
    "tbody",
    "tr",
    "th",
    "td",
  ],
  attributes: {
    a: ["href", "title", ["target", "_blank"], ["rel", "noopener", "noreferrer"]],
    ol: ["start"],
    th: [["align", "left", "center", "right"]],
    td: [["align", "left", "center", "right"]],
    code: [["className", ...ALLOWED_CODE_CLASS_NAMES]],
    "*": [],
  },
  protocols: {
    href: ["http", "https"],
  },
  strip: ["script", "style", "iframe", "object", "embed", "form", "input", "svg", "math"],
  clobberPrefix: "",
};

function isParentNode(node: MdastNode): node is Extract<MdastNode, MdastParent> {
  return "children" in node && Array.isArray(node.children);
}

function sanitizeMdastTree(node: MdastParent, baseUrl: string): void {
  const nextChildren: MdastNode[] = [];

  for (const child of node.children) {
    // 1. 生 HTML ノードは DOM 解釈せずテキストとしてエスケープ表示する
    if (child.type === "html") {
      nextChildren.push({
        type: "text",
        value: child.value,
      });
      continue;
    }

    // 2. 画像ノードは要素を作らず代替テキストのみ表示する
    if (child.type === "image" || child.type === "imageReference") {
      if (child.alt) {
        nextChildren.push({
          type: "text",
          value: child.alt,
        });
      }
      continue;
    }

    // 3. リンクノードは URL を検証・解決し、拒否時はラベルをテキスト（子要素）として残す
    if (child.type === "link") {
      sanitizeMdastTree(child, baseUrl);
      const validated = validateAndResolveLinkUrl(child.url, baseUrl);
      if (!validated) {
        for (const inner of child.children) {
          nextChildren.push(inner);
        }
        continue;
      }

      child.url = validated.href;
      const hProperties: Properties = {
        href: validated.href,
      };
      if (typeof child.title === "string" && child.title.length > 0) {
        hProperties.title = child.title;
      }
      if (validated.isExternal) {
        hProperties.target = "_blank";
        hProperties.rel = ["noopener", "noreferrer"];
      }
      child.data = {
        ...child.data,
        hProperties,
      };
      nextChildren.push(child);
      continue;
    }

    // 4. コードブロックの言語は認識するホワイトリストのみ許可する
    if (child.type === "code") {
      const normalizedLang = child.lang?.trim().toLowerCase();
      child.lang =
        normalizedLang && ALLOWED_CODE_LANGUAGE_SET.has(normalizedLang) ? normalizedLang : null;
      child.meta = null;
      nextChildren.push(child);
      continue;
    }

    // 5. 順序付きリストの start は正の整数のみ許可する
    if (child.type === "list") {
      if (child.ordered) {
        child.start =
          typeof child.start === "number" && Number.isInteger(child.start) && child.start >= 1
            ? child.start
            : 1;
      } else {
        child.start = null;
      }
      sanitizeMdastTree(child, baseUrl);
      nextChildren.push(child);
      continue;
    }

    // 6. GFM タスクリストのチェックボックス（<input> フォーム要素）を抑止する
    if (child.type === "listItem") {
      child.checked = null;
      sanitizeMdastTree(child, baseUrl);
      nextChildren.push(child);
      continue;
    }

    if (isParentNode(child)) {
      sanitizeMdastTree(child, baseUrl);
    }
    nextChildren.push(child);
  }

  node.children = nextChildren as MdastParent["children"];
}

function remarkEnforceMarkdownPolicy(options: { readonly baseUrl: string }) {
  return (tree: MdastRoot) => {
    sanitizeMdastTree(tree, options.baseUrl);
  };
}

export interface RenderMarkdownOptions {
  /** 同一オリジン判定および相対 URL 解決に使う基準 URL（テストで注入可能） */
  readonly baseUrl?: string;
}

/**
 * Markdown 文字列を B4s1 §1.6 準拠のサニタイズ済み HAST へ変換する（テスト・検証用）。
 */
export function renderMarkdownToHast(
  source: string,
  options: RenderMarkdownOptions = {},
): HastRoot {
  const baseUrl = options.baseUrl ?? resolveDefaultBaseUrl();
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkEnforceMarkdownPolicy, { baseUrl })
    .use(remarkRehype, { allowDangerousHtml: false })
    .use(rehypeSanitize, STRICT_SANITIZE_SCHEMA);

  const mdast = processor.parse(source);
  return processor.runSync(mdast) as HastRoot;
}

/**
 * Markdown 文字列をサニタイズ済み ReactNode へ変換する。
 */
export function renderMarkdownToReact(
  source: string,
  options: RenderMarkdownOptions = {},
): ReactNode {
  const hast = renderMarkdownToHast(source, options);
  return toJsxRuntime(hast, {
    Fragment,
    jsx,
    jsxs,
    tableCellAlignToStyle: false,
  });
}
