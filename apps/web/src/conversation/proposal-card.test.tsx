// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { parseProposal } from "./proposal";
import { ProposalCard } from "./proposal-card";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it("only explicit card approval writes, base is immutable, replay is identical", async () => {
  const inputs: string[] = [];
  const fetch = vi.fn(async (_path: string, init: RequestInit) => {
    if (init.method === "GET")
      return Response.json({ date: "2026-12-16", list_version: 3, tasks: [] });
    inputs.push(String(init.body));
    if (inputs.length === 1) throw new Error("offline");
    return Response.json({
      ...JSON.parse(String(init.body)),
      target_date: "2026-12-16",
      list_version: 4,
      results: [{ item_key: "a", status: "applied" }],
    });
  });
  vi.stubGlobal("fetch", fetch);
  const p = parseProposal(
    JSON.stringify({
      target_date: "2026-12-16",
      base_list_version: 1,
      add_user_tasks: [{ item_key: "a", title: "整理" }],
      reorder_user_tasks: [],
      delegate_ai_tasks: [],
      link_documents: [],
    }),
  );
  if (!p) throw new Error("Invalid fixture");
  render(
    <ProposalCard
      proposal={p}
      id="prop-test"
      project={null}
      conversation="c"
      projects={[]}
      members={new Map()}
      blocked={false}
      sync={async () => true}
      openJob={() => {}}
    />,
  );
  await screen.findByText(/提案後に一覧が更新/);
  expect(inputs).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "今日のタスクへ追加" }));
  await screen.findByText("反映結果を確認中");
  expect(inputs).toHaveLength(1);
  fireEvent.click(screen.getByText("結果を確認する"));
  await waitFor(() => expect(screen.getByText(/反映完了/)).toBeTruthy());
  expect(inputs).toHaveLength(2);
  expect(inputs[0]).toEqual(inputs[1]);
  const first = inputs[0];
  if (first === undefined) throw new Error("Expected POST");
  expect(JSON.parse(first)).toMatchObject({
    expected_list_version: 1,
    approval_basis: { kind: "card" },
    selection: { mode: "selected", item_keys: ["a"] },
  });
});

it("stage 1: only checked additions are submitted and only after the explicit action", async () => {
  const inputs: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_path: string, init: RequestInit) => {
      if (init.method === "GET")
        return Response.json({ date: "2026-12-16", list_version: 1, tasks: [] });
      inputs.push(String(init.body));
      return Response.json({
        ...JSON.parse(String(init.body)),
        target_date: "2026-12-16",
        list_version: 2,
        results: [{ item_key: "a", status: "applied" }],
      });
    }),
  );
  const p = parseProposal(
    JSON.stringify({
      target_date: "2026-12-16",
      base_list_version: 1,
      add_user_tasks: [
        { item_key: "a", title: "甲" },
        { item_key: "b", title: "乙" },
      ],
      reorder_user_tasks: [],
      delegate_ai_tasks: [],
      link_documents: [],
    }),
  );
  if (!p) throw new Error("Invalid fixture");
  render(
    <ProposalCard
      stageOne
      proposal={p}
      id="stage1-card-select"
      project={null}
      conversation="c"
      projects={[]}
      members={new Map()}
      blocked={false}
      sync={async () => true}
      openJob={() => {}}
    />,
  );
  const action = screen.getByRole("button", { name: "今日のタスクへ追加" });
  expect((action as HTMLButtonElement).disabled).toBe(false);
  expect((screen.getByRole("checkbox", { name: /甲/ }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "調整" }));
  expect(document.activeElement).toBe(screen.getByRole("checkbox", { name: /甲/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /乙/ }));
  expect(inputs).toHaveLength(0);
  fireEvent.click(action);
  await waitFor(() => expect(inputs).toHaveLength(1));
  const first = inputs[0];
  if (!first) throw new Error("Expected POST");
  expect(JSON.parse(first).selection.item_keys).toEqual(["a"]);
});

it.each([false, true])("read-only guard survives preselection (stageOne=%s)", async (stageOne) => {
  const writes: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method && init.method !== "GET") writes.push(init.method);
      return Response.json({ date: "2026-12-16", list_version: 1, tasks: [] });
    }),
  );
  const p = parseProposal(
    JSON.stringify({
      target_date: "2026-12-16",
      base_list_version: 1,
      add_user_tasks: [{ item_key: "a", title: "確認のみ" }],
      delegate_ai_tasks: [],
      link_documents: [],
      reorder_user_tasks: [],
    }),
  );
  if (!p) throw new Error("fixture");
  render(
    <ProposalCard
      stageOne={stageOne}
      id={"readonly-" + stageOne}
      proposal={p}
      conversation="c"
      project={null}
      projects={[]}
      members={new Map()}
      blocked
      sync={async () => true}
      openJob={() => {}}
    />,
  );
  await screen.findByText(/取得した一覧と基準が一致/);
  const box = screen.getByRole("checkbox") as HTMLInputElement;
  expect(box.checked).toBe(true);
  expect(box.disabled).toBe(true);
  const submit = screen.getByRole("button", { name: "今日のタスクへ追加" }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  fireEvent.click(submit);
  expect(writes).toEqual([]);
});
