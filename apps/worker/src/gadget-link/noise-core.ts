// Internal symmetric state for Noise_XX_25519_AESGCM_SHA256. WebCrypto only.
export type Bytes = Uint8Array<ArrayBuffer>;
export const empty = new Uint8Array(0);
export function join(...a: Uint8Array[]): Bytes {
  const b = new Uint8Array(a.reduce((n, v) => n + v.length, 0));
  let p = 0;
  for (const x of a) {
    b.set(x, p);
    p += x.length;
  }
  return b;
}
export type Pair = { secret: CryptoKey; pub: Bytes };
export async function fresh(): Promise<Pair> {
  const k = (await crypto.subtle.generateKey({ name: "X25519" }, false, [
    "deriveBits",
  ])) as CryptoKeyPair;
  return {
    secret: k.privateKey,
    pub: new Uint8Array(await crypto.subtle.exportKey("raw", k.publicKey) as ArrayBuffer),
  };
}
export async function dh(k: CryptoKey, p: Bytes): Promise<Bytes> {
  if (p.length !== 32) throw Error("invalid public key length");
  const r = await crypto.subtle.importKey("raw", p, "X25519", false, []);
  const a = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "X25519", public: r } as { name: "X25519"; public: CryptoKey }, k, 256),
  );
  if (a.length !== 32 || !a.some((b) => b !== 0))
    throw Error("invalid shared key");
  return a;
}
async function hmac(k: Bytes, data: Bytes) {
  const h = await crypto.subtle.importKey(
    "raw",
    k,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", h, data));
}
async function kdf(k: Bytes, x: Bytes): Promise<[Bytes, Bytes]> {
  const t = await hmac(k, x),
    a = await hmac(t, Uint8Array.of(1));
  return [a, await hmac(t, join(a, Uint8Array.of(2)))];
}
export class Cipher {
  #n = 0n;
  #key: CryptoKey;
  private constructor(key: CryptoKey) {
    this.#key = key;
  }
  static async from(raw: Bytes) {
    return new Cipher(
      await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
        "encrypt",
        "decrypt",
      ]),
    );
  }
  async crypt(write: boolean, ad: Bytes, v: Bytes) {
    if (this.#n >= 9007199254740991n) throw Error("nonce exhausted");
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, this.#n++, false);
    const opt = { name: "AES-GCM", iv, additionalData: ad, tagLength: 128 };
    return new Uint8Array(
      write
        ? await crypto.subtle.encrypt(opt, this.#key, v)
        : await crypto.subtle.decrypt(opt, this.#key, v),
    );
  }
}
export class Symmetric {
  #ck = new Uint8Array(32);
  #h: Bytes;
  #c?: Cipher;
  constructor() {
    this.#ck.set(new TextEncoder().encode("Noise_XX_25519_AESGCM_SHA256"));
    this.#h = this.#ck.slice();
  }
  async hash(x: Bytes) {
    this.#h = new Uint8Array(
      await crypto.subtle.digest("SHA-256", join(this.#h, x)),
    );
  }
  async mix(x: Bytes) {
    const [ck, k] = await kdf(this.#ck, x);
    this.#ck = ck;
    this.#c = await Cipher.from(k);
  }
  async block(write: boolean, x: Bytes) {
    const v = this.#c ? await this.#c.crypt(write, this.#h, x) : x;
    await this.hash(write ? v : x);
    return v;
  }
  transcript() {
    return this.#h.slice();
  }
  async split(): Promise<[Cipher, Cipher]> {
    const [a, b] = await kdf(this.#ck, empty);
    return [await Cipher.from(a), await Cipher.from(b)];
  }
}
// Kept separate from the connection facade so the standard transcript is independently testable.
export class InitiatorCore {
  readonly state = new Symmetric();
  #ep: Pair;
  #st: Pair;
  #re?: Bytes;
  constructor(ep: Pair, st: Pair) {
    this.#ep = ep;
    this.#st = st;
  }
  async first(prologue: Bytes, body: Bytes) {
    await this.state.hash(prologue);
    await this.state.hash(this.#ep.pub);
    return join(this.#ep.pub, await this.state.block(true, body));
  }
  async second(msg: Bytes) {
    if (msg.length < 96 || msg.length > 65535)
      throw Error("invalid message 2 length");
    this.#re = msg.slice(0, 32);
    await this.state.hash(this.#re);
    await this.state.mix(await dh(this.#ep.secret, this.#re));
    const rs = await this.state.block(false, msg.slice(32, 80));
    await this.state.mix(await dh(this.#ep.secret, rs));
    return this.state.block(false, msg.slice(80));
  }
  async third(body: Bytes) {
    if (!this.#re) throw Error("missing message 2");
    const s = await this.state.block(true, this.#st.pub);
    await this.state.mix(await dh(this.#st.secret, this.#re));
    return join(s, await this.state.block(true, body));
  }
}
