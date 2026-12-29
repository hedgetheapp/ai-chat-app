import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useLayoutEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadIndex } from "./thread-index";
import {
  affiliation,
  groupCards,
  initialScope,
  parseIndex,
  type ThreadCard,
  type ThreadState,
} from "./thread-index-model";
import { ThreadPanels } from "./thread-panels";
import { ThreadHandoff, ThreadWorkspace, useThreadWorkspace } from "./thread-workspace";

vi.mock("./thread-card-detail", () => ({
  ThreadCardDetail: ({ target }: { target: { id: string } }) => (
    <div data-testid="opened">{target.id}</div>
  ),
}));
const source: readonly (readonly [string, ThreadState])[] = [
  ["main", "approval"],
  ["project", "complete"],
  ["project", "running"],
];
const rows: ThreadCard[] = source.map(([kind, state], i) => ({
  id: "t" + i,
  parent_id: kind,
  root_id: "r" + i,
  title: "T" + i,
  project_id: kind === "main" ? null : "p",
  project_name: kind === "main" ? null : "P",
  is_archived: 0,
  replies: 1,
  updated: "2026-01-01T01:00:00Z",
  excerpt: "Public",
  sender_type: "user",
  sender_member_id: null,
  actors: ["user"],
  started_at: null,
  state,
}));
const response = (items: unknown = rows, as_of = "2026-01-01T01:00:00Z") => ({
  version: 1,
  as_of,
  items,
});
const stamp = "2026-01-01T01:00:00Z";
// D-09 でヘッダーの「最新を取得」が正本どおり除去されたため、再取得の発火は
// ワークスペースの reload（同じ c.reload）をテストハーネスから行う。
function ReloadHarness() {
  const c = useThreadWorkspace();
  return (
    <button type="button" onClick={() => c?.reload()}>
      test-reload
    </button>
  );
}
const main = rows.find((r) => r.id === "t0");
if (!main) throw Error("fixture");
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      Response.json(String(input).includes("members") ? { members: [] } : response()),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it("main is not all; approval is an active subset; complete is disjoint", () => {
  expect(initialScope("nav")).toBe("all");
  expect(initialScope("chat")).toBe("chat");
  expect(groupCards(rows, "chat", null).active.map((r) => r.id)).toEqual(["t0"]);
  const groups = groupCards(rows, "all", null);
  expect(groups.active.length).toBe(2);
  expect(groups.approval.length).toBe(1);
  expect(groups.complete.map((r) => r.id)).toEqual(["t1"]);
  expect(affiliation(main)).toBe("# メイン会話");
  expect(() => parseIndex(response([main, main]))).toThrow();
});
it("R8/R9: real enum, unique IDs, as_of and exact 1000 limit", () => {
  expect(parseIndex(response()).as_of).toBe(stamp);
  expect(() => parseIndex(response([{ ...main, state: ["complete"] }]))).toThrow();
  expect(() => parseIndex(response([{ ...main, state: "future" }]))).toThrow();
  expect(parseIndex(response([{ ...main, state: "unknown" }])).items[0]?.state).toBe("unknown");
  const boundary = Array.from({ length: 1000 }, (_, i) => ({ ...main, id: "boundary-" + i }));
  expect(parseIndex(response(boundary)).items).toHaveLength(1000);
  expect(() => parseIndex(response([...boundary, { ...main, id: "extra" }]))).toThrow();
});
it("entry from chat: switch to global, confirm source, completed tab and card opens exact target", async () => {
  render(
    <ThreadWorkspace>
      <ThreadIndex origin="chat" project="p" />
      <ThreadPanels project="p" />
    </ThreadWorkspace>,
  );
  const list = screen.getAllByRole("region", { name: "全スレッド一覧" })[0];
  if (!list) throw Error("list");
  expect(await within(list).findByText("T2")).toBeTruthy();
  expect(within(list).queryByText("# P")).toBeNull();
  fireEvent.click(within(list).getByRole("button", { name: "全チャット" }));
  expect(within(list).getByText("# メイン会話")).toBeTruthy();
  fireEvent.click(within(list).getByRole("button", { name: "✓ 完了スレッド 1" }));
  expect(within(list).queryByText("T0")).toBeNull();
  const button = within(list).getByText("T1").closest("button");
  if (!button) throw Error("card");
  fireEvent.click(button);
  expect((await screen.findByTestId("opened")).textContent).toBe("t1");
});
describe.each([false, true])("dedicated host mobile=%s", (mobile) => {
  it("only one editor and not in the message column; list/board preserve the same editor", async () => {
    render(
      <ThreadWorkspace>
        <main aria-label="会話">
          <ThreadHandoff
            visible
            thread={{ id: "t", root_id: "r", parent_id: "main", project_id: null }}
            dismiss={() => {}}
          >
            <textarea aria-label="スレッド入力" />
          </ThreadHandoff>
        </main>
        <ThreadPanels mobile={mobile} project={null} />
      </ThreadWorkspace>,
    );
    const ed = await screen.findByRole("textbox", { name: "スレッド入力" });
    expect(within(screen.getByRole("main")).queryByRole("textbox")).toBeNull();
    expect(ed.closest(".g3-host")).not.toBeNull();
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    expect(Boolean(ed.closest('[role="dialog"]'))).toBe(mobile);
    fireEvent.change(ed, { target: { value: "保持" } });
    fireEvent.click(screen.getByRole("button", { name: "← 一覧へ" })); // U-12: スレッド一覧タブ廃止、一覧へはこのボタンで遷移
    expect(ed).not.toBeVisible();
    expect(ed).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^ボード$/ }));
    expect(ed).toBeInTheDocument();
    expect(ed).not.toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /^スレッド$/ }));
    expect(screen.getByRole("textbox", { name: "スレッド入力" })).toBe(ed);
    expect(ed).toHaveValue("保持");
  });
});
it("missing context and missing host show a connection failure, never mount an editor in main", () => {
  const item = (
    <ThreadHandoff
      visible
      thread={{ id: "t", root_id: "r", parent_id: "main", project_id: null }}
      dismiss={() => {}}
    >
      <textarea aria-label="入力" />
    </ThreadHandoff>
  );
  const { rerender } = render(<main>{item}</main>);
  expect(screen.getByText(/接続できません/)).toBeVisible();
  expect(screen.queryByRole("textbox")).toBeNull();
  rerender(
    <ThreadWorkspace>
      <main>{item}</main>
    </ThreadWorkspace>,
  );
  expect(screen.getByText(/接続できません/)).toBeVisible();
  expect(screen.queryByRole("textbox")).toBeNull();
});
function TargetButtons() {
  const c = useThreadWorkspace();
  return (
    <>
      <button
        type="button"
        onClick={() =>
          c?.open({
            kind: "card",
            ref: { id: "other", parent_id: "main", root_id: "r2", project_id: null },
          })
        }
      >
        別対象
      </button>
      <button type="button" onClick={() => c?.closePath("/old")}>
        旧経路だけ解除
      </button>
    </>
  );
}
it("registered unsaved guard rejects replacement, keeping old input/owner", async () => {
  const dismiss = vi.fn();
  render(
    <ThreadWorkspace dirty>
      <ThreadHandoff
        visible
        thread={{ id: "t", root_id: "r", parent_id: "main", project_id: null }}
        dismiss={dismiss}
      >
        <textarea aria-label="入力" defaultValue="保持" />
      </ThreadHandoff>
      <TargetButtons />
      <ThreadPanels project={null} />
    </ThreadWorkspace>,
  );
  const ed = await screen.findByRole("textbox", { name: "入力" });
  fireEvent.click(screen.getByRole("button", { name: "別対象" }));
  expect(screen.getByText(/未保存の入力があります/)).toBeVisible();
  expect(dismiss).not.toHaveBeenCalled();
  expect(ed).toHaveValue("保持");
  expect(ed).toBeVisible();
  expect(screen.queryByTestId("opened")).toBeNull();
});
it("old pathname cleanup cannot release a new pathname target", async () => {
  render(
    <ThreadWorkspace path="/new">
      <TargetButtons />
      <ThreadPanels project={null} />
    </ThreadWorkspace>,
  );
  fireEvent.click(screen.getByRole("button", { name: "別対象" }));
  expect(await screen.findByTestId("opened")).toHaveTextContent("other");
  fireEvent.click(screen.getByRole("button", { name: "旧経路だけ解除" }));
  expect(screen.getByTestId("opened")).toHaveTextContent("other");
});
it.each([401, 422, 503])(
  "R6 retain last success after %s, recover with explicit reload",
  async (status) => {
    let phase = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).includes("members")
          ? Response.json({ members: [] })
          : phase === 0
            ? Response.json(response())
            : phase === 1
              ? new Response(null, { status })
              : Response.json(response([{ ...main, title: "new" }], "2026-01-02T01:00:00Z")),
      ),
    );
    render(
      <ThreadWorkspace>
        <ReloadHarness />
        <ThreadIndex origin="nav" project={null} />
      </ThreadWorkspace>,
    );
    await screen.findByText("T0");
    phase = 1;
    fireEvent.click(screen.getByRole("button", { name: "test-reload" }));
    await screen.findByText(status === 422 ? /一覧上限/ : /一覧を取得できません/);
    expect(screen.getByText("T0")).toBeVisible();
    expect(screen.getByText(/最後の取得時刻：2026-01-01/)).toBeVisible();
    expect(screen.getByRole("button", { name: /進行中 —（前回 2）/ })).toBeVisible();
    phase = 2;
    fireEvent.click(screen.getByRole("button", { name: "再取得" }));
    await screen.findByText("new");
    expect(screen.queryByText(/現在は未確認/)).toBeNull();
    expect(screen.getByRole("button", { name: "進行中 1" })).toBeVisible();
  },
);
it("R6 first failure and 422 never create a zero or partial count", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("members")
        ? Response.json({ members: [] })
        : new Response(null, { status: 422 }),
    ),
  );
  render(
    <ThreadWorkspace>
      <ThreadIndex origin="nav" project={null} />
    </ThreadWorkspace>,
  );
  await screen.findByText(/一覧上限/);
  expect(screen.getByRole("button", { name: "進行中 —" })).toBeVisible();
  expect(screen.queryByText(/この範囲に/)).toBeNull();
});
it("R5: no consumer no GET; hiding aborts delayed fetch, no late adoption and no polling", async () => {
  let count = 0,
    aborted = false,
    resolve!: (r: Response) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("members")) return Response.json({ members: [] });
      count++;
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise<Response>((r) => {
        resolve = r;
      });
    }),
  );
  const ui = (visible: boolean) => (
    <ThreadWorkspace>
      <ThreadIndex origin="nav" project={null} visible={visible} />
    </ThreadWorkspace>
  );
  const { rerender } = render(ui(false));
  expect(count).toBe(0);
  rerender(ui(true));
  await waitFor(() => expect(count).toBe(1));
  rerender(ui(false));
  expect(aborted).toBe(true);
  await act(async () => resolve(Response.json(response())));
  expect(screen.queryByText("T0")).toBeNull();
  vi.useFakeTimers();
  await act(async () => vi.advanceTimersByTimeAsync(31000));
  expect(count).toBe(1);
});

it("landing witness belongs to the matching surface, project, generation and visible root only", async () => {
  const primary = Symbol("main"),
    mini = Symbol("mini");
  const t = { id: "thread", parent_id: "parent", root_id: "root", project_id: null };
  // biome-ignore lint/correctness/noComponentHookFactories: テスト内でフックを使う検証用コンポーネントのため
  function Witness() {
    const w = useThreadWorkspace();
    const [text, setText] = useState("");
    return (
      <>
        <button
          type="button"
          onClick={() =>
            setText(
              JSON.stringify([
                Boolean(w?.getLandingHost(primary, "parent", null, "thread")),
                Boolean(w?.getLandingHost(mini, "parent", null, "thread")),
                Boolean(w?.getLandingHost(primary, "parent", "wrong", "thread")),
              ]),
            )
          }
        >
          照合
        </button>
        <output>{text}</output>
      </>
    );
  }
  render(
    <ThreadWorkspace>
      <main>
        <ThreadHandoff thread={t} visible surface={primary} dismiss={() => {}}>
          <textarea aria-label="main editor" />
        </ThreadHandoff>
      </main>
      <aside>
        <ThreadHandoff thread={t} visible surface={mini} mini dismiss={() => {}}>
          <textarea aria-label="mini editor" />
        </ThreadHandoff>
      </aside>
      <ThreadPanels project={null} />
      <Witness />
    </ThreadWorkspace>,
  );
  expect(await screen.findByRole("textbox", { name: "main editor" })).toBeVisible();
  expect(screen.queryByRole("textbox", { name: "mini editor" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "照合" }));
  expect(screen.getByText("[true,false,false]")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "← 一覧へ" })); // U-12: スレッド一覧タブ廃止、一覧へはこのボタンで遷移
  fireEvent.click(screen.getByRole("button", { name: "照合" }));
  expect(screen.getByText("[false,false,false]")).toBeVisible();
});

it("R3: attach the current slot before activating its editor; a stale slot cleanup cannot detach the new host", async () => {
  const surface = Symbol("landing surface");
  const thread = { id: "t", parent_id: "main", root_id: "r", project_id: null };
  // biome-ignore lint/correctness/noComponentHookFactories: テスト内でフックを使う検証用コンポーネントのため
  function Slots() {
    const w = useThreadWorkspace(),
      setHost = w?.setHost;
    const first = useRef<HTMLDivElement>(null),
      second = useRef<HTMLDivElement>(null);
    const firstOwner = useRef(Symbol("old slot")),
      secondOwner = useRef(Symbol("new slot"));
    useLayoutEffect(() => {
      if (first.current) setHost?.(firstOwner.current, first.current);
      return () => setHost?.(firstOwner.current, null);
    }, [setHost]);
    return (
      <>
        <div ref={first} data-testid="old-slot" />
        <div ref={second} data-testid="new-slot" />
        <button
          type="button"
          onClick={() => {
            if (second.current) setHost?.(secondOwner.current, second.current);
          }}
        >
          新しいホスト
        </button>
        <button type="button" onClick={() => setHost?.(firstOwner.current, null)}>
          古いホストの遅延解除
        </button>
      </>
    );
  }
  const dismiss = vi.fn();
  render(
    <ThreadWorkspace>
      <ThreadHandoff visible thread={thread} surface={surface} dismiss={dismiss}>
        <textarea aria-label="attached editor" />
      </ThreadHandoff>
      <Slots />
    </ThreadWorkspace>,
  );
  const editor = await screen.findByRole("textbox", { name: "attached editor" });
  expect(screen.getByTestId("old-slot")).toContainElement(editor);
  fireEvent.change(editor, { target: { value: "keep" } });
  fireEvent.click(screen.getByRole("button", { name: "新しいホスト" }));
  expect(screen.getByTestId("new-slot")).toContainElement(editor);
  fireEvent.click(screen.getByRole("button", { name: "古いホストの遅延解除" }));
  expect(screen.getByTestId("new-slot")).toContainElement(editor);
  expect(editor).toHaveValue("keep");
  expect(dismiss).not.toHaveBeenCalled();
  expect(screen.getAllByRole("textbox", { name: "attached editor" })).toHaveLength(1);
});
it("R3: a matching landing wake reactivates exactly the visible owner; wrong surface cannot", async () => {
  const own = Symbol("own"),
    other = Symbol("other");
  // biome-ignore lint/correctness/noComponentHookFactories: テスト内でフックを使う検証用コンポーネントのため
  function Wake() {
    const w = useThreadWorkspace();
    return (
      <>
        <button type="button" onClick={() => w?.showLanding(other, "main", null, "t")}>
          別surface
        </button>
        <button type="button" onClick={() => w?.showLanding(own, "main", null, "t")}>
          現surface
        </button>
      </>
    );
  }
  render(
    <ThreadWorkspace>
      <ThreadHandoff
        visible
        surface={own}
        thread={{ id: "t", parent_id: "main", root_id: "r", project_id: null }}
        dismiss={() => {}}
      >
        <textarea aria-label="landing editor" />
      </ThreadHandoff>
      <ThreadPanels project={null} />
      <Wake />
    </ThreadWorkspace>,
  );
  const editor = await screen.findByRole("textbox", { name: "landing editor" });
  fireEvent.click(screen.getByRole("button", { name: "← 一覧へ" })); // U-12: スレッド一覧タブ廃止、一覧へはこのボタンで遷移
  expect(editor).not.toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "別surface" }));
  expect(editor).not.toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "現surface" }));
  expect(screen.getByRole("textbox", { name: "landing editor" })).toBe(editor);
  expect(editor).toBeVisible();
});

describe("thread-index.css 選択ピルの適用範囲（単位A 差し戻し対応）", () => {
  const css = readFileSync(resolve(import.meta.dirname, "thread-index.css"), "utf-8");
  // この CSS はネスト規則を使わない平坦な構成なので、規則単位に分解して照合する
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: (m[1] ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    body: m[2] ?? "",
  }));
  const pillRules = rules.filter((r) => /#d3e3fd/i.test(r.body));

  it("ピル宣言が S11 ヘッダーとパネル切替ボタンだけに限定される", () => {
    expect(pillRules.length).toBeGreaterThan(0);
    for (const rule of pillRules) {
      expect(rule.body).toMatch(/color:\s*#041e49/i);
      expect(rule.body).toMatch(/border-radius:\s*9999px/);
      for (const selector of rule.selectors) {
        expect(selector).toMatch(/^\.g3-(head|choices)\s/);
      }
    }
  });

  it("パネル全体を対象にするボタン規則が無い（右パネル内のボード完了履歴の共通ボタンを上書きしない）", () => {
    const broad = rules.filter((r) => r.selectors.some((s) => /^\.g3-panel\s+button/.test(s)));
    expect(broad).toEqual([]);
  });
});
