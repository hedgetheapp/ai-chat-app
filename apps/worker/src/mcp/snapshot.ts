import { defaultWebCryptoSha256Hex } from "@ai-chat-app/shared";
import type { McpSnapshot, McpSnapshotObject } from "./types";

/**
 * キー順を固定した JSON 文字列。指紋の計算を実行環境や列挙順に依存させないために使う。
 * 値は JSON で表現できるもの（文字列・数値・真偽値・null・配列・オブジェクト）だけを渡す。
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }

  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));

  return `{${entries
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`)
    .join(",")}}`;
}

/** 内容指紋。対象の中身（本文を含めない目次項目など）から決める。 */
export async function fingerprintOf(value: unknown): Promise<string> {
  return defaultWebCryptoSha256Hex(canonicalJson(value));
}

/**
 * スナップショットを組み立てる（§4.2）。
 * `snapshot_id` は DB に行を作らず、対象 ID と版と内容指紋の組から決める。
 * 同じ内容と版の組に対しては常に同じ識別子になる。
 */
export async function buildSnapshot(objects: McpSnapshotObject[]): Promise<McpSnapshot> {
  const ordered = [...objects].sort((left, right) => {
    if (left.type !== right.type) {
      return left.type < right.type ? -1 : 1;
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  const digest = await defaultWebCryptoSha256Hex(
    canonicalJson(
      ordered.map((object) => ({
        type: object.type,
        id: object.id,
        version: object.version,
        fingerprint: object.fingerprint,
      })),
    ),
  );

  return { snapshot_id: `snap_${digest}`, objects: ordered };
}
