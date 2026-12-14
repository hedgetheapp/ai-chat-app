import { TOKYO_TIME_ZONE } from "@ai-chat-app/shared";

/**
 * 利用者のブラウザ／実行環境のタイムゾーンを Intl API で検出する。
 * 検出不能時は `Asia/Tokyo` にフォールバックする。
 */
export function detectUserTimeZone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return resolved && resolved.length > 0 ? resolved : TOKYO_TIME_ZONE;
  } catch {
    return TOKYO_TIME_ZONE;
  }
}
