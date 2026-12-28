import type { Root as HastRoot, Properties } from "hast";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { FileText } from "lucide-react";
import type {
  Definition,
  Link,
  Nodes as MdastNode,
  Parent as MdastParent,
  Root as MdastRoot,
} from "mdast";
import type { MouseEvent, ReactNode } from "react";
import { createElement } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import rehypeSanitize, { type Options as SanitizeSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { validNoteId } from "../../documents/note-reference";
import { CodeBlockWithCopy } from "./code-block-with-copy";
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
    "span", // a generated note chip; no href or DOM event attributes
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
    span: ["dataNoteSlot"], // renderer-local ordinal only; never spread into the DOM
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

function collectDefinitions(node: MdastParent, definitions: Map<string, Definition>): void {
  for (const child of node.children) {
    if (child.type === "definition") {
      if (!definitions.has(child.identifier)) {
        definitions.set(child.identifier, child);
      }
      continue;
    }

    if (isParentNode(child)) {
      collectDefinitions(child, definitions);
    }
  }
}

function createValidatedLinkNode(
  rawUrl: string,
  title: string | null | undefined,
  children: Link["children"],
  baseUrl: string,
  existingData?: Link["data"],
): Link | null {
  const validated = validateAndResolveLinkUrl(rawUrl, baseUrl);
  if (!validated) {
    return null;
  }

  const normalizedTitle = typeof title === "string" && title.length > 0 ? title : null;
  const hProperties: Properties = {
    href: validated.href,
  };
  if (normalizedTitle !== null) {
    hProperties.title = normalizedTitle;
  }
  if (validated.isExternal) {
    hProperties.target = "_blank";
    hProperties.rel = ["noopener", "noreferrer"];
  }

  return {
    type: "link",
    url: validated.href,
    title: normalizedTitle,
    children,
    data: {
      ...existingData,
      hProperties,
    },
  };
}

/** Only direct note links form chips in the existing renderer. The source label and URL
 * are never fallbacks. The external binding revalidates at each read (including clicks). */
export const NOTE_PLACEHOLDER = "ノート参照";
export type NoteTitleLookup = (id: string) => string | undefined;
function resolvedNoteTitle(id: string, lookup?: NoteTitleLookup) {
  return validNoteId(id) ? lookup?.(id) || undefined : undefined;
}

/** Compile text exits from the same parser used for rendering. Rewrite only source ranges
 * belonging to note links: no HTML serialization or global replacement of labels/IDs.
 * Returned reader retains range metadata, not a snapshot of an authorized title. */
const sourceParser = unified().use(remarkParse).use(remarkGfm).freeze();
export function prepareVisibleNoteText(source: string): (lookup?: NoteTitleLookup) => string {
  if (!source.includes(":") && !source.includes("&")) return () => source;
  const hidden = () => NOTE_PLACEHOLDER;
  try {
    const tree = sourceParser.parse(source);
    const definitions = new Map<string, Definition>();
    collectDefinitions(tree, definitions);
    const spans: { start: number; end: number; id?: string; definition?: boolean }[] = [];
    function collect(parent: MdastParent) {
      for (const n of parent.children) {
        const dest =
          n.type === "link" || n.type === "image" || n.type === "definition"
            ? n.url
            : n.type === "linkReference" || n.type === "imageReference"
              ? definitions.get(n.identifier)?.url
              : undefined;
        if (dest?.startsWith("note:")) {
          const start = n.position?.start.offset,
            end = n.position?.end.offset;
          if (
            start == null ||
            end == null ||
            start < 0 ||
            start >= end ||
            end > source.length ||
            (spans.length && start < spans[spans.length - 1]!.end)
          )
            throw new Error("invalid note range");
          // Definitions are invisible in the bubble. Reference-style/image forms do not
          // acquire chip authority just by naming a note; remove old label and destination.
          spans.push({
            start,
            end,
            id: n.type === "link" ? dest.slice(5) : undefined,
            definition: n.type === "definition",
          });
        } else if (isParentNode(n)) collect(n);
      }
    }
    collect(tree);
    if (!spans.length) return () => source;
    return (lookup) => {
      const parts: string[] = [];
      let from = 0;
      for (const s of spans) {
        parts.push(
          source.slice(from, s.start),
          s.definition
            ? ""
            : ((s.id ? resolvedNoteTitle(s.id, lookup) : undefined) ?? NOTE_PLACEHOLDER),
        );
        from = s.end;
      }
      parts.push(source.slice(from));
      return parts.join("");
    };
  } catch {
    // Do not expose the input if positions cannot be proven.
    return hidden;
  }
}

function sanitizeMdastTree(
  node: MdastParent,
  baseUrl: string,
  definitions: ReadonlyMap<string, Definition>,
  noteTitle?: (id: string) => string | undefined,
  registerNote?: (id: string) => string,
): void {
  const nextChildren: MdastNode[] = [];

  for (const child of node.children) {
    // 0. 参照リンク定義ノードは収集済みのためツリーから取り除く
    if (child.type === "definition") {
      continue;
    }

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

    // 3. リンク・参照式リンクノードは共通ヘルパーで URL を検証・解決し、拒否時はラベルをテキスト（子要素）として残す
    if (child.type === "link" || child.type === "linkReference") {
      sanitizeMdastTree(child, baseUrl, definitions, noteTitle, registerNote);

      if (child.type === "link" && child.url.startsWith("note:")) {
        const id = child.url.slice(5);
        const title = resolvedNoteTitle(id, noteTitle);
        if (title)
          nextChildren.push({
            type: "emphasis",
            data: {
              hName: "span",
              ...(registerNote ? { hProperties: { dataNoteSlot: registerNote(id) } } : {}),
            },
            children: [{ type: "text", value: title }],
          });
        else nextChildren.push({ type: "text", value: NOTE_PLACEHOLDER });
        continue;
      }

      const validatedLink =
        child.type === "link"
          ? createValidatedLinkNode(child.url, child.title, child.children, baseUrl, child.data)
          : (() => {
              const definition = definitions.get(child.identifier);
              if (!definition) {
                return null;
              }
              return createValidatedLinkNode(
                definition.url,
                definition.title,
                child.children,
                baseUrl,
                child.data,
              );
            })();

      if (!validatedLink) {
        for (const inner of child.children) {
          nextChildren.push(inner);
        }
        continue;
      }

      nextChildren.push(validatedLink);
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
      sanitizeMdastTree(child, baseUrl, definitions, noteTitle, registerNote);
      nextChildren.push(child);
      continue;
    }

    // 6. GFM タスクリストのチェックボックス（<input> フォーム要素）を抑止する
    if (child.type === "listItem") {
      child.checked = null;
      sanitizeMdastTree(child, baseUrl, definitions, noteTitle, registerNote);
      nextChildren.push(child);
      continue;
    }

    if (isParentNode(child)) {
      sanitizeMdastTree(child, baseUrl, definitions, noteTitle, registerNote);
    }
    nextChildren.push(child);
  }

  node.children = nextChildren as MdastParent["children"];
}

function remarkEnforceMarkdownPolicy(options: {
  readonly baseUrl: string;
  readonly noteTitle?: (id: string) => string | undefined;
  readonly registerNote?: (id: string) => string;
}) {
  return (tree: MdastRoot) => {
    const definitions = new Map<string, Definition>();
    collectDefinitions(tree, definitions);
    sanitizeMdastTree(tree, options.baseUrl, definitions, options.noteTitle, options.registerNote);
  };
}

export type NoteOpenHandler = (id: string, triggerElement: HTMLElement) => void;

export interface RenderMarkdownOptions {
  readonly onNoteOpen?: NoteOpenHandler;
  /** Only metadata from an explicitly bound, CURRENT project listing. No IO. */
  readonly noteTitle?: (id: string) => string | undefined;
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
  return buildMarkdownHast(source, options);
}

function buildMarkdownHast(
  source: string,
  options: RenderMarkdownOptions,
  registerNote?: (id: string) => string,
): HastRoot {
  const baseUrl = options.baseUrl ?? resolveDefaultBaseUrl();
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkEnforceMarkdownPolicy, { baseUrl, noteTitle: options.noteTitle, registerNote })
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
  // No document ID in the HTML/DOM. Only the actual note: transformer can allocate a slot.
  const resolved = new Map<string, string>();
  const open = options.onNoteOpen;
  const hast = buildMarkdownHast(
    source,
    options,
    open
      ? (id) => {
          const slot = String(resolved.size);
          resolved.set(slot, id);
          return slot;
        }
      : undefined,
  );
  return toJsxRuntime(hast, {
    Fragment,
    jsx,
    jsxs,
    components: {
      pre: CodeBlockWithCopy,
      span: (props: { children?: ReactNode; "data-note-slot"?: string }) => {
        const slot = props["data-note-slot"];
        const id = typeof slot === "string" ? resolved.get(slot) : undefined;
        const icon = createElement(FileText, { "aria-hidden": true, size: 14 });
        if (!open || !id)
          return createElement("span", { className: "cv-note-chip" }, icon, props.children);
        return createElement(
          "button",
          {
            className: "cv-note-chip",
            type: "button",
            onClick: (event: MouseEvent<HTMLButtonElement>) => {
              event.stopPropagation();
              if (validNoteId(id) && options.noteTitle?.(id)) open(id, event.currentTarget);
            },
          },
          icon,
          props.children,
        );
      },
    },
    tableCellAlignToStyle: false,
  });
}
