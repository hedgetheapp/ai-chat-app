// 位置も含む発行票。DBへの書き込みなし。鍵はMCP専用のWorker secretのみ。
// 認可の代替ではない。呼出側は毎回D1から主体・許可範囲・対象版を再評価する。
export class PageKeyUnavailable extends Error {}
const utf8 = new TextEncoder();

export function pageKeyLoader(secret: unknown): () => Promise<CryptoKey> {
  // 遅延import。単一HTTP要求中だけ共有し、isolateやDBに状態を残さない。
  let pending: Promise<CryptoKey> | undefined;
  return () => {
    if (typeof secret !== "string" || !/^[0-9a-fA-F]{64}$/.test(secret)) {
      throw new PageKeyUnavailable();
    }
    if (pending) return pending;
    const bytes = Uint8Array.from({ length: 32 }, (_, i) =>
      Number.parseInt(secret.slice(2 * i, 2 * i + 2), 16),
    );
    pending = crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
      "verify",
    ]);
    return pending;
  };
}

function message(payload: string) {
  return utf8.encode("ai-chat-app/mcp/read-page/v2:" + payload);
}

export async function sealPage(key: CryptoKey, payload: string): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, message(payload)));
  const hex = Array.from(sig, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `r2.${payload}.${hex}`;
}

export async function openPage(key: CryptoKey, raw: string): Promise<string | null> {
  if (raw.length > 8192) return null;
  const match = /^r2\.([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/.exec(raw);
  if (!match) return null;
  const payload = match[1]!;
  const hex = match[2]!;
  const sig = Uint8Array.from({ length: 32 }, (_, i) =>
    Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16),
  );
  return (await crypto.subtle.verify("HMAC", key, sig, message(payload))) ? payload : null;
}
