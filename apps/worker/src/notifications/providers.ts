import type { PushSubscriptionInput } from "@ai-chat-app/shared";

// Worker secrets and trusted deployment configuration. Never accept provider
// origins, OAuth configuration or VAPID credentials from a request body.
export type NotificationEnv = {
  APP_DB: D1Database;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  WEB_PUSH_ORIGINS?: string;
  FCM_PROJECT_ID?: string;
  FCM_CLIENT_EMAIL?: string;
  FCM_PRIVATE_KEY?: string;
  FCM_TOKEN_URI?: string;
  FCM_SCOPE?: string;
  FCM_API_ORIGIN?: string;
};

export type Payload = { title: string; body: string; target_path: string };
type Subscription = PushSubscriptionInput & { id: string };

const encoder = new TextEncoder();
const bytes = (value: string) => encoder.encode(value);
const encode = (data: Uint8Array) =>
  btoa(String.fromCharCode(...data))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const decode = (value: string) =>
  Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

async function signJwt(alg: "ES256" | "RS256", key: CryptoKey, claims: object) {
  const part = (data: object) => encode(bytes(JSON.stringify(data)));
  const input = `${part({ alg, typ: "JWT" })}.${part(claims)}`;
  const algorithm = alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : "RSASSA-PKCS1-v1_5";
  const signature = await crypto.subtle.sign(algorithm, key, bytes(input));
  return `${input}.${encode(new Uint8Array(signature))}`;
}

async function hkdf(secret: ArrayBuffer, salt: Uint8Array, info: Uint8Array, bits: number) {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bits);
}

// RFC 8291: ephemeral ECDH key per message, separate from the VAPID signing key.
async function encryptWebPush(p256dh: string, auth: string, payload: Payload) {
  const plain = bytes(JSON.stringify(payload));
  const receiver = decode(p256dh);
  const secret = decode(auth);
  if (plain.length > 3993 || receiver.length !== 65 || secret.length !== 16) {
    throw new Error("Invalid push record");
  }
  const algorithm = { name: "ECDH", namedCurve: "P-256" };
  const peer = await crypto.subtle.importKey("raw", receiver, algorithm, false, []);
  const pair = (await crypto.subtle.generateKey(algorithm, true, ["deriveBits"])) as CryptoKeyPair;
  const sender = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  const agreement = { name: "ECDH", public: peer };
  const shared = await crypto.subtle.deriveBits(agreement, pair.privateKey, 256);
  const info = new Uint8Array([...bytes("WebPush: info\0"), ...receiver, ...sender]);
  const ikm = await hkdf(shared, secret, info, 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, bytes("Content-Encoding: aes128gcm\0"), 128);
  const iv = await hkdf(ikm, salt, bytes("Content-Encoding: nonce\0"), 96);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const record = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new Uint8Array([...plain, 2]),
  );
  // RFC 8188 header: salt, rs=4096 (network order), key length and key.
  return new Uint8Array([
    ...salt,
    0,
    0,
    16,
    0,
    sender.length,
    ...sender,
    ...new Uint8Array(record),
  ]);
}

function post(url: string, headers: Record<string, string>, body: string | Uint8Array) {
  return fetch(url, {
    method: "POST",
    headers,
    body,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
}

async function sendWebPush(
  env: NotificationEnv,
  sub: Extract<Subscription, { channel: "web_push" }>,
  payload: Payload,
  now: number,
) {
  const {
    VAPID_PUBLIC_KEY: publicKey,
    VAPID_PRIVATE_KEY: d,
    VAPID_SUBJECT: subject,
    WEB_PUSH_ORIGINS,
  } = env;
  if (!publicKey || !d || !subject || !WEB_PUSH_ORIGINS) return null;
  const url = new URL(sub.endpoint);
  // A subscription is user-controlled. Only send to configured HTTPS push services.
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !WEB_PUSH_ORIGINS.split(",").some((origin) => origin.trim() === url.origin)
  ) {
    throw new Error("Untrusted push origin");
  }
  const raw = decode(publicKey);
  if (raw.length !== 65 || raw[0] !== 4) throw new Error("Invalid VAPID key");
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: encode(raw.slice(1, 33)), y: encode(raw.slice(33)), d },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const token = await signJwt("ES256", key, { aud: url.origin, exp: now + 3600, sub: subject });
  return post(
    url.href,
    {
      Authorization: `vapid t=${token}, k=${publicKey}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "3600",
    },
    await encryptWebPush(sub.p256dh, sub.auth, payload),
  );
}

async function authorizeFcm(env: NotificationEnv, now: number) {
  const {
    FCM_PROJECT_ID: project,
    FCM_CLIENT_EMAIL: iss,
    FCM_PRIVATE_KEY: pem,
    FCM_TOKEN_URI: aud,
    FCM_SCOPE: scope,
    FCM_API_ORIGIN: origin,
  } = env;
  if (!project || !iss || !pem || !aud || !scope || !origin) return null;
  if (
    new URL(aud).protocol !== "https:" ||
    new URL(origin).protocol !== "https:" ||
    new URL(origin).origin !== origin
  )
    throw new Error("Invalid provider configuration");
  const der = decode(
    pem.replaceAll("\\n", "").replace(/-----(?:BEGIN|END) PRIVATE KEY-----|\s/g, ""),
  );
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const assertion = await signJwt("RS256", key, { iss, scope, aud, iat: now, exp: now + 3600 });
  const response = await post(
    aud,
    { "Content-Type": "application/x-www-form-urlencoded" },
    new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
  );
  if (!response.ok) throw new Error("FCM authorization failed");
  const { access_token } = await response.json<{ access_token?: string }>();
  if (!access_token) throw new Error("Missing access token");
  return {
    token: access_token,
    url: `${origin}/v1/projects/${encodeURIComponent(project)}/messages:send`,
  };
}

export async function sendPush(
  env: NotificationEnv,
  userId: string,
  payload: Payload,
  now: number,
) {
  const { results } = await env.APP_DB.prepare(
    "SELECT id, channel, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?",
  )
    .bind(userId)
    .all<Subscription>();
  const seconds = Math.floor(now / 1000);
  let fcm: ReturnType<typeof authorizeFcm> | undefined;
  const sent: string[] = [];
  let skipped = 0;
  let failed = 0;
  for (const sub of results) {
    try {
      let response: Response | null;
      if (sub.channel === "web_push") {
        response = await sendWebPush(env, sub, payload, seconds);
      } else {
        fcm ??= authorizeFcm(env, seconds);
        const auth = await fcm;
        response =
          auth &&
          (await post(
            auth.url,
            {
              Authorization: `Bearer ${auth.token}`,
              "Content-Type": "application/json",
            },
            JSON.stringify({
              message: {
                token: sub.endpoint,
                notification: { title: payload.title, body: payload.body },
                data: { target_path: payload.target_path },
              },
            }),
          ));
      }
      if (!response) skipped++;
      else if (response.ok) sent.push(sub.id);
      else failed++;
    } catch {
      // Provider errors may contain the destination or credentials.
      failed++;
    }
  }
  if (sent.length) {
    await env.APP_DB.prepare(
      "UPDATE push_subscriptions SET last_used_at = ? WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))",
    )
      .bind(new Date(now).toISOString(), userId, JSON.stringify(sent))
      .run();
  }
  const counts = { sent: sent.length, skipped, failed };
  if (skipped || !results.length) {
    console.info("notification_noop", {
      reason: skipped ? "missing_config" : "no_subscriptions",
      skipped,
    });
  }
  if (failed) console.warn("notification_delivery_failed", { failed });
  return counts;
}
