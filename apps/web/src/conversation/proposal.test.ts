import { afterEach, describe, expect, it, vi } from "vitest";
import {
  apply,
  comparison,
  derive,
  type History,
  merge,
  newJournal,
  operation,
  parseProposal,
  type Result,
  resolveReference,
} from "./proposal";

const input = {
  target_date: "2026-12-16",
  base_list_version: 0,
  add_user_tasks: [{ item_key: "a", title: "下書き" }],
  reorder_user_tasks: [{ item_key: "b", ordered_tasks: [{ item_key: "a" }] }],
  delegate_ai_tasks: [{ item_key: "c", title: "相談", owner_member_id: "ai" }],
  link_documents: [{ item_key: "d", task: { item_key: "a" }, document_id: "note" }],
};
const p = (() => {
  const proposal = parseProposal(JSON.stringify(input));
  if (!proposal) throw new Error("Invalid fixture");
  return proposal;
})();
function history(...results: Result[]): History {
  return {
    pending: null,
    receipts: [
      {
        proposal_id: "m",
        operation_id: "old",
        target_date: p.target_date,
        list_version: 1,
        results,
      },
    ],
  };
}
const empty: History = { pending: null, receipts: [] };
afterEach(() => vi.unstubAllGlobals());
describe("S16", () => {
  it.each([
    "bad",
    null,
    "{}",
    JSON.stringify({ ...input, target_date: "2026-02-29" }),
    JSON.stringify({ ...input, base_list_version: -1 }),
    JSON.stringify({
      ...input,
      link_documents: [{ item_key: "a", document_id: "x", task: { item_key: "a" } }],
    }),
    JSON.stringify({
      ...input,
      reorder_user_tasks: [{ item_key: "y", ordered_tasks: [{ item_key: "c" }] }],
    }),
  ])("rejects malformed data", (raw) => {
    expect(parseProposal(raw)).toBeNull();
  });
  it("preserves the proposal and distinguishes missing display refs", () => {
    expect(
      resolveReference({ task_id: "missing", expected_revision: 1 }, p, [], "project"),
    ).toBeNull();
    expect(resolveReference({ item_key: "a" }, p, [], "project")?.project).toBe("project");
    expect(p.base_list_version).toBe(0);
    expect([comparison(1, 2), comparison(1, 1), comparison(1, 0), comparison(1)]).toEqual([
      "提案後に一覧が更新されました",
      "取得した一覧と基準が一致",
      "取得済みの一覧版と基準が一致しません",
      "一覧の基準を確認できません",
    ]);
  });
  it("requires prerequisites and removes dependent selections", () => {
    expect(derive(p, empty, new Set(["b", "d"])).states.get("b")).toBe("依存待ち");
    expect(derive(p, empty, new Set(["a", "b"])).selected).toEqual(new Set(["a", "b"]));
    expect(derive(p, empty, new Set(["b"])).selected.size).toBe(0);
    expect(derive(p, empty, null).card).toBe("承認待ち");
    expect(operation("m", p, empty, null).selection).toEqual({ mode: "all" });
  });
  it("a prior addition marks remaining reorder stale; no guessing success from unselected", () => {
    const h = history({ item_key: "a", status: "applied" });
    const view = derive(p, h, null);
    expect(view.card).toBe("一部反映済み");
    expect(view.states.get("b")).toBe("要再提案・再確認");
    expect(view.states.get("a")).toBe("反映済み");
    expect(view.states.get("d")).toBe("承認可能");
    expect(operation("m", p, h, null).selection).toEqual({
      mode: "selected",
      item_keys: ["c", "d"],
    });
    const all = (status: Result["status"]) =>
      history(...p.items.map((i) => ({ item_key: i.item_key, status })));
    expect(derive(p, all("already_applied"), null).card).toBe("反映完了");
    expect(derive(p, all("invalid_item"), null).card).toBe("要再提案");
  });
  it("never restores forged pending reorder without the specified prerequisite", () => {
    const op = operation("m", p, empty, null);
    const pending = { ...op, selection: { mode: "selected", item_keys: ["b"] } };
    vi.stubGlobal("sessionStorage", {
      getItem: () => JSON.stringify({ signature: JSON.stringify(p), receipts: [], pending }),
    });
    expect(newJournal("m", p).snapshot().history.pending).toBeNull();
  });
  it("unknown result restores the original operation; older replay cannot replace a newer one", async () => {
    const memory = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => memory.get(k),
      setItem: (k: string, v: string) => memory.set(k, v),
    });
    const j = newJournal("m", p),
      h = j.snapshot().history,
      op = operation("m", p, h, new Set(["a"]));
    expect(j.start(h, op)).toBe(true);
    expect(j.start(h, op)).toBe(false);
    j.fail(false, "確認中");
    const restored = newJournal("m", p);
    expect(restored.snapshot().history.pending).toEqual(op);
    const r = {
      proposal_id: "m",
      operation_id: op.operation_id,
      target_date: p.target_date,
      list_version: 1,
      results: [{ item_key: "a", status: "applied" as const }],
    };
    restored.finish(r);
    const current = restored.snapshot().history;
    const next = operation("m", p, current, new Set(["c"]));
    expect(next.operation_id).not.toBe(op.operation_id);
    expect(merge({ ...current, pending: next }, r).pending).toBe(next);
    expect(current.receipts).toHaveLength(1);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ ...r, operation_id: "other" }))
        .mockResolvedValueOnce(Response.json({ ...r, results: [] })),
    );
    await expect(apply(p, op)).rejects.toThrow();
    await expect(apply(p, op)).rejects.toThrow();
  });
});
