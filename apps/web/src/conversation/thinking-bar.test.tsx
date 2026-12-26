// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OutboxProvider, UnsavedChangesProvider } from "../frame";
import {
  type ConfirmedMessage,
  type ConversationDisplayRow,
  InMemoryBroadcastBus,
  InMemoryLockManager,
  OutboxEngine,
} from "../lib/outbox";
import { WindowsProvider } from "../windows";
import { MessageRow } from "./message-row";
import { ThinkingBar } from "./thinking-bar";
import { ThoughtSteps } from "./thought-steps";
import type { ConversationMember, SyncJobSnapshot } from "./types";

vi.mock("./api", async (importActual) => {
  const actual = await importActual<typeof import("./api")>();
  return { ...actual, cancelJobApi: vi.fn(async () => "cancelled" as const) };
});

const engines: OutboxEngine[] = [];
afterEach(() => {
  cleanup();
  for (const engine of engines.splice(0)) engine.stop();
  vi.clearAllMocks();
});

const MEMBERS: readonly ConversationMember[] = [
  {
    id: "mem-ai-1",
    name: "アリス",
    role_title: "設計担当",
    icon_preset_id: "preset-01",
    is_archived: false,
  },
  {
    id: "mem-ai-2",
    name: "ボブ",
    role_title: "実装担当",
    icon_preset_id: "preset-02",
    is_archived: false,
  },
  {
    id: "mem-ai-3",
    name: "カリン",
    role_title: "検証担当",
    icon_preset_id: "preset-03",
    is_archived: false,
  },
];
const MEMBERS_BY_ID = new Map(MEMBERS.map((m) => [m.id, m]));
const PROJECTS = [
  {
    id: "proj-alpha",
    name: "Alpha プロジェクト",
    status: "active" as const,
    sort_order: 1,
    icon_preset_id: null,
    icon_image_data: null,
  },
];

function createTestEngine(suffix: string): OutboxEngine {
  const bus = new InMemoryBroadcastBus();
  const engine = new OutboxEngine({
    dbName: `t_thinking_${suffix}_${Math.random().toString(36).slice(2)}`,
    lockManager: new InMemoryLockManager(),
    broadcastChannel: bus.createChannel(),
    transport: { sendMessage: async () => ({ status: 503, body: { error: "unavailable" } }) },
    pollIntervalMs: 600_000,
  });
  engines.push(engine);
  return engine;
}

function makeMessage(overrides: Partial<ConfirmedMessage> = {}): ConfirmedMessage {
  return {
    id: "msg-1",
    conversation_id: "conv-main",
    project_id: null,
    server_seq: 1,
    turn_seq: 1,
    sender_type: "user",
    sender_member_id: null,
    content_md: "ユーザー発言",
    delivery_status: "accepted",
    job_id: null,
    structured_actions_json: JSON.stringify({ recipients: [{ member_id: "mem-ai-1" }] }),
    created_at: "2026-12-15T01:02:03.000Z",
    updated_at: "2026-12-15T01:02:03.000Z",
    ...overrides,
  };
}

function makeJob(overrides: Partial<SyncJobSnapshot> = {}): SyncJobSnapshot {
  return {
    job_id: "job-1",
    message_id: "msg-1",
    turn_seq: 1,
    status: "running",
    cancel_requested: false,
    baton_source_type: "user_instruction",
    baton_source_member_id: null,
    baton_source_job_id: null,
    result_message_id: null,
    error_code: null,
    error_message: null,
    started_at: "2026-12-15T01:02:00.000Z",
    ended_at: null,
    updated_at: "2026-12-15T01:02:10.000Z",
    target_member_id: "mem-ai-1",
    ...overrides,
  };
}

function confirmedRow(message: ConfirmedMessage): ConversationDisplayRow {
  return {
    kind: "confirmed",
    message_id: message.id,
    server_seq: message.server_seq,
    message,
    display_category: "normal",
    has_body: true,
    local_outbox: null,
  };
}

function wrap(engine: OutboxEngine, node: React.ReactNode) {
  return (
    <OutboxProvider engine={engine}>
      <UnsavedChangesProvider>
        <WindowsProvider>{node}</WindowsProvider>
      </UnsavedChangesProvider>
    </OutboxProvider>
  );
}

function renderThinkingBar(
  engine: OutboxEngine,
  jobs: readonly SyncJobSnapshot[],
  options: { hasSyncError?: boolean } = {},
) {
  return render(
    wrap(
      engine,
      <ThinkingBar
        originMessage={makeMessage()}
        jobs={jobs}
        membersById={MEMBERS_BY_ID}
        hasCaughtUpToBoundary={true}
        hasSyncError={options.hasSyncError ?? false}
        onSyncNow={async () => true}
      />,
    ),
  );
}

function renderRow(
  engine: OutboxEngine,
  row: ConversationDisplayRow,
  jobs: readonly SyncJobSnapshot[],
  options: { isThread?: boolean } = {},
) {
  return render(
    wrap(
      engine,
      <MessageRow
        stageOne
        row={row}
        allRows={[row]}
        jobsForOrigin={jobs}
        membersById={MEMBERS_BY_ID}
        projects={PROJECTS}
        isMainConversation
        viewProjectId={null}
        isThread={options.isThread ?? false}
        isArchived={false}
        hasZeroEnabledProviders={false}
        hasCaughtUpToBoundary
        hasSyncError={false}
        frozenNowMs={null}
        onSyncNow={async () => true}
      />,
    ),
  );
}

describe("ThinkingBar", () => {
  it("running: shows member, wave dots, live phase and the 1-line live summary", () => {
    const engine = createTestEngine("running");
    renderThinkingBar(engine, [
      makeJob({ live_phase: "確認中...", live_summary: "前提を確認している" }),
    ]);
    const item = screen.getByTestId("thinking-item-job-1");
    expect(item).toHaveTextContent("アリス");
    expect(item).toHaveTextContent("確認中...");
    expect(item).toHaveTextContent("前提を確認している");
    expect(item.querySelector(".cv-dots")?.getAttribute("data-animated")).toBe("true");
    // 停止ボタンは考え中表示の行には置かない（会話全体で1個、ConversationStopBar が担う）。
    expect(screen.queryByRole("button", { name: /停止（対象/ })).toBeNull();
  });

  it("running without live info: falls back to 考え中... and no live line", () => {
    const engine = createTestEngine("plain");
    renderThinkingBar(engine, [makeJob()]);
    const item = screen.getByTestId("thinking-item-job-1");
    expect(item).toHaveTextContent("考え中...");
    expect(item.querySelector(".cv-thinking-live")).toBeNull();
  });

  it("queued: shows 待機中 with static dots", () => {
    const engine = createTestEngine("queued");
    renderThinkingBar(engine, [makeJob({ status: "queued", started_at: null })]);
    const item = screen.getByTestId("thinking-item-job-1");
    expect(item).toHaveTextContent("待機中");
    expect(item.querySelector(".cv-dots")?.hasAttribute("data-animated")).toBe(false);
  });

  it("cancel_requested: shows 停止要求中", () => {
    const engine = createTestEngine("cancel-requested");
    renderThinkingBar(engine, [makeJob({ cancel_requested: true })]);
    expect(screen.getByTestId("thinking-item-job-1")).toHaveTextContent("停止要求中");
  });

  it("sync error: shows 状態を確認できません and stops the dots", () => {
    const engine = createTestEngine("sync-error");
    renderThinkingBar(engine, [makeJob({ live_summary: "途中" })], { hasSyncError: true });
    const item = screen.getByTestId("thinking-item-job-1");
    expect(item).toHaveTextContent("状態を確認できません");
    expect(item.querySelector(".cv-dots")).toBeNull();
    expect(item).not.toHaveTextContent("途中");
  });

  it("completed but body not yet applied: shows 回答の反映待ち", () => {
    const engine = createTestEngine("reflecting");
    renderThinkingBar(engine, [
      makeJob({
        status: "completed",
        result_message_id: "msg-2",
        ended_at: "2026-12-15T01:03:00.000Z",
      }),
    ]);
    expect(screen.getByTestId("thinking-item-job-1")).toHaveTextContent("回答の反映待ち");
  });
});

describe("ThinkingBar member identity (per job)", () => {
  it("one origin, three seats: each row shows its own job's member name and color", () => {
    const engine = createTestEngine("identity-three");
    renderThinkingBar(engine, [
      makeJob({ job_id: "job-1", target_member_id: "mem-ai-1" }),
      makeJob({ job_id: "job-2", target_member_id: "mem-ai-2" }),
      makeJob({ job_id: "job-3", target_member_id: "mem-ai-3" }),
    ]);
    // 起点投稿の指名先は mem-ai-1 だけだが、行は実行席ごとに表示する。
    const first = screen.getByTestId("thinking-item-job-1");
    const second = screen.getByTestId("thinking-item-job-2");
    const third = screen.getByTestId("thinking-item-job-3");
    expect(first).toHaveTextContent("アリス");
    expect(second).toHaveTextContent("ボブ");
    expect(second).not.toHaveTextContent("アリス");
    expect(third).toHaveTextContent("カリン");
    expect(third).not.toHaveTextContent("アリス");
    const colors = new Set([
      first.getAttribute("data-color"),
      second.getAttribute("data-color"),
      third.getAttribute("data-color"),
    ]);
    expect(colors.size).toBe(3);
  });

  it("rows keep their own member regardless of order and partial completion", () => {
    const engine = createTestEngine("identity-order");
    const { rerender } = renderThinkingBar(engine, [
      makeJob({ job_id: "job-2", target_member_id: "mem-ai-2" }),
      makeJob({ job_id: "job-1", target_member_id: "mem-ai-1" }),
    ]);
    expect(screen.getByTestId("thinking-item-job-1")).toHaveTextContent("アリス");
    expect(screen.getByTestId("thinking-item-job-2")).toHaveTextContent("ボブ");
    // 片方が先に終わって行が外れても、残りの行の担当は入れ替わらない。
    rerender(
      wrap(
        engine,
        <ThinkingBar
          originMessage={makeMessage()}
          jobs={[makeJob({ job_id: "job-2", target_member_id: "mem-ai-2" })]}
          membersById={MEMBERS_BY_ID}
          hasCaughtUpToBoundary={true}
          hasSyncError={false}
          onSyncNow={async () => true}
        />,
      ),
    );
    const remaining = screen.getByTestId("thinking-item-job-2");
    expect(remaining).toHaveTextContent("ボブ");
    expect(remaining).not.toHaveTextContent("アリス");
  });

  it("unidentified target: shows 担当未確認 instead of borrowing another seat", () => {
    const engine = createTestEngine("identity-unknown");
    renderThinkingBar(engine, [
      makeJob({ job_id: "job-1", target_member_id: null }),
      makeJob({ job_id: "job-2", target_member_id: "mem-ghost" }),
    ]);
    for (const jobId of ["job-1", "job-2"]) {
      const item = screen.getByTestId(`thinking-item-${jobId}`);
      expect(item).toHaveTextContent("担当未確認");
      expect(item).not.toHaveTextContent("アリス");
      expect(item.getAttribute("data-color")).toBe("unknown");
    }
  });
});

describe("ThoughtSteps", () => {
  const steps = {
    v: 1 as const,
    items: [
      { kind: "thought" as const, text: "対象ファイルを確認しました" },
      { kind: "summary" as const, text: "検査結果を集計しました" },
    ],
    truncated: false,
  };

  function target(button: HTMLElement): HTMLElement {
    const id = button.getAttribute("aria-controls");
    const node = id ? button.ownerDocument.getElementById(id) : null;
    if (!node) throw new Error("aria-controls の参照先がありません");
    return node;
  }

  it("keeps the controlled panel mounted but inaccessible when collapsed", () => {
    render(<ThoughtSteps steps={steps} memberId="mem-ai-1" memberName="アリス" />);
    const button = screen.getByRole("button", { name: /アリスの思考ステップ/ });
    const panel = target(button);
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(panel).toHaveAttribute("data-open", "false");
    expect(panel).toHaveAttribute("aria-hidden", "true");
    expect(panel).toHaveAttribute("inert");
    expect(panel.querySelectorAll("li")).toHaveLength(2);
    expect(screen.queryByRole("region", { name: /公開された作業要約/ })).toBeNull();

    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("region", { name: /アリスの公開された作業要約/ })).toBe(panel);
    expect(panel).toHaveAttribute("data-open", "true");
    expect(panel).not.toHaveAttribute("inert");
    expect(panel).not.toHaveAttribute("aria-hidden", "true");
    expect(Array.from(panel.querySelectorAll("li"), (li) => li.textContent)).toEqual(
      steps.items.map((item) => item.text),
    );

    fireEvent.click(button);
    expect(target(button)).toBe(panel);
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(panel).toHaveAttribute("aria-hidden", "true");
    expect(panel).toHaveAttribute("inert");
    expect(panel).toHaveAttribute("data-open", "false");
    expect(screen.queryByRole("region", { name: /公開された作業要約/ })).toBeNull();
  });

  it("preserves row-local state, ID and notes across a snapshot refresh", () => {
    function rows(refresh: boolean) {
      return (
        <>
          <ThoughtSteps
            key="a"
            steps={{ ...steps, truncated: refresh }}
            memberId="mem-ai-1"
            memberName="アリス"
            interrupted={refresh}
          />
          <ThoughtSteps key="b" steps={{ ...steps }} memberId="mem-ai-2" memberName="ボブ" />
        </>
      );
    }
    const { rerender } = render(rows(false));
    const a = screen.getByRole("button", { name: /アリスの思考ステップ/ });
    const b = screen.getByRole("button", { name: /ボブの思考ステップ/ });
    const panel = target(a);
    expect(target(b).id).not.toBe(panel.id);
    fireEvent.click(a);
    rerender(rows(true));
    expect(target(screen.getByRole("button", { name: /アリスの思考ステップ/ }))).toBe(panel);
    expect(screen.getByRole("region", { name: /アリスの公開された作業要約/ })).toBe(panel);
    expect(panel).toHaveTextContent("一部省略されています");
    expect(panel).toHaveTextContent("中断まで");
    expect(screen.getByRole("button", { name: /ボブの思考ステップ/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(target(b)).toHaveAttribute("inert");
  });

  it("places only the badge inside the header; empty or absent steps keep the header", () => {
    function row(value: typeof steps | null) {
      return (
        <>
          <ThoughtSteps
            steps={value}
            memberId="mem-ai-1"
            memberName="アリス"
            renderHeader={(badge) => (
              <header>
                <strong>アリス</strong>
                <small>実装</small>
                {badge}
                <small>宛先</small>
              </header>
            )}
          />
          <div>本文</div>
        </>
      );
    }
    const { container, rerender } = render(row(steps));
    const badge = screen.getByRole("button", { name: /アリスの思考ステップ/ });
    expect(badge.parentElement?.tagName).toBe("HEADER");
    expect(badge.previousElementSibling).toHaveTextContent("実装");
    expect(badge.nextElementSibling).toHaveTextContent("宛先");
    expect(badge.parentElement?.nextElementSibling).toBe(target(badge));
    expect(target(badge).nextElementSibling).toHaveTextContent("本文");
    for (const value of [{ ...steps, items: [] }, null]) {
      rerender(row(value));
      expect(screen.queryByRole("button", { name: /思考ステップ/ })).toBeNull();
      expect(container.querySelector(".cv-thought")).toBeNull();
      expect(container.querySelector("header")?.nextElementSibling).toHaveTextContent("本文");
    }
  });
});
describe("MessageRow integration", () => {
  it("stageOne conversation: waiting jobs use the thinking display, not the legacy bar", () => {
    const engine = createTestEngine("row-running");
    renderRow(engine, confirmedRow(makeMessage()), [makeJob({ live_summary: "考え中の一文" })]);
    expect(screen.getByTestId("thinking-bar-msg-1")).toBeInTheDocument();
    expect(screen.queryByTestId("job-status-bar-msg-1")).toBeNull();
  });

  it("stageOne conversation: terminal jobs keep the legacy bar", () => {
    const engine = createTestEngine("row-failed");
    renderRow(engine, confirmedRow(makeMessage()), [
      makeJob({
        status: "failed",
        error_code: "CLI_TIMEOUT",
        ended_at: "2026-12-15T01:03:00.000Z",
      }),
    ]);
    expect(screen.queryByTestId("thinking-bar-msg-1")).toBeNull();
    expect(screen.getByTestId("job-status-bar-msg-1")).toBeInTheDocument();
  });

  it("thread rows keep the legacy bar even for running jobs", () => {
    const engine = createTestEngine("row-thread");
    renderRow(engine, confirmedRow(makeMessage()), [makeJob()], { isThread: true });
    expect(screen.queryByTestId("thinking-bar-msg-1")).toBeNull();
    expect(screen.getByTestId("job-status-bar-msg-1")).toBeInTheDocument();
  });

  it("AI message with saved steps shows the badge; without steps it does not", () => {
    const engine = createTestEngine("row-steps");
    const withSteps = makeMessage({
      id: "msg-ai-1",
      sender_type: "ai_member",
      sender_member_id: "mem-ai-1",
      content_md: "回答本文",
      delivery_status: "completed",
      job_id: "job-1",
      public_steps: {
        v: 1,
        items: [{ kind: "thought", text: "考えたこと" }],
        truncated: false,
      },
    });
    renderRow(engine, confirmedRow(withSteps), []);
    expect(screen.getByRole("button", { name: /思考ステップ/ })).toBeInTheDocument();

    cleanup();
    const engine2 = createTestEngine("row-no-steps");
    const withoutSteps = makeMessage({
      id: "msg-ai-2",
      sender_type: "ai_member",
      sender_member_id: "mem-ai-1",
      content_md: "回答本文",
      delivery_status: "completed",
      job_id: "job-1",
    });
    renderRow(engine2, confirmedRow(withoutSteps), []);
    expect(screen.queryByRole("button", { name: /思考ステップ/ })).toBeNull();
  });
});
