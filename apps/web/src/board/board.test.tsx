import { renderToStaticMarkup as html } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { ConversationDetail } from "../conversation/types";
import type { OutboxEntry } from "../lib/outbox/types";
import { BoardView, ColumnHead, Commander } from "./board-view";
import { Consumption, representative } from "./job-detail";
import { buildLanding } from "./landing";
import { actionLabel, CancelControl, Times } from "./parts";
import {
  appendPage,
  BoardStore,
  badge,
  cancel,
  cutoff,
  elapsed,
  mergeWaiting,
  omitted,
  operationFor,
  pending,
  reconcile,
  rememberServer,
  selectedIndex,
  shouldPoll,
} from "./store";
import { parseBoard, parseDetail, parsePage } from "./types";

vi.mock("../frame/outbox-context", () => ({ useOutboxSnapshot: () => ({ entries: [] }) }));
vi.mock("../windows", () => ({ useWindows: () => ({}) }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn(), Link: () => null }));

const now = "2026-12-16T00:00:00.000Z";
const project = { id: "p", name: "制作", status: "active", sort_order: 1 };
const member = {
  id: "alice",
  name: "アリス",
  role_title: "設計",
  icon_preset_id: null,
  is_archived: 0,
};
const conversation = {
  id: "c",
  scope_type: "project_stream",
  project_id: "p",
  parent_conversation_id: null,
  root_message_id: null,
  title: "設計会議",
  reply_count: 0,
  last_server_seq: 1,
  last_turn_seq: 1,
  last_message_at: now,
  is_archived: 0,
  created_at: now,
  updated_at: now,
  project_status: "active",
  project_is_archived: false,
};
const timing = {
  estimated_sec: 60,
  started_at: now,
  ended_at: now,
  actual_sec: 0,
  elapsed_sec: null,
};
const card = {
  card_type: "job",
  card_key: "j",
  member_id: member.id,
  group: "awaiting_action",
  title: "承認対象",
  status: "waiting_approval",
  canonical_status: "waiting_approval",
  status_label: "承認待ち",
  conversation_id: "c",
  message_id: "m",
  created_at: now,
  updated_at: now,
  baton: { source_type: "user_instruction", hop_count: 0, max_hops: 5 },
  linked_tasks: [],
  related_notes: [],
  error: null,
  ...timing,
  accepted_settings: { effective_model: "design-model", effective_effort: "high" },
  execution_session: {
    id: "session",
    provider_session_id: "provider-record",
    has_session: true,
    session_state_label: "待機中",
    actual_model: "actual-model",
  },
};
const empty = { cards: [], total_count: 0, omitted_count: 0, has_more: false, next_cursor: null };
const column = {
  member_id: member.id,
  name: member.name,
  is_history_column: false,
  is_active_assignment: true,
  is_archived: false,
  effective_settings: { model: "model-x" },
  action_required_count: 3,
  growth: {
    rpg_level: 1,
    rpg_exp: 0,
    rpg_frame_tier: "bronze",
    total_active_sec: 0,
    completed_tasks_count: 0,
    created_docs_count: 0,
  },
  groups: {
    awaiting_action: { ...empty, cards: [card], total_count: 1 },
    failed: empty,
    working: empty,
    waiting: empty,
    completed: {
      ...empty,
      window_days: 7,
      older_count: 3,
      omitted_count: 4,
      total_count: 5,
      has_more: true,
      next_cursor: "opaque#1",
      cards: [
        {
          ...card,
          group: "completed",
          card_key: "finished",
          message_id: "old",
          status: "completed",
          status_label: "完了",
          title: "完了済み",
        },
      ],
    },
  },
};
const board = {
  project,
  generated_at: now,
  action_required_total: 7,
  columns: [column],
  commander: { app_user_id: "u", display_name: "清志", commander_level: 1, commander_exp: 0 },
};
const detail = {
  job: {
    ...card,
    id: "j",
    job_type: "chat",
    project_id: "p",
    target_member_name: member.name,
    status: "completed",
    status_label: "完了",
    timing,
    cancel_requested: false,
    usage: { input_tokens: 0 },
  },
  conversation,
  execution_session: {
    ...card.execution_session,
    session_state_label: "継続可能",
    committed_turn_count: 0,
    app_measured_total_sec: 91,
  },
  arrival_history: [],
  related_notes: [],
  related_tasks: [],
  predecessor_job: { id: "prev", status: "completed" },
  successor_jobs: [],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function first() {
  const col = parseBoard(board).columns[0];
  if (!col) throw new Error("fixture missing");
  return col;
}

it("keeps seven-day omissions and deduplicates across the entire snapshot", () => {
  const data = parseBoard(board);
  expect(omitted(first(), "completed")).toBe(1);
  expect(cutoff(data, "alice")).toBe(Date.parse("2026-12-09T00:00:00Z"));
  const extra = {
    ...card,
    group: "completed",
    card_key: "extra",
    updated_at: "2026-12-09T00:00:00Z",
  };
  const page = parsePage({
    ...empty,
    group: "completed",
    member_id: "alice",
    cards: [
      { ...extra, card_key: "outside", updated_at: "2026-12-08T23:59:59Z" },
      { ...extra, card_key: "j" },
      extra,
      extra,
    ],
  });
  const col = appendPage(data, page).columns[0];
  if (!col) throw new Error("missing");
  expect(col.groups.completed.cards.map((item) => item.card_key)).toEqual(["finished", "extra"]);
  expect(omitted(col, "completed")).toBe(0);
  expect(col.groups.completed.older_count).toBe(3);
  expect(data.action_required_total).toBe(7);
});

it("merges only eligible entries without changing counts; recognition survives response reversal", () => {
  const col = first();
  const entry: OutboxEntry = {
    message_id: "m",
    conversation_id: "c",
    state: "sending",
    enqueued_at: Date.parse(now) - 1,
    request: { message_id: "m", content_md: "本文", recipients: [{ member_id: "alice" }] },
    enqueue_seq: 1,
    attempt_count: 1,
    last_attempt_at: null,
    last_error_class: null,
    last_error_code: null,
    last_error_message: null,
    acceptance_unknown: false,
    consecutive_temp_failures: 0,
    temp_failure_started_at: null,
    next_attempt_at: null,
    save_ack: null,
    replaces_message_id: null,
    attempt_auth_generation: null,
    reconcile_failed: false,
  };
  const seen = new Set<string>();
  const conversations = new Map([["c", conversation as ConversationDetail]]);
  const visible = () =>
    pending(
      [
        entry,
        { ...entry, state: "acked" },
        { ...entry, state: "failed_permanent" },
        { ...entry, conversation_id: "other" },
      ],
      "p",
      conversations,
      "alice",
      seen,
    );
  expect(visible()).toEqual([entry]);
  expect(mergeWaiting(col.groups.awaiting_action.cards, visible())[0]).toBe(entry);
  expect(col.groups.waiting.cards).toHaveLength(0);
  rememberServer(seen, col.groups.awaiting_action.cards);
  rememberServer(seen, []);
  expect(visible()).toEqual([]);
});

it("polls unblocked work only in foreground and freezes held time", () => {
  const data = parseBoard(board);
  const col = data.columns[0];
  const job = col?.groups.awaiting_action.cards[0];
  if (!col || !job) throw new Error("fixture");
  expect(shouldPoll(data, true)).toBe(false);
  const queued = {
    ...job,
    status: "queued",
    group: "waiting" as const,
    card_key: "later",
    created_at: "2026-12-16T01:00:00Z",
  };
  col.groups.waiting.cards.push(queued);
  expect(shouldPoll(data, true)).toBe(false);
  queued.conversation_id = "parallel";
  expect(shouldPoll(data, true)).toBe(true);
  expect(shouldPoll(data, false)).toBe(false);
  expect(elapsed(3, 1000, 5000, false)).toBe(7);
  expect(elapsed(3, 1000, 5000, true)).toBe(3);
});

it("drops a late generation; keeps the group on failure and retries the same opaque cursor", async () => {
  const store = new BoardStore("p");
  let complete: (response: Response) => void = () => undefined;
  const old = new Promise<Response>((resolve) => {
    complete = resolve;
  });
  const request = vi
    .fn()
    .mockReturnValueOnce(old)
    .mockResolvedValueOnce(Response.json(board))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(
      Response.json({
        ...empty,
        member_id: "alice",
        group: "completed",
        cards: [{ ...card, group: "completed", card_key: "extra" }],
      }),
    );
  vi.stubGlobal("fetch", request);
  expect(badge(store.snapshot())).toBeUndefined();
  const prior = store.refresh();
  await store.refresh();
  complete(Response.json({ ...board, action_required_total: 99 }));
  await prior;
  expect(badge(store.snapshot())).toBe(7);
  const before = store.snapshot().data;
  await store.more("alice", "completed");
  expect(store.snapshot().data).toBe(before);
  expect(store.pageState("alice", "completed")).toBe("failed");
  await store.more("alice", "completed");
  expect(request.mock.calls[2]?.[0]).toBe(request.mock.calls[3]?.[0]);
  expect(request.mock.calls[3]?.[0]).toContain("cursor=opaque%231");
  expect(store.snapshot().data?.columns[0]?.groups.completed.cards).toHaveLength(2);
});

it("rejects a different project and removes a stale badge while retaining last good data", async () => {
  const store = new BoardStore("p");
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json(board))
      .mockResolvedValueOnce(Response.json({ ...board, project: { ...project, id: "q" } })),
  );
  await store.refresh();
  const before = store.snapshot();
  await store.refresh();
  const held = store.snapshot();
  expect(held.data).toBe(before.data);
  expect(held.received).toBe(before.received);
  expect(held.error).toBe(true);
  expect(badge(held)).toBeUndefined();
});

it("validates consumed values and leaves missing counters absent without hiding zero", () => {
  expect(() => parseBoard({ ...board, action_required_total: "7" })).toThrow();
  const data = parseDetail(detail);
  expect(data.execution_session?.session_state_label).toBe("継続可能");
  const usage = html(<Consumption detail={data} />);
  expect(usage).toContain("入力 0 トークン");
  expect(usage).not.toContain("出力");
  expect(usage).not.toContain("接続報告ターン数");
  const props = { timing: data.job.timing, running: false, received: 0, held: false };
  expect(html(<Times {...props} />)).not.toContain("アプリ計測");
  expect(html(<Times {...props} measured={0} />)).toContain("アプリ計測");
  expect(
    representative(
      {
        ...data,
        related_tasks: [
          { id: "z", title: "Z", status: "done" },
          { id: "a", title: "A", status: "done" },
        ],
      },
      "fallback",
    ),
  ).toBe("A");
});

it("keeps sending, requested, unknown and confirmed distinct without resending on claim", async () => {
  const post = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ status: "running", cancel_requested: true }))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(Response.json({ status: "running" }));
  vi.stubGlobal("fetch", post);
  const firstCall = cancel("p", "one", "running");
  expect(operationFor("one")?.state).toBe("sending");
  await cancel("p", "one", "running");
  await firstCall;
  expect(operationFor("one")?.state).toBe("requested");
  reconcile("one", "running");
  expect(operationFor("one")?.state).toBe("requested");
  reconcile("one", "completed");
  expect(operationFor("one")).toBeUndefined();
  await cancel("p", "two", "running");
  expect(operationFor("two")?.state).toBe("unknown");
  await cancel("p", "three", "queued");
  expect(operationFor("three")).toEqual({ state: "reported", status: "running" });
  expect(post).toHaveBeenCalledTimes(3);
  const job = { ...parseDetail(detail).job, status: "running", cancel_requested: true };
  expect(html(<CancelControl project="p" item={job} />)).toContain("停止を要求しました");
});

it("renders 24px and S7 in order, never a commander frame or fabricated remaining EXP", () => {
  const header = html(<ColumnHead col={first()} icon={null} />);
  expect(header).toContain('data-size="sm"');
  expect(header).toMatch(/アリス.*model-x.*フレーム帯.*累計 EXP.*累計稼働/);
  const commander = html(<Commander value={{ ...board.commander, commander_exp: null }} />);
  expect(commander).toContain("Lv 1");
  expect(commander).not.toMatch(/次の Lv|フレーム帯|data-icon/);
});

it("shows three kinds of empty state, initial and retained errors", () => {
  vi.stubGlobal("navigator", { onLine: true });
  const store = new BoardStore("p");
  const base = store.snapshot();
  const data = parseBoard(board);
  const col = first();
  col.groups.completed.cards = [];
  col.groups.awaiting_action.cards = [];
  const render = (value: typeof base) => {
    store.snapshot = () => value;
    return html(<BoardView store={store} visible />);
  };
  expect(render({ ...base, error: true })).toContain("ボードを取得できませんでした");
  expect(render({ ...base, data: { ...data, columns: [] } })).toContain(
    "表示できるメンバー列はありません",
  );
  const held = render({
    ...base,
    error: true,
    received: Date.parse(now),
    data: { ...data, columns: [col] },
  });
  expect(held).toContain("最新の状態を取得できません");
  expect(held).toContain("最終取得");
  expect(held).toContain("このプロジェクトに表示できるカードはありません");
  expect(held).toContain(">表示できるカードはありません<");
});

it("tracks the member rather than the old index; plain opens never claim a status landing", () => {
  const a = first();
  const b = { ...a, member_id: "b" };
  expect(selectedIndex([b, a], "alice", 0)).toBe(1);
  expect(selectedIndex([b], "alice", 1)).toBe(0);
  const target = { projectId: "p", conversationId: "c", jobId: "j", statusLabel: "承認待ち" };
  expect(buildLanding({ ...target, messageId: "m" })?.destination.jobId).toBe("j");
  expect(buildLanding({ ...target, messageId: null })).toBeNull();
  expect(actionLabel("waiting_approval", null)).toBe("会話を開く");
});
