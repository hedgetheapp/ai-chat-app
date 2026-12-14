/**
 * 戻り先パス（redirect / returnTo）を検証する共通ヘルパー（T-21 設計判断 4）。
 * 同一 Origin の相対パスのみ許可し、それ以外は破棄して undefined を返す。
 *
 * 許可条件:
 * - string であること
 * - "/" で始まること
 * - "//" で始まらないこと（プロトコル相対 URL の拒否）
 * - バックスラッシュ "\\" を含まないこと
 * - "://" を含まないこと（スキーム付き URL の拒否）
 */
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
  return raw;
}
