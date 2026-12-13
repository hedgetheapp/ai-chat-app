export interface ValidatedLinkUrl {
  readonly href: string;
  readonly isExternal: boolean;
}

const DEFAULT_FALLBACK_ORIGIN = "https://app.invalid";
// biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を含む URL を明示的に拒否するため必須
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const EXPLICIT_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * 実行時の基準オリジンを返す。SSR／テスト等で window が無い場合はフォールバックを使う。
 */
export function resolveDefaultBaseUrl(): string {
  if (typeof window !== "undefined" && window.location?.origin) {
    const origin = window.location.origin;
    if (origin.startsWith("http://") || origin.startsWith("https://")) {
      return origin;
    }
  }
  return DEFAULT_FALLBACK_ORIGIN;
}

/**
 * B4s1 §1.6 のリンク URL 検証・解決規則を適用する。
 *
 * - 制御文字を含む URL、空 URL、解析不能な URL、スキーム省略の別ホスト（`//...` や `\\...`）は拒否（null）
 * - 許可は `https:`・`http:` の絶対 URL と、同一オリジンに解決される相対 URL・フラグメントのみ
 * - `javascript:`・`data:`・`vbscript:`・`file:`・`blob:` 等はすべて拒否
 * - 外部リンク（別オリジン）には `isExternal: true` を返す
 */
export function validateAndResolveLinkUrl(
  rawUrl: string,
  baseUrl: string = resolveDefaultBaseUrl(),
): ValidatedLinkUrl | null {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return null;
  }

  // 制御文字（タブ・改行・NUL 等）を含む URL は即拒否
  if (CONTROL_CHAR_PATTERN.test(rawUrl)) {
    return null;
  }

  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // スキーム省略のネットワークパス参照（//host や \host、/\host 等）を拒否
  if (trimmed.startsWith("//") || trimmed.startsWith("\\") || trimmed.startsWith("/\\")) {
    return null;
  }

  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return null;
  }

  if (base.protocol !== "http:" && base.protocol !== "https:") {
    return null;
  }

  let resolved: URL;
  try {
    resolved = new URL(trimmed, base);
  } catch {
    return null;
  }

  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
    return null;
  }

  // 明示的な http(s): スキームが無い入力（相対 URL・フラグメント等）は同一オリジン解決のみ許可
  const hasExplicitScheme = EXPLICIT_SCHEME_PATTERN.test(trimmed);
  if (!hasExplicitScheme && resolved.origin !== base.origin) {
    return null;
  }

  return {
    href: resolved.href,
    isExternal: resolved.origin !== base.origin,
  };
}
