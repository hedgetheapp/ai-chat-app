/**
 * 宛先の正規化（U-23 契約：順序保持・重複除去・1〜32件）。
 * コンポーザと送信箱 recorder の双方が保存前にこの検証を通す。
 */
import type { OutboxRecipient } from "./types";

export const MAX_RECIPIENTS = 32;

/** 順序を保ったまま重複を取り除く。 */
export function dedupeRecipientIds(ids: readonly string[]): readonly string[] {
  return [...new Set(ids)];
}

/**
 * 宛先配列を重複除去し、件数が 1〜32 件に収まる場合だけ正規化済み配列を返す。
 * 空・上限超過・不正な member_id を含む場合は null。
 */
export function normalizeRecipients(
  recipients: readonly OutboxRecipient[],
): readonly OutboxRecipient[] | null {
  if (!Array.isArray(recipients) || recipients.length === 0) {
    return null;
  }
  const seen = new Set<string>();
  const normalized: OutboxRecipient[] = [];
  for (const recipient of recipients) {
    const memberId = recipient?.member_id;
    if (!memberId || memberId.trim().length === 0) {
      return null;
    }
    if (seen.has(memberId)) continue;
    seen.add(memberId);
    normalized.push({ member_id: memberId });
  }
  if (normalized.length === 0 || normalized.length > MAX_RECIPIENTS) {
    return null;
  }
  return normalized;
}
