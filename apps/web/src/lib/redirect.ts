/**
 * 戻り先パス（redirect / returnTo）を検証する共通ヘルパー（T-21 設計判断 4、I-5 で強化）。
 * 同一 Origin の相対パスのみ許可し、それ以外は破棄して undefined を返す。
 * 通常リンク（href）とルーター遷移の両方に、同じ検証済み値を渡すこと。
 *
 * 許可条件（すべて満たすこと）:
 * - string であること
 * - "/" で始まること
 * - "//" で始まらないこと（プロトコル相対 URL の拒否）
 * - バックスラッシュ "\\" を含まないこと
 * - "://" を含まないこと（スキーム付き URL の拒否）
 * - 制御文字・空白を含まないこと（URL 解釈で意味が変わる曖昧な入力の拒否）
 * - 信頼する基準 URL で解決した結果の Origin が基準と一致すること
 * - 解決後の正規化表現（パス＋検索条件＋フラグメント）が入力と完全一致すること
 *   （正規化で意味の変わる入力は、書き換えて通さず破棄する）
 */
const REDIRECT_BASE_ORIGIN = "https://app.invalid";

/** 制御文字（U+0000–U+0020）と DEL（U+007F）を含むか */
function containsControlOrSpace(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function sanitizeRelativeRedirect(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  if (!raw.startsWith("/") || raw.startsWith("//")) {
    return undefined;
  }
  if (raw.includes("\\") || raw.includes("://")) {
    return undefined;
  }
  if (containsControlOrSpace(raw)) {
    return undefined;
  }

  let resolved: URL;
  try {
    resolved = new URL(raw, `${REDIRECT_BASE_ORIGIN}/`);
  } catch {
    return undefined;
  }
  if (resolved.origin !== REDIRECT_BASE_ORIGIN) {
    return undefined;
  }
  const normalized = `${resolved.pathname}${resolved.search}${resolved.hash}`;
  if (normalized !== raw) {
    return undefined;
  }
  return raw;
}
