// SDK wire schema: linux/src/musegadget/noise/{envelope,framing,_proto}.py.
// byte messages, signed 64-bit identifiers, repeated headers and oneof are lossless.
type B = Uint8Array;
const zero = new Uint8Array(0),
  enc = new TextEncoder(),
  dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function fail(msg: string): never {
  throw Error(msg);
}
function cat(parts: B[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let n = 0;
  for (const p of parts) {
    out.set(p, n);
    n += p.length;
  }
  return out;
}
function uv(v: bigint) {
  if (v < 0n || v > 0xffffffffffffffffn) fail("uint64 range");
  const a: number[] = [];
  while (v >= 128n) {
    a.push(Number(v & 127n) | 128);
    v >>= 7n;
  }
  a.push(Number(v));
  return Uint8Array.from(a);
}
function signed(v: bigint, bits: number) {
  if (BigInt.asIntN(bits, v) !== v) fail("signed range");
  return BigInt.asUintN(64, v);
}
function vint(n: number, v: bigint) {
  return v === 0n ? zero : cat([uv(BigInt(n * 8)), uv(v)]);
}
function bytes(n: number, v: B, required = false) {
  return v.length || required
    ? cat([uv(BigInt(n * 8 + 2)), uv(BigInt(v.length)), v])
    : zero;
}
function string(n: number, s: string) {
  return bytes(n, enc.encode(s));
}
type F = { n: number; w: number; raw: bigint | B };
function* fields(data: B): Generator<F> {
  let pos = 0;
  function read() {
    let v = 0n;
    for (let i = 0; i < 10; i++) {
      if (pos >= data.length) fail("truncated varint");
      const b = data[pos++]!;
      if (i === 9 && b & 254) fail("varint overflow");
      v |= BigInt(b & 127) << BigInt(i * 7);
      if (!(b & 128)) return v;
    }
    return fail("varint overflow");
  }
  while (pos < data.length) {
    const key = read(),
      n = Number(key >> 3n),
      w = Number(key & 7n);
    if (!n || n > 536870911 || (n >= 19000 && n <= 19999)) fail("bad tag");
    if (w === 0) {
      yield { n, w, raw: read() };
      continue;
    }
    const len =
      w === 1
        ? 8
        : w === 5
          ? 4
          : w === 2
            ? Number(read())
            : fail("bad wire type");
    if (len > data.length - pos) fail("truncated field");
    const raw = data.subarray(pos, pos + len);
    pos += len;
    yield { n, w, raw };
  }
}
const num = (f: F) => (f.w === 0 ? (f.raw as bigint) : fail("expected varint"));
const bin = (f: F) => (f.w === 2 ? (f.raw as B) : fail("expected bytes"));
const str = (f: F) => dec.decode(bin(f));
const i32 = (f: F) => {
  const v = BigInt.asIntN(64, num(f));
  signed(v, 32);
  return Number(v);
};
const uint = (v: bigint) =>
  v >= 0n && v <= 0xffffffffn ? Number(v) : fail("uint32 range");
function service(v: number) {
  return [0, 1, 2, 3, 6].includes(v) ? v : fail("unknown service");
}
function reset(v: number) {
  return Number.isInteger(v) && v >= 0 && v <= 6
    ? v
    : fail("unknown reset code");
}
export interface Header {
  key: string;
  value: string;
}
export interface ServiceRequest {
  service: number;
  payload: B;
}
export interface ServiceResponse {
  payload: B;
}
type FrameBody =
  | {
      kind: "request";
      verb: string;
      path: string;
      headers: Header[];
      body: B;
      endBody: boolean;
    }
  | {
      kind: "response";
      status: number;
      headers: Header[];
      body: B;
      endBody: boolean;
    }
  | { kind: "body_chunk"; data: B; endBody: boolean }
  | { kind: "reset"; code: number; reason: string }
  | { kind: null };
export type ServiceFrame = { streamId: bigint } & FrameBody;
export function encodeServiceRequest(x: ServiceRequest) {
  return cat([vint(1, BigInt(service(x.service))), bytes(2, x.payload)]);
}
export function decodeServiceRequest(b: B): ServiceRequest {
  let s = 0,
    p: B = zero;
  for (const f of fields(b)) {
    if (f.n === 1) s = service(Number(num(f)));
    if (f.n === 2) p = bin(f).slice();
  }
  return { service: s, payload: p };
}
export function encodeServiceResponse(x: ServiceResponse) {
  return bytes(1, x.payload);
}
export function decodeServiceResponse(b: B): ServiceResponse {
  let p: B = zero;
  for (const f of fields(b)) if (f.n === 1) p = bin(f).slice();
  return { payload: p };
}
function header(b: B) {
  let key = "",
    value = "";
  for (const f of fields(b)) {
    if (f.n === 1) key = str(f);
    if (f.n === 2) value = str(f);
  }
  return { key, value };
}
const headers = (n: number, h: Header[]) =>
  cat(
    h.map((x) => bytes(n, cat([string(1, x.key), string(2, x.value)]), true)),
  );
export function encodeServiceFrame(x: ServiceFrame) {
  const a: B[] = [vint(1, signed(x.streamId, 64))];
  switch (x.kind) {
    case null:
      break;
    case "request":
      a.push(
        bytes(
          2,
          cat([
            string(1, x.verb),
            string(2, x.path),
            headers(3, x.headers),
            bytes(4, x.body),
            vint(5, BigInt(x.endBody)),
          ]),
          true,
        ),
      );
      break;
    case "response":
      a.push(
        bytes(
          3,
          cat([
            vint(1, signed(BigInt(x.status), 32)),
            headers(2, x.headers),
            bytes(3, x.body),
            vint(4, BigInt(x.endBody)),
          ]),
          true,
        ),
      );
      break;
    case "body_chunk":
      a.push(
        bytes(4, cat([bytes(1, x.data), vint(2, BigInt(x.endBody))]), true),
      );
      break;
    case "reset":
      a.push(
        bytes(
          5,
          cat([vint(1, BigInt(reset(x.code))), string(2, x.reason)]),
          true,
        ),
      );
      break;
    default:
      fail("unknown frame kind");
  }
  return cat(a);
}
export function decodeServiceFrame(b: B): ServiceFrame {
  let streamId = 0n,
    v: FrameBody = { kind: null };
  for (const f of fields(b)) {
    if (f.n === 1) {
      streamId = BigInt.asIntN(64, num(f));
      continue;
    }
    if (f.n < 2 || f.n > 5) continue;
    const fs = fields(bin(f));
    if (f.n === 2) {
      let verb = "",
        path = "",
        body: B = zero,
        endBody = false;
      const heads: Header[] = [];
      for (const g of fs) {
        switch (g.n) {
          case 1:
            verb = str(g);
            break;
          case 2:
            path = str(g);
            break;
          case 3:
            heads.push(header(bin(g)));
            break;
          case 4:
            body = bin(g).slice();
            break;
          case 5:
            endBody = num(g) !== 0n;
        }
      }
      v = { kind: "request", verb, path, headers: heads, body, endBody };
    }
    if (f.n === 3) {
      let status = 0,
        body: B = zero,
        endBody = false;
      const heads: Header[] = [];
      for (const g of fs) {
        switch (g.n) {
          case 1:
            status = i32(g);
            break;
          case 2:
            heads.push(header(bin(g)));
            break;
          case 3:
            body = bin(g).slice();
            break;
          case 4:
            endBody = num(g) !== 0n;
        }
      }
      v = { kind: "response", status, headers: heads, body, endBody };
    }
    if (f.n === 4) {
      let data: B = zero,
        endBody = false;
      for (const g of fs) {
        if (g.n === 1) data = bin(g).slice();
        if (g.n === 2) endBody = num(g) !== 0n;
      }
      v = { kind: "body_chunk", data, endBody };
    }
    if (f.n === 5) {
      let code = 0,
        reason = "";
      for (const g of fs) {
        if (g.n === 1) code = reset(i32(g));
        if (g.n === 2) reason = str(g);
      }
      v = { kind: "reset", code, reason };
    }
  }
  return { streamId, ...v };
}
export const MAX_CHUNK_PAYLOAD = 65489,
  MAX_CONTROL_BYTES = 256 * 1024,
  MAX_INBOUND_BYTES = 4 * 1024 * 1024;
export function encodeNoiseFrames(
  data: B,
  chunkId: bigint = crypto.getRandomValues(new BigInt64Array(1))[0]!,
) {
  const total = Math.max(1, Math.ceil(data.length / MAX_CHUNK_PAYLOAD));
  if (total > 256) fail("too many chunks");
  const frames: B[] = [];
  for (let i = 0; i < total; i++)
    frames.push(
      cat([
        vint(1, signed(chunkId, 64)),
        vint(2, BigInt(i)),
        vint(3, BigInt(total)),
        bytes(
          4,
          data.subarray(i * MAX_CHUNK_PAYLOAD, (i + 1) * MAX_CHUNK_PAYLOAD),
        ),
      ]),
    );
  return frames;
}
type Assembly = {
  at: number;
  total: number;
  chunks: Map<number, B>;
  bytes: number;
};
export class NoiseFrameDecoder {
  #pending = new Map<bigint, Assembly>();
  #dead = false;
  decode(b: B): B | null {
    if (this.#dead) fail("decoder closed");
    try {
      let id = 0n,
        i = 0,
        n = 1,
        p: B = zero;
      for (const f of fields(b)) {
        if (f.n === 1) id = BigInt.asIntN(64, num(f));
        if (f.n === 2) i = uint(num(f));
        if (f.n === 3) n = uint(num(f));
        if (f.n === 4) p = bin(f);
      }
      if (n < 1 || n > 256 || i >= n || p.length > MAX_CHUNK_PAYLOAD)
        fail("bad noise fragment");
      const now = Date.now();
      for (const [k, x] of this.#pending)
        if (now - x.at > 60000) this.#pending.delete(k);
      let x = this.#pending.get(id);
      if (!x) {
        if (this.#pending.size >= 16) fail("assembly limit");
        x = { at: now, total: n, bytes: 0, chunks: new Map() };
        this.#pending.set(id, x);
      }
      if (
        x.total !== n ||
        x.chunks.has(i) ||
        (x.bytes += p.length) > 16 * 1024 * 1024
      )
        fail("bad assembly");
      x.chunks.set(i, p.slice());
      if (x.chunks.size !== n) return null;
      this.#pending.delete(id);
      return cat(Array.from({ length: n }, (_, i) => x!.chunks.get(i)!));
    } catch (e) {
      this.#pending.clear();
      this.#dead = true;
      throw e;
    }
  }
}
export function encodeControlFrame(data: B) {
  if (data.length + 4 > MAX_CONTROL_BYTES) fail("control too large");
  const h = new Uint8Array(4);
  new DataView(h.buffer).setUint32(0, data.length, true);
  return cat([h, data]);
}
// Yields completed payloads before a bad following frame; check() surfaces deferred error.
// JSON parsing, invalid JSON policy and serialization belong to the caller.
export class LengthFrameDecoder {
  #header = new Uint8Array(4);
  #hp = 0;
  #p?: Uint8Array<ArrayBuffer>;
  #used = 0;
  #err = false;
  check() {
    if (this.#err) fail("invalid frame length");
  }
  feed(bytes: B): B[] {
    this.check();
    const out: B[] = [];
    let i = 0;
    while (i < bytes.length) {
      if (!this.#p) {
        const n = Math.min(4 - this.#hp, bytes.length - i);
        this.#header.set(bytes.subarray(i, i + n), this.#hp);
        i += n;
        this.#hp += n;
        if (this.#hp < 4) break;
        const len = new DataView(this.#header.buffer).getUint32(0, true);
        this.#hp = 0;
        if (len > MAX_INBOUND_BYTES) {
          this.#err = true;
          if (!out.length) this.check();
          break;
        }
        if (!len) continue;
        this.#p = new Uint8Array(len);
        this.#used = 0;
      }
      const n = Math.min(this.#p.length - this.#used, bytes.length - i);
      this.#p.set(bytes.subarray(i, i + n), this.#used);
      i += n;
      this.#used += n;
      if (this.#used === this.#p.length) {
        out.push(this.#p);
        this.#p = undefined;
      }
    }
    return out;
  }
}
