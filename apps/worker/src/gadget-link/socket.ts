import type { Endpoint, Link, Outcome, RetryState, Socket, Upgrade, VM } from "./link";
import { disposition, LIMIT } from "./link";

// Cloudflare's fetch upgrade exposes socket.accept(). WS control-frame ping/pong
// is platform-owned; require an adapter for environments that expose explicit ping.
interface CF extends WebSocket {
  accept(): void;
}
export class WorkerEndpoint implements Endpoint {
  private cache?: VM[];
  constructor(
    private fetchList: (s: AbortSignal) => Promise<VM[]>,
    private upgrade: typeof fetch = fetch,
  ) {}
  invalidateVM() {
    this.cache = undefined;
  }
  async list(s: AbortSignal) {
    if (!this.cache) {
      const rows = await this.fetchList(s);
      s.throwIfAborted();
      this.cache = rows;
    }
    return this.cache;
  }
  async open(
    url: string,
    authorization: string,
    s: AbortSignal,
    _pingMs: number,
  ): Promise<Upgrade> {
    const u = new URL(url);
    if (u.protocol !== "wss:") throw Error("secure upgrade required");
    u.protocol = "https:";
    const r = await this.upgrade(u, {
      headers: { Upgrade: "websocket", Authorization: authorization },
      redirect: "manual",
      signal: s,
    });
    const ws = (r as Response & { webSocket?: CF }).webSocket;
    if (r.status !== 101 || !ws) return { status: r.status };
    let closed = false,
      size = 0,
      queued: (Uint8Array | string)[] = [];
    let notify: undefined | (() => void);
    const close = () => {
      if (closed) return;
      closed = true;
      queued = [];
      size = 0;
      notify?.();
      try {
        ws.close();
      } catch {}
    };
    ws.binaryType = "arraybuffer";
    ws.addEventListener("close", () => {
      closed = true;
      notify?.();
    });
    ws.addEventListener("error", close);
    ws.addEventListener("message", (m) => {
      if (closed) return;
      const b =
        typeof m.data === "string"
          ? m.data
          : m.data instanceof ArrayBuffer
            ? new Uint8Array(m.data)
            : null;
      if (b === null || size + b.length > LIMIT.message || queued.length >= 1024) {
        close();
        return;
      }
      queued.push(b);
      size += b.length;
      notify?.();
    });
    ws.accept();
    const socket: Socket = {
      close,
      send: async (b) => {
        if (closed) throw Error("closed");
        ws.send(b);
      },
      receive: async (signal) => {
        signal.throwIfAborted();
        if (!closed && !queued.length) {
          await new Promise<void>((resolve) => {
            notify = resolve;
            signal.addEventListener("abort", resolveWake, { once: true });
            function resolveWake() {
              resolve();
            }
            notify = () => {
              signal.removeEventListener("abort", resolveWake);
              resolve();
            };
          });
          notify = undefined;
        }
        signal.throwIfAborted();
        const v = queued.shift();
        if (v !== undefined) size -= v.length;
        return v ?? null;
      },
    };
    if (s.aborted) {
      close();
      throw Error("upgrade aborted");
    }
    return { status: 101, socket };
  }
}
export interface ReconnectPort {
  // Atomic epoch-conditional write. STOPPED never releases ownership.
  apply(epoch: string, o: Outcome, decision: ReturnType<typeof disposition>): Promise<boolean>;
}
// U-G3 owns the alarm. The zero-delay outcome requests exactly one fresh VM lookup,
// never repeats an effect from the old session, and is not proof of release.
export async function settleLink(
  db: ReconnectPort,
  ep: WorkerEndpoint,
  epoch: string,
  o: Outcome,
  elapsedMs: number,
  state: RetryState,
) {
  const d = disposition(o, elapsedMs, state);
  if (await db.apply(epoch, o, d)) {
    if (d.refreshVm || o === "UNPAIRED" || o === "LOST") ep.invalidateVM();
    return d;
  }
  return undefined;
}
