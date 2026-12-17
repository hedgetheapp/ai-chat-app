import { afterEach, expect, it, vi } from "vitest";
import { confirmTarget, getSnapshot, parseProtection, reached } from "./disable-api";
import { failure, parseMember, together } from "./members-api";
import type { ProviderItem } from "./types";

const created_at = "2026-12-17T01:02:03.040Z";
const job = {
  id: "a",
  title: "件名",
  project_name: null,
  target_member_name: "甲",
  status: "handoff",
  created_at,
  started_at: null,
};
afterEach(() => {
  vi.unstubAllGlobals();
});
it("対象0件は成功、件数欠損は拒否する", () => {
  expect(parseProtection({ counts: { queued: 0, working: 0 }, jobs: [] })).toEqual({
    counts: { queued: 0, working: 0 },
    jobs: [],
  });
  expect(() => parseProtection({ jobs: [] })).toThrow();
});
it("handoff は作業中。別区分、重複、件数不一致、不正時刻を拒否する", () => {
  const counts = { queued: 0, working: 1 };
  expect(parseProtection({ counts, jobs: [job] }).jobs[0]?.created_at).toBe(created_at);
  for (const jobs of [
    [job, job],
    [],
    [{ ...job, status: "queued" }],
    [{ ...job, status: "failed" }],
    [{ ...job, created_at: "2026-12-17" }],
  ])
    expect(() => parseProtection({ counts, jobs })).toThrow();
});
it("取得失敗は0件にならない", async () => {
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 500 }));
  await expect(getSnapshot("providers", "a", new AbortController().signal)).rejects.toMatchObject({
    kind: "read",
  });
});
it("接続は期待値を明示、陳腐化応答は再送しない", async () => {
  const p = { id: "a", is_enabled: 1, updated_at: created_at } as ProviderItem;
  const fn = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ error: "stale_state" }, { status: 409 }),
  );
  vi.stubGlobal("fetch", fn);
  await expect(
    confirmTarget({ kind: "providers", item: p, names: [] }, new AbortController().signal),
  ).rejects.toMatchObject({ kind: "stale" });
  expect(fn).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(fn.mock.calls[0]?.[1].body))).toEqual({
    is_enabled: 0,
    expected_is_enabled: 1,
    expected_updated_at: created_at,
  });
  expect(reached({ kind: "providers", item: { ...p, is_enabled: 0 }, names: null })).toBe(true);
});
it("アーカイブにも期待値を送る", async () => {
  const m = parseMember({
    id: "m",
    name: "名",
    provider_id: "p",
    provider_display_name: "接続",
    role_title: "",
    icon_preset_id: null,
    is_archived: 0,
    updated_at: created_at,
    default_model: null,
    default_effort: null,
    default_custom_prompt: null,
    effective_settings: { model: null, effort: null, custom_prompt: null, adjustments: [] },
  });
  const fn = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ is_archived: 1, updated_at: created_at, jobs: { queued: 0, running: 0 } }),
  );
  vi.stubGlobal("fetch", fn);
  await confirmTarget({ kind: "members", item: m, total: 0 }, new AbortController().signal);
  expect(JSON.parse(String(fn.mock.calls[0]?.[1].body))).toEqual({
    is_archived: 1,
    expected_is_archived: 0,
    expected_updated_at: created_at,
  });
});
it("並行取得で通常失敗より 403 を優先する", async () => {
  await expect(
    together([
      Promise.reject(failure(500, "GET")),
      Promise.reject(failure(401, "GET")),
      Promise.reject(failure(403, "GET")),
    ]),
  ).rejects.toMatchObject({ kind: "forbidden" });
});
it("未確定と認証拒否は区別する", () => {
  expect([401, 403, 404, 503].map((c) => failure(c, "POST").kind)).toEqual([
    "auth",
    "forbidden",
    "rejected",
    "unknown",
  ]);
});
