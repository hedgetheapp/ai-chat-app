import type { WorkerEnv } from "../env";
import { timingSafeEqual } from "../security/runner-auth";
import {
  classify,
  Custody,
  DeadlineOwner,
  digest,
  INSTANCE,
  Journal,
  parseAccess,
  signal,
  validId,
} from "./core";
import { authorize, observe, scan } from "./viewer";
const DAY = 86400000;
const response = (status: number, data?: unknown) =>
  new Response(data === undefined ? null : JSON.stringify(data), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json",
    },
  });
const token = (r: Request, x: string | undefined) =>
  !!x && timingSafeEqual(r.headers.get("Authorization") ?? "", "Bearer " + x);
async function body(r: Request) {
  if (
    !r.headers
      .get("Content-Type")
      ?.toLowerCase()
      .startsWith("application/json") ||
    !r.body
  )
    throw Error();
  const reader = r.body.getReader(),
    parts: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 20000) {
        await reader.cancel();
        throw Error();
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const all = new Uint8Array(bytes);
  let pos = 0;
  for (const v of parts) {
    all.set(v, pos);
    pos += v.length;
  }
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(all),
  ) as unknown;
}
export class GadgetLink {
  private readonly d: DeadlineOwner;
  private readonly j: Journal;
  private readonly vault: Custody;
  private ws: WebSocket | null = null;
  private busy = false;
  private epoch = 0;
  private readonly s: DurableObjectStorage;
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: WorkerEnv,
  ) {
    this.s = ctx.storage;
    this.d = new DeadlineOwner(this.s.sql, this.s);
    this.j = new Journal(this.s.sql);
    this.vault = new Custody(this.s.sql);
    ctx.blockConcurrencyWhile(async () => {
      this.s.transactionSync(() => {
        this.j.setup();
        this.vault.setup();
        this.j.bump("starts");
        // Reset did not observe a close: preserve the uncertainty, never invent uptime.
        const c = this.j.state();
        if (c.connected !== null) this.dropSpan(false);
        if (c.ready && c.phase === "S0") {
          const scheduled = this.s.sql
            .exec<{ at: number | null }>(
              "SELECT at FROM deadlines WHERE k='seat'",
            )
            .toArray()[0]?.at;
          if (c.connected !== null || scheduled == null)
            this.d.earlier("seat", Date.now());
        }
      });
      await this.d.sync();
    });
  }
  private allowed() {
    const c = this.j.state();
    return c.phase === "S0" && c.ready === 1;
  }
  private dropSpan(observed: boolean) {
    const c = this.j.state();
    if (c.connected !== null) {
      this.s.sql.exec(
        "INSERT INTO spans(opened,closed,observed) VALUES(?,?,?)",
        c.connected,
        observed ? Date.now() : null,
        +observed,
      );
      this.s.sql.exec("UPDATE control SET connected=NULL WHERE id=1");
    }
  }
  async fetch(r: Request): Promise<Response> {
    try {
      if (
        this.ctx.id.toString() !==
        this.env.GADGET_LINK?.idFromName(INSTANCE).toString()
      )
        return response(404);
      const p = new URL(r.url).pathname;
      if (p === "/gadget-link/import" && r.method === "POST") {
        if (this.j.state().ready || !this.env.GADGET_IMPORT_TOKEN)
          return response(404);
        if (!token(r, this.env.GADGET_IMPORT_TOKEN)) return response(403);
        let a;
        try {
          a = parseAccess(
            await body(r),
            this.env.GADGET_SEAT_CONNECTION_ID,
            this.env.GADGET_VIEWER_CONNECTION_ID,
          );
        } catch {
          return response(400);
        }
        if (
          !a ||
          !validId(this.env.GADGET_MEMBER_ID) ||
          this.j.state().phase !== "S0"
        )
          return response(400);
        await authorize(this.env, a.seat, false);
        await authorize(this.env, a.viewer, true);
        const imported = this.s.transactionSync(() => {
          const c = this.j.state();
          if (c.ready || c.phase !== "S0") return false;
          this.vault.store(a);
          this.s.sql.exec("UPDATE control SET ready=1 WHERE id=1");
          this.d.earlier("seat", Date.now());
          return true;
        });
        if (!imported) return response(404);
        await this.d.sync();
        return response(204);
      }
      if (
        !this.env.GADGET_ADMIN_TOKEN ||
        !token(r, this.env.GADGET_ADMIN_TOKEN)
      )
        return response(404);
      if (p === "/gadget-link/diagnostics" && r.method === "GET") {
        await this.d.sync();
        return response(200, this.j.diag());
      }
      if (p === "/gadget-link/stage" && r.method === "POST") {
        const v = await body(r);
        if (
          !v ||
          typeof v !== "object" ||
          Object.keys(v).length !== 1 ||
          !("phase" in v)
        )
          return response(400);
        // This S0 build has no S1/S2 execution capability. Only explicit authenticated
        // S0 selection can set the flag, including recovery from a later persisted phase.
        if (v.phase !== "S0") return response(409);
        this.s.transactionSync(() => {
          const old = this.j.state();
          this.s.sql.exec("UPDATE control SET phase='S0' WHERE id=1");
          if (old.phase !== "S0" && old.ready)
            this.d.earlier("seat", Date.now());
        });
        await this.d.sync();
        return response(204);
      }
      return response(404);
    } catch {
      return response(503, { error: "operation_unconfirmed" });
    }
  }
  private backoff() {
    const n = this.j.state().backoff;
    this.s.sql.exec(
      "UPDATE control SET backoff=? WHERE id=1",
      Math.min(5, n + 1),
    );
    this.d.set(
      "seat",
      Date.now() + Math.min(60000, 2000 * 2 ** Math.min(5, n)),
    );
  }
  private close(epoch: number) {
    if (epoch !== this.epoch) return;
    ++this.epoch;
    const old = this.ws;
    this.ws = null;
    try {
      old?.close(1000, "closed");
    } catch {}
    this.s.transactionSync(() => {
      this.dropSpan(true);
      if (this.allowed()) this.backoff();
      else this.d.set("seat", null);
    });
    this.ctx.waitUntil(this.d.sync());
  }
  private onMessage(raw: unknown, epoch: number) {
    if (epoch !== this.epoch || !this.allowed()) return;
    const v = signal(raw);
    if (!v) return;
    const seq = this.s.transactionSync(() => {
      const n = this.j.begin(v, Date.now());
      if (v.type === "seat_job_cancel") this.j.cancel(v.job_id);
      return n;
    });
    if (v.type === "seat_job_cancel") return;
    this.ctx.waitUntil(
      (async () => {
        let result = "pull_unavailable";
        try {
          result = await classify(
            v,
            await observe(this.env, this.vault.read("viewer"), v.job_id),
          );
        } catch {}
        this.j.settle(seq, result);
      })(),
    );
  }
  private async maintain() {
    if (this.busy) return;
    this.busy = true;
    const epoch = ++this.epoch;
    const old = this.ws;
    this.ws = null;
    if (old) {
      this.s.transactionSync(() => this.dropSpan(true));
      try {
        old.close(1000, "renew");
      } catch {}
    }
    try {
      // A reset after external I/O started must leave another maintenance opportunity.
      this.s.transactionSync(() => this.backoff());
      await this.d.sync();
      const a = this.vault.read("seat");
      await authorize(this.env, a, false);
      const ns = this.env.RUNNER_HUB;
      if (!ns) throw Error();
      const res = await ns
        .get(ns.idFromName("seat-hub:muse_gadget"))
        .fetch("https://runner-hub.internal/seat-connect", {
          headers: {
            Upgrade: "websocket",
            "X-Seat-Connection-Id": a.id,
            "X-Seat-Member-Id": this.env.GADGET_MEMBER_ID!,
            "X-Seat-Secret-Hash": await digest(a.secret),
          },
        });
      const ws = res.webSocket;
      if (res.status !== 101 || !ws) throw Error();
      if (epoch !== this.epoch || !this.allowed()) {
        ws.accept();
        ws.close(1000, "stale");
        return;
      }
      this.ws = ws;
      ws.addEventListener("message", (e) => this.onMessage(e.data, epoch));
      ws.addEventListener("close", () => this.close(epoch));
      ws.addEventListener("error", () => this.close(epoch));
      ws.accept();
      const at = Date.now(),
        configured = Number(this.env.RUNNER_WS_MAX_CONNECTION_MS);
      this.s.transactionSync(() => {
        this.s.sql.exec(
          "UPDATE control SET connected=?,backoff=0 WHERE id=1",
          at,
        );
        this.d.set(
          "seat",
          at +
            (Number.isSafeInteger(configured) && configured > 0
              ? Math.min(DAY, configured)
              : DAY),
        );
      });
      await this.d.sync();
      this.ctx.waitUntil(
        (async () => {
          const start = Date.now();
          let result;
          try {
            result = await scan(this.env, this.vault.read("viewer"));
          } catch {
            result = { ok: false, rows: null, items: null, more: null };
          }
          this.j.scan(result, start, Math.max(0, Date.now() - start));
        })(),
      );
    } catch {
      if (this.ws) this.close(epoch); /* prearmed backoff remains */
    } finally {
      this.busy = false;
    }
  }
  async alarm() {
    this.j.bump("alarms");
    if (!this.allowed()) {
      this.d.set("seat", null);
      await this.d.sync();
      return;
    }
    for (const x of this.d.due(Date.now())) {
      if (x.k === "seat") await this.maintain();
    }
    await this.d.sync();
  }
}
