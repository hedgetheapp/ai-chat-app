import { z } from "zod";
import {
  type MessageDeliveryStatus,
  MessageDeliveryStatusSchema,
  type MessageSenderType,
  MessageSenderTypeSchema,
} from "./enums.js";

/**
 * H_0 = empty（基本設計 §2.3 #3）
 */
export const EMPTY_HISTORY_FINGERPRINT = "" as const;

export interface HistoryEligibilitySubject {
  readonly sender_type: MessageSenderType;
  readonly delivery_status: MessageDeliveryStatus;
}

export const HistoryMessageSchema = z.object({
  id: z.string().min(1),
  turn_seq: z.number().int().nonnegative(),
  server_seq: z.number().int().nonnegative(),
  sender_type: MessageSenderTypeSchema,
  sender_member_id: z.string().min(1).nullable(),
  delivery_status: MessageDeliveryStatusSchema,
  content_md: z.string(),
});

export type HistoryMessage = z.infer<typeof HistoryMessageSchema>;

export type HistoryFingerprintEntry = Pick<
  HistoryMessage,
  "id" | "turn_seq" | "sender_type" | "sender_member_id" | "delivery_status" | "content_md"
>;

export type Sha256HexFn = (input: string) => Promise<string> | string;

export interface HistoryFingerprintOptions {
  /**
   * SHA-256（小文字64桁 hex）計算関数の注入先。
   * 省略時は Web Crypto API（globalThis.crypto.subtle.digest("SHA-256", ...)）を使用する。
   */
  readonly sha256Hex?: Sha256HexFn;
}

/**
 * 履歴採録ルールの共通述語（基本設計 §2.3 #3 / B4 節2 §2.4 / B5 §5）。
 * 境界計算・履歴取得・履歴指紋計算（再利用判定）の 3 か所すべてでこの同一述語を使用する。
 *
 * (sender_type = 'user' AND delivery_status = 'accepted')
 * OR (sender_type = 'ai_member' AND delivery_status = 'completed')
 */
export function isHistoryEligible(message: HistoryEligibilitySubject): boolean {
  return (
    (message.sender_type === "user" && message.delivery_status === "accepted") ||
    (message.sender_type === "ai_member" && message.delivery_status === "completed")
  );
}

/**
 * 初回 claim 時の `history_cutoff_server_seq` を算出する（基本設計 §2.3 #3）。
 * 同一会話内で `turn_seq < targetTurnSeq` かつ `history_eligible` を満たす最大 `server_seq`（先行なしなら 0）。
 */
export function computeHistoryCutoffServerSeq(
  messages: readonly Pick<
    HistoryMessage,
    "turn_seq" | "server_seq" | "sender_type" | "delivery_status"
  >[],
  targetTurnSeq: number,
): number {
  let maxServerSeq = 0;
  for (const message of messages) {
    if (message.turn_seq < targetTurnSeq && isHistoryEligible(message)) {
      if (message.server_seq > maxServerSeq) {
        maxServerSeq = message.server_seq;
      }
    }
  }
  return maxServerSeq;
}

function compareByTurnAndServerSeq(
  a: Pick<HistoryMessage, "turn_seq" | "server_seq">,
  b: Pick<HistoryMessage, "turn_seq" | "server_seq">,
): number {
  if (a.turn_seq !== b.turn_seq) {
    return a.turn_seq - b.turn_seq;
  }
  return a.server_seq - b.server_seq;
}

/**
 * `base_history_fingerprint` の対象となる先行確定履歴を抽出する（基本設計 §2.3 #3）。
 * 条件: `turn_seq < cutoffTurnSeq AND server_seq <= cutoffServerSeq AND history_eligible`
 * 順序: `ORDER BY turn_seq ASC, server_seq ASC`
 */
export function selectBaseHistoryMessages<
  T extends Pick<HistoryMessage, "turn_seq" | "server_seq" | "sender_type" | "delivery_status">,
>(messages: readonly T[], cutoffTurnSeq: number, cutoffServerSeq: number): T[] {
  return messages
    .filter(
      (message) =>
        message.turn_seq < cutoffTurnSeq &&
        message.server_seq <= cutoffServerSeq &&
        isHistoryEligible(message),
    )
    .sort(compareByTurnAndServerSeq);
}

/**
 * Runner へ渡す `confirmed_history` を抽出する（基本設計 §2.3 #3）。
 * 条件: `(turn_seq < cutoffTurnSeq AND server_seq <= cutoffServerSeq AND history_eligible) OR id = currentMessageId`
 * 順序: `ORDER BY turn_seq ASC, server_seq ASC`
 */
export function selectConfirmedHistoryMessages<
  T extends Pick<
    HistoryMessage,
    "id" | "turn_seq" | "server_seq" | "sender_type" | "delivery_status"
  >,
>(
  messages: readonly T[],
  cutoffTurnSeq: number,
  cutoffServerSeq: number,
  currentMessageId: string,
): T[] {
  return messages
    .filter(
      (message) =>
        (message.turn_seq < cutoffTurnSeq &&
          message.server_seq <= cutoffServerSeq &&
          isHistoryEligible(message)) ||
        message.id === currentMessageId,
    )
    .sort(compareByTurnAndServerSeq);
}

/**
 * 履歴指紋の 1 件分の正規化表現 `canonical(id, turn_seq, sender_type, sender_member_id, sha256(content_md))` を生成する。
 */
export function formatCanonicalHistoryEntry(
  message: Pick<HistoryFingerprintEntry, "id" | "turn_seq" | "sender_type" | "sender_member_id">,
  contentSha256Hex: string,
): string {
  return JSON.stringify([
    message.id,
    message.turn_seq,
    message.sender_type,
    message.sender_member_id ?? null,
    contentSha256Hex,
  ]);
}

/**
 * 既存の履歴指紋 `baseFingerprint` に対し、追加メッセージ列を順序通りに連結して
 * 累積 SHA-256 履歴指紋を延長する（基本設計 §2.3 #3・#5 / B4 節2 §2.5）。
 *
 * `H_i = SHA-256(H_{i-1} || "\n" || canonical(id, turn_seq, sender_type, sender_member_id, sha256(content_md)))`
 */
export async function extendHistoryFingerprint(
  baseFingerprint: string,
  appendedMessages: readonly HistoryFingerprintEntry[],
  options?: HistoryFingerprintOptions,
): Promise<string> {
  const hashFn = options?.sha256Hex ?? defaultWebCryptoSha256Hex;
  let current = baseFingerprint;

  for (const message of appendedMessages) {
    if (!isHistoryEligible(message)) {
      throw new Error(
        `Ineligible message cannot be included in history fingerprint: id=${message.id}, sender_type=${message.sender_type}, delivery_status=${message.delivery_status}`,
      );
    }
    const contentHash = await hashFn(message.content_md);
    const canonical = formatCanonicalHistoryEntry(message, contentHash);
    current = await hashFn(`${current}\n${canonical}`);
  }

  return current;
}

/**
 * 順序付き採録履歴メッセージ列から累積 SHA-256 履歴指紋を算出する（基本設計 §2.3 #3）。
 * 0 件の場合は `H_0 = ""` を返す。
 */
export async function computeHistoryFingerprint(
  messages: readonly HistoryFingerprintEntry[],
  options?: HistoryFingerprintOptions,
): Promise<string> {
  return extendHistoryFingerprint(EMPTY_HISTORY_FINGERPRINT, messages, options);
}

/**
 * 会話メッセージ群と固定済み境界（`cutoffTurnSeq`, `cutoffServerSeq`）から
 * `base_history_fingerprint` を一括算出する。
 * 境界抽出・順序整列・採録判定に同一の `isHistoryEligible` を適用する。
 */
export async function computeBaseHistoryFingerprint(
  conversationMessages: readonly HistoryMessage[],
  cutoffTurnSeq: number,
  cutoffServerSeq: number,
  options?: HistoryFingerprintOptions,
): Promise<string> {
  const baseMessages = selectBaseHistoryMessages(
    conversationMessages,
    cutoffTurnSeq,
    cutoffServerSeq,
  );
  return computeHistoryFingerprint(baseMessages, options);
}

interface MinimalSubtleCrypto {
  digest(algorithm: "SHA-256", data: Uint8Array): Promise<ArrayBuffer>;
}

interface MinimalCryptoGlobal {
  readonly crypto?: {
    readonly subtle?: MinimalSubtleCrypto;
  };
}

/**
 * Web Crypto API を用いた SHA-256（小文字64桁 hex）実装。
 * ブラウザ・Cloudflare Workers・Node.js 22+ のいずれでも動作する。
 */
export async function defaultWebCryptoSha256Hex(input: string): Promise<string> {
  const subtle = (globalThis as MinimalCryptoGlobal).crypto?.subtle;
  if (!subtle) {
    throw new Error(
      "Web Crypto API (globalThis.crypto.subtle) is unavailable; provide a custom sha256Hex implementation.",
    );
  }
  const bytes = encodeUtf8(input);
  const digest = await subtle.digest("SHA-256", bytes);
  return bytesToLowerHex(new Uint8Array(digest));
}

/**
 * ランタイム非依存（TextEncoder 非依存）の純粋な UTF-8 エンコーダ。
 * サロゲートペアを 4 バイト UTF-8 に、孤立サロゲートを U+FFFD に変換する（WHATWG 準拠）。
 */
function encodeUtf8(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let codePoint = text.charCodeAt(i);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        codePoint = 0xfffd;
      }
    } else if (codePoint >= 0xdc00 && codePoint <= 0xdfff) {
      codePoint = 0xfffd;
    }

    if (codePoint <= 0x7f) {
      out.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      out.push(0xc0 | (codePoint >>> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      out.push(
        0xe0 | (codePoint >>> 12),
        0x80 | ((codePoint >>> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      out.push(
        0xf0 | (codePoint >>> 18),
        0x80 | ((codePoint >>> 12) & 0x3f),
        0x80 | ((codePoint >>> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

function bytesToLowerHex(bytes: Uint8Array): string {
  let result = "";
  for (let i = 0; i < bytes.length; i += 1) {
    result += (bytes[i] ?? 0).toString(16).padStart(2, "0");
  }
  return result;
}
