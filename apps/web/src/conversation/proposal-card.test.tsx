// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { label, shift, today } from "../tasks/store";
import { type Proposal, parseProposal } from "./proposal";
import { ProposalCard } from "./proposal-card";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
// The header identifies the proposal and its target day; the footer describes
// the effects of this selection, not just the short accessible button name.
function expectHeader(day: string) {
  const heading = screen.getByRole("heading", { level: 3, name: "タスク整理案" });
  const header = heading.closest("header");
  if (!header) throw new Error("Expected a proposal header");
  const date = within(header).getByText(label(day), { selector: "time" });
  expect(date.getAttribute("datetime")).toBe(day);
}

function approvalButton(day: string, count: number, effects: string): HTMLButtonElement {
  const name = `${count}件を追加`;
  const description = `${label(day)}／${effects}`;
  const button = screen.getByRole<HTMLButtonElement>("button", { name, description });
  const actions = button.parentElement;
  if (!actions) throw new Error("Expected an action area");
  const breakdown = within(actions).getByText(description, { selector: "p" });
  expect(breakdown).toBeVisible();
  expect(breakdown.id).not.toBe("");
  expect(button.getAttribute("aria-describedby")?.split(/\s+/)).toContain(breakdown.id);
  return button;
}

it("only explicit card approval writes, base is immutable, replay is identical", async () => {
  const day = today();
  const inputs: string[] = [];
  const fetch = vi.fn(async (_path: string, init: RequestInit) => {
    if (init.method === "GET") return Response.json({ date: day, list_version: 3, tasks: [] });
    inputs.push(String(init.body));
    if (inputs.length === 1) throw new Error("offline");
    return Response.json({
      ...JSON.parse(String(init.body)),
      target_date: day,
      list_version: 4,
      results: [{ item_key: "a", status: "applied" }],
    });
  });
  vi.stubGlobal("fetch", fetch);
  const p = parseProposal(
    JSON.stringify({
      target_date: day,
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
  fireEvent.click(approvalButton(day, 1, "本人タスクを追加 1件"));
  await screen.findByText("反映結果を確認中");
  expect(inputs).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "結果を確認する" }));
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
  const day = today();
  const inputs: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_path: string, init: RequestInit) => {
      if (init.method === "GET") return Response.json({ date: day, list_version: 1, tasks: [] });
      inputs.push(String(init.body));
      return Response.json({
        ...JSON.parse(String(init.body)),
        target_date: day,
        list_version: 2,
        results: [{ item_key: "a", status: "applied" }],
      });
    }),
  );
  const p = parseProposal(
    JSON.stringify({
      target_date: day,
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
  expect(approvalButton(day, 2, "本人タスクを追加 2件").disabled).toBe(false);
  expect((screen.getByRole("checkbox", { name: /甲/ }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "調整" }));
  expect(document.activeElement).toBe(screen.getByRole("checkbox", { name: /甲/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /乙/ }));
  expect(inputs).toHaveLength(0);
  fireEvent.click(approvalButton(day, 1, "本人タスクを追加 1件"));
  await waitFor(() => expect(inputs).toHaveLength(1));
  const first = inputs[0];
  if (!first) throw new Error("Expected POST");
  expect(JSON.parse(first).selection.item_keys).toEqual(["a"]);
});

it.each([false, true])("read-only guard survives preselection (stageOne=%s)", async (stageOne) => {
  const day = today();
  const writes: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method && init.method !== "GET") writes.push(init.method);
      return Response.json({ date: day, list_version: 1, tasks: [] });
    }),
  );
  const p = parseProposal(
    JSON.stringify({
      target_date: day,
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
  const submit = approvalButton(day, 1, "本人タスクを追加 1件");
  expect(submit.disabled).toBe(true);
  fireEvent.click(submit);
  expect(writes).toEqual([]);
});

function fixtureProposal(day: string, shape: "add" | "delegate" | "mixed" | "dependent"): Proposal {
  const p = parseProposal(
    JSON.stringify({
      target_date: day,
      base_list_version: 1,
      add_user_tasks: shape === "delegate" ? [] : [{ item_key: "a", title: "本人の作業" }],
      delegate_ai_tasks:
        shape === "add" ? [] : [{ item_key: "b", title: "委任する作業", owner_member_id: "agent" }],
      reorder_user_tasks:
        shape === "dependent" ? [{ item_key: "o", ordered_tasks: [{ item_key: "a" }] }] : [],
      link_documents: [],
    }),
  );
  if (!p) throw new Error("Invalid fixture");
  return p;
}
function showProposal(p: Proposal, id: string, stageOne: boolean) {
  return render(
    <ProposalCard
      proposal={p}
      id={id}
      stageOne={stageOne}
      project={null}
      conversation="c"
      projects={[]}
      members={new Map([["agent", { id: "agent", name: "担当者" }]])}
      blocked={false}
      sync={async () => true}
      openJob={() => {}}
    />,
  );
}
function observeRequests(day: string, lost = false) {
  const inputs: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === "GET") return Response.json({ date: day, list_version: 1, tasks: [] });
      inputs.push(String(init.body));
      if (lost && inputs.length === 1) throw new Error("応答消失");
      const op = JSON.parse(String(init.body));
      return Response.json({
        ...op,
        target_date: day,
        list_version: 2,
        results: op.selection.item_keys.map((item_key: string) => ({
          item_key,
          status: "applied",
        })),
      });
    }),
  );
  return inputs;
}

it.each([false, true])(
  "today's add-only wording follows checked choices (stageOne=%s)",
  (stageOne) => {
    const day = today();
    const writes = observeRequests(day);
    showProposal(fixtureProposal(day, "add"), "today-only-" + stageOne, stageOne);
    expectHeader(day);
    expect(approvalButton(day, 1, "本人タスクを追加 1件").disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "調整" }));
    expect(
      screen.getByText(`今日・${label(day)}の対象と内訳を確認して「1件を追加」を押してください。`),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: /本人の作業/ }));
    expectHeader(day);
    expect(approvalButton(day, 0, "選択0件").disabled).toBe(true);
    expect(screen.getByText(/選択0件のままでは反映できません/)).toBeTruthy();
    expect(writes).toHaveLength(0);
  },
);

it("other-date add-only names its date and selected effect", async () => {
  const day = shift(today(), 1);
  const writes = observeRequests(day);
  showProposal(fixtureProposal(day, "add"), "other-day-add", false);
  const date = label(day);
  expectHeader(day);
  const action = approvalButton(day, 1, "本人タスクを追加 1件");
  expect(
    screen.queryByRole("button", {
      name: "1件を追加",
      description: `${label(today())}／本人タスクを追加 1件`,
    }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "調整" }));
  expect(
    screen.getByText(`${date}の対象と内訳を確認して「1件を追加」を押してください。`),
  ).toBeTruthy();
  expect(writes).toHaveLength(0);
  fireEvent.click(action);
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(JSON.parse(writes[0] ?? "").selection.item_keys).toEqual(["a"]);
});

it("delegate-only explicitly creates an execution request", async () => {
  const day = today();
  const writes = observeRequests(day);
  showProposal(fixtureProposal(day, "delegate"), "delegate-only", true);
  expectHeader(day);
  const action = approvalButton(day, 1, "実行依頼を作成 1件");
  expect(
    screen.queryByRole("button", {
      name: "1件を追加",
      description: `${label(day)}／本人タスクを追加 1件`,
    }),
  ).toBeNull();
  expect(writes).toHaveLength(0);
  fireEvent.click(action);
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(JSON.parse(writes[0] ?? "").selection.item_keys).toEqual(["b"]);
});

it("mixed approval and lost response identify the same frozen operation", async () => {
  const day = today();
  const writes = observeRequests(day, true);
  showProposal(fixtureProposal(day, "mixed"), "mixed-lost", false);
  const date = label(day);
  expectHeader(day);
  const action = approvalButton(day, 2, "本人タスクを追加 1件・実行依頼を作成 1件");
  expect(writes).toHaveLength(0);
  fireEvent.click(action);
  await screen.findByText("反映結果を確認中");
  expect(
    screen.getByText(`前回の操作：${date}／2件（本人タスクを追加 1件・実行依頼を作成 1件）`),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^\d+件を追加$/ })).toBeNull();
  expect(
    screen.getAllByRole("checkbox").every((input) => (input as HTMLInputElement).disabled),
  ).toBe(true);
  expect(writes).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "結果を確認する" }));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]).toBe(writes[0]);
  expect(JSON.parse(writes[0] ?? "").selection.item_keys).toEqual(["a", "b"]);
  await screen.findByText("反映完了");
});

it("unchecking a parent removes dependent order from copy and approval without executing anything", async () => {
  const day = today();
  const writes = observeRequests(day);
  showProposal(fixtureProposal(day, "dependent"), "dependency-scope", true);
  const add = screen.getByRole("checkbox", { name: /本人の作業/ }) as HTMLInputElement;
  const delegate = screen.getByRole("checkbox", { name: /委任する作業/ }) as HTMLInputElement;
  const order = screen.getByRole("checkbox", { name: /並び替え/ }) as HTMLInputElement;
  expect(order.checked).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "調整" }));
  fireEvent.click(add);
  expect(order.checked).toBe(false);
  expect(order.disabled).toBe(true);
  expect(delegate.checked).toBe(true);
  expect(screen.getByText(/依存元を外したため/)).toBeTruthy();
  expect(approvalButton(day, 1, "実行依頼を作成 1件")).toBeTruthy();
  expect(
    screen.getByText(`今日・${label(day)}の対象と内訳を確認して「1件を追加」を押してください。`),
  ).toBeTruthy();
  fireEvent.click(add);
  fireEvent.click(delegate);
  expect(order.checked).toBe(false);
  expect(order.disabled).toBe(false);
  expect(approvalButton(day, 1, "本人タスクを追加 1件")).toBeTruthy();
  expect(writes).toHaveLength(0);
  fireEvent.click(order);
  fireEvent.click(approvalButton(day, 2, "本人タスクを追加 1件・並び替え 1件"));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(JSON.parse(writes[0] ?? "").selection.item_keys).toEqual(["a", "o"]);
});

it("link-only copy states link effect without inventing an unconfirmed reference", async () => {
  const day = today();
  const writes = observeRequests(day);
  const p = parseProposal(
    JSON.stringify({
      target_date: day,
      base_list_version: 1,
      add_user_tasks: [],
      delegate_ai_tasks: [],
      reorder_user_tasks: [],
      link_documents: [
        {
          item_key: "link",
          task: { task_id: "not-loaded", expected_revision: 0 },
          document_id: "unconfirmed-note",
        },
      ],
    }),
  );
  if (!p) throw new Error("fixture");
  showProposal(p, "link-scope", false);
  expectHeader(day);
  expect(approvalButton(day, 1, "ノートを紐づけ 1件")).toBeTruthy();
  expect(
    screen.queryByRole("button", {
      name: "1件を追加",
      description: `${label(day)}／本人タスクを追加 1件`,
    }),
  ).toBeNull();
  await screen.findByText(/対象タスク（タイトル未確認）/);
  expect(writes).toHaveLength(0);
});
