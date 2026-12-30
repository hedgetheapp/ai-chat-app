import { describe, expect, it, vi } from "vitest";
import type { WorkerEnv } from "../env";
import { observe, scan } from "./viewer";

const m = vi.hoisted(() => ({ user: vi.fn(), list: vi.fn(), read: vi.fn() }));
vi.mock("../mcp/auth", () => ({ resolveMcpPrincipal: m.user }));
vi.mock("../mcp/read-tools", () => ({ runListCandidates: m.list }));
vi.mock("../mcp/job-context-tool", () => ({ runReadJobContext: m.read }));
describe("existing viewer integration boundary", () => {
  const member = "one",
    v = { id: "viewer", secret: "fixture" };
  const success = {
    ok: true,
    principal: {
      connection_id: v.id,
      member_id: member,
      qualification: "viewer",
    },
    projects: [],
    displayName: "one",
  };
  const r = (n: number) => ({ meta: { rows_read: n }, results: [] });
  const stmt = { bind: () => stmt, all: async () => r(4) };
  const env = {
    GADGET_MEMBER_ID: member,
    APP_DB: { prepare: () => stmt, batch: async () => [r(2), r(7), r(3)] },
  } as unknown as WorkerEnv;
  it("auth is included in rows_read, not returned candidates; pagination is one reconnect pass", async () => {
    m.user.mockImplementation(async (db) => {
      await db.prepare("select").bind("stub").all();
      return success;
    });
    m.list.mockImplementation(async (c, a) => {
      await c.db.batch([c.db.prepare("q")]);
      return {
        ok: true,
        envelope: {
          data: { items: [{}] },
          next_cursor: a.cursor ? null : "cursor2",
        },
      };
    });
    expect(await scan(env, v)).toEqual({
      rows: 32,
      items: 2,
      more: false,
      ok: true,
    });
    expect(m.list).toHaveBeenCalledTimes(2);
  });
  it("failure is unknown, never zero; read_job_context claimed-only/ambiguous not_found returns no positive match", async () => {
    m.user.mockResolvedValue(success);
    m.list.mockRejectedValueOnce(Error("mock"));
    expect((await scan(env, v)).rows).toBeNull();
    m.read.mockResolvedValueOnce({ ok: false, error: { code: "not_found" } });
    expect(await observe(env, v, "j")).toEqual({ kind: "unavailable" });
    m.read.mockResolvedValueOnce({
      ok: true,
      envelope: { data: { job_id: "j" } },
    });
    expect(await observe(env, v, "j")).toEqual({ kind: "claimed" });
    m.user.mockResolvedValueOnce({
      ...success,
      principal: { ...success.principal, qualification: "actor" },
    });
    expect(await observe(env, v, "j")).toEqual({ kind: "unavailable" });
  });
});
