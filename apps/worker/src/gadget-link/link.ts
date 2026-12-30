import type { Bytes, Frame, Headers, Initiator, Service, Wire } from "./transport";
import { empty, Transport } from "./transport";

type Obj = Record<string, unknown>;
const enc = new TextEncoder(),
  dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const obj = (x: unknown): x is Obj => !!x && typeof x === "object" && !Array.isArray(x);
export const LIMIT = {
  handshakeMs: 20000,
  pingMs: 20000,
  requestMs: 60000,
  control: 256 * 1024,
  chatEvent: 256 * 1024,
  message: 4 * 1024 * 1024,
  response: 1024 * 1024,
  invokes: 4,
};
export type Outcome =
  | "CLOSED"
  | "STOPPED"
  | "UNPAIRED"
  | "AUTH_REJECTED"
  | "FORBIDDEN"
  | "UNREACHABLE"
  | "LOST"
  | "INTERNAL";
export function upgradeOutcome(status: number): Outcome {
  return status === 401
    ? "AUTH_REJECTED"
    : status === 403
      ? "FORBIDDEN"
      : [502, 503, 504].includes(status)
        ? "UNREACHABLE"
        : "INTERNAL";
}
export interface Socket {
  send(b: Bytes): Promise<void>;
  receive(signal: AbortSignal): Promise<Bytes | string | null>;
  close(): void;
}
export type VM = { id: string; bearer: string; isDefault: boolean };
export type Upgrade = { status: number; socket?: Socket };
export interface Endpoint {
  list(signal: AbortSignal): Promise<VM[]>;
  open(url: string, authorization: string, signal: AbortSignal, pingMs: number): Promise<Upgrade>;
}
export type Device = {
  node_id: string;
  display_name: string;
  version: string;
  model_id: string;
  model_name: string;
  commands_v2: Record<string, unknown>;
};
export interface Callbacks {
  event(e: Obj): void; // synchronous dispatch to already-installed per-turn collector, no persistence
  invoke(
    command: string,
    params: Obj,
    timeoutMs: number | undefined,
    signal: AbortSignal,
  ): Promise<Obj>;
  end(o: Outcome): void;
  ready(): void;
}
type Receiver = { frame(f: Frame): void; fail(): void };
const bytes = (a: Bytes, b: Bytes) => {
  const c = new Uint8Array(a.length + b.length);
  c.set(a);
  c.set(b, a.length);
  return c;
};
export function safeHost(host: string, allowed: ReadonlySet<string>) {
  return /^[a-z0-9.-]+$/i.test(host) && allowed.has(host) ? host : "hatch.metaaivm.com";
}
export class InvokeSlots {
  private count = 0;
  private waiters = new Set<() => void>();
  async acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    if (this.count < 4) {
      this.count++;
      return true;
    }
    return new Promise((resolve) => {
      const drop = () => {
        this.waiters.delete(wake);
        resolve(false);
      };
      const wake = () => {
        this.waiters.delete(wake);
        signal.removeEventListener("abort", drop);
        this.count++;
        resolve(true);
      };
      this.waiters.add(wake);
      signal.addEventListener("abort", drop, { once: true });
    });
  }
  release() {
    this.count--;
    this.waiters.values().next().value?.();
  }
}
export class Link {
  private abort = new AbortController();
  private ws?: Socket;
  private tr?: Transport;
  private h?: Initiator;
  private startCalled = false;
  private closed?: Outcome;
  private streams = new Map<bigint, Receiver>();
  private ctrl?: bigint;
  private reg = crypto.randomUUID();
  private registered = false;
  private subscribed = false;
  private readonly ctrlDec: InstanceType<Wire["LengthFrameDecoder"]>;
  museName?: string;
  constructor(
    private wire: Wire,
    private init: () => Initiator,
    private ep: Endpoint,
    private device: Device,
    private cb: Callbacks,
    private slots: InvokeSlots,
    private host: string,
    private allowedHosts: ReadonlySet<string>,
    private preferred?: string,
  ) {
    this.ctrlDec = new wire.LengthFrameDecoder();
  }
  get ready() {
    return !this.closed && this.registered && this.subscribed;
  }
  get outcome() {
    return this.closed;
  }
  close(o: Outcome = "STOPPED") {
    if (this.closed) return;
    this.closed = o;
    this.abort.abort();
    this.ws?.close();
    this.tr?.close();
    this.h?.destroy();
    for (const s of this.streams.values()) s.fail();
    this.streams.clear();
    this.cb.end(o);
  }
  private live() {
    if (this.closed) throw Error("link closed");
  }
  async start() {
    if (this.startCalled) throw Error("new link required");
    this.startCalled = true;
    try {
      this.live();
      const signal = this.abort.signal;
      const vs = await this.ep.list(signal);
      this.live();
      const vm = vs.find((v) => v.id === this.preferred) || vs.find((v) => v.isDefault) || vs[0];
      if (!vm) throw Error("no vm");
      const up = await this.ep.open(
        "wss://" +
          safeHost(this.host, this.allowedHosts) +
          "/v1/noise?vm_id=" +
          encodeURIComponent(vm.id),
        "Bearer " + vm.bearer,
        AbortSignal.any([signal, AbortSignal.timeout(20000)]),
        LIMIT.pingMs,
      );
      if (this.closed) {
        up.socket?.close();
        return;
      }
      if (up.status !== 101 || !up.socket) {
        up.socket?.close();
        this.close(upgradeOutcome(up.status));
        return;
      }
      const ws = up.socket;
      this.ws = ws;
      const h = this.init();
      this.h = h;
      const hs = AbortSignal.any([signal, h.signal]);
      hs.throwIfAborted();
      const m1 = await h.writeMessage1();
      hs.throwIfAborted();
      await ws.send(m1);
      const m2 = await ws.receive(hs);
      if (!(m2 instanceof Uint8Array)) throw Error("invalid handshake");
      await h.readMessage2(m2);
      const m3 = await h.writeMessage3();
      hs.throwIfAborted();
      await ws.send(m3);
      const pair = await h.split();
      if (hs.aborted) {
        pair.destroy();
        throw Error("late handshake");
      }
      const tr = new Transport(
        this.wire,
        pair,
        (b) => ws.send(b),
        () => this.close("INTERNAL"),
      );
      this.tr = tr;
      this.ctrl = tr.reserve();
      const timer = setTimeout(() => this.close("INTERNAL"), LIMIT.handshakeMs);
      try {
        const reader = this.pump(ws, tr);
        reader.catch(() => this.close("INTERNAL"));
        await this.open(this.ctrl, "gadget", "POST", "/api/gadget/control", empty, false, []);
        const d = this.device;
        await this.control({
          type: "req",
          id: this.reg,
          method: "link.register",
          params: {
            node_id: d.node_id,
            display_name: d.display_name,
            version: d.version,
            model_id: d.model_id,
            metadata: { model_name: d.model_name },
            platform: "linux",
            device_family: "gadget",
            is_wakeup_supported: false,
            commands_v2: this.commands(),
          },
        });
        if (!this.registered && !this.closed)
          await new Promise<void>((resolve) => {
            this.onRegister = resolve;
            this.abort.signal.addEventListener("abort", () => resolve(), { once: true });
          });
      } finally {
        clearTimeout(timer);
      }
      this.live();
      void this.request("gadget", "GET", "/api/gadget/me", undefined).then(
        (x) => {
          if (
            !this.closed &&
            obj(x.data) &&
            obj(x.data.result) &&
            typeof x.data.result.muse_name === "string"
          )
            this.museName = x.data.result.muse_name;
        },
        () => {},
      );
      await this.subscribe();
    } catch {
      this.close("INTERNAL");
    }
  }
  private onRegister?: () => void;
  private commands() {
    // Explicit allowlist is supplied by the registration owner. Never register machine commands.
    return Object.fromEntries(
      Object.entries(this.device.commands_v2).filter(
        ([k]) => k.startsWith("chat.") || k.startsWith("seat."),
      ),
    );
  }
  private async pump(ws: Socket, tr: Transport) {
    while (!this.closed) {
      let raw: Bytes | string | null;
      try {
        raw = await ws.receive(this.abort.signal);
      } catch {
        this.close("CLOSED");
        return;
      }
      if (this.closed) return;
      if (raw === null) {
        this.close("CLOSED");
        return;
      }
      if (typeof raw === "string") continue;
      if (raw.length > LIMIT.message) throw Error("oversize");
      const f = await tr.read(raw);
      if (this.closed || !f) continue;
      if (f.streamId !== this.ctrl) {
        this.streams.get(f.streamId)?.frame(f);
        continue;
      }
      if (f.kind === "reset") {
        this.close("CLOSED");
        return;
      }
      if (f.kind !== "response" && f.kind !== "body_chunk") throw Error("unexpected control");
      if (f.kind === "response" && (f.value.status < 200 || f.value.status >= 300)) {
        this.close(f.value.status === 403 ? "FORBIDDEN" : "CLOSED");
        return;
      }
      const b = f.kind === "response" ? f.value.body : f.value.data;
      for (const m of this.ctrlDec.feed(b)) {
        if (m.length + 4 > LIMIT.control) throw Error("oversize control");
        const v = JSON.parse(dec.decode(m));
        if (obj(v)) this.handle(v);
        if (this.closed) return;
      }
      if (f.value.endBody) {
        this.close("CLOSED");
        return;
      }
    }
  }
  private handle(m: Obj) {
    if (m.id === this.reg && m.method == null) {
      if (m.error || m.ok === false) {
        this.close("FORBIDDEN");
        return;
      }
      this.registered = true;
      this.onRegister?.();
      return;
    }
    if (m.event === "link.unpaired" || m.event === "node.unpaired") {
      this.close("UNPAIRED");
      return;
    }
    if (m.method !== "link.invoke" || typeof m.id !== "string" || !m.id) return;
    const id = m.id;
    const invoke = async () => {
      let result: Obj;
      if (
        !this.registered ||
        typeof m.command !== "string" ||
        !Object.hasOwn(this.commands(), m.command)
      )
        result = { ok: false, error: "unsupported command" };
      else if (!(await this.slots.acquire(this.abort.signal))) return;
      else
        try {
          if (this.closed) return;
          result = await this.cb.invoke(
            m.command,
            obj(m.params) ? m.params : {},
            typeof m.timeout_ms === "number" ? m.timeout_ms : undefined,
            this.abort.signal,
          );
        } catch {
          result = { ok: false, error: "command failed" };
        } finally {
          this.slots.release();
        }
      if (!this.closed) await this.control({ ...result, method: "link.result", id });
    };
    void invoke().catch(() => this.close("INTERNAL"));
  }
  private control(o: Obj) {
    const data = this.wire.encodeControlFrame(enc.encode(JSON.stringify(o)));
    if (data.length > LIMIT.control) throw Error("oversize control");
    return this.tr!.write("gadget", {
      streamId: this.ctrl!,
      kind: "body_chunk",
      value: { data, endBody: false },
    });
  }
  private open(
    id: bigint,
    service: Service,
    verb: string,
    path: string,
    body: Bytes,
    endBody: boolean,
    headers: Headers,
  ) {
    return this.tr!.write(service, {
      streamId: id,
      kind: "request",
      value: { verb, path, body, endBody, headers },
    });
  }
  private headers(json = true) {
    const hs = [
      { name: "x-request-id", value: crypto.randomUUID() },
      { name: "x-app-id", value: "musegadget" },
    ];
    if (json) hs.push({ name: "Content-Type", value: "application/json" });
    return hs;
  }
  private request(
    service: Service,
    verb: string,
    path: string,
    body: Obj | undefined,
  ): Promise<{ status: number; data: unknown }> {
    this.live();
    const id = this.tr!.reserve(),
      bs = body ? enc.encode(JSON.stringify(body)) : empty;
    return new Promise((resolve, reject) => {
      let buf: Bytes = empty,
        status = 0;
      const cleanup = () => {
        clearTimeout(timer);
        this.streams.delete(id);
      };
      const fail = () => {
        cleanup();
        reject(Error("request uncertain"));
      };
      const timer = setTimeout(() => {
        fail();
        this.close("INTERNAL");
      }, LIMIT.requestMs);
      this.streams.set(id, {
        fail,
        frame: (f) => {
          if (
            f.kind === "response" &&
            !status &&
            Number.isInteger(f.value.status) &&
            f.value.status >= 100 &&
            f.value.status <= 599
          ) {
            status = f.value.status;
          } else if (f.kind !== "body_chunk" || !status) {
            fail();
            return;
          }
          if (f.kind !== "response" && f.kind !== "body_chunk") return;
          const part = f.kind === "response" ? f.value.body : f.value.data;
          if (buf.length + part.length > LIMIT.response) {
            fail();
            void this.reset(id, service);
            return;
          }
          buf = bytes(buf, part);
          if (f.value.endBody) {
            cleanup();
            try {
              resolve({ status, data: JSON.parse(dec.decode(buf)) });
            } catch {
              reject(Error("invalid response"));
            }
          }
        },
      });
      const upload = async () => {
        if (bs.length <= 65536) {
          await this.open(id, service, verb, path, bs, true, this.headers(!!body));
          return;
        }
        await this.open(id, service, verb, path, empty, false, this.headers(!!body));
        for (let i = 0; i < bs.length; i += 16384) {
          if (!this.streams.has(id)) return;
          const chunk = bs.subarray(i, i + 16384);
          await this.tr!.write(service, {
            streamId: id,
            kind: "body_chunk",
            value: { data: chunk, endBody: i + chunk.length === bs.length },
          });
        }
      };
      void upload().catch(fail);
    });
  }
  private async reset(id: bigint, service: Service) {
    if (this.closed) return;
    try {
      await this.tr!.write(service, {
        streamId: id,
        kind: "reset",
        value: { code: 1, reason: "cancelled" },
      });
    } catch {
      this.close("INTERNAL");
    }
  }
  private subscribe(): Promise<void> {
    const id = this.tr!.reserve();
    return new Promise((resolve, reject) => {
      let pending: Bytes = empty;
      const timer = setTimeout(() => this.close("INTERNAL"), LIMIT.requestMs);
      const event = (data: Bytes) => {
        if (!data.length) return;
        let m: unknown;
        try {
          m = JSON.parse(dec.decode(data));
        } catch {
          return;
        }
        if (obj(m) && m.type === "event" && !this.closed) this.cb.event(m);
      };
      this.streams.set(id, {
        fail: () => {
          clearTimeout(timer);
          reject(Error("subscription closed"));
        },
        frame: (f) => {
          if (
            f.kind === "response" &&
            !this.subscribed &&
            f.value.status >= 200 &&
            f.value.status < 300
          ) {
            this.subscribed = true;
            clearTimeout(timer);
            this.cb.ready();
            resolve();
          } else if (f.kind !== "body_chunk" || !this.subscribed) {
            this.close("CLOSED");
            return;
          }
          if (f.kind !== "body_chunk" && f.kind !== "response") return;
          let b = f.kind === "response" ? f.value.body : f.value.data;
          while (b.length && !this.closed) {
            const i = b.indexOf(10),
              part = i < 0 ? b : b.subarray(0, i + 1);
            if (pending.length + part.length > LIMIT.chatEvent) {
              this.close("INTERNAL");
              return;
            }
            pending = bytes(pending, part);
            if (i < 0) break;
            event(pending);
            pending = empty;
            b = b.subarray(i + 1);
          }
          if (f.value.endBody) {
            event(pending);
            this.close("CLOSED");
          }
        },
      });
      void this.open(id, "daemon", "POST", "/chat/subscribe", enc.encode("{}"), true, [
        ...this.headers(),
        { name: "Accept", value: "application/x-ndjson" },
      ]).catch(() => this.close("INTERNAL"));
    });
  }
  async sendChat(session: string, message: string) {
    if (!/^[a-zA-Z0-9-]{1,64}$/.test(session)) return { kind: "undelivered" as const };
    if (!this.ready) return { kind: "not_sent" as const };
    try {
      const r = await this.request("daemon", "POST", "/chat/stream", {
        session_id: session,
        message,
        device_id: this.device.node_id,
        output_modality: "text",
      });
      return !this.closed && r.status >= 200 && r.status < 300 && obj(r.data)
        ? { kind: "accepted" as const, ack: r.data }
        : { kind: "unknown" as const };
    } catch {
      return { kind: "unknown" as const };
    }
  }
}
export type RetryState = { failures: number; floor: number; spent401: boolean };
export function disposition(outcome: Outcome, elapsed: number, previous: RetryState) {
  const next = { ...previous };
  if (elapsed >= 30000) {
    next.failures = 0;
    next.floor = 0;
  }
  if (outcome === "UNPAIRED" || outcome === "LOST")
    return { desired: false, notify: true, retryMs: null, next };
  if (outcome === "STOPPED") return { retryMs: null, next };
  if (outcome === "AUTH_REJECTED" && !next.spent401) {
    next.spent401 = true;
    return { retryMs: 0, refreshVm: true, next };
  }
  if (outcome !== "AUTH_REJECTED" || elapsed >= 30000) next.spent401 = false;
  if (outcome === "AUTH_REJECTED" || outcome === "FORBIDDEN") next.floor = 15;
  if (elapsed >= 30000 && outcome === "CLOSED") return { retryMs: 1000, next };
  const delay = Math.max(next.floor, Math.min(60, 2 * 2 ** Math.min(next.failures++, 16)));
  return { retryMs: delay * 1000, next };
}
