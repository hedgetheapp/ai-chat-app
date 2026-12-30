import * as shared from "@ai-chat-app/shared";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup as html } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConversationDetail } from "../conversation/types";
import type { OutboxEntry } from "../lib/outbox/types";
import { installSerialLocks } from "../test/fake-locks";
import { blockedQueue, confirmEmptyTail } from "./api";
import {
  clearUnconfirmedApproval,
  loadPendingBoardRefreshes,
  saveApprovalResolution,
  savePendingBoardRefresh,
  saveUnconfirmedApproval,
} from "./approval-unconfirmed";
import { BoardView, Commander, localStatusLabel } from "./board-view";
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
  completedPrefix,
  cutoff,
  elapsed,
  findTitle,
  finishCancel,
  mergeWaiting,
  omitted,
  operationFor,
  operationsFor,
  pending,
  permits,
  reconcile,
  recordRead,
  rememberServer,
  selectedIndex,
  shouldPoll,
  titleFor,
} from "./store";
import {
  type Board,
  type Card,
  type Column,
  type Group,
  parseBoard,
  parseDetail,
  parsePage,
} from "./types";

let localEntries: OutboxEntry[] = [];
vi.mock("../frame/outbox-context", () => ({
  useOutboxSnapshot: () => ({ entries: localEntries }),
}));
const openWindow = vi.hoisted(() => vi.fn());
vi.mock("../windows", () => ({ useWindows: () => ({ open: openWindow }) }));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useRouter: () => ({ history: { location: { href: "/" } } }),
  Link: () => null,
}));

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

// Round 8, item 10-A: normal allocation (board debts, resolutions)
// premises a working shared lock manager; the environment provides one
// explicitly.
beforeEach(() => {
  installSerialLocks();
});

afterEach(() => {
  localEntries = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window.navigator, "locks");
});

function first() {
  const col = parseBoard(board).columns[0];
  if (!col) throw new Error("fixture missing");
  return col;
}

it("counts all-period omissions and deduplicates across the entire snapshot", () => {
  const data = parseBoard(board);
  expect(omitted(first(), "completed")).toBe(4);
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
  expect(col.groups.completed.cards.map((item) => item.card_key)).toEqual([
    "finished",
    "outside",
    "extra",
  ]);
  expect(omitted(col, "completed")).toBe(2);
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
  const store = new BoardStore("p");
  const initial = store.snapshot();
  const data = parseBoard(board);
  store.snapshot = () => ({ ...initial, data, conversations });
  const draw = () => html(<BoardView store={store} visible />);
  const local = { ...entry, message_id: "pending-other" };
  localEntries = [local];
  expect(draw()).toContain("local-card-pending-other");
  expect(draw()).toContain('aria-label="実行中"');
  expect(data.columns[0]?.groups.waiting.total_count).toBe(0);
  conversations.clear();
  expect(draw()).not.toContain("local-card-pending-other");
  conversations.set("c", conversation as ConversationDetail);
  for (const state of ["acked", "failed_permanent"] as const) {
    localEntries = [{ ...local, state }];
    expect(draw()).not.toContain("local-card-pending-other");
  }
  localEntries = [local];
  const server = col.groups.awaiting_action.cards[0];
  if (!server) throw new Error("fixture");
  rememberServer(store.position.seen, [{ ...server, message_id: local.message_id }]);
  expect(draw()).not.toContain("local-card-pending-other");
  expect(badge(store.snapshot())).toBe(7);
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
  expect(
    store.snapshot().data?.columns[0]?.groups.completed.cards.map((item) => item.card_key),
  ).toEqual(["finished", "extra", "x", "y", "z"]);
  expect(store.snapshot().data?.columns[0]?.groups.completed.next_cursor).toBeNull();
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

it("removes Commander from S14 even when the old host passes growth data", () => {
  expect(html(<Commander value={parseBoard(board).commander} />)).toBe("");
});

it("shows three kinds of empty state, initial and retained errors", () => {
  vi.stubGlobal("navigator", { onLine: true });
  const store = new BoardStore("p");
  const base = store.snapshot();
  const data = parseBoard(board);
  const col = first();
  col.groups.completed = { ...empty, window_days: 7, older_count: 0 };
  col.groups.awaiting_action = { ...empty };
  const render = (value: typeof base) => {
    store.snapshot = () => value;
    return html(<BoardView store={store} visible />);
  };
  expect(render({ ...base, error: true })).toContain("ボードを取得できませんでした");
  expect(render({ ...base, data: { ...data, columns: [] } })).toContain(
    "表示できるメンバーはいません",
  );
  const unresolved = render({ ...base, data: { ...data, columns: [col] } });
  expect(unresolved).toContain("会話一覧を取得中");
  expect(unresolved).not.toContain("表示できるカードはありません");
  const held = render({
    ...base,
    missingDirectory: false,
    error: true,
    received: Date.parse(now),
    data: { ...data, columns: [col] },
  });
  expect(held).toContain("最新の状態を取得できません");
  expect(held).toContain("最終取得");
  expect(held).toContain("このプロジェクトに表示できるカードはありません");
  expect(held).not.toContain("完了履歴を開く");
  expect(held).not.toMatch(/aria-label="(確認|実行中|完了)"/);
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
  const read = shared.getJobStatusMeta;
  expect(localStatusLabel()).toBe(read("queued_local").displayLabel);
  vi.spyOn(shared, "getJobStatusMeta").mockImplementation((status) =>
    status === "queued_local"
      ? { ...read(status), displayLabel: "変更後の共有表記" }
      : read(status),
  );
  expect(localStatusLabel()).toBe("変更後の共有表記");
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

it("reconciles empty, duplicate and short terminal pages once, then retries the head", async () => {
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
    expect(omitted(col, "completed")).toBe(4);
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

function progressHead(n: number) {
  const run = {
    ...card,
    group: "working",
    status: "running",
    ended_at: null,
    elapsed_sec: 18,
    execution_session: null,
    card_key: "head",
  };
  const working = {
    cards: [run],
    next_cursor: "first",
    total_count: 3,
    omitted_count: 2,
    has_more: true,
  };
  return {
    ...board,
    action_required_total: n,
    columns: [
      { ...column, groups: { ...column.groups, working } },
      {
        ...column,
        member_id: "other",
        name: String(n),
        groups: {
          ...column.groups,
          completed: { ...empty, window_days: 7, older_count: 0 },
          awaiting_action: empty,
        },
      },
    ],
  };
}

function progressPage(cursor: string) {
  const first = cursor === "first";
  return {
    member_id: "alice",
    group: "working",
    cards: [
      {
        ...card,
        card_key: first ? "p1" : "p2",
        status: "running",
        group: "working",
        execution_session: null,
        ended_at: null,
        elapsed_sec: 12,
      },
    ],
    next_cursor: first ? "second" : null,
    has_more: first,
  };
}

it("N1: 6s first more and 3s x2 reread survive the 5s timer; clocks and peer recover", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  vi.stubGlobal("window", new EventTarget());
  const paths: string[] = [];
  let heads = 0;
  vi.stubGlobal("fetch", async (path: string) => {
    if (path.endsWith("/board")) return Response.json(progressHead(++heads));
    if (!path.includes("/cards?"))
      return Response.json({ conversations: [], members: [], assignments: [] });
    const cursor = new URL(path, "http://test.invalid").searchParams.get("cursor") ?? "";
    paths.push(cursor);
    const delay = paths.length === 1 ? 6000 : paths.length === 2 ? 0 : 3000;
    if (delay) await new Promise<void>((done) => setTimeout(done, delay));
    return Response.json(progressPage(cursor));
  });
  const store = new BoardStore("p");
  const stop = store.start();
  const rows = () => store.snapshot().data?.columns[0]?.groups.working.cards ?? [];
  try {
    await vi.advanceTimersByTimeAsync(0);
    const firstRead = store.more("alice", "working");
    await vi.advanceTimersByTimeAsync(5000);
    expect(paths).toEqual(["first"]);
    expect(badge(store.snapshot())).toBe(2);
    await vi.advanceTimersByTimeAsync(1000);
    await firstRead;
    expect(rows()).toHaveLength(2);
    await store.more("alice", "working");
    expect(paths).toEqual(["first", "second"]);
    await vi.advanceTimersByTimeAsync(9000);
    expect(store.pageState("alice", "working")).toBe("busy");
    expect(store.snapshot().data?.columns[1]?.name).toBe("4");
    expect(badge(store.snapshot())).toBe(4);
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.pageState("alice", "working")).toBeUndefined();
    expect(rows().map((row) => row.card_key)).toEqual(["head", "p1", "p2"]);
    expect(paths).toEqual(["first", "second", "first", "second"]);
    const last = rows().at(-1);
    if (!last) throw new Error("missing page");
    await vi.advanceTimersByTimeAsync(1000);
    expect(elapsed(12, cardTime(last, 0), Date.now(), !!store.pageState("alice", "working"))).toBe(
      13,
    );
  } finally {
    stop();
  }
});

it("N1: timeout is actionable, latched across polls, and only a manual retry resumes", async () => {
  vi.useFakeTimers();
  let attempts = 0;
  vi.stubGlobal("fetch", async (path: string) => {
    if (path.endsWith("/board")) return Response.json(progressHead(8));
    if (++attempts === 1) return new Promise<Response>(() => undefined);
    return Response.json(progressPage("first"));
  });
  const store = new BoardStore("p");
  await store.refresh();
  const pending = store.more("alice", "working");
  await vi.advanceTimersByTimeAsync(30_001);
  await pending;
  await store.refresh();
  expect(attempts).toBe(1);
  expect(store.pageState("alice", "working")).toBe("retry");
  expect(html(<BoardView store={store} visible />)).toContain("続きを再取得");
  await store.more("alice", "working");
  expect(attempts).toBe(2);
  expect(store.pageState("alice", "working")).toBeUndefined();
});

for (const change of ["move", "remove", "project"] as const) {
  it(`N1 / 315165a: ${change} supersedes an uncooperative old page`, async () => {
    let release: (value: Response) => void = () => undefined;
    const signals: (AbortSignal | null | undefined)[] = [];
    let reads = 0;
    const moved = parseBoard(progressHead(3));
    const owner = moved.columns[0];
    if (!owner) throw new Error("fixture");
    if (change === "remove") moved.columns.shift();
    else {
      owner.groups.working = { ...empty };
      const row = parsePage(progressPage("first")).cards[0];
      if (!row) throw new Error("fixture");
      owner.groups.failed = {
        ...empty,
        cards: [{ ...row, group: "failed", status: "failed" }],
        total_count: 1,
      };
    }
    vi.stubGlobal("fetch", async (path: string, options: RequestInit) => {
      if (path.endsWith("/board")) return Response.json(++reads === 1 ? progressHead(2) : moved);
      if (!path.includes("/cards?"))
        return Response.json({ conversations: [], members: [], assignments: [] });
      signals.push(options.signal);
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    });
    const store = new BoardStore("p");
    await store.refresh();
    const old = store.more("alice", "working");
    if (change === "project") {
      const stop = store.start();
      stop();
      const next = new BoardStore("p");
      await next.refresh();
      expect(next.snapshot().data?.columns[0]?.groups.failed.cards[0]?.card_key).toBe("p1");
    } else await store.refresh();
    expect(signals[0]?.aborted).toBe(true);
    release(Response.json(progressPage("first")));
    await old;
    expect(
      store.snapshot().data?.columns[0]?.groups.working.cards.some((row) => row.card_key === "p1"),
    ).not.toBe(true);
    if (change !== "project") expect(store.pageState("alice", "working")).toBeUndefined();
  });
}

it("R3 C / I1: app isolation does not clear unknown on reopening or re-POST", async () => {
  const engine = {};
  const scope = operationsFor(engine);
  const id = "reopen";
  const job = { ...parseDetail(detail).job, id, status: "running" };
  const post = vi.fn().mockRejectedValue(new TypeError("offline"));
  vi.stubGlobal("fetch", post);
  await scope.cancel("p", id, job.status, job);
  expect(scope.operationFor(id)?.state).toBe("unknown");
  const same = operationsFor(engine);
  expect(same).toBe(scope);
  expect(operationsFor({}).operationFor(id)).toBeUndefined();
  const current = { ...job };
  // CancelControl は getServerSnapshot を持たないため静的描画では操作状態を観測できない。
  // 再表示時の遮断はガードの実体である permits と操作状態で確認する。
  expect(same.operationFor(id)?.state).toBe("unknown");
  expect(same.permits(id, job.status, current)).toBe(false);
  await same.cancel("p", id, job.status, current);
  expect(post).toHaveBeenCalledTimes(1);
});

it("I1: other GET can verify rejection, but cannot bless a stale conversation", () => {
  const scope = operationsFor({});
  const old = { job_id: "refused", status: "running", cancel_requested: false };
  const before = beginRead();
  scope.finishCancel("p", old.job_id, old.status, "refused");
  scope.reconcile(old.job_id, old.status, false, beginRead());
  scope.confirmConversation(old, before);
  expect(scope.permits(old.job_id, old.status, old)).toBe(false);
  const fresh = { ...old };
  scope.confirmConversation(fresh, beginRead());
  expect(scope.permits(old.job_id, old.status, fresh)).toBe(true);
  expect(scope.permits(old.job_id, old.status, old)).toBe(false);
  scope.finishCancel("p", old.job_id, old.status, { status: "cancelled" });
  scope.confirmConversation(fresh, beginRead());
  expect(scope.permits(old.job_id, old.status, fresh)).toBe(false);
});

it("I2: only unique synchronized queue proof permits stopping", async () => {
  const jobs = parseBoard(queueFixture(0)).columns[0]?.groups.waiting.cards ?? [];
  expect(jobs).toHaveLength(20);
  const rows = jobs.map((job) => ({
    job_id: job.card_key,
    status: "queued",
    updated_at: job.updated_at,
  }));
  const base = {
    conversation_id: "c",
    boundary_seq: 1,
    applied_last_seq: 1,
    has_more: false,
    reset_required: false,
    job_snapshot: rows,
    summary: { needs_attention: true, auto_progressing: false },
  };
  for (const mismatch of [
    null,
    { applied_last_seq: 0 },
    { summary: null },
    { has_more: true },
    { job_snapshot: rows.slice(1) },
    { job_snapshot: [...rows, rows[0]] },
    { summary: { needs_attention: true, auto_progressing: true } },
  ]) {
    vi.stubGlobal("fetch", async () => Response.json({ ...base, ...mismatch }));
    expect(await blockedQueue("c", 1, jobs, new AbortController().signal)).toBe(mismatch === null);
  }
});

it("I3: composer alone does not establish an empty tail", async () => {
  const proof = {
    conversation_id: "thread",
    boundary_seq: 0,
    messages: [],
    has_more: false,
    reset_required: false,
  };
  for (const mismatch of [
    null,
    { conversation_id: "other" },
    { boundary_seq: 2 },
    { reset_required: true },
    { messages: [{}] },
  ]) {
    vi.stubGlobal("fetch", async () => Response.json({ ...proof, ...mismatch }));
    expect(await confirmEmptyTail("thread", new AbortController().signal)).toBe(mismatch === null);
  }
});

it("I6: delayed directory, failed directory and confirmed empty are different UI states", async () => {
  const store = new BoardStore("p");
  let phase = 0;
  vi.stubGlobal("fetch", async (path: string) => {
    if (path.endsWith("/board"))
      return Response.json({
        ...board,
        action_required_total: 0,
        columns: [
          {
            ...column,
            groups: {
              ...column.groups,
              awaiting_action: empty,
              completed: { ...empty, window_days: 7, older_count: 0 },
            },
          },
        ],
      });
    if (path.includes("/conversations") && phase === 0) throw new TypeError("lost");
    return Response.json({ conversations: [], members: [], assignments: [] });
  });
  const draw = () => html(<BoardView store={store} visible />);
  await store.refresh();
  expect(draw()).toContain("会話一覧を取得中");
  expect(draw()).not.toContain("表示できるカードはありません");
  await store.loadDirectory();
  expect(draw()).toContain("会話一覧を取得できませんでした");
  expect(draw()).not.toContain("表示できるカードはありません");
  phase++;
  await store.loadDirectory();
  expect(draw()).toContain("このプロジェクトに表示できるカードはありません");
  expect(badge(store.snapshot())).toBe(0);
});

it("I7: no name, failure and rename use the authoritative card, never tasks", async () => {
  const job = { ...parseDetail(detail).job, id: "rename", status: "completed" };
  const read = vi.fn().mockRejectedValueOnce(new TypeError("lost"));
  for (const title of ["初名", "改名後"])
    read.mockResolvedValueOnce(
      Response.json({
        ...empty,
        group: "completed",
        member_id: "alice",
        cards: [{ ...card, card_key: job.id, group: "completed", status: job.status, title }],
      }),
    );
  vi.stubGlobal("fetch", read);
  const signal = new AbortController().signal;
  await expect(findTitle(job, signal)).rejects.toThrow();
  expect(representative({ ...parseDetail(detail), job }, "")).toBe("ジョブ rename");
  for (const expected of ["初名", "改名後"]) {
    await findTitle(job, signal);
    expect(titleFor("p", job.id)).toBe(expected);
  }
});

it("I9: absent session shapes normalize to null; active session still requires an ID", () => {
  const parse = (execution_session: unknown) =>
    parsePage({
      ...empty,
      member_id: "alice",
      group: "awaiting_action",
      cards: [{ ...card, execution_session }],
    }).cards[0]?.execution_session;
  expect(parse(null)).toBeNull();
  expect(parse({ has_session: false, id: null })).toBeNull();
  expect(() => parse({ has_session: true, id: null })).toThrow();
});

it("I1: a 409 cannot grant automatic re-POST; an authoritative GET can establish terminal state", async () => {
  const scope = operationsFor({});
  const job = { ...parseDetail(detail).job, id: "conflict", status: "queued" };
  let posts = 0;
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (init?.method === "POST" || path.endsWith("/cancel")) {
      posts++;
      return Response.json({ error: "conflict", status: "running" }, { status: 409 });
    }
    return Response.json({ ...detail, job: { ...job, status: "completed" } });
  });
  await scope.cancel("p", job.id, job.status, job);
  expect(["refused", "unknown"]).toContain(scope.operationFor(job.id)?.state);
  expect(scope.permits(job.id, job.status, job)).toBe(false);
  await scope.cancel("p", job.id, job.status, job);
  await scope.verifyOperation("p", job.id);
  expect(scope.operationFor(job.id)).toMatchObject({ status: "completed", state: "verified" });
  expect(posts).toBe(1);
});

it("I5: completed preserves worker tie order across the historic boundary, not ended_at", () => {
  const data = parseBoard(board);
  const boundary = cutoff(data, "alice");
  const rows = [
    ["edited", 1000, -9999],
    ["tie-a", 0, -400],
    ["tie-z", 0, -200],
    ["old", -1, -1],
  ] as const;
  const done = data.columns[0]?.groups.completed;
  if (!done) throw new Error("fixture");
  done.cards = [];
  done.total_count = 4;
  done.older_count = 1;
  done.omitted_count = 4;
  const page = parsePage({
    ...empty,
    member_id: "alice",
    group: "completed",
    cards: rows.map(([key, updated, ended]) => ({
      ...card,
      group: "completed",
      status: "completed",
      card_key: key,
      updated_at: new Date(boundary + updated).toISOString(),
      ended_at: new Date(boundary + ended).toISOString(),
    })),
  });
  const result = appendPage(data, page).columns[0];
  if (!result) throw new Error("missing");
  expect(result.groups.completed.cards.map((row) => row.card_key)).toEqual([
    "edited",
    "tie-a",
    "tie-z",
    "old",
  ]);
  expect(omitted(result, "completed")).toBe(0);
  expect(result.groups.completed.older_count).toBe(1);
});

it("I7: published reasons and known destinations survive an absent title", () => {
  for (const [status, hint] of [
    ["manual_review", "会話で外部の結果を確認"],
    ["unresumable", "新規セッション"],
    ["failed", "理由を確認"],
  ]) {
    if (!status || !hint) throw new Error("fixture");
    const job = {
      ...parseDetail(detail).job,
      status,
      error: { code: "worker_code", message: "公開された理由" },
    };
    const markup = html(<Status item={job} />);
    expect(markup).toContain(hint);
    expect(markup).toContain("公開された理由");
  }
});

for (const manual of [false, true]) {
  it(`I4: record-5 is replaced after focus, manual choice=${manual}`, async () => {
    const pane = document.createElement("section");
    const chosen = document.createElement("button");
    document.body.append(pane, chosen);
    const sync = vi.fn(async () => true);
    const makeRow = () => {
      const el = document.createElement("article");
      Object.assign(el.dataset, {
        rowKind: "confirmed",
        conversation: "c",
        messageId: "record-5",
        rowSeq: "7",
        rowJob: "j",
        boardKind: "notice",
        ready: "true",
      });
      vi.spyOn(el, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 50, 50));
      el.scrollIntoView = vi.fn();
      bindRow(el, sync);
      return el;
    };
    vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
    const old = makeRow();
    const fresh = makeRow();
    pane.append(old);
    old.addEventListener(
      "focus",
      () => {
        old.replaceWith(fresh);
        if (manual) chosen.focus();
      },
      { once: true },
    );
    const owner = new AbortController();
    const failure = vi.fn();
    try {
      watchDestination(
        pane,
        {
          projectId: "p",
          conversationId: "c",
          jobId: "j",
          messageId: "record-5",
          row: "notice",
          serverSeq: 7,
        },
        owner,
        vi.fn(),
        failure,
      );
      await vi.waitFor(() => expect(pane.dataset.landingPhase).toBe(manual ? "failed" : "settled"));
      expect(sync).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(manual ? chosen : fresh);
      expect(failure).toHaveBeenCalledTimes(manual ? 1 : 0);
    } finally {
      owner.abort();
      pane.remove();
      chosen.remove();
    }
  });
}

it("merges only the proven completed prefix and keeps per-member cursors independent", () => {
  const data = parseBoard(board);
  const col = data.columns[0];
  if (!col?.groups.completed.cards[0]) throw new Error("fixture");
  const base = col.groups.completed.cards[0];
  const row = (key: string, member: string, day: string) => ({
    ...base,
    card_key: key,
    member_id: member,
    updated_at: `2026-10-${day}T00:00:00.000Z`,
  });
  const alice = Array.from({ length: 20 }, (_, index) =>
    row(`a-${String(index).padStart(2, "0")}`, "alice", "09"),
  );
  const bob = row("bob-old", "bob", "01");
  col.groups.completed = {
    ...col.groups.completed,
    total_count: 21,
    omitted_count: 1,
    older_count: 21,
    cards: alice,
  };
  data.columns.push({
    ...col,
    member_id: "bob",
    groups: {
      ...col.groups,
      completed: {
        ...col.groups.completed,
        total_count: 1,
        omitted_count: 0,
        older_count: 1,
        cards: [bob],
        has_more: false,
        next_cursor: null,
      },
    },
  });
  expect(completedPrefix(data).cards).toHaveLength(20);
  expect(completedPrefix(data).needMoreFrom).toEqual([]);
  const next = completedPrefix(data, null, 40);
  expect(next.cards).not.toContain(bob);
  expect(next.needMoreFrom).toEqual(["alice"]);
  expect(completedPrefix(data, "bob")).toMatchObject({ cards: [bob], hasMore: false });
  const last = row("alice-tail", "alice", "07");
  const after = appendPage(data, {
    member_id: "alice",
    group: "completed",
    cards: [last],
    has_more: false,
    next_cursor: null,
  });
  expect(completedPrefix(after, null, 40).cards.slice(-2)).toEqual([last, bob]);
  expect(completedPrefix(after, null, 40)).toMatchObject({
    total: 22,
    hasMore: false,
    needMoreFrom: [],
  });
});

/* S14: click the actual BoardView; use only in-memory responses. */
function s14Card(
  group: Group,
  status: string,
  key: string,
  member = "alice",
  kind: "job" | "task" = "job",
): Card {
  const seed = first().groups.awaiting_action.cards[0];
  if (!seed) throw new Error("card fixture missing");
  const labels: Record<string, string> = {
    queued: "待機中",
    todo: "未着手",
    running: "実行中",
    waiting_approval: "承認待ち",
    completed: "完了",
    failed: "失敗",
  };
  return {
    ...seed,
    card_type: kind,
    card_key: key,
    member_id: member,
    group,
    status,
    status_label: labels[status] ?? status,
    canonical_status: status,
    title: key,
  };
}
function s14Column(id: string, name: string, rows: Card[], more = 0): Column {
  const col = first();
  col.member_id = id;
  col.name = name;
  col.role_title = "設計";
  for (const group of ["awaiting_action", "failed", "working", "waiting", "completed"] as const) {
    const cards = rows.filter((row) => row.group === group);
    Object.assign(col.groups[group], empty, { cards, total_count: cards.length });
  }
  Object.assign(col.groups.completed, {
    total_count: col.groups.completed.cards.length + more,
    older_count: 0,
    omitted_count: more,
    has_more: !!more,
    next_cursor: more ? "member-cursor" : null,
  });
  return col;
}
function s14Board(columns: Column[]): Board {
  return { ...parseBoard(board), columns };
}
function fixtureStore(data: Board) {
  const store = new BoardStore("p");
  const snap = { ...store.snapshot(), data, missingDirectory: false };
  store.snapshot = () => snap;
  return store;
}
function mountBoard(store: BoardStore, hash?: string) {
  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  flushSync(() => root.render(<BoardView store={store} visible taskLandingHash={hash} />));
  const button = (label: string) => {
    const b = Array.from(el.querySelectorAll("button")).find(
      (b) => b.textContent?.replace("›", "").trim() === label,
    );
    if (!b) throw new Error("button not found: " + label);
    return b;
  };
  const cards = (section: string) =>
    Array.from(
      el.querySelectorAll<HTMLElement>(`section[aria-label="${section}"] [data-card]`),
    ).map((n) => n.dataset.card);
  return {
    el,
    button,
    cards,
    click: (b: HTMLElement) => flushSync(() => b.click()),
    close: () => {
      flushSync(() => root.unmount());
      el.remove();
    },
  };
}

it("U-27 maps all five groups once, keeps queued jobs and untouched tasks, and opens S13", () => {
  const alice = s14Column("alice", "アリス", [
    s14Card("awaiting_action", "waiting_approval", "approve"),
    s14Card("working", "running", "run"),
    s14Card("waiting", "todo", "not-started", "alice", "task"),
  ]);
  const bob = s14Column("bob", "ボブ", [
    s14Card("failed", "failed", "error", "bob"),
    s14Card("waiting", "queued", "queued", "bob"),
    s14Card("completed", "completed", "done", "bob"),
  ]);
  const ui = mountBoard(fixtureStore(s14Board([alice, bob])));
  try {
    expect([...ui.el.querySelectorAll("h3")].map((e) => e.textContent?.replace("›", ""))).toEqual([
      "確認",
      "実行中",
      "完了",
    ]);
    expect(ui.cards("確認")).toEqual(["approve", "error"]);
    expect(ui.cards("実行中")).toEqual(["run", "not-started", "queued"]);
    expect(ui.el.querySelector('[data-card="not-started"]')?.textContent).toContain("未着手");
    expect(ui.el.querySelector('[data-card="queued"] button')?.getAttribute("aria-label")).toBe(
      "ジョブ詳細：queued",
    );
    expect(ui.button("完了").getAttribute("aria-expanded")).toBe("false");
    expect(ui.cards("完了")).toEqual([]);
    const detail = ui.el.querySelector<HTMLButtonElement>(
      '[data-card="approve"] button:not([aria-label])',
    );
    if (!detail || detail.textContent !== "詳細") throw new Error("detail missing");
    openWindow.mockClear();
    ui.click(detail);
    expect(openWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { kind: "job", id: "approve" },
        presentation: "single-job-detail",
        triggerElement: detail,
      }),
    );
    expect(ui.el.querySelector('[data-card="run"]')?.textContent).toContain("停止");
    expect(ui.el.querySelector('[data-card="queued"]')?.textContent).not.toContain("停止");
  } finally {
    ui.close();
  }
});

it("U-27 filters by ID, shows compact member facts only for one, and auto-opens completed-only", () => {
  const ui = mountBoard(
    fixtureStore(
      s14Board([
        s14Column("alice", "アリス", [s14Card("awaiting_action", "waiting_approval", "approve")]),
        s14Column("bob", "ボブ", [s14Card("completed", "completed", "old", "bob")]),
        s14Column("empty", "空", []),
      ]),
    ),
  );
  try {
    expect(ui.button("全員").getAttribute("aria-pressed")).toBe("true");
    expect(ui.el.querySelector('[aria-label="メンバー状態"]')).toBeNull();
    expect(ui.el.querySelector('section[aria-label="実行中"]')).toBeNull();
    ui.click(ui.button("ボブ"));
    expect(ui.button("ボブ").getAttribute("aria-pressed")).toBe("true");
    expect(ui.el.querySelector('[aria-label="メンバー状態"]')?.textContent).toMatch(
      /ボブ.*稼働中のカードなし.*設計.*接続先：未確認.*model-x/,
    );
    expect(ui.el.querySelector('section[aria-label="確認"]')).toBeNull();
    expect(ui.cards("完了")).toEqual(["old"]);
    expect(ui.button("完了").getAttribute("aria-expanded")).toBe("true");
    ui.click(ui.button("完了"));
    expect(ui.button("完了").getAttribute("aria-expanded")).toBe("false");
    ui.click(ui.button("空"));
    expect(ui.el.querySelectorAll("h3")).toHaveLength(0);
    expect(ui.el.textContent).toContain("このメンバーに表示できるカードはありません");
    ui.click(ui.button("全員"));
    expect(ui.button("完了").getAttribute("aria-expanded")).toBe("false");
    expect(ui.el.querySelector('[aria-label="メンバー状態"]')).toBeNull();
    expect(ui.el.textContent).not.toMatch(/直近7日|完了履歴|Lv|EXP|指揮官/);
  } finally {
    ui.close();
  }
});

function pagesFixture() {
  const ids = Array.from({ length: 41 }, (_, i) => "a" + String(i).padStart(2, "0"));
  const rows = ids.map((id) => s14Card("completed", "completed", id));
  const bob = s14Card("completed", "completed", "z", "bob");
  const head = s14Board([
    s14Column("alice", "アリス", rows.slice(0, 20), 21),
    s14Column("bob", "ボブ", [bob]),
  ]);
  return { ids, rows, head };
}
it("U-27 reveals exactly 20, 40, then 42 through only the needed member cursor", async () => {
  const { head, ids, rows } = pagesFixture();
  const reads: string[] = [];
  vi.stubGlobal("fetch", async (path: string) => {
    if (path.endsWith("/board")) return Response.json(head);
    const q = new URL(path, "https://example.invalid").searchParams;
    if (q.get("member_id") !== "alice" || q.get("group") !== "completed" || q.get("limit") !== "20")
      throw new Error("wrong page request");
    const firstPage = q.get("cursor") === "member-cursor";
    reads.push(q.get("cursor") ?? "");
    return Response.json({
      member_id: "alice",
      group: "completed",
      cards: firstPage ? rows.slice(20, 40) : rows.slice(40),
      has_more: firstPage,
      next_cursor: firstPage ? "tail" : null,
    });
  });
  const store = new BoardStore("p");
  await store.refresh();
  const ui = mountBoard(store);
  try {
    expect(ui.cards("完了")).toEqual(ids.slice(0, 20));
    expect(reads).toEqual([]);
    ui.click(ui.button("もっと見る"));
    await vi.waitFor(() => expect(ui.cards("完了")).toEqual(ids.slice(0, 40)));
    expect(reads).toEqual(["member-cursor"]);
    expect(ui.cards("完了")).not.toContain("z");
    ui.click(ui.button("もっと見る"));
    await vi.waitFor(() => expect(ui.cards("完了")).toEqual([...ids, "z"]));
    expect(reads).toEqual(["member-cursor", "tail"]);
    expect(ui.el.textContent).not.toContain("もっと見る");
  } finally {
    ui.close();
  }
});

it("U-27 failed pagination holds the prefix; retry uses the same cursor without raising the limit", async () => {
  const { head, ids, rows } = pagesFixture();
  let reads = 0;
  vi.stubGlobal("fetch", async (path: string) => {
    if (path.endsWith("/board")) return Response.json(head);
    if (++reads === 1) throw new Error("offline");
    return Response.json({
      member_id: "alice",
      group: "completed",
      cards: rows.slice(20, 40),
      has_more: true,
      next_cursor: "tail",
    });
  });
  const store = new BoardStore("p");
  await store.refresh();
  const ui = mountBoard(store);
  try {
    ui.click(ui.button("もっと見る"));
    await vi.waitFor(() => expect(ui.el.textContent).toContain("続きを再取得"));
    expect(ui.cards("完了")).toEqual(ids.slice(0, 20));
    expect(reads).toBe(1);
    ui.click(ui.button("続きを再取得"));
    await vi.waitFor(() => expect(ui.cards("完了")).toEqual(ids.slice(0, 40)));
    expect(reads).toBe(2);
  } finally {
    ui.close();
  }
});

// BT-H: only the legacy history view reads the seven-day boundary.
const historyLabel = "過去の履歴を見る";
const findHistoryEntry = (el: HTMLElement) =>
  Array.from(el.querySelectorAll("button")).find((b) => b.textContent?.trim() === historyLabel);

it("BT-H shows history last only in the open completed section; returns to the same board", async () => {
  const alice = s14Column("alice", "アリス", [
    s14Card("working", "running", "active"),
    s14Card("completed", "completed", "recent"),
  ]);
  const bob = s14Column("bob", "ボブ", [s14Card("completed", "completed", "b", "bob")]);
  bob.groups.completed.older_count = 1; // All-members sum positive, first column alone has none.
  const reads: string[] = [];
  vi.stubGlobal("fetch", async (path: string) => {
    const q = new URL(path, "https://example.invalid").searchParams;
    reads.push(q.get("member_id") ?? "");
    return Response.json({
      member_id: q.get("member_id"),
      group: "completed",
      cards: [],
      has_more: false,
      next_cursor: null,
    });
  });
  const ui = mountBoard(fixtureStore(s14Board([alice, bob])));
  try {
    expect(findHistoryEntry(ui.el)).toBeUndefined();
    ui.click(ui.button("完了"));
    const entry = ui.button(historyLabel);
    const panel = ui.el.querySelector('section[aria-label="完了"]')!;
    expect(panel.contains(entry)).toBe(true);
    expect([...panel.querySelectorAll("button")].at(-1)).toBe(entry);
    expect(entry.classList.contains("bt-h-pill")).toBe(true);
    ui.click(entry);
    expect(ui.el.querySelector('[data-testid="s14-board"]')?.hasAttribute("hidden")).toBe(true);
    const back = ui.button("ボードに戻る");
    expect(back.closest("section")?.querySelector("h3")?.textContent).toBe(
      "完了履歴（直近7日より前）",
    );
    await vi.waitFor(() => expect(reads).toEqual(["alice"]));
    ui.click(back);
    expect(ui.el.querySelector('[data-testid="s14-board"]')?.hasAttribute("hidden")).toBe(false);
    expect(ui.button("完了").getAttribute("aria-expanded")).toBe("true");
    ui.click(ui.button("完了"));
    expect(findHistoryEntry(ui.el)).toBeUndefined(); // even during collapse animation
    ui.click(ui.button("アリス"));
    ui.click(ui.button("完了"));
    expect(ui.cards("完了")).toContain("recent");
    expect(findHistoryEntry(ui.el)).toBeUndefined();
    ui.click(ui.button("ボブ"));
    ui.click(ui.button(historyLabel));
    await vi.waitFor(() => expect(reads).toEqual(["alice", "bob"]));
    ui.click(ui.button("ボードに戻る"));
    expect(ui.button("ボブ").getAttribute("aria-pressed")).toBe("true");
  } finally {
    ui.close();
  }
});

it("BT-H appends the borderless history action beside more, never replacing pagination", () => {
  const rows = Array.from({ length: 21 }, (_, i) => s14Card("completed", "completed", "done-" + i));
  const col = s14Column("alice", "アリス", rows);
  col.groups.completed.older_count = 1;
  const ui = mountBoard(fixtureStore(s14Board([col])));
  try {
    const more = ui.button("もっと見る");
    const entry = ui.button(historyLabel);
    expect(more.nextElementSibling).toBe(entry);
    expect(entry.classList.contains("bt-h-link")).toBe(true);
    ui.click(more);
    expect(ui.cards("完了")).toHaveLength(21);
    expect(ui.button(historyLabel).classList.contains("bt-h-pill")).toBe(true);
  } finally {
    ui.close();
  }
});

it("BT-H exposes no history entry without a completed section", () => {
  const alice = s14Column("alice", "アリス", []);
  const bob = s14Column("bob", "ボブ", [s14Card("completed", "completed", "older", "bob")]);
  bob.groups.completed.older_count = 1;
  const ui = mountBoard(fixtureStore(s14Board([alice, bob])));
  try {
    expect(findHistoryEntry(ui.el)).toBeDefined();
    ui.click(ui.button("アリス"));
    expect(ui.el.querySelector('section[aria-label="完了"]')).toBeNull();
    expect(findHistoryEntry(ui.el)).toBeUndefined();
    ui.click(ui.button("全員"));
    expect(findHistoryEntry(ui.el)).toBeDefined();
  } finally {
    ui.close();
  }
});

it("BT-R4 projects only the selected member's display name and actual phase (old wire stays unknown)", () => {
  const data = parseBoard({
    ...board,
    columns: [
      {
        ...column,
        connection_label: "公開先Ａ",
        provider_key: "not-public",
        groups: {
          ...column.groups,
          working: {
            ...empty,
            total_count: 1,
            cards: [
              {
                ...card,
                group: "working",
                status: "running",
                status_label: "実行中",
                current_stage: "試験を開始",
              },
            ],
          },
        },
      },
      {
        ...column,
        member_id: "bob",
        name: "ボブ",
        groups: {
          ...column.groups,
          working: {
            ...empty,
            total_count: 1,
            cards: [
              {
                ...card,
                member_id: "bob",
                card_key: "bob-run",
                group: "working",
                status: "running",
                status_label: "実行中",
              },
            ],
          },
        },
      },
    ],
  });
  const ui = mountBoard(fixtureStore(data));
  try {
    ui.click(ui.button("アリス"));
    expect(ui.el.querySelector('[aria-label="メンバー状態"]')?.textContent).toContain(
      "接続先：公開先Ａ",
    );
    expect(ui.el.querySelector('[data-tone="work"]')?.textContent).toContain(
      "現在工程：試験を開始",
    );
    ui.click(ui.button("ボブ"));
    expect(ui.el.querySelector('[aria-label="メンバー状態"]')?.textContent).toContain(
      "接続先：未確認",
    );
    expect(ui.el.querySelector('[data-tone="work"]')?.textContent).toContain(
      "現在工程：工程未確認",
    );
    expect(ui.el.innerHTML).not.toMatch(/公開先Ａ|not-public|現在工程：実行中/);
  } finally {
    ui.close();
  }
});

it("pays a persisted U-28 board refresh debt for a displayed job (review item 7)", async () => {
  window.localStorage.clear();
  const store = new BoardStore("p");
  const request = vi.fn(async (path: string) =>
    String(path).endsWith("/board")
      ? Response.json(board)
      : Response.json({ conversations: [], assignments: [], members: [] }),
  );
  vi.stubGlobal("fetch", request);
  const boardGets = () =>
    request.mock.calls.filter((call) => String(call[0]).endsWith("/board")).length;
  const stop = store.start();
  try {
    await vi.waitFor(() => expect(store.snapshot().data).not.toBeNull());
    const before = boardGets();
    expect(before).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    // A confirmed approval success for job "j" could not be addressed to a
    // project at success time (old record without project_id, the detail
    // already closed): the debt was persisted instead of being held in the
    // detail component. The board store pays it from its own loaded data.
    savePendingBoardRefresh("j");
    await vi.waitFor(() => expect(boardGets()).toBe(before + 1));
    // Round 5, item 7-C: the debt is discharged only once the covering
    // load has actually landed (not when the refresh is merely issued),
    // so the clear is awaited rather than asserted synchronously.
    await vi.waitFor(() => expect(loadPendingBoardRefreshes()).toEqual([]), { timeout: 10000 });
  } finally {
    stop();
    window.localStorage.clear();
  }
});

it("round8 7-C: a different project's board load never discharges this project's debt", {
  timeout: 30000,
}, async () => {
  window.localStorage.clear();
  // Project Q's board: same shape as P's, but job "j" is not on it and
  // nothing is left unloaded in its awaiting_action group.
  const qBoard = JSON.parse(JSON.stringify(board)) as typeof board;
  qBoard.project = { ...project, id: "q" };
  for (const col of qBoard.columns) {
    for (const group of Object.values(col.groups)) {
      group.cards = group.cards.filter((c) => c.card_key !== "j");
      group.total_count = group.cards.length;
      group.omitted_count = 0;
      group.has_more = false;
      group.next_cursor = null;
    }
  }
  let failP = false;
  const request = vi.fn(async (path: string) => {
    const url = String(path);
    if (url.includes("/projects/q/")) return Response.json(qBoard);
    if (url.endsWith("/board")) {
      if (failP) throw new Error("offline");
      return Response.json(board);
    }
    return Response.json({ conversations: [], assignments: [], members: [] });
  });
  vi.stubGlobal("fetch", request);
  const pStore = new BoardStore("p");
  const stopP = pStore.start();
  try {
    await vi.waitFor(() => expect(pStore.snapshot().data).not.toBeNull());
    // Job j's success is confirmed with the project known (p), but the
    // paying board refresh FAILS, so the persisted debt survives.
    failP = true;
    await savePendingBoardRefresh("j");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(loadPendingBoardRefreshes().map((d) => d.job_id)).toContain("j");
    // The user opens project Q's board; its first GET succeeds. That
    // load does not reflect P's approval result, so it must not
    // discharge P's debt (round 7 discharged it here, because the
    // covered check ran before the project check).
    const qStore = new BoardStore("q");
    const stopQ = qStore.start();
    try {
      await vi.waitFor(() => expect(qStore.snapshot().data).not.toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(loadPendingBoardRefreshes().map((d) => d.job_id)).toContain("j");
      // A later notification for an unrelated job must not let Q's
      // already-landed load discharge the debt either.
      await saveUnconfirmedApproval({
        job_id: "unrelated-job",
        operation_id: "op-unrelated",
        approval_source: "job_detail",
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(loadPendingBoardRefreshes().map((d) => d.job_id)).toContain("j");
    } finally {
      stopQ();
    }
  } finally {
    stopP();
    window.localStorage.clear();
  }
});

it("round9 7-C: unloaded cards on ANOTHER project never discharge an unknown-project debt, and a project learned mid-load is re-checked at landing", {
  timeout: 30000,
}, async () => {
  window.localStorage.clear();
  // Project Q's board: job "j" is not on it, but its awaiting_action
  // group DOES have unloaded cards (round 8's test zeroed them; the
  // round-9 condition is exactly that another project also has some).
  const qBoard = JSON.parse(JSON.stringify(board)) as typeof board;
  qBoard.project = { ...project, id: "q" };
  for (const col of qBoard.columns) {
    for (const group of Object.values(col.groups)) {
      group.cards = group.cards.filter((c) => c.card_key !== "j");
      group.total_count = group.cards.length;
      group.omitted_count = 0;
      group.has_more = false;
      group.next_cursor = null;
    }
    col.groups.awaiting_action = {
      ...col.groups.awaiting_action,
      cards: [],
      total_count: 1,
      omitted_count: 1,
      has_more: true,
    };
    (col.groups.awaiting_action as { next_cursor: string | null }).next_cursor = "q-page-1";
  }
  const request = vi.fn(async (path: string) =>
    String(path).endsWith("/board")
      ? Response.json(qBoard)
      : Response.json({ conversations: [], assignments: [], members: [] }),
  );
  vi.stubGlobal("fetch", request);
  // The debt's target project is UNKNOWN at first: no resolution with a
  // project_id exists for job "j" yet.
  await savePendingBoardRefresh("j");
  expect(loadPendingBoardRefreshes().map((d) => d.job_id)).toContain("j");
  const qStore = new BoardStore("q");
  const stopQ = qStore.start();
  try {
    await vi.waitFor(() => expect(qStore.snapshot().data).not.toBeNull());
    // Q's first load lands (started after the debt): under round 8 the
    // mere existence of Q's unloaded awaiting-action cards let the
    // covered check discharge P's debt. It must survive.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(loadPendingBoardRefreshes().map((d) => d.job_id)).toContain("j");
    // A refresh of Q landing after a further notification changes
    // nothing either (the settle-on-landing path is gated the same).
    await qStore.refresh();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(loadPendingBoardRefreshes().map((d) => d.job_id)).toContain("j");
    // While a Q load is conceptually "the latest landed load", the
    // debt's project becomes known: it is P, not Q. Re-evaluation at
    // the next notification must still not discharge it on Q.
    await saveUnconfirmedApproval({
      job_id: "j",
      operation_id: "op-j",
      approval_source: "job_detail",
      project_id: "p",
    });
    await saveApprovalResolution("j", "op-j", "success");
    await clearUnconfirmedApproval("j", "op-j");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(loadPendingBoardRefreshes().map((d) => d.job_id)).toContain("j");
  } finally {
    stopQ();
    window.localStorage.clear();
  }
});

it("round4 7-A: a board load started before a success does not discharge its debt on arrival", {
  timeout: 30000,
}, async () => {
  window.localStorage.clear();
  const store = new BoardStore("p");
  let releaseFirst: (() => void) | undefined;
  let boardCalls = 0;
  const request = vi.fn(async (path: string) => {
    if (String(path).endsWith("/board")) {
      boardCalls += 1;
      if (boardCalls === 1)
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      return Response.json(board);
    }
    return Response.json({ conversations: [], assignments: [], members: [] });
  });
  vi.stubGlobal("fetch", request);
  const stop = store.start();
  try {
    await vi.waitFor(() => expect(releaseFirst).toBeDefined());
    // The approval success lands while the first board GET — started
    // before it — is still in flight. Its response may carry the
    // pre-approval state whenever it arrives.
    savePendingBoardRefresh("j");
    releaseFirst?.();
    // The debt is paid by a second GET started after the success, not
    // discharged by the stale arrival.
    await vi.waitFor(() => expect(boardCalls).toBeGreaterThanOrEqual(2), { timeout: 10000 });
    await vi.waitFor(() => expect(loadPendingBoardRefreshes()).toEqual([]), { timeout: 10000 });
  } finally {
    stop();
    window.localStorage.clear();
  }
});

it("round4 7-B: detects another tab's shared success with no detail open on this board", {
  timeout: 30000,
}, async () => {
  window.localStorage.clear();
  const store = new BoardStore("p");
  const request = vi.fn(async (path: string) =>
    String(path).endsWith("/board")
      ? Response.json(board)
      : Response.json({ conversations: [], assignments: [], members: [] }),
  );
  vi.stubGlobal("fetch", request);
  const boardGets = () =>
    request.mock.calls.filter((call) => String(call[0]).endsWith("/board")).length;
  const stop = store.start();
  try {
    await vi.waitFor(() => expect(store.snapshot().data).not.toBeNull());
    const before = boardGets();
    await new Promise((resolve) => setTimeout(resolve, 5));
    // No detail for job "j" exists on this board and no debt was saved:
    // the shared resolution itself is the success signal.
    await saveApprovalResolution("j", "op-other-tab", "success");
    await vi.waitFor(() => expect(boardGets()).toBeGreaterThanOrEqual(before + 1), {
      timeout: 10000,
    });
    expect(loadPendingBoardRefreshes()).toEqual([]);
  } finally {
    stop();
    window.localStorage.clear();
  }
});

it("round4 7-C: an extra page arriving with a debt job pays the debt by its fetch start", {
  timeout: 30000,
}, async () => {
  window.localStorage.clear();
  const head = s14Board([
    s14Column("alice", "アリス", [s14Card("completed", "completed", "done1")], 1),
  ]);
  const pageCard = s14Card("completed", "completed", "j2");
  let releasePage: (() => void) | undefined;
  let boardCalls = 0;
  const request = vi.fn(async (path: string) => {
    const p = String(path);
    if (p.endsWith("/board")) {
      boardCalls += 1;
      return Response.json(head);
    }
    if (p.includes("/board/cards")) {
      await new Promise<void>((resolve) => {
        releasePage = resolve;
      });
      return Response.json({
        member_id: "alice",
        group: "completed",
        cards: [pageCard],
        has_more: false,
        next_cursor: null,
      });
    }
    return Response.json({ conversations: [], assignments: [], members: [] });
  });
  vi.stubGlobal("fetch", request);
  const store = new BoardStore("p");
  const stop = store.start();
  try {
    await vi.waitFor(() => expect(store.snapshot().data).not.toBeNull());
    const before = boardCalls;
    const morePromise = store.more("alice", "completed");
    await vi.waitFor(() => expect(releasePage).toBeDefined());
    // The success lands while the extra page — started before it — is
    // still in flight; the page then makes job j2 visible on this board.
    savePendingBoardRefresh("j2");
    releasePage?.();
    await morePromise;
    // The stale page arrival pays the debt with a fresh head GET.
    await vi.waitFor(() => expect(boardCalls).toBeGreaterThanOrEqual(before + 1), {
      timeout: 10000,
    });
    expect(loadPendingBoardRefreshes()).toEqual([]);
  } finally {
    stop();
    window.localStorage.clear();
  }
});

// ---------------------------------------------------------------------------
// U-28 review round 5, item 7: causal (seq) ordering for board refreshes.

it("round5 7-A: a clock rollback does not discharge a board refresh debt", {
  timeout: 30000,
}, async () => {
  window.localStorage.clear();
  const store = new BoardStore("p");
  const request = vi.fn(async (path: string) =>
    String(path).endsWith("/board")
      ? Response.json(board)
      : Response.json({ conversations: [], assignments: [], members: [] }),
  );
  vi.stubGlobal("fetch", request);
  const boardGets = () =>
    request.mock.calls.filter((call) => String(call[0]).endsWith("/board")).length;
  let nowMs = 1_700_000_000_000;
  const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
  const stop = store.start();
  try {
    await vi.waitFor(() => expect(store.snapshot().data).not.toBeNull());
    const before = boardGets();
    // The device clock is corrected backwards before the success lands:
    // by wall-clock the earlier load now looks *newer* than the debt.
    nowMs -= 60_000;
    savePendingBoardRefresh("j");
    await vi.waitFor(() => expect(boardGets()).toBeGreaterThanOrEqual(before + 1), {
      timeout: 10000,
    });
    await vi.waitFor(() => expect(loadPendingBoardRefreshes()).toEqual([]), { timeout: 10000 });
  } finally {
    stop();
    dateSpy.mockRestore();
    window.localStorage.clear();
  }
});

it("round5 7-A: a clock rollback does not hide another tab's shared success", {
  timeout: 30000,
}, async () => {
  window.localStorage.clear();
  const store = new BoardStore("p");
  const request = vi.fn(async (path: string) =>
    String(path).endsWith("/board")
      ? Response.json(board)
      : Response.json({ conversations: [], assignments: [], members: [] }),
  );
  vi.stubGlobal("fetch", request);
  const boardGets = () =>
    request.mock.calls.filter((call) => String(call[0]).endsWith("/board")).length;
  let nowMs = 1_700_000_000_000;
  const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
  const stop = store.start();
  try {
    await vi.waitFor(() => expect(store.snapshot().data).not.toBeNull());
    const before = boardGets();
    nowMs -= 60_000;
    await saveApprovalResolution("j", "op-rolled-back", "success");
    await vi.waitFor(() => expect(boardGets()).toBeGreaterThanOrEqual(before + 1), {
      timeout: 10000,
    });
  } finally {
    stop();
    dateSpy.mockRestore();
    window.localStorage.clear();
  }
});

it("round5 7-B: two boards, only one holding the card, both refresh on a shared success", {
  timeout: 30000,
}, async () => {
  window.localStorage.clear();
  // Board B's project data totals 21 action-required jobs but its loaded
  // cards do not include job "j" (it sits on an unloaded page).
  const boardWithoutJ = {
    ...board,
    action_required_total: 21,
    columns: [
      {
        ...column,
        groups: {
          ...column.groups,
          awaiting_action: {
            cards: [],
            total_count: 21,
            omitted_count: 21,
            has_more: true,
            next_cursor: "opaque#next",
          },
        },
      },
    ],
  };
  let currentBoard: unknown = board;
  const request = vi.fn(async (path: string) =>
    String(path).endsWith("/board")
      ? Response.json(currentBoard)
      : Response.json({ conversations: [], assignments: [], members: [] }),
  );
  vi.stubGlobal("fetch", request);
  const boardGets = () =>
    request.mock.calls.filter((call) => String(call[0]).endsWith("/board")).length;
  const storeA = new BoardStore("p");
  const stopA = storeA.start();
  try {
    await vi.waitFor(() => expect(storeA.snapshot().data).not.toBeNull());
    currentBoard = boardWithoutJ;
    const storeB = new BoardStore("p");
    const stopB = storeB.start();
    try {
      await vi.waitFor(() => expect(storeB.snapshot().data).not.toBeNull());
      const before = boardGets();
      // Another tab approves job "j" (record carries project "p"): the
      // success is published and the record cleared.
      const { saveUnconfirmedApproval, clearUnconfirmedApproval } = await import(
        "./approval-unconfirmed"
      );
      await saveUnconfirmedApproval({
        job_id: "j",
        operation_id: "op-other-tab",
        approval_source: "job_detail",
        project_id: "p",
      });
      await saveApprovalResolution("j", "op-other-tab", "success");
      await clearUnconfirmedApproval("j", "op-other-tab");
      // Both boards owe a re-read: A because it displays the job, B
      // because the success belongs to its project even though the card
      // itself was never loaded there.
      await vi.waitFor(() => expect(boardGets()).toBeGreaterThanOrEqual(before + 2), {
        timeout: 10000,
      });
    } finally {
      stopB();
    }
  } finally {
    stopA();
    window.localStorage.clear();
  }
});

// ---------------------------------------------------------------------------
// U-28 review round 6, items 7-A/7-C/10: coverage is judged by loads that
// have LANDED, failed loads release their triggers, and inconsistent
// order information cannot loop board GETs forever.

it("round6 7-A/7-C: an in-flight load does not pay a debt, and a failed refresh re-triggers on the next notification", {
  timeout: 30000,
}, async () => {
  window.localStorage.clear();
  const store = new BoardStore("p");
  let boardCalls = 0;
  let failSecond: (() => void) | undefined;
  const request = vi.fn(async (path: string) => {
    if (!String(path).endsWith("/board")) {
      return Response.json({ conversations: [], assignments: [], members: [] });
    }
    boardCalls += 1;
    if (boardCalls === 2) {
      await new Promise<void>((_resolve, reject) => {
        failSecond = () => reject(new Error("offline"));
      });
    }
    return Response.json(board);
  });
  vi.stubGlobal("fetch", request);
  const stop = store.start();
  try {
    await vi.waitFor(() => expect(store.snapshot().data).not.toBeNull());
    expect(boardCalls).toBe(1);
    // A confirmed success leaves a debt; the board starts its paying GET.
    await savePendingBoardRefresh("j");
    await vi.waitFor(() => expect(boardCalls).toBe(2));
    await vi.waitFor(() => expect(failSecond).toBeDefined());
    // Another notification arrives while the paying GET is in flight.
    // The debt must NOT be treated as paid yet (round 6, item 7-A): the
    // in-flight load has landed nothing.
    await savePendingBoardRefresh("other-job");
    expect(loadPendingBoardRefreshes().map((debt) => debt.job_id)).toContain("j");
    // The paying GET fails. The debt survives and the trigger is
    // released, so the next notification starts a fresh paying GET
    // (round 6, item 7-C) instead of the debt being suppressed forever.
    failSecond?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(loadPendingBoardRefreshes().map((debt) => debt.job_id)).toContain("j");
    await savePendingBoardRefresh("other-job-2");
    await vi.waitFor(() => expect(boardCalls).toBe(3), { timeout: 10000 });
    await vi.waitFor(
      () => expect(loadPendingBoardRefreshes().map((debt) => debt.job_id)).not.toContain("j"),
      { timeout: 10000 },
    );
  } finally {
    stop();
    window.localStorage.clear();
  }
});

it("round6 10: a resolution seq the counter cannot reach does not loop board GETs", {
  timeout: 30000,
}, async () => {
  window.localStorage.clear();
  const { saveUnconfirmedApproval, clearUnconfirmedApproval } = await import(
    "./approval-unconfirmed"
  );
  await saveUnconfirmedApproval({
    job_id: "j",
    operation_id: "op-x",
    approval_source: "job_detail",
    project_id: "p",
  });
  await saveApprovalResolution("j", "op-x", "success");
  await clearUnconfirmedApproval("j", "op-x");
  // Simulate the round-6 item-10 aftermath: the published resolution
  // carries a seq far beyond anything the shared counter will hand out
  // again, so the seq coverage check can never be satisfied.
  for (let i = 0; i < window.localStorage.length; i += 1) {
    const k = window.localStorage.key(i);
    if (!k || !k.includes("approval-resolution")) continue;
    const row = JSON.parse(window.localStorage.getItem(k) as string) as Record<string, unknown>;
    row.seq = 9999;
    window.localStorage.setItem(k, JSON.stringify(row));
  }
  const store = new BoardStore("p");
  const request = vi.fn(async (path: string) =>
    String(path).endsWith("/board")
      ? Response.json(board)
      : Response.json({ conversations: [], assignments: [], members: [] }),
  );
  vi.stubGlobal("fetch", request);
  const boardGets = () =>
    request.mock.calls.filter((call) => String(call[0]).endsWith("/board")).length;
  const stop = store.start();
  try {
    await vi.waitFor(() => expect(store.snapshot().data).not.toBeNull());
    // The board owes one refresh for the uncovered success; after that
    // refresh lands, the backstop settles it and GETs stop — they do
    // not repeat on every landed load or notification.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const settled = boardGets();
    expect(settled).toBeGreaterThanOrEqual(2);
    expect(settled).toBeLessThanOrEqual(4);
    await savePendingBoardRefresh("other-job");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(boardGets()).toBe(settled);
  } finally {
    stop();
    window.localStorage.clear();
  }
});

// ---------------------------------------------------------------------------
// U-28 review round 7, item 7-C: a board-refresh debt for a job whose card
// this board has NOT loaded is still paid — the board's totals include the
// job even when it sits on an unloaded page. A failed paying load releases
// the trigger, and the covering load that later lands discharges the debt.

it("round7 7-C: a debt for an unloaded card triggers a refresh, retries after failure, and is discharged on landing", {
  timeout: 30000,
}, async () => {
  window.localStorage.clear();
  const boardWithoutJ = {
    ...board,
    action_required_total: 21,
    columns: [
      {
        ...column,
        groups: {
          ...column.groups,
          awaiting_action: {
            cards: [],
            total_count: 21,
            omitted_count: 21,
            has_more: true,
            next_cursor: "opaque#next",
          },
        },
      },
    ],
  };
  let boardCalls = 0;
  let failPaying = true;
  const request = vi.fn(async (path: string) => {
    if (!String(path).endsWith("/board")) {
      return Response.json({ conversations: [], assignments: [], members: [] });
    }
    boardCalls += 1;
    if (boardCalls === 2 && failPaying) throw new Error("offline");
    return Response.json(boardWithoutJ);
  });
  vi.stubGlobal("fetch", request);
  // Round 9, item 7-C setup change: the debt's target project is
  // KNOWN (p, via the shared resolution) in this scenario, published
  // before the board starts (so the board's first load already covers
  // the resolution itself and no extra refresh is owed for it). Round
  // 9 forbids discharging a project-UNKNOWN debt on the strength of
  // unloaded cards alone — another project's board must never erase
  // it — so the round-7 flow (trigger, retry after failure, discharge
  // on landing) is now exercised with the project established, which
  // is the condition under which this board provably covers the debt.
  await saveUnconfirmedApproval({
    job_id: "j-unloaded",
    operation_id: "op-unloaded",
    approval_source: "job_detail",
    project_id: "p",
  });
  await saveApprovalResolution("j-unloaded", "op-unloaded", "success");
  await clearUnconfirmedApproval("j-unloaded", "op-unloaded");
  const store = new BoardStore("p");
  const stop = store.start();
  try {
    await vi.waitFor(() => expect(store.snapshot().data).not.toBeNull());
    expect(boardCalls).toBe(1);
    // The job's card is not loaded on this board, yet its success debt
    // must trigger a paying refresh (round 7, item 7-C).
    await savePendingBoardRefresh("j-unloaded");
    await vi.waitFor(() => expect(boardCalls).toBe(2), { timeout: 10000 });
    // That refresh failed: the debt survives, and the next notification
    // re-triggers the paying refresh instead of the debt being stranded.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(loadPendingBoardRefreshes().map((debt) => debt.job_id)).toContain("j-unloaded");
    failPaying = false;
    await savePendingBoardRefresh("other-job");
    await vi.waitFor(() => expect(boardCalls).toBe(3), { timeout: 10000 });
    // The covering load landed: the debt is discharged on landing.
    await vi.waitFor(
      () =>
        expect(loadPendingBoardRefreshes().map((debt) => debt.job_id)).not.toContain("j-unloaded"),
      { timeout: 10000 },
    );
  } finally {
    stop();
    window.localStorage.clear();
  }
});

it("round10 10-B: an order-inconsistent unknown-project debt is kept without re-issuing board GETs", {
  timeout: 30000,
}, async () => {
  // Board variant: job "j" is NOT among the loaded cards, but the
  // awaiting_action group has an unloaded page the job may sit on, so
  // an unknown-project debt addressed to this board does trigger one
  // paying refresh.
  const variant = JSON.parse(JSON.stringify(board)) as typeof board;
  for (const col of variant.columns) {
    for (const group of Object.values(col.groups)) {
      group.cards = group.cards.filter((c) => c.card_key !== "j");
      group.total_count = group.cards.length;
      group.omitted_count = 0;
      group.has_more = false;
      group.next_cursor = null;
    }
    col.groups.awaiting_action = {
      ...col.groups.awaiting_action,
      cards: [],
      total_count: 1,
      omitted_count: 1,
      has_more: true,
    };
    (col.groups.awaiting_action as { next_cursor: string | null }).next_cursor = "page-1";
  }
  const DEBT_KEY = "ai-chat-app:u28:pending-board-refresh:j";
  // Two order-inconsistent debt shapes (review round 10, item 10-B):
  // a legacy at-only debt whose timestamp a 60s clock rollback made
  // unreachable for any landed load, and a debt whose seq sits above
  // the shared counter. For both, the coverage comparison can never
  // succeed, so the round-9 settle (which dropped the trigger mark
  // while keeping the record) re-triggered the debt on every landing.
  const shapes: Array<Record<string, unknown>> = [
    { job_id: "j", at: Date.now() + 60_000 },
    { job_id: "j", at: Date.now(), seq: 9999 },
  ];
  for (const shape of shapes) {
    window.localStorage.clear();
    window.localStorage.setItem(DEBT_KEY, JSON.stringify(shape));
    const request = vi.fn(async (path: string) =>
      String(path).endsWith("/board")
        ? Response.json(variant)
        : Response.json({ conversations: [], assignments: [], members: [] }),
    );
    vi.stubGlobal("fetch", request);
    const boardGets = () =>
      request.mock.calls.filter((call) => String(call[0]).endsWith("/board")).length;
    const store = new BoardStore("p");
    const stop = store.start();
    try {
      await vi.waitFor(() => expect(store.snapshot().data).not.toBeNull());
      // The first observation triggers one paying refresh (plus at
      // most the fixture's one-off repair load). After that the GETs
      // STOP, even though the debt is not (and can never be) covered:
      // the persisted record is kept for a later discharge, but the
      // same landed processing must not re-issue. Under the round-9
      // code the count kept growing on every landed load.
      await new Promise((resolve) => setTimeout(resolve, 400));
      const settledCount = boardGets();
      expect(settledCount).toBeGreaterThan(1);
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(boardGets()).toBe(settledCount);
      expect(loadPendingBoardRefreshes().map((d) => d.job_id)).toContain("j");
    } finally {
      stop();
      window.localStorage.clear();
    }
  }
});
