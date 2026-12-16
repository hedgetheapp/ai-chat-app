import { renderToStaticMarkup as html } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { ConversationDetail } from "../conversation/types";
import type { OutboxEntry } from "../lib/outbox/types";
import { BoardView, ColumnHead, Commander, localStatusLabel } from "./board-view";
import { Consumption, representative } from "./job-detail";
import { buildLanding, navigationTo, watchDestination } from "./landing";
import { bindRow } from "./pane";
import { actionLabel, CancelControl, Status, Times } from "./parts";
import {
  appendPage,
  BoardStore,
  badge,
  beginRead,
  cancel,
  cardTime,
  cutoff,
  elapsed,
  finishCancel,
  mergeWaiting,
  omitted,
  operationFor,
  pending,
  permits,
  reconcile,
  recordRead,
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
  execution_session: {
    id: "session",
    provider_session_id: "provider-record",
    has_session: true,
    continuity_state: "clean",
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
    target_member_id: member.id,
    accepted_settings: { effective_model: "design-model", effective_effort: "high" },
    status: "completed",
    status_label: "完了",
    timing,
    cancel_requested: false,
    usage: { input_tokens: 0 },
  },
  conversation,
  execution_session: {
    id: "session",
    provider_session_id: "provider-record",
    continuity_state: "clean",
    session_mode: "server_managed_aux",
    session_state: "resumable",
    session_state_reason: null,
    session_state_label: "継続可能",
    actual_model: "actual-model",
    observed_model: "observed-model",
    usage: { output_tokens: 12 },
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
  // 時刻の大小や会話一致だけは閉塞の証拠ではない。
  expect(shouldPoll(data, true)).toBe(true);
  expect(shouldPoll(data, true, new Set(["later"]))).toBe(false);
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
        cards: [
          { ...card, group: "completed", card_key: "extra" },
          ...["x", "y", "z"].map((card_key) => ({
            ...card,
            group: "completed",
            card_key,
            updated_at: "2026-11-28T00:00:00Z",
          })),
        ],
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
  // 消費量は区分ごとに照合する（P-02／C-04）。セッション報告値には出力のみ、
  // このジョブには入力0のみがあり、相手区分の欠落値は混ざらない。
  const reported = usage.split("セッション報告値")[1]?.split("このジョブ")[0] ?? "";
  const own = usage.split("このジョブ")[1] ?? "";
  expect(reported).toContain("出力 12 トークン");
  expect(reported).not.toContain("入力");
  expect(own).toContain("入力 0 トークン");
  expect(own).not.toContain("出力");
  expect(usage).not.toContain("接続報告ターン数");
  const props = { timing: data.job.timing, running: false, received: 0, held: false };
  expect(html(<Times {...props} />)).not.toContain("アプリ計測");
  expect(html(<Times {...props} measured={0} />)).toContain("アプリ計測");
  expect(
    representative(
      {
        ...data,
        job: { ...data.job, id: "other-title" },
        related_tasks: [
          { id: "z", title: "Z", status: "done" },
          { id: "a", title: "A", status: "done" },
        ],
      },
      "承認対象",
    ),
  ).toBe("承認対象");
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
  expect(operationFor("one")).toMatchObject({ state: "verified", status: "completed" });
  await cancel("p", "two", "running");
  expect(operationFor("two")?.state).toBe("unknown");
  await cancel("p", "three", "queued");
  expect(operationFor("three")).toMatchObject({ state: "reported", status: "running" });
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

it("keeps the shared queued_local wording and never recommends an unknown retry", () => {
  expect(localStatusLabel()).toBe("送信待ち（送信箱）");
  const job = {
    ...parseDetail(detail).job,
    status: "failed",
    error: { code: "unclassified", message: "公開理由" },
  };
  const markup = html(<Status item={job} />);
  expect(markup).toContain("公開理由");
  expect(markup).toContain("unclassified");
  expect(markup).not.toContain("再実行");
});

for (const order of ["board", "detail", "both-failed"]) {
  it(`protects stale views through ${order}, reopen and verification`, async () => {
    const id = `stale-${order}`;
    const job = { ...parseDetail(detail).job, status: "queued", id };
    const base = first().groups.awaiting_action.cards[0];
    if (!base) throw new Error("missing");
    const old = { ...base, status: "queued", card_key: id };
    const post = vi.fn().mockResolvedValueOnce(Response.json({ status: "cancelled" }));
    vi.stubGlobal("fetch", post);
    const prior = beginRead();
    recordRead(old, prior, 10);
    recordRead(job, prior, 10);
    await cancel("p", id, "queued", old);
    if (order !== "both-failed") {
      recordRead({ ...(order === "board" ? old : job), status: "cancelled" }, beginRead(), 20);
    }
    recordRead(job, prior, 30);
    for (const stale of [old, job]) {
      expect(permits(id, "queued", stale)).toBe(false);
      await cancel("p", id, "queued", stale);
    }
    const reopened = { ...job };
    recordRead(reopened, beginRead(), 40);
    expect(permits(id, "queued", reopened)).toBe(false);
    expect(operationFor(id)?.status).toBe("cancelled");
    expect(post).toHaveBeenCalledTimes(1);
  });
}

it("requires a fresh matching observation after refusal, claim and unknown", () => {
  const job = { ...parseDetail(detail).job, status: "queued", id: "claim" };
  recordRead(job, beginRead(), 1);
  finishCancel("p", job.id, job.status, "refused");
  expect(permits(job.id, job.status, job)).toBe(false);
  const fresh = { ...job };
  recordRead(fresh, beginRead(), 2);
  expect(permits(job.id, job.status, fresh)).toBe(true);
  expect(permits(job.id, job.status, job)).toBe(false);
  finishCancel("p", job.id, "queued", { status: "running" });
  recordRead(fresh, beginRead(), 3);
  expect(permits(job.id, job.status, fresh)).toBe(false);
  const running = { ...fresh, status: "running" };
  recordRead(running, beginRead(), 4);
  expect(permits(job.id, "running", running)).toBe(true);
  finishCancel("p", job.id, "running", "unknown");
  reconcile(job.id, "running");
  expect(operationFor(job.id)?.state).toBe("unknown");
  recordRead({ ...running, cancel_requested: true }, beginRead(), 5);
  expect(operationFor(job.id)?.state).toBe("requested");
});

it("reconciles empty, duplicate and out-of-window terminal pages once, then retries the head", async () => {
  for (const cards of [
    [],
    [{ ...card, group: "completed", card_key: "finished" }],
    [{ ...card, group: "completed", card_key: "past", updated_at: "2026-12-08T23:59:59Z" }],
  ]) {
    const store = new BoardStore("p");
    const request = vi.fn(async (path: string) =>
      Response.json(
        path.includes("/cards?")
          ? { ...empty, group: "completed", member_id: "alice", cards }
          : board,
      ),
    );
    vi.stubGlobal("fetch", request);
    await store.refresh();
    await store.more("alice", "completed");
    expect(request).toHaveBeenCalledTimes(4);
    expect(store.pageState("alice", "completed")).toBe("retry");
    const col = store.snapshot().data?.columns[0];
    if (!col) throw new Error("missing");
    expect(omitted(col, "completed")).toBe(1);
    await store.more("alice", "completed");
    expect(request.mock.calls[4]?.[0]).toBe("/api/v1/projects/p/board");
  }
});

it("keeps page observations and positions while another column and badge refresh", async () => {
  const store = new BoardStore("p");
  const running = { ...card, group: "working", status: "running", elapsed_sec: 20 };
  const working = {
    ...empty,
    total_count: 2,
    omitted_count: 1,
    has_more: true,
    next_cursor: "opaque",
    cards: [{ ...running, card_key: "run" }],
  };
  const head = {
    ...board,
    columns: [
      { ...column, groups: { ...column.groups, working } },
      {
        ...column,
        member_id: "b",
        groups: {
          ...column.groups,
          awaiting_action: empty,
          completed: { ...empty, older_count: 0, window_days: 7 },
        },
      },
    ],
  };
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json(head))
    .mockResolvedValueOnce(
      Response.json({
        ...empty,
        group: "working",
        member_id: "alice",
        cards: [{ ...running, card_key: "run2" }],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        ...head,
        action_required_total: 9,
        columns: head.columns.map((item) => ({ ...item, name: "new" })),
      }),
    )
    .mockRejectedValueOnce(new Error("offline"));
  vi.stubGlobal("fetch", request);
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
  await store.refresh();
  clock.mockReturnValue(5_000);
  await store.more("alice", "working");
  const rows = store.snapshot().data?.columns[0]?.groups.working.cards;
  if (!rows?.[0] || !rows[1]) throw new Error("missing");
  expect(rows.map((row) => cardTime(row, 0))).toEqual([1_000, 5_000]);
  store.position.tops.set("alice", 202);
  await store.refresh();
  expect(store.snapshot().data?.columns[0]?.groups.working.cards).toEqual(rows);
  expect(store.position.tops.get("alice")).toBe(202);
  expect(store.pageState("alice", "working")).toBe("retry");
  expect(store.snapshot().data?.columns[1]?.name).toBe("new");
  expect(badge(store.snapshot())).toBe(9);
});

it("keeps independent directory evidence and replaces it on confirmed reassignment", async () => {
  const store = new BoardStore("p");
  let phase = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (phase === 1 && path.includes("/conversations")) throw new Error("offline");
      if (phase === 2 && path.includes("/members")) throw new Error("offline");
      if (path.includes("/conversations"))
        return Response.json({
          conversations: [{ ...conversation, project_id: phase === 2 ? "q" : "p" }],
        });
      if (path.includes("/projects/p/members"))
        return Response.json({
          assignments: [{ id: "a", project_id: "p", member_id: "alice", is_active: 1, member }],
        });
      return Response.json({ members: [member] });
    }),
  );
  await store.loadDirectory();
  const last = store.snapshot();
  expect(last.conversations.has("c")).toBe(true);
  phase = 1;
  await store.loadDirectory();
  const held = store.snapshot();
  expect(held.conversations).toBe(last.conversations);
  expect(held.freshness.conversations).toEqual({
    at: last.freshness.conversations.at,
    failed: true,
  });
  expect(held.freshness.members.failed).toBe(false);
  phase = 2;
  await store.loadDirectory();
  expect(store.snapshot().conversations.has("c")).toBe(false);
  expect(store.snapshot().members.get("alice")?.name).toBe(member.name);
  expect(store.snapshot().assignments).toEqual(["alice"]);
  expect(store.snapshot().freshness.assignments.failed).toBe(true);
});

it("keeps a missing origin distinct from the parent lookup", () => {
  const target = { projectId: "p", conversationId: "thread", messageId: null, jobId: "j" };
  const request = buildLanding(target, {
    ...conversation,
    id: "thread",
    scope_type: "thread",
    parent_conversation_id: "c",
    root_message_id: "parent",
  } as ConversationDetail);
  expect(request).toMatchObject({ fromBoard: true, messageId: "parent", destination: target });
  expect(request?.threadConversationId).toBeUndefined();
});

function queueFixture(omittedCount: number) {
  const cards = Array.from({ length: 20 }, (_, index) => ({
    ...card,
    status: "queued",
    group: "waiting",
    card_key: `queue-${index}`,
  }));
  const waiting = {
    ...empty,
    cards,
    total_count: cards.length + omittedCount,
    omitted_count: omittedCount,
    has_more: omittedCount > 0,
    next_cursor: omittedCount ? "next" : null,
  };
  return {
    ...board,
    columns: [{ ...column, groups: { ...column.groups, waiting } }],
  };
}

it("uses the real 5s timer and only stops for complete sync evidence or hidden document", async () => {
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", new EventTarget());
  let boardReads = 0;
  let missing = 0;
  const times: number[] = [];
  let summaries = 0;
  const request = vi.fn(async (path: string) => {
    const data = queueFixture(missing);
    if (path.endsWith("/board")) {
      boardReads++;
      times.push(Date.now());
      return Response.json(data);
    }
    if (path.includes("/sync?")) {
      summaries++;
      return Response.json({
        conversation_id: "c",
        boundary_seq: 1,
        applied_last_seq: 1,
        has_more: false,
        reset_required: false,
        messages: [],
        thread_reply_counts: [],
        job_snapshot: data.columns[0]?.groups.waiting.cards.map((item) => ({
          job_id: item.card_key,
          status: item.status,
          updated_at: item.updated_at,
        })),
        summary: { needs_attention: true, auto_progressing: false },
      });
    }
    if (path.includes("/conversations")) return Response.json({ conversations: [conversation] });
    if (path.includes("/board/cards"))
      return Response.json({
        ...empty,
        group: "waiting",
        member_id: "alice",
        cards: [
          {
            ...card,
            card_key: "queue-21",
            group: "waiting",
            status: "queued",
            conversation_id: "q",
          },
        ],
      });
    return Response.json({ assignments: [], members: [] });
  });
  vi.stubGlobal("fetch", request);
  const store = new BoardStore("p");
  const stop = store.start();
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  try {
    await vi.waitFor(() => expect(summaries).toBeGreaterThan(0));
    await wait(5250);
    expect(boardReads).toBe(1);
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    missing = 1;
    await wait(5250);
    expect(boardReads).toBe(1);
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(boardReads).toBe(2);
    await vi.waitFor(() => expect(store.snapshot().loading).toBe(false));
    await store.more("alice", "waiting");
    expect(store.snapshot().data?.columns[0]?.groups.waiting.cards.at(-1)?.conversation_id).toBe(
      "q",
    );
    await vi.waitFor(() => expect(boardReads).toBe(3), { timeout: 7000 });
    expect((times[2] ?? 0) - (times[1] ?? 0)).toBeGreaterThanOrEqual(4900);
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    await wait(5250);
    expect(boardReads).toBe(3);
  } finally {
    stop();
  }
}, 30_000);

it("does not postpone the head timer while a page remains outstanding", async () => {
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", new EventTarget());
  let boardReads = 0;
  let release: (value: Response) => void = () => undefined;
  const gate = new Promise<Response>((resolve) => {
    release = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path.endsWith("/board")) {
        boardReads++;
        return Response.json(queueFixture(boardReads === 1 ? 1 : 0));
      }
      if (path.includes("/board/cards")) return gate;
      return Response.json({ conversations: [], assignments: [], members: [] });
    }),
  );
  const store = new BoardStore("p");
  const stop = store.start();
  try {
    await vi.waitFor(() => expect(store.snapshot().data).not.toBeNull());
    const slow = store.more("alice", "waiting");
    expect(store.pageState("alice", "waiting")).toBe("busy");
    await vi.waitFor(() => expect(boardReads).toBe(2), { timeout: 7200 });
    release(Response.json({ ...empty, group: "waiting", member_id: "alice" }));
    await slow;
    expect(store.pageState("alice", "waiting")).toBeUndefined();
  } finally {
    stop();
  }
}, 10_000);

it("reports rejected navigations, retries the same address and allows return", async () => {
  const navigate = vi.fn(async () => {
    throw new Error("cancelled");
  });
  const target = { projectId: "outside", conversationId: "thread", messageId: "m", jobId: "j" };
  const go = navigationTo(navigate); // 戻りは reject のみ
  const action = (label: string) =>
    Array.from(document.querySelectorAll("button")).find((el) => el.textContent === label);
  go(target);
  await vi.waitFor(() => expect(action("同じ対象で再試行")).toBeDefined());
  action("同じ対象で再試行")?.click();
  await vi.waitFor(() => expect(action("元の表示に戻る")).toBeDefined());
  expect(navigate).toHaveBeenCalledTimes(2);
  expect(navigate.mock.calls[0]).toEqual(navigate.mock.calls[1]);
  action("元の表示に戻る")?.click();
  expect(action("同じ対象で再試行")).toBeUndefined();
});

it("waits for sync and actual focus, updates and clears a same-row notice", async () => {
  const pane = document.createElement("section");
  const row = document.createElement("article");
  const item = document.createElement("li");
  const slot = document.createElement("span");
  slot.dataset.boardNotice = "";
  item.tabIndex = -1;
  Object.assign(row.dataset, {
    rowKind: "confirmed",
    conversation: "c",
    messageId: "m",
    ready: "true",
  });
  Object.assign(item.dataset, {
    boardJob: "j",
    boardConversation: "c",
    boardOrigin: "m",
    currentLabel: "実行中",
    stale: "false",
    synced: "true",
  });
  item.append(slot);
  row.append(item);
  pane.append(row);
  document.body.append(pane);
  for (const el of [pane, row, item]) {
    vi.spyOn(el, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 100 } as DOMRect);
  }
  item.scrollIntoView = vi.fn();
  let complete: (ok: boolean) => void = () => undefined;
  const owner = new AbortController();
  const failure = vi.fn();
  const feedback = vi.fn();
  try {
    const sync = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          complete = resolve;
        }),
    );
    bindRow(row, sync);
    watchDestination(
      pane,
      { conversationId: "c", projectId: "p", messageId: "m", jobId: "j", statusLabel: "承認待ち" },
      owner,
      feedback,
      failure,
    );
    await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(1));
    expect(document.activeElement).not.toBe(item);
    complete(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(item));
    await vi.waitFor(() =>
      expect(feedback).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: expect.stringContaining("実行中") }),
      ),
    );
    item.dataset.currentLabel = "完了";
    await vi.waitFor(() =>
      expect(feedback).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: expect.stringContaining("完了") }),
      ),
    );
    item.dataset.stale = "true";
    await vi.waitFor(() => expect(feedback).toHaveBeenLastCalledWith(null));
    expect(failure).not.toHaveBeenCalled();
  } finally {
    owner.abort();
    pane.remove();
  }
});
