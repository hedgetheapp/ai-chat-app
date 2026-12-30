import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerEnv } from "../env";
import { DeadlineOwner, digest, INSTANCE } from "./core";
import { GadgetLink } from "./gadget-link";

const p = vi.hoisted(() => ({
  authorize: vi.fn(),
  observe: vi.fn(),
  scan: vi.fn(),
  claim: vi.fn(),
  inject: vi.fn(),
  complete: vi.fn(),
}));
vi.mock("./viewer", () => p);
const id = "sample-job",
  member = "member-1",
  live = () => Date.now();
const bearer = () => crypto.randomUUID();
const makeKeys = () => ({
  seat: { id: "dedicated-seat", secret: bearer() },
  viewer: { id: "dedicated-viewer", secret: bearer() },
});
beforeEach(() => {
  vi.clearAllMocks();
  p.authorize.mockResolvedValue(undefined);
  p.scan.mockResolvedValue({ rows: 17, items: 2, more: false, ok: true });
});
afterEach(() => vi.restoreAllMocks());
function harness() {
  const db = new DatabaseSync(":memory:");
  let when: number | null = null;
  let init: Promise<unknown> = Promise.resolve();
  const tasks: Promise<unknown>[] = [];
  const calls: Request[] = [];
  const sql = {
    exec: (query: string, ...args: (string | number | null)[]) => {
      const rows = db.prepare(query).all(...args);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw Error("row count");
          return rows[0];
        },
      };
    },
  };
  const storage = {
    sql,
    getAlarm: async () => when,
    setAlarm: async (n: number) => {
      when = n;
    },
    deleteAlarm: async () => {
      when = null;
    },
    transactionSync: <T>(cb: () => T) => {
      db.exec("BEGIN");
      try {
        const x = cb();
        db.exec("COMMIT");
        return x;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  const ctx = {
    storage,
    id: INSTANCE,
    blockConcurrencyWhile: (cb: () => Promise<unknown>) => (init = cb()),
    waitUntil: (v: Promise<unknown>) => tasks.push(v),
  };
  const sock = () => Object.assign(new EventTarget(), { accept: vi.fn(), close: vi.fn() });
  let ws = sock();
  const keys = makeKeys(),
    imp = bearer(),
    adm = bearer();
  const env = {
    GADGET_LINK: { idFromName: (x: string) => x },
    GADGET_IMPORT_TOKEN: imp,
    GADGET_ADMIN_TOKEN: adm,
    GADGET_MEMBER_ID: member,
    GADGET_SEAT_CONNECTION_ID: keys.seat.id,
    GADGET_VIEWER_CONNECTION_ID: keys.viewer.id,
    RUNNER_HUB: {
      idFromName: (s: string) => {
        expect(s).toBe("seat-hub:muse_gadget");
        return s;
      },
      get: () => ({
        fetch: async (u: string, i: RequestInit) => {
          calls.push(new Request(u, i));
          ws = sock();
          return { status: 101, webSocket: ws };
        },
      }),
    },
    claim: p.claim,
    inject: p.inject,
    complete: p.complete,
  };
  const ctor = () =>
    new GadgetLink(ctx as unknown as DurableObjectState, env as unknown as WorkerEnv);
  let g = ctor();
  const request = async (name: string, tok: string, v?: unknown) => {
    await init;
    return g.fetch(
      new Request("https://example.test/gadget-link/" + name, {
        method: v === undefined ? "GET" : "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + tok,
        },
        ...(v === undefined ? {} : { body: JSON.stringify(v) }),
      }),
    );
  };
  const flush = async () => {
    while (tasks.length) await Promise.all(tasks.splice(0));
  };
  const recv = (o: unknown) =>
    ws.dispatchEvent(
      new MessageEvent("message", {
        data: typeof o === "string" ? o : JSON.stringify(o),
      }),
    );
  return {
    db,
    storage,
    env,
    calls,
    keys,
    imp,
    adm,
    request,
    flush,
    recv,
    socket: () => ws,
    alarm: async () => {
      await init;
      when = null;
      await g.alarm();
      await flush();
    },
    restart: async () => {
      g = ctor();
      await init;
    },
    diag: async () => (await (await request("diagnostics", adm)).json()) as any,
    provision: () => request("import", imp, keys),
    when: () => when,
  };
}
describe("U-G3 S0", () => {
  it.each(["sdk_token", "identity", "pairing", "access_token", "refresh_token"])(
    "rejects extra %s before any save",
    async (k) => {
      const h = harness(),
        extra = bearer(),
        bad = { ...h.keys, [k]: extra };
      expect((await h.request("import", h.imp, bad)).status).toBe(400);
      expect(h.db.prepare("select count(*) n from custody").get()?.n).toBe(0);
      expect(JSON.stringify(await h.diag())).not.toContain(extra);
      expect(p.authorize).not.toHaveBeenCalled();
    },
  );
  it("pins ids, rejects nested extras; rolls back mid-write, skips backend messages, closes after success", async () => {
    const h = harness();
    expect((await h.request("import", h.adm, h.keys)).status).toBe(403);
    expect(
      (
        await h.request("import", h.imp, {
          ...h.keys,
          seat: { ...h.keys.seat, identity: "invalid" },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.request("import", h.imp, {
          ...h.keys,
          seat: { ...h.keys.seat, id: "executor" },
        })
      ).status,
    ).toBe(400);
    p.authorize.mockRejectedValueOnce(Error(h.keys.viewer.secret));
    const f = await h.provision();
    expect(f.status).toBe(503);
    expect(await f.text()).not.toContain(h.keys.viewer.secret);
    h.db.exec(
      "CREATE TRIGGER abort_partial BEFORE INSERT ON custody WHEN NEW.k='viewer.secret' BEGIN SELECT RAISE(ABORT,'mock'); END",
    );
    expect((await h.provision()).status).toBe(503);
    expect(h.db.prepare("SELECT count(*) n FROM custody").get()?.n).toBe(0);
    h.db.exec("DROP TRIGGER abort_partial");
    expect((await h.provision()).status).toBe(204);
    expect((await h.provision()).status).toBe(404);
    expect((await h.request("import", h.adm, { x: 0 })).status).toBe(404);
    const traces: string[] = [];
    const ex = h.storage.sql.exec;
    h.storage.sql.exec = (s, ...a) => {
      traces.push(s);
      return ex(s, ...a);
    };
    const diag = await h.diag();
    expect(traces.join(" ")).not.toMatch(/custody/i);
    const data = JSON.stringify(diag);
    for (const k of [
      h.imp,
      h.adm,
      h.keys.seat.secret,
      h.keys.viewer.secret,
      await digest(h.keys.seat.secret),
    ])
      expect(data).not.toContain(k);
    expect((await h.request("stage", h.adm, { phase: "S2" })).status).toBe(409);
    expect(diag.control.phase).toBe("S0");
  });
  it("single deadline owner preserves earliest, filters not due, rearms next, retries idempotently", async () => {
    const h = harness();
    await h.diag();
    const d = new DeadlineOwner(h.storage.sql as unknown as SqlStorage, h.storage);
    d.set("early", 12);
    await d.sync();
    d.set("later", 22);
    await Promise.all([d.sync(), d.sync()]);
    expect(h.when()).toBe(12);
    expect(d.due(11)).toEqual([]);
    expect(d.due(12).map((r) => r.k)).toEqual(["early"]);
    d.set("early", null);
    await d.sync();
    expect(h.when()).toBe(22);
    d.earlier("later", 40);
    await d.sync();
    expect(h.when()).toBe(22);
  });
  it("connects with dedicated headers, scans once per connection, records rows distinct from returned items and elapsed", async () => {
    const h = harness();
    await h.provision();
    await h.alarm();
    expect(h.calls).toHaveLength(1);
    const r = h.calls[0]!;
    expect(new URL(r.url).pathname).toBe("/seat-connect");
    expect(r.headers.get("X-Seat-Connection-Id")).toBe(h.keys.seat.id);
    expect(r.headers.get("X-Seat-Member-Id")).toBe(member);
    expect(r.headers.get("X-Seat-Secret-Hash")).toBe(await digest(h.keys.seat.secret));
    expect(p.scan).toHaveBeenCalledTimes(1);
    h.recv("tick");
    await h.alarm();
    expect(p.scan).toHaveBeenCalledTimes(1);
    expect((await h.diag()).scans[0]).toMatchObject({
      rows_read: 17,
      items: 2,
      ok: 1,
    });
    const old = h.socket();
    old.dispatchEvent(new Event("close"));
    await h.flush();
    const now = h.when()!;
    expect(now).toBeGreaterThan(live());
    vi.spyOn(Date, "now").mockReturnValue(now);
    await h.alarm();
    expect(h.calls).toHaveLength(2);
    expect(p.scan).toHaveBeenCalledTimes(2);
    old.dispatchEvent(new Event("close"));
    expect((await h.diag()).control.connected).toBe(now);
  });
  it.each([
    ["match", "shadow_match"],
    ["mismatch", "pull_fingerprint"],
    ["null", "pull_no_fingerprint"],
    ["missing", "pull_not_found"],
    ["claimed", "pull_claimed"],
    ["wrong gen", "pull_generation"],
    ["wrong id", "pull_unavailable"],
    ["cancelled request", "pull_unavailable"],
    ["missing generation", "pull_unavailable"],
    ["bad fingerprint", "pull_unavailable"],
    ["bad cancel", "pull_unavailable"],
    ["terminal", "pull_terminal"],
    ["other", "pull_other"],
    ["unknown", "pull_unavailable"],
  ])("write-free wake: %s", async (mode, want) => {
    const h = harness(),
      origin = "未整形\r\n";
    await h.provision();
    await h.alarm();
    p.observe.mockImplementationOnce(async () => {
      expect((await h.diag()).shadow[0].outcome).toBe("received");
      if (mode === "terminal" || mode === "other") return { kind: mode };
      return mode === "missing"
        ? { kind: "not_found" }
        : mode === "claimed"
          ? { kind: "claimed" }
          : mode === "unknown"
            ? { kind: "unavailable" }
            : {
                kind: "queued",
                id: mode === "wrong id" ? "other-job" : id,
                generation:
                  mode === "missing generation" ? undefined : mode === "wrong gen" ? 0 : 1,
                originFingerprint: mode === "bad fingerprint" ? 99 : await digest(origin),
                cancelRequested: mode === "bad cancel" ? 0 : mode === "cancelled request",
              };
    });
    h.recv({
      type: "seat_job_wakeup",
      job_id: id,
      generation: 1,
      request_sha256:
        mode === "null" ? null : await digest(mode === "mismatch" ? origin.trim() : origin),
    });
    await h.flush();
    const diag = await h.diag();
    expect(diag.shadow[0].outcome).toBe(want);
    expect(p.scan).toHaveBeenCalledTimes(1);
    for (const f of [p.claim, p.inject, p.complete]) expect(f).not.toHaveBeenCalled();
    for (const x of [
      origin,
      await digest(origin),
      h.imp,
      h.adm,
      h.keys.viewer.secret,
      h.keys.seat.secret,
      await digest(h.keys.seat.secret),
    ])
      expect(JSON.stringify(diag)).not.toContain(x);
  });
  it("cancel does not finalize or suppress later generations; late read cannot resurrect pending", async () => {
    const h = harness();
    await h.provision();
    await h.alarm();
    let done!: (x: unknown) => void;
    p.observe.mockImplementationOnce(
      () =>
        new Promise((r) => {
          done = r;
        }),
    );
    const req = {
      type: "seat_job_wakeup",
      job_id: id,
      generation: 0,
      request_sha256: await digest("a"),
    };
    h.recv(req);
    h.recv({ type: "seat_job_cancel", job_id: id });
    done({
      kind: "queued",
      id,
      generation: 0,
      originFingerprint: await digest("a"),
      cancelRequested: false,
    });
    await h.flush();
    p.observe.mockResolvedValue({
      kind: "queued",
      id,
      generation: 1,
      originFingerprint: await digest("a"),
      cancelRequested: false,
    });
    h.recv({ ...req, generation: 1 });
    await h.flush();
    expect((await h.diag()).shadow.map((r: any) => r.outcome)).toEqual([
      "shadow_match",
      "cancel",
      "cancel_before_classification",
    ]);
  });
  it("reset during backoff does not tear down a scheduled future retry", async () => {
    const h = harness();
    await h.provision();
    await h.alarm();
    h.socket().dispatchEvent(new Event("close"));
    await h.flush();
    const backoff = h.when();
    await h.restart();
    expect(h.when()).toBe(backoff);
  });
  it("restores S0 immediately after reset and preserves an unknown close interval; never promotes", async () => {
    const h = harness();
    await h.provision();
    await h.alarm();
    await h.restart();
    let d = await h.diag();
    expect(d.control.phase).toBe("S0");
    expect(d.spans[0].closed).toBeNull();
    expect(h.when()).toBeLessThanOrEqual(Date.now());
    await h.alarm();
    expect(p.scan).toHaveBeenCalledTimes(2);
    h.db.exec("UPDATE control SET phase='S1'");
    await h.restart();
    await h.alarm();
    d = await h.diag();
    expect(d.control.phase).toBe("S1");
    expect(h.when()).toBeNull();
  });
});
