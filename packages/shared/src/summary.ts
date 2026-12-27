/**
 * B6 §6 概要の最大 Unicode コードポイント数（切り詰め時の末尾 `…` を含む）
 */
export const SUMMARY_ALGO_VERSION = 1;

export const DOCUMENT_SUMMARY_MAX_CODE_POINTS = 240 as const;

const ELLIPSIS = "…";

const HTML_BLOCK_TYPE1_OPEN = /^ {0,3}<(pre|script|style|textarea)(?:[\s>]|$)/i;
const HTML_BLOCK_TYPE6_TAGS = new Set([
  "address",
  "article",
  "aside",
  "base",
  "basefont",
  "blockquote",
  "body",
  "caption",
  "center",
  "col",
  "colgroup",
  "dd",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "frame",
  "frameset",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hr",
  "html",
  "iframe",
  "legend",
  "li",
  "link",
  "main",
  "menu",
  "menuitem",
  "nav",
  "noframes",
  "ol",
  "optgroup",
  "option",
  "p",
  "param",
  "search",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "track",
  "ul",
]);

const HTML_VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const BLANK_LINE = /^[ \t]*$/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const INDENTED_CODE = /^(?: {4}|\t)/;
const BLOCKQUOTE_LINE = /^ {0,3}> ?(.*)$/;
const LIST_ITEM_START = /^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+|$)(.*)$/;
const TASK_LIST_PREFIX = /^\[[ xX]\][ \t]+/;
const LINK_REF_DEF =
  /^ {0,3}\[((?:\\[\\[\]]|[^[\]])+)\]:[ \t]*(?:<(?:\\[<>\\]|[^<>\\\r\n]|\\(?![<>\\]))*>|(?!<)\S+)(?:[ \t]+(?:"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|\((?:\\[^\r\n]|[^()\\\r\n])*\)))?[ \t]*$/;

function normalizeReferenceLabel(label: string): string {
  const collapsed = label.trim().replace(/\s+/g, " ");
  // Fold each code point independently so context-sensitive casing cannot
  // change the lookup key. Dotless i has its own default case-folding key.
  return Array.from(collapsed, (character) =>
    character === "ı" ? character : character.toLowerCase().toUpperCase().toLowerCase(),
  ).join("");
}
const TABLE_DELIMITER_ROW = /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)*\|?[ \t]*$/;
const ASCII_PUNCTUATION = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

/**
 * B6 §6 の決定的概要抽出。
 *
 * - 本文順に段落・引用・リスト・表のテキストを取り出す
 * - 見出し（ATX / Setext）、コード（インラインコード・コードブロック）、HTML（ブロック・インライン・タグ間テキスト・コメント）は抽出対象から外す
 * - リンクはラベル、画像は代替テキストを使う
 * - 空白と改行を単一の空白にまとめ、前後の空白を除く
 * - 先頭から最大 240 Unicode コードポイントとし、切り詰める場合は末尾の `…` を含めて 240 以内に収める
 * - 抽出結果が空の場合は `null` を返す（概要項目の省略を意味する）
 */
export function extractDocumentSummary(
  contentMd: string,
  maxCodePoints: number = DOCUMENT_SUMMARY_MAX_CODE_POINTS,
): string | null {
  if (
    !Number.isInteger(maxCodePoints) ||
    maxCodePoints < 1 ||
    maxCodePoints > DOCUMENT_SUMMARY_MAX_CODE_POINTS
  ) {
    throw new RangeError(
      `maxCodePoints must be an integer between 1 and ${DOCUMENT_SUMMARY_MAX_CODE_POINTS}, got ${maxCodePoints}`,
    );
  }

  const normalizedLines = contentMd.replace(/\r\n?/g, "\n").split("\n");
  const rawChunks: string[] = [];
  const referenceLabels = new Set<string>();
  extractBlocksToChunks(normalizedLines, rawChunks, referenceLabels);

  const normalized = rawChunks
    .map((chunk) => extractInlineText(chunk, referenceLabels))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  if (normalized.length === 0) {
    return null;
  }

  const codePoints = Array.from(normalized);
  if (codePoints.length <= maxCodePoints) {
    return normalized;
  }

  if (maxCodePoints === 1) {
    return ELLIPSIS;
  }

  const truncated = codePoints
    .slice(0, maxCodePoints - 1)
    .join("")
    .trimEnd();
  return `${truncated}${ELLIPSIS}`;
}

function isFenceOpen(line: string): { char: string; length: number } | null {
  const match = FENCE_OPEN.exec(line);
  if (!match) {
    return null;
  }
  const fence = match[1] ?? "";
  const info = match[2] ?? "";
  const char = fence[0] ?? "";
  // CommonMark: backtick fence info strings cannot contain backticks
  if (char === "`" && info.includes("`")) {
    return null;
  }
  return { char, length: fence.length };
}

function isFenceClose(line: string, char: string, minLength: number): boolean {
  const trimmed = line.replace(/^ {0,3}/, "");
  let count = 0;
  while (count < trimmed.length && trimmed[count] === char) {
    count += 1;
  }
  if (count < minLength) {
    return false;
  }
  return /^[ \t]*$/.test(trimmed.slice(count));
}

function matchHtmlBlockStart(line: string, allowType7: boolean): number {
  if (HTML_BLOCK_TYPE1_OPEN.test(line)) {
    return 1;
  }
  if (/^ {0,3}<!--/.test(line)) {
    return 2;
  }
  if (/^ {0,3}<\?/.test(line)) {
    return 3;
  }
  if (/^ {0,3}<![A-Za-z]/.test(line)) {
    return 4;
  }
  if (/^ {0,3}<!\[CDATA\[/.test(line)) {
    return 5;
  }
  const type6Match = /^ {0,3}<\/?([A-Za-z][A-Za-z0-9-]*)(?:[\s/>]|$)/.exec(line);
  if (type6Match && HTML_BLOCK_TYPE6_TAGS.has((type6Match[1] ?? "").toLowerCase())) {
    return 6;
  }
  if (allowType7) {
    const trimmed = line.trim();
    if (
      /^<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>$/.test(
        trimmed,
      ) ||
      /^<\/[A-Za-z][A-Za-z0-9-]*\s*>$/.test(trimmed)
    ) {
      return 7;
    }
  }
  return 0;
}

function skipHtmlBlock(lines: string[], startIndex: number, htmlType: number): number {
  let i = startIndex;
  const firstLine = lines[i] ?? "";

  if (htmlType === 1) {
    const tagMatch = HTML_BLOCK_TYPE1_OPEN.exec(firstLine);
    const closePattern = new RegExp(`</${tagMatch?.[1] ?? ""}\\s*>`, "i");
    while (i < lines.length) {
      if (closePattern.test(lines[i] ?? "")) {
        return i + 1;
      }
      i += 1;
    }
    return i;
  }
  if (htmlType === 2) {
    const end = findCommentEnd(lines, i, firstLine.indexOf("<!--") + 4);
    if (end === null) {
      return lines.length;
    }
    const tail = (lines[end.line] ?? "").slice(end.offset).trimStart();
    if (tail.length === 0) {
      return end.line + 1;
    }
    lines[end.line] = tail;
    return end.line;
  }
  if (htmlType === 3) {
    while (i < lines.length) {
      if ((lines[i] ?? "").includes("?>")) {
        return i + 1;
      }
      i += 1;
    }
    return i;
  }
  if (htmlType === 4) {
    while (i < lines.length) {
      if ((lines[i] ?? "").includes(">")) {
        return i + 1;
      }
      i += 1;
    }
    return i;
  }
  if (htmlType === 5) {
    while (i < lines.length) {
      if ((lines[i] ?? "").includes("]]>")) {
        return i + 1;
      }
      i += 1;
    }
    return i;
  }

  if (htmlType === 6 && /^ {0,3}<[A-Za-z]/.test(firstLine)) {
    const source = lines.slice(startIndex).join("\n");
    const openingTag = parseHtmlConstruct(source, firstLine.indexOf("<"));
    if (openingTag?.kind === "open") {
      const closeEnd = findMatchingHtmlCloseEnd(source, openingTag.endIndex, openingTag.tagName);
      if (closeEnd !== -1) {
        return startIndex + source.slice(0, closeEnd).split("\n").length;
      }
    }
  }

  // Type 6 without a matching close and Type 7 end at a blank line.
  while (i < lines.length && !BLANK_LINE.test(lines[i] ?? "")) {
    i += 1;
  }
  return i;
}

function findCommentEnd(
  lines: readonly string[],
  start: number,
  offset: number,
): { line: number; offset: number } | null {
  for (let line = start; line < lines.length; line += 1) {
    const close = (lines[line] ?? "").indexOf("-->", line === start ? offset : 0);
    if (close !== -1) {
      return { line, offset: close + 3 };
    }
  }
  return null;
}

function findInlineCommentContinuation(
  source: string,
  lines: readonly string[],
  nextLine: number,
): number {
  if (!source.includes("<!--")) {
    return nextLine;
  }

  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const runEnd = countRun(source, i, "`");
      const length = runEnd - i;
      const close = findClosingBackticks(source, runEnd, length);
      i = close === -1 ? runEnd : close + length;
      continue;
    }
    if (ch === "<") {
      const html = parseHtmlConstruct(source, i);
      if (html !== null) {
        i = html.endIndex;
        continue;
      }
      if (source.startsWith("<!--", i)) {
        const end = findCommentEnd(lines, nextLine, 0);
        return end === null ? nextLine : end.line + 1;
      }
    }
    i += 1;
  }
  return nextLine;
}

function isTableStart(lines: readonly string[], index: number): boolean {
  if (index + 1 >= lines.length) {
    return false;
  }
  const header = lines[index] ?? "";
  const delimiter = lines[index + 1] ?? "";
  if (!header.includes("|") || !TABLE_DELIMITER_ROW.test(delimiter)) {
    return false;
  }
  const headerCells = splitTableRow(header);
  const delimiterCells = splitTableRow(delimiter);
  return headerCells.length > 0 && headerCells.length === delimiterCells.length;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith("|") && !isEscaped(trimmed, trimmed.length - 1)) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let current = "";
  let i = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i] ?? "";
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      current += "\\|";
      i += 2;
      continue;
    }
    if (ch === "`") {
      const runEnd = countRun(trimmed, i, "`");
      const runLen = runEnd - i;
      const closeIndex = findClosingBackticks(trimmed, runEnd, runLen);
      if (closeIndex !== -1) {
        current += trimmed.slice(i, closeIndex + runLen);
        i = closeIndex + runLen;
        continue;
      }
      current += trimmed.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    if (ch === "<" && trimmed.startsWith("<!--", i) && !isEscaped(trimmed, i)) {
      const comment = parseHtmlConstruct(trimmed, i);
      if (comment !== null) {
        current += trimmed.slice(i, comment.endIndex);
        i = comment.endIndex;
        continue;
      }
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  cells.push(current.trim());
  return cells;
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  let pos = index - 1;
  while (pos >= 0 && text[pos] === "\\") {
    backslashes += 1;
    pos -= 1;
  }
  return backslashes % 2 === 1;
}

function isBlockInterrupt(line: string): boolean {
  if (BLANK_LINE.test(line)) {
    return true;
  }
  if (isFenceOpen(line) !== null) {
    return true;
  }
  if (ATX_HEADING.test(line)) {
    return true;
  }
  if (THEMATIC_BREAK.test(line)) {
    return true;
  }
  if (BLOCKQUOTE_LINE.test(line)) {
    return true;
  }
  if (matchHtmlBlockStart(line, false) > 0) {
    return true;
  }
  if (LIST_ITEM_START.test(line)) {
    return true;
  }
  return false;
}

function extractBlocksToChunks(
  lines: string[],
  rawChunks: string[],
  referenceLabels: Set<string>,
): void {
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    // 1. Blank line
    if (BLANK_LINE.test(line)) {
      i += 1;
      continue;
    }

    // 2. Fenced code block (excluded)
    const fence = isFenceOpen(line);
    if (fence !== null) {
      i += 1;
      while (i < lines.length && !isFenceClose(lines[i] ?? "", fence.char, fence.length)) {
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      continue;
    }

    // 3. Indented code block (excluded)
    if (INDENTED_CODE.test(line)) {
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        if (INDENTED_CODE.test(nextLine) || BLANK_LINE.test(nextLine)) {
          i += 1;
        } else {
          break;
        }
      }
      continue;
    }

    // 4. ATX heading (excluded)
    if (ATX_HEADING.test(line)) {
      i += 1;
      continue;
    }

    // 5. Thematic break (excluded)
    if (THEMATIC_BREAK.test(line)) {
      i += 1;
      continue;
    }

    // 6. HTML block (excluded)
    const htmlType = matchHtmlBlockStart(line, true);
    if (htmlType > 0) {
      i = skipHtmlBlock(lines, i, htmlType);
      continue;
    }

    // 7. Link reference definition (excluded from summary text)
    const definition = LINK_REF_DEF.exec(line);
    if (definition !== null) {
      const label = normalizeReferenceLabel(definition[1] ?? "");
      if (label.length > 0) {
        referenceLabels.add(label);
        i += 1;
        continue;
      }
    }

    // 8. Blockquote (recursively extract)
    if (BLOCKQUOTE_LINE.test(line)) {
      const innerLines: string[] = [];
      while (i < lines.length) {
        const bqMatch = BLOCKQUOTE_LINE.exec(lines[i] ?? "");
        if (!bqMatch) {
          break;
        }
        innerLines.push(bqMatch[1] ?? "");
        i += 1;
      }
      extractBlocksToChunks(innerLines, rawChunks, referenceLabels);
      continue;
    }

    // 9. List item (recursively extract)
    const listMatch = LIST_ITEM_START.exec(line);
    if (listMatch) {
      const indentWidth =
        (listMatch[1]?.length ?? 0) + (listMatch[2]?.length ?? 0) + (listMatch[3]?.length ?? 0);
      const firstContent = (listMatch[4] ?? "").replace(TASK_LIST_PREFIX, "");
      const itemLines: string[] = [firstContent];
      i += 1;

      while (i < lines.length) {
        const nextLine = lines[i] ?? "";
        if (BLANK_LINE.test(nextLine)) {
          // Include blank line only if followed by indented continuation.
          let lookahead = i + 1;
          while (lookahead < lines.length && BLANK_LINE.test(lines[lookahead] ?? "")) {
            lookahead += 1;
          }
          const afterBlank = lines[lookahead];
          if (
            afterBlank !== undefined &&
            countLeadingIndent(afterBlank) >= Math.max(2, indentWidth)
          ) {
            itemLines.push("");
            i += 1;
            continue;
          }
          break;
        }

        const leading = countLeadingIndent(nextLine);
        if (leading >= Math.max(2, indentWidth)) {
          itemLines.push(stripLeadingIndent(nextLine, Math.max(2, indentWidth)));
          i += 1;
          continue;
        }

        if (isBlockInterrupt(nextLine)) {
          break;
        }

        itemLines.push(nextLine.trimStart());
        i += 1;
      }

      extractBlocksToChunks(itemLines, rawChunks, referenceLabels);
      continue;
    }

    // 10. GFM table (keep cells separate for whitespace normalization)
    if (isTableStart(lines, i)) {
      rawChunks.push(...splitTableRow(line));
      i += 2;

      while (i < lines.length) {
        const rowLine = lines[i] ?? "";
        if (BLANK_LINE.test(rowLine) || !rowLine.includes("|") || isBlockInterrupt(rowLine)) {
          break;
        }

        let row = rowLine;
        i += 1;
        let end = findInlineCommentContinuation(row, lines, i);
        while (end > i) {
          row += "\n" + lines.slice(i, end).join("\n");
          i = end;
          end = findInlineCommentContinuation(row, lines, i);
        }

        rawChunks.push(...splitTableRow(row));
      }
      continue;
    }

    // 11. Paragraph (or Setext heading if followed by === / ---)
    const paraLines: string[] = [line];
    i += 1;
    let isSetextHeading = false;

    while (i < lines.length) {
      const nextLine = lines[i] ?? "";
      const isUnderline = SETEXT_UNDERLINE.test(nextLine);
      if (isUnderline || isTableStart(lines, i) || isBlockInterrupt(nextLine)) {
        const end = findInlineCommentContinuation(paraLines.join("\n"), lines, i);
        if (end > i) {
          while (i < end) {
            paraLines.push(lines[i] ?? "");
            i += 1;
          }
          continue;
        }
        if (isUnderline) {
          isSetextHeading = true;
          i += 1;
        }
        break;
      }
      paraLines.push(nextLine);
      i += 1;
    }

    if (!isSetextHeading) {
      rawChunks.push(paraLines.join("\n"));
    }
  }
}

function countLeadingIndent(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === " ") {
      width += 1;
    } else if (ch === "\t") {
      width += 4 - (width % 4);
    } else {
      break;
    }
  }
  return width;
}

function stripLeadingIndent(line: string, targetWidth: number): string {
  let width = 0;
  let i = 0;
  while (i < line.length && width < targetWidth) {
    const ch = line[i];
    if (ch === " ") {
      width += 1;
      i += 1;
    } else if (ch === "\t") {
      const tabAdvance = 4 - (width % 4);
      width += tabAdvance;
      i += 1;
      if (width > targetWidth) {
        return " ".repeat(width - targetWidth) + line.slice(i);
      }
    } else {
      break;
    }
  }
  return line.slice(i);
}

function countRun(text: string, start: number, char: string): number {
  let i = start;
  while (i < text.length && text[i] === char) {
    i += 1;
  }
  return i;
}

function findClosingBackticks(text: string, start: number, length: number): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === "`") {
      const end = countRun(text, i, "`");
      if (end - i === length) {
        return i;
      }
      i = end;
    } else {
      i += 1;
    }
  }
  return -1;
}

function findMatchingBracket(text: string, openBracketIndex: number): number {
  let depth = 0;
  let i = openBracketIndex;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const runEnd = countRun(text, i, "`");
      const closeTicks = findClosingBackticks(text, runEnd, runEnd - i);
      i = closeTicks !== -1 ? closeTicks + (runEnd - i) : runEnd;
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function findLinkDestinationEnd(text: string, openParenIndex: number): number {
  let depth = 0;
  let i = openParenIndex;
  let inQuote: string | null = null;
  let inAngle = false;

  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (inQuote !== null) {
      if (ch === inQuote) {
        inQuote = null;
      }
      i += 1;
      continue;
    }
    if (inAngle) {
      if (ch === ">") {
        inAngle = false;
      } else if (ch === "\n") {
        return -1;
      }
      i += 1;
      continue;
    }
    if (ch === "<") {
      inAngle = true;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

interface ParsedHtmlTag {
  readonly kind: "open" | "close" | "self_closing" | "comment" | "other";
  readonly tagName: string;
  readonly endIndex: number; // exclusive
}

function parseHtmlConstruct(text: string, start: number): ParsedHtmlTag | null {
  if (text[start] !== "<") {
    return null;
  }

  // HTML comment <!-- ... -->
  if (text.startsWith("<!--", start)) {
    const closeIdx = text.indexOf("-->", start + 4);
    if (closeIdx !== -1) {
      return { kind: "comment", tagName: "", endIndex: closeIdx + 3 };
    }
    return null;
  }

  // Processing instruction <? ... ?>
  if (text.startsWith("<?", start)) {
    const closeIdx = text.indexOf("?>", start + 2);
    if (closeIdx !== -1) {
      return { kind: "other", tagName: "", endIndex: closeIdx + 2 };
    }
    return null;
  }

  // CDATA <![CDATA[ ... ]]>
  if (text.startsWith("<![CDATA[", start)) {
    const closeIdx = text.indexOf("]]>", start + 9);
    if (closeIdx !== -1) {
      return { kind: "other", tagName: "", endIndex: closeIdx + 3 };
    }
    return null;
  }

  // Declaration <!DOCTYPE ...>
  if (/^<![A-Za-z]/.test(text.slice(start, start + 3))) {
    const closeIdx = text.indexOf(">", start + 2);
    if (closeIdx !== -1) {
      return { kind: "other", tagName: "", endIndex: closeIdx + 1 };
    }
    return null;
  }

  // Closing tag </tagName>
  const closeTagMatch = /^<\/([A-Za-z][A-Za-z0-9-]*)[ \t\n]*>/.exec(text.slice(start));
  if (closeTagMatch) {
    return {
      kind: "close",
      tagName: (closeTagMatch[1] ?? "").toLowerCase(),
      endIndex: start + closeTagMatch[0].length,
    };
  }

  // Opening or self-closing tag <tagName ...>
  const openTagMatch =
    /^<([A-Za-z][A-Za-z0-9-]*)(?:[\s]+(?:[A-Za-z_:][A-Za-z0-9_.:-]*(?:[\s]*=[\s]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?))*[\s]*(\/?)>/.exec(
      text.slice(start),
    );
  if (openTagMatch) {
    const tagName = (openTagMatch[1] ?? "").toLowerCase();
    const isSelfClosing = openTagMatch[2] === "/" || HTML_VOID_TAGS.has(tagName);
    return {
      kind: isSelfClosing ? "self_closing" : "open",
      tagName,
      endIndex: start + openTagMatch[0].length,
    };
  }

  return null;
}

function findMatchingHtmlCloseEnd(text: string, start: number, tagName: string): number {
  let depth = 1;
  let i = start;

  while (i < text.length) {
    if (text[i] === "<") {
      const parsed = parseHtmlConstruct(text, i);
      if (parsed) {
        if (parsed.kind === "open" && parsed.tagName === tagName) {
          depth += 1;
        } else if (parsed.kind === "close" && parsed.tagName === tagName) {
          depth -= 1;
          if (depth === 0) {
            return parsed.endIndex;
          }
        }
        i = parsed.endIndex;
        continue;
      }
    }
    i += 1;
  }

  return -1;
}

function parseAutolink(text: string, start: number): { label: string; endIndex: number } | null {
  const uriMatch = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/.exec(text.slice(start));
  if (uriMatch) {
    return {
      label: uriMatch[1] ?? "",
      endIndex: start + uriMatch[0].length,
    };
  }
  const emailMatch = /^<([a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)>/.exec(
    text.slice(start),
  );
  if (emailMatch) {
    return {
      label: emailMatch[1] ?? "",
      endIndex: start + emailMatch[0].length,
    };
  }
  return null;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

function findClosingDelimiter(text: string, start: number, delimiter: string): number {
  const len = delimiter.length;
  const isUnderscore = delimiter[0] === "_";
  let i = start;

  while (i <= text.length - len) {
    const ch = text[i] ?? "";
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const runEnd = countRun(text, i, "`");
      const closeTicks = findClosingBackticks(text, runEnd, runEnd - i);
      i = closeTicks !== -1 ? closeTicks + (runEnd - i) : runEnd;
      continue;
    }
    if (text.startsWith("<!--", i)) {
      const comment = parseHtmlConstruct(text, i);
      if (comment !== null) {
        i = comment.endIndex;
        continue;
      }
    }
    if (text.startsWith(delimiter, i)) {
      const prev = text[i - 1];
      const next = text[i + len];
      const validEnd =
        prev !== undefined && !/\s/.test(prev) && (!isUnderscore || !isWordChar(next));
      if (validEnd) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function extractInlineText(source: string, referenceLabels: ReadonlySet<string>): string {
  let out = "";
  let i = 0;

  while (i < source.length) {
    const ch = source[i] ?? "";

    // 1. Backslash escape
    if (ch === "\\" && i + 1 < source.length) {
      const next = source[i + 1] ?? "";
      if (next === "\n") {
        out += " ";
        i += 2;
        continue;
      }
      if (ASCII_PUNCTUATION.test(next)) {
        out += next;
        i += 2;
        continue;
      }
    }

    // 2. Inline code span (excluded)
    if (ch === "`") {
      const runEnd = countRun(source, i, "`");
      const runLen = runEnd - i;
      const closeIdx = findClosingBackticks(source, runEnd, runLen);
      if (closeIdx !== -1) {
        i = closeIdx + runLen;
        continue;
      }
      out += source.slice(i, runEnd);
      i = runEnd;
      continue;
    }

    // 3. Autolink or inline HTML
    if (ch === "<") {
      const autolink = parseAutolink(source, i);
      if (autolink !== null) {
        out += autolink.label;
        i = autolink.endIndex;
        continue;
      }

      const html = parseHtmlConstruct(source, i);
      if (html !== null) {
        if (html.kind === "open") {
          const closeEnd = findMatchingHtmlCloseEnd(source, html.endIndex, html.tagName);
          i = closeEnd !== -1 ? closeEnd : html.endIndex;
        } else {
          i = html.endIndex;
        }
        continue;
      }
    }

    // 4. Links and images
    const isImage = ch === "!" && source[i + 1] === "[";
    if (ch === "[" || isImage) {
      const openBracket = isImage ? i + 1 : i;
      const closeBracket = findMatchingBracket(source, openBracket);
      if (closeBracket !== -1) {
        const label = source.slice(openBracket + 1, closeBracket);
        const suffixStart = closeBracket + 1;
        if (source[suffixStart] === "(") {
          const closeParen = findLinkDestinationEnd(source, suffixStart);
          if (closeParen !== -1) {
            out += extractInlineText(label, referenceLabels);
            i = closeParen + 1;
            continue;
          }
        } else if (source[suffixStart] === "[") {
          const refClose = findMatchingBracket(source, suffixStart);
          if (refClose !== -1) {
            const reference = source.slice(suffixStart + 1, refClose);
            const referenceLabel = normalizeReferenceLabel(reference || label);
            if (referenceLabels.has(referenceLabel)) {
              out += extractInlineText(label, referenceLabels);
              i = refClose + 1;
              continue;
            }
          }
        }
      }
    }

    // 5. Emphasis / strong / strikethrough
    if (ch === "*" || ch === "_" || ch === "~") {
      const tripleDelim = source.slice(i, i + 3);
      const doubleDelim = source.slice(i, i + 2);
      const delimiter =
        tripleDelim === "***" || tripleDelim === "___"
          ? tripleDelim
          : doubleDelim === "**" || doubleDelim === "__" || doubleDelim === "~~"
            ? doubleDelim
            : ch === "~"
              ? ""
              : ch;

      if (delimiter.length > 0) {
        const isUnderscore = delimiter[0] === "_";
        const prev = source[i - 1];
        const next = source[i + delimiter.length];
        const validStart =
          next !== undefined && !/\s/.test(next) && (!isUnderscore || !isWordChar(prev));

        if (validStart) {
          const closeIdx = findClosingDelimiter(source, i + delimiter.length, delimiter);
          if (closeIdx !== -1) {
            out += extractInlineText(source.slice(i + delimiter.length, closeIdx), referenceLabels);
            i = closeIdx + delimiter.length;
            continue;
          }
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}
