/**
 * 目次のページ分割カーソル（設計案 §6.6）。
 *
 * カーソルは不透明値としてクライアントへ渡すが、サーバーは中身を信用しない。
 * 復号した値は「どこまで返したか」の位置を示すためだけに使い、主体・範囲・版は
 * 毎ページ D1 から引き直して再検証する（§6.6・RM-16）。
 */

const CURSOR_VERSION = 1;

export type IndexCursor = {
  v: typeof CURSOR_VERSION;
  /** 続きを返す対象種別。 */
  object_type: string;
  /** 直前ページ最後の項目の並び替えキー。 */
  sort: string;
  /** 直前ページ最後の項目の ID。 */
  id: string;
  /** 直前ページで使った project_id 絞り込み（再検証する）。 */
  project_id: string | null;
  /** 直前ページで使った object_types（再検証する）。 */
  object_types: string[];
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    return null;
  }
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const withPadding = padded + "=".repeat((4 - (padded.length % 4)) % 4);
  try {
    const binary = atob(withPadding);
    const bytes = new Uint8Array(binary.length);
    for (const [index, char] of [...binary].entries()) {
      bytes[index] = char.charCodeAt(0);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function encodeIndexCursor(cursor: IndexCursor): string {
  return bytesToBase64Url(encoder.encode(JSON.stringify(cursor)));
}

export function decodeIndexCursor(value: string): IndexCursor | null {
  const bytes = base64UrlToBytes(value);
  if (bytes === null) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const {
    v,
    object_type: objectType,
    sort,
    id,
    project_id: projectId,
    object_types: types,
  } = record;

  if (
    v !== CURSOR_VERSION ||
    typeof objectType !== "string" ||
    typeof sort !== "string" ||
    typeof id !== "string" ||
    (projectId !== null && typeof projectId !== "string") ||
    !Array.isArray(types) ||
    !types.every((entry) => typeof entry === "string")
  ) {
    return null;
  }

  return {
    v: CURSOR_VERSION,
    object_type: objectType,
    sort,
    id,
    project_id: projectId,
    object_types: types as string[],
  };
}

export function newIndexCursor(cursor: Omit<IndexCursor, "v">): IndexCursor {
  return { v: CURSOR_VERSION, ...cursor };
}
