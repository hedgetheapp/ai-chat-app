// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { OutboxProvider, type ProjectSummary, UnsavedChangesProvider } from "../frame";
import {
  type ConfirmedMessage,
  type ConversationDisplayRow,
  InMemoryBroadcastBus,
  InMemoryLockManager,
  OutboxEngine,
  type OutboxEntry,
} from "../lib/outbox";
import { WindowsProvider } from "../windows";
import { JobStatusBar } from "./job-status-bar";
import { MessageRow } from "./message-row";
import {
  CompletedCard,
  holdNew,
  LiveMembers,
  previousOrigin,
  StageFields,
  ThreadEntrance,
} from "./stage-one";
import type {
  ConversationDetail,
  ConversationMember,
  ConversationSyncResponse,
  SyncJobSnapshot,
  ThreadReplyCountEntry,
} from "./types";

const engines: OutboxEngine[] = [];
afterEach(() => {
  cleanup();
  for (const engine of engines.splice(0)) engine.stop();
  vi.restoreAllMocks();
});

const MEMBERS: readonly ConversationMember[] = [
  {
    id: "mem-ai-1",
    name: "アリス",
    role_title: "設計担当",
    icon_preset_id: "preset-01",
    is_archived: false,
  },
];
const MEMBERS_BY_ID = new Map(MEMBERS.map((m) => [m.id, m]));
const PROJECTS = [
  { id: "proj-alpha", name: "Alpha プロジェクト", status: "active" as const, sort_order: 1 },
];
const PROJECTS_WITH_BETA: readonly ProjectSummary[] = [
  ...PROJECTS,
  { id: "proj-beta", name: "Beta プロジェクト", status: "active", sort_order: 2 },
];

const THREAD_ID = "thread-1";
const ROOT_ID = "msg-root-1";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createTestEngine(suffix: string): OutboxEngine {
  const bus = new InMemoryBroadcastBus();
  const engine = new OutboxEngine({
    dbName: `t_stage_one_${suffix}_${Math.random().toString(36).slice(2)}`,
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
    structured_actions_json: null,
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
    ...overrides,
  };
}

function makeEntry(overrides: Partial<OutboxEntry> = {}): OutboxEntry {
  const messageId = overrides.message_id ?? "local-1";
  return {
    message_id: messageId,
    conversation_id: "conv-main",
    request: {
      message_id: messageId,
      content_md: "ローカル送信本文",
      recipients: [{ member_id: "mem-ai-1" }],
    },
    enqueue_seq: 1,
    enqueued_at: Date.parse("2026-12-15T01:00:00.000Z"),
    state: "queued",
    attempt_count: 0,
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

function localRow(entry: OutboxEntry): ConversationDisplayRow {
  return {
    kind: "local",
    message_id: entry.message_id,
    enqueue_seq: entry.enqueue_seq,
    entry,
    is_conflict_separate: false,
    syncing_after_remote_delete: false,
  };
}

interface RowExtra {
  readonly threadInfo?: ThreadReplyCountEntry;
  readonly onToggleThread?: (rootMessageId: string) => void;
  readonly viewProjectId?: string | null;
  readonly projects?: readonly ProjectSummary[];
  readonly threadSlot?: ReactNode;
}

function rowElement(row: ConversationDisplayRow, extra: RowExtra = {}) {
  return (
    <UnsavedChangesProvider>
      <WindowsProvider>
        <MessageRow
          stageOne
          row={row}
          allRows={[row]}
          jobsForOrigin={[]}
          membersById={MEMBERS_BY_ID}
          projects={extra.projects ?? PROJECTS}
          isMainConversation={false}
          viewProjectId={extra.viewProjectId ?? null}
          isThread={false}
          isArchived={false}
          hasZeroEnabledProviders={false}
          hasCaughtUpToBoundary
          hasSyncError={false}
          frozenNowMs={null}
          threadInfo={extra.threadInfo ?? null}
          onToggleThread={extra.onToggleThread}
          threadSlot={extra.threadSlot}
          onSyncNow={async () => true}
        />
      </WindowsProvider>
    </UnsavedChangesProvider>
  );
}

function renderRow(row: ConversationDisplayRow, extra: RowExtra = {}) {
  return render(rowElement(row, extra));
}

/** REF-02 の通常表示（HH:MM）。 */
function hourMinute(value: string | number): string {
  return new Intl.DateTimeFormat("ja-JP", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(value));
}

function makeDetail(lastServerSeq: number): ConversationDetail {
  return {
    id: THREAD_ID,
    scope_type: "thread",
    project_id: "proj-alpha",
    parent_conversation_id: "conv-main",
    root_message_id: ROOT_ID,
    title: "設計検討スレッド",
    reply_count: 3,
    last_server_seq: lastServerSeq,
    last_turn_seq: lastServerSeq,
    last_message_at: "2026-12-15T02:20:00.000Z",
    is_archived: 0,
    created_at: "2026-12-15T02:00:00.000Z",
    updated_at: "2026-12-15T02:20:00.000Z",
    project_status: null,
    project_is_archived: false,
  };
}

function makeSync(messages: readonly ConfirmedMessage[]): ConversationSyncResponse {
  return {
    conversation_id: THREAD_ID,
    boundary_seq: 20,
    applied_last_seq: null,
    has_more: false,
    reset_required: false,
    messages: [...messages],
    job_snapshot: [],
    summary: { needs_attention: false, auto_progressing: false },
    thread_reply_counts: [],
  };
}

/** 状態通知だけの 12 件（seq 9..20）。実発言は 1 件も含まない。 */
const NOTICES: readonly ConfirmedMessage[] = Array.from({ length: 12 }, (_, i) => {
  const seq = 9 + i;
  return makeMessage({
    id: `notice-${seq}`,
    conversation_id: THREAD_ID,
    server_seq: seq,
    turn_seq: seq,
    sender_type: "system",
    sender_member_id: null,
    content_md: `状態通知 ${seq}`,
    delivery_status: "completed",
    created_at: `2026-12-15T02:${String(seq).padStart(2, "0")}:00.000Z`,
  });
});

/** 状態通知の直前にある実返信（seq 5）。 */
const REAL_REPLY = makeMessage({
  id: "reply-real",
  conversation_id: THREAD_ID,
  server_seq: 5,
  turn_seq: 5,
  sender_type: "ai_member",
  sender_member_id: "mem-ai-1",
  content_md: "直近の実返信の本文",
  delivery_status: "completed",
  created_at: "2026-12-15T02:05:00.000Z",
});

function mockThreadFetch(includeRealReply: boolean) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes(`/api/v1/conversations/${THREAD_ID}/sync`)) {
      const afterSeq = Number(new URL(url, "http://localhost").searchParams.get("after_seq"));
      return jsonResponse(
        makeSync(includeRealReply && afterSeq === 0 ? [REAL_REPLY, ...NOTICES] : NOTICES),
      );
    }
    if (url.includes(`/api/v1/conversations/${THREAD_ID}`)) return jsonResponse(makeDetail(20));
    return jsonResponse({}, 404);
  });
}

for (const label of [false, true]) {
  for (const steps of [false, true]) {
    for (const id of [false, true]) {
      it(`independent optional running fields L=${label} S=${steps} I=${id}`, () => {
        render(
          <StageFields
            label={label ? "調査中" : undefined}
            steps={steps ? ["第一工程"] : []}
            sessionId={id ? "s-123" : undefined}
            index={steps ? 1 : undefined}
          />,
        );
        expect(!!screen.queryByText("調査中")).toBe(label);
        expect(!!screen.queryByText("#s-123")).toBe(id);
        const button = screen.queryByRole("button", { name: "工程履歴" });
        expect(!!button).toBe(steps);
        if (button) {
          expect(button.getAttribute("aria-expanded")).toBe("false");
          fireEvent.click(button);
          expect(button.getAttribute("aria-expanded")).toBe("true");
          expect(screen.getByText("第一工程")).toBeTruthy();
        }
      });
    }
  }
}

it("never manufactures an approval count or an empty member row", () => {
  const { rerender } = render(<LiveMembers members={[]} working={new Set()} stale={false} />);
  expect(screen.queryByRole("list")).toBeNull();
  rerender(
    <LiveMembers
      members={[
        { id: "m", name: "Astra", role_title: "", icon_preset_id: null, is_archived: false },
      ]}
      working={new Set(["m"])}
      stale
    />,
  );
  expect(screen.getByText(/Astra・稼働中/)).toBeTruthy();
  expect(screen.queryByText(/承認待ち/)).toBeNull();
});
it("shows no reply chip for zero replies", () => {
  render(
    <ThreadEntrance
      info={{ conversation_id: "T", root_message_id: "r", reply_count: 0 }}
      selected={false}
      title="root"
      previews={{ items: [], status: "pending" }}
      toggle={() => {}}
    />,
  );
  expect(screen.queryByRole("button")).toBeNull();
});
it.each([false, true])("reply preview: one header toggle when selected=%s", (selected) => {
  const toggle = vi.fn();
  const testId = `thread-toggle-${ROOT_ID}`;
  const { container } = render(
    <ThreadEntrance
      info={{ conversation_id: THREAD_ID, root_message_id: ROOT_ID, reply_count: 3 }}
      selected={selected}
      title="起点の依頼"
      previews={{ items: [], status: "pending" }}
      testId={testId}
      toggle={toggle}
    />,
  );
  const header = container.querySelector(".cv-preview > header:first-child");
  expect(header?.firstElementChild).toBe(screen.getByText("↩ 3件の返信"));
  const button = screen.getByTestId(testId);
  expect(header?.lastElementChild).toBe(button);
  expect(screen.getByRole("button")).toBe(button);
  const label = selected ? "返信 3件（閉じる）" : "返信 3件";
  expect(button.textContent).toContain(label);
  expect(button).toHaveAccessibleName(label);
  expect(button).toHaveAttribute("aria-expanded", String(selected));
  expect(screen.getByText(selected ? "閉じる" : "開く ›")).toBeVisible();
  expect(screen.queryByText(/スレッドで返信/)).toBeNull();
  fireEvent.click(button);
  expect(toggle).toHaveBeenCalledTimes(1);
});

it("holds arrivals while reading history, drafting, focused, or offline", () => {
  expect(holdNew(true, false, false, false)).toBe(false);
  expect(holdNew(false, false, false, false)).toBe(true);
  expect(holdNew(true, true, false, false)).toBe(true);
  expect(holdNew(true, false, true, false)).toBe(true);
  expect(holdNew(true, false, false, true)).toBe(true);
});

it("matches asynchronous results to origin job, conversation and intervening request", () => {
  const row = (id: string, seq: number, member: boolean, conv = "T") =>
    confirmedRow(
      makeMessage({
        id,
        conversation_id: conv,
        server_seq: seq,
        sender_type: member ? "ai_member" : "user",
        job_id: member ? "J" : null,
      }),
    );
  const job = makeJob({
    job_id: "J",
    message_id: "r1",
    result_message_id: "a1",
    status: "completed",
  });
  const origin = row("r1", 1, false);
  const later = row("r2", 2, false);
  const reply = row("a1", 3, true);

  expect(previousOrigin(reply, [origin, reply], [job], "T")).toBeNull();
  expect(previousOrigin(reply, [origin, later, reply], [job], "T")?.message.id).toBe("r1");
  expect(previousOrigin(reply, [origin, row("ai-2", 2, true), reply], [job], "T")).toBeNull();
  expect(previousOrigin(reply, [origin, later, reply], [job], "B")).toBeNull();
  expect(
    previousOrigin(reply, [origin, later, reply], [{ ...job, job_id: "other" }], "T"),
  ).toBeNull();

  // 同じ会話の新しい確定本人発言だけが対象。別会話・未確定・元依頼自身は数えない。
  const local = localRow(makeEntry({ conversation_id: "T" }));
  expect(
    previousOrigin(reply, [origin, row("r2", 2, false, "B"), local, origin, reply], [job], "T"),
  ).toBeNull();
  // 区間の外にある本人発言は対象外。結果行が表示行になければ区間を確定できない。
  expect(
    previousOrigin(
      reply,
      [row("before", 0, false), origin, reply, row("after", 4, false)],
      [job],
      "T",
    ),
  ).toBeNull();
  expect(previousOrigin(reply, [origin, later], [job], "T")).toBeNull();
  // 結果が元依頼より先に現れる逆順でも、区間は成立しない（レビュー任意指摘）。
  expect(previousOrigin(reply, [reply, origin, later], [job], "T")).toBeNull();
});

it("完了カードの先頭行に元依頼と278秒の実績を並べ、末尾のボタンで全文を開閉する", () => {
  const message = makeMessage({ content_md: "設計の確認\r\n依頼の補足" });
  const job = makeJob({
    status: "completed",
    started_at: "2026-12-15T01:03:00.000Z",
    ended_at: "2026-12-15T01:07:38.000Z",
  });
  const text = "結果1\n結果2\n結果3";
  const { container } = render(
    <CompletedCard origin={{ message, job }} text={text} full={<div>{text}</div>} />,
  );
  const header = container.querySelector(".cv-completed > .cv-completed-header:first-child");
  expect(header?.querySelector(":scope > .cv-completed-ref")?.textContent).toBe(
    `↪ ${hourMinute(message.created_at)} の依頼（設計の確認）`,
  );
  expect(header?.querySelector(":scope > .cv-completed-pill")?.textContent).toBe("完了・4分38秒");

  const button = screen.getByRole("button", { name: "差分・全文を開く ›", expanded: false });
  expect(container.querySelector(".cv-completed > .cv-completed-footer:last-child > button")).toBe(
    button,
  );
  expect(container.querySelector(".cv-excerpt")?.textContent).toBe("結果1\n結果2");
  expect(container.textContent).not.toContain("結果3");
  fireEvent.click(button);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(button.textContent).toBe("全文を閉じる");
  expect(container.querySelector(".cv-excerpt")).toBeNull();
  expect(container.textContent).toContain(text);
  fireEvent.click(button);
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(button.textContent).toBe("差分・全文を開く ›");
  expect(container.querySelector(".cv-excerpt")?.textContent).toBe("結果1\n結果2");
  expect(container.textContent).not.toContain("結果3");
});

it("完了カードは空の依頼先頭行を補わず、終了時刻がなければ完了のみを表示する", () => {
  const message = makeMessage({ content_md: "\n依頼の補足" });
  const job = makeJob({ status: "completed", ended_at: null });
  const { container } = render(
    <CompletedCard origin={{ message, job }} text="結果" full={<div>結果</div>} />,
  );
  expect(container.querySelector(".cv-completed-ref")?.textContent).toBe(
    `↪ ${hourMinute(message.created_at)} の依頼（）`,
  );
  expect(container.querySelector(".cv-completed-pill")?.textContent).toBe("完了");
});

// 項目1：現行契約で取得できるのは「L / S / I がすべて不在」の組み合わせだけ。
// 画面経路（JobStatusBar）でその組み合わせを確認する。8 通りの直接入力は上で網羅している。
it("screen path: a running job shows no stage label, no history toggle and no session under the current contract", () => {
  const engine = createTestEngine("job-status-bar");
  const origin = makeMessage({ id: "msg-origin", job_id: "job-run" });
  render(
    <OutboxProvider engine={engine}>
      <UnsavedChangesProvider>
        <WindowsProvider>
          <JobStatusBar
            stageOne
            originMessage={origin}
            jobs={[
              makeJob({
                job_id: "job-run",
                message_id: "msg-origin",
                status: "running",
                started_at: "2026-12-15T01:02:00.000Z",
              }),
            ]}
            confirmedRows={[]}
            membersById={MEMBERS_BY_ID}
            projects={PROJECTS}
            isMainConversation
            isArchived={false}
            hasZeroEnabledProviders={false}
            hasCaughtUpToBoundary
            hasSyncError={false}
            frozenNowMs={null}
            onSyncNow={async () => true}
          />
        </WindowsProvider>
      </UnsavedChangesProvider>
    </OutboxProvider>,
  );
  const item = screen.getByTestId("job-status-item-job-run");
  expect(item.getAttribute("data-cv-running")).toBe("true");
  // 常時表示の 1 行目（状態タイトル）と経過表示は維持される。
  expect(item.querySelector(".cv-run-title")?.textContent).toBe("作業中");
  expect(screen.getByTestId("job-elapsed-job-run")).toBeTruthy();
  // 段階ラベル（L）・工程履歴（S）・セッションID（I）は現行契約から取得できないため出さない。
  expect(item.querySelector(".cv-step-label")).toBeNull();
  expect(screen.queryByRole("button", { name: "工程履歴" })).toBeNull();
  expect(item.querySelector(".cv-step-list")).toBeNull();
  expect(item.textContent ?? "").not.toContain("#");
});

// 項目3：状態通知だけで埋まった直近 12 件でも、契約の範囲で最後の実発言まで遡る。
it("reply preview: displays the latest real reply even when the last 12 entries are all status notices", async () => {
  mockThreadFetch(true);
  renderRow(confirmedRow(makeMessage({ id: ROOT_ID, content_md: "起点の依頼" })), {
    threadInfo: { conversation_id: THREAD_ID, root_message_id: ROOT_ID, reply_count: 3 },
    onToggleThread: () => {},
  });
  await waitFor(() => expect(screen.getByText("直近の実返信の本文")).toBeTruthy());
  expect(screen.queryByText("返信の内容を取得できませんでした")).toBeNull();
  // 状態通知は実発言のプレビューに混ざらない。
  expect(screen.queryByText(/状態通知/)).toBeNull();
});

// 項目3：取得できないときは空の「取得完了」にせず、未取得であることを明示する。
it("reply preview: shows the not-obtained state instead of an empty ready preview", async () => {
  mockThreadFetch(false);
  renderRow(confirmedRow(makeMessage({ id: ROOT_ID, content_md: "起点の依頼" })), {
    threadInfo: { conversation_id: THREAD_ID, root_message_id: ROOT_ID, reply_count: 3 },
    onToggleThread: () => {},
  });
  await waitFor(() => expect(document.querySelector("[data-preview-unavailable]")).toBeTruthy());
  expect(screen.getByText("返信の内容を取得できませんでした")).toBeTruthy();
  expect(document.querySelectorAll(".cv-preview-row")).toHaveLength(0);
});

// 項目3：返信件数が増えたらプレビューを再取得し、新しく確定した実返信を出す。
it("reply preview: refetches and shows the newer real reply when the reply count grows", async () => {
  let latest = REAL_REPLY;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes(`/api/v1/conversations/${THREAD_ID}/sync`)) {
      const afterSeq = Number(new URL(url, "http://localhost").searchParams.get("after_seq"));
      return jsonResponse(makeSync(afterSeq === 0 ? [latest, ...NOTICES] : NOTICES));
    }
    if (url.includes(`/api/v1/conversations/${THREAD_ID}`)) return jsonResponse(makeDetail(20));
    return jsonResponse({}, 404);
  });
  const row = confirmedRow(makeMessage({ id: ROOT_ID, content_md: "起点の依頼" }));
  const { rerender } = render(
    rowElement(row, {
      threadInfo: { conversation_id: THREAD_ID, root_message_id: ROOT_ID, reply_count: 3 },
      onToggleThread: () => {},
    }),
  );
  await waitFor(() => expect(screen.getByText("直近の実返信の本文")).toBeTruthy());
  latest = makeMessage({
    id: "reply-real-2",
    conversation_id: THREAD_ID,
    server_seq: 21,
    turn_seq: 21,
    sender_type: "ai_member",
    sender_member_id: "mem-ai-1",
    content_md: "増えた返信の本文",
    delivery_status: "completed",
    created_at: "2026-12-15T02:21:00.000Z",
  });
  rerender(
    rowElement(row, {
      threadInfo: { conversation_id: THREAD_ID, root_message_id: ROOT_ID, reply_count: 4 },
      onToggleThread: () => {},
    }),
  );
  await waitFor(() => expect(screen.getByText("増えた返信の本文")).toBeTruthy());
  expect(screen.queryByText("直近の実返信の本文")).toBeNull();
});

const AUTONOMY_INFO: ThreadReplyCountEntry = {
  conversation_id: THREAD_ID,
  root_message_id: ROOT_ID,
  reply_count: 2,
};

function renderAutonomy(job: SyncJobSnapshot) {
  return render(
    <ThreadEntrance
      info={AUTONOMY_INFO}
      selected={false}
      stepsJob={job}
      title="起点の依頼"
      previews={{ items: [], status: "pending" }}
      toggle={() => {}}
    />,
  );
}

// 項目4(a)：完了ジョブの実 started_at / ended_at から、その差の経過時間をカード自身に出す。
it("autonomy card: a completed job with real times displays the elapsed time of their difference", () => {
  renderAutonomy(
    makeJob({
      job_id: "job-done",
      status: "completed",
      started_at: "2026-12-15T01:00:00.000Z",
      ended_at: "2026-12-15T01:01:05.000Z",
    }),
  );
  expect(screen.getByTestId("autonomous-status-job-done").textContent).toBe("完了");
  expect(screen.getByTestId("autonomous-elapsed-job-done").textContent).toContain("1分5秒");
  // 担当別ステップは存在しないので、アバターや工程行を捏造しない。
  expect(screen.queryByRole("list")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
});

// 項目4(b)：担当別ステップが無いときは、取得できた単一ジョブの状態と実時刻の経過を出す。
it("autonomy card: missing per-assignee steps shows the single job status and its real elapsed time", () => {
  renderAutonomy(
    makeJob({
      job_id: "job-fallback",
      status: "completed",
      started_at: "2026-12-15T01:00:00.000Z",
      ended_at: "2026-12-15T01:01:05.000Z",
    }),
  );
  const note = screen.getByTestId("autonomous-fallback-job-fallback");
  expect(note.textContent).toContain("担当別の内訳は取得できません");
  expect(note.textContent).toContain("取得できた単一ジョブの状態と経過時間を表示しています");
  expect(screen.getByTestId("autonomous-status-job-fallback").textContent).toBe("完了");
  expect(screen.getByTestId("autonomous-elapsed-job-fallback").textContent).toContain("1分5秒");
  expect(screen.queryByRole("list")).toBeNull();
  expect(document.querySelectorAll(".cv-avatar, .cv-small-avatar")).toHaveLength(0);
});

// 項目4(b)：実時刻も無いときは、取得できた単一ジョブの状態だけを出し、経過時間を捏造しない。
it("autonomy card: without real times only the obtained single job status is displayed", () => {
  renderAutonomy(
    makeJob({ job_id: "job-notime", status: "completed", started_at: null, ended_at: null }),
  );
  const note = screen.getByTestId("autonomous-fallback-job-notime");
  expect(note.textContent).toContain("取得できた単一ジョブの状態を表示しています");
  expect(note.textContent).not.toContain("経過時間");
  expect(screen.queryByTestId("autonomous-elapsed-job-notime")).toBeNull();
  expect(screen.queryByRole("list")).toBeNull();
});

// 項目5：通常表示は HH:MM、トグルで created_at の完全日時（年月日＋時分秒）を開く。
it("stage-1 normal message row: HH:MM normally and the full created_at datetime on toggle", () => {
  const createdAt = "2026-12-15T01:02:03.000Z";
  renderRow(confirmedRow(makeMessage({ id: "msg-time", created_at: createdAt })));
  const toggle = screen.getByTestId("stage-time-msg-time");
  expect(toggle.textContent).toBe(hourMinute(createdAt));
  expect(toggle.textContent).toMatch(/^\d{2}:\d{2}$/);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(toggle.textContent).toMatch(/^\d{4}年\d{1,2}月\d{1,2}日 \d{1,2}:\d{2}:\d{2}$/);
  expect(toggle.querySelector("time")?.getAttribute("dateTime")).toBe(createdAt);
  fireEvent.click(toggle);
  expect(toggle.textContent).toBe(hourMinute(createdAt));
});

// 項目5：送信箱行も同じ操作で enqueued_at の完全日時を開く。
it("stage-1 outbox row: HH:MM normally and the full enqueued_at datetime on toggle", () => {
  const enqueuedAt = Date.parse("2026-12-15T01:00:00.000Z");
  renderRow(localRow(makeEntry({ message_id: "local-1", enqueued_at: enqueuedAt })));
  const toggle = screen.getByTestId("stage-time-local-1");
  expect(toggle.textContent).toBe(hourMinute(enqueuedAt));
  expect(toggle.textContent).toMatch(/^\d{2}:\d{2}$/);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(toggle.textContent).toMatch(/^\d{4}年\d{1,2}月\d{1,2}日 \d{1,2}:\d{2}:\d{2}$/);
  expect(toggle.querySelector("time")?.getAttribute("dateTime")).toBe(
    new Date(enqueuedAt).toISOString(),
  );
  fireEvent.click(toggle);
  expect(toggle.textContent).toBe(hourMinute(enqueuedAt));
});

/** 確定行・送信箱行で共通のメッセージブロック構造。 */
function expectCommonMessageBlock(article: Element) {
  const block = article.querySelector(".cv-msg");
  expect(block).toBeTruthy();
  expect(Array.from(block?.children ?? []).map((child) => child.className)).toEqual([
    "cv-avatar",
    "cv-msg-main",
  ]);
  expect(block?.querySelector(".cv-msg-main > .cv-speaker > .cv-name")).toBeTruthy();
  expect(block?.querySelector(".cv-msg-main > .cv-body")).toBeTruthy();
  expect(block?.querySelector(".cv-speaker > [data-stage-time]")).toBeTruthy();
}

// 項目6：送信箱行と確定行が同じ構造（共通クラス）で組まれていることを描画で確認する。
it("stage-1 outbox row and confirmed row share the common message-block structure", () => {
  const { container: localContainer } = renderRow(localRow(makeEntry({ message_id: "local-1" })));
  const localArticle = localContainer.querySelector('[data-testid="message-row-local-local-1"]');
  expect(localArticle?.getAttribute("data-cv-row")).toBe("self");
  expectCommonMessageBlock(localArticle as Element);
  cleanup();
  const { container: confirmedContainer } = renderRow(
    confirmedRow(makeMessage({ id: "msg-struct" })),
  );
  const confirmedArticle = confirmedContainer.querySelector(
    '[data-testid="message-row-msg-struct"]',
  );
  expect(confirmedArticle?.getAttribute("data-cv-row")).toBe("self");
  expectCommonMessageBlock(confirmedArticle as Element);
});

// 行先バッジ：表示中の会話と同じ宛先なら出さず、異なる宛先のときだけ出す（本人発言の行で確認）。
it.each([
  { view: null, destination: null, expected: null },
  { view: null, destination: "proj-alpha", expected: "Alpha プロジェクト" },
  { view: "proj-alpha", destination: "proj-alpha", expected: null },
  { view: "proj-alpha", destination: null, expected: "メイン会話" },
  { view: "proj-alpha", destination: "proj-beta", expected: "Beta プロジェクト" },
])(
  "stage-1 destination badge: view=$view message=$destination shows $expected",
  ({ view, destination, expected }) => {
    const { container } = renderRow(
      confirmedRow(makeMessage({ id: "msg-destination", project_id: destination })),
      { viewProjectId: view, projects: PROJECTS_WITH_BETA },
    );
    const badge = container.querySelector(".cv-destination");
    if (expected === null) {
      expect(badge).toBeNull();
    } else {
      expect(badge).not.toBeNull();
      expect(badge?.textContent).toBe(expected);
    }
  },
);

// §1.2：スレッド作成の常設行を置かない。返信の無い分岐可能行は ⋯ トリガを出さず、
// スレッド操作ボタンだけを DOM に残す（開閉は行タップ／長押しが担う）。
it("stage-1 branchable row without replies renders no permanent trigger, only the thread action", () => {
  renderRow(confirmedRow(makeMessage({ id: "msg-actions" })), { onToggleThread: () => {} });
  expect(screen.queryByRole("button", { name: "発言の操作" })).toBeNull();
  expect(document.querySelector(".cv-trigger")).toBeNull();
  const action = screen.getByTestId("thread-toggle-msg-actions");
  expect(action.getAttribute("aria-label")).toBe("スレッドを作成");
  expect(action.textContent).toBe("スレッドを作成");
});

// §1.2：既存スレッドがある行は、返信が 0 件でも従来どおり「スレッドを開く」を出す。
it("stage-1 row with an existing empty thread keeps the open-thread label and no trigger", () => {
  renderRow(confirmedRow(makeMessage({ id: "msg-open" })), {
    threadInfo: { conversation_id: THREAD_ID, root_message_id: "msg-open", reply_count: 0 },
    onToggleThread: () => {},
  });
  expect(screen.queryByRole("button", { name: "発言の操作" })).toBeNull();
  const action = screen.getByTestId("thread-toggle-msg-open");
  expect(action.getAttribute("aria-label")).toBe("スレッドを開く");
  expect(action.textContent).toBe("スレッドを開く");
});

// §1.2：長押し（contextmenu）で行の操作メニューを開く。既定動作（ネイティブの
// コンテキストメニュー）は抑止する（fireEvent は preventDefault されると false を返す）。
it("stage-1 row context menu opens the thread action menu", () => {
  renderRow(confirmedRow(makeMessage({ id: "msg-ctx" })), { onToggleThread: () => {} });
  const article = screen.getByTestId("message-row-msg-ctx");
  expect(article.getAttribute("data-menu")).toBeNull();
  expect(fireEvent.contextMenu(article)).toBe(false);
  expect(article.getAttribute("data-menu")).toBe("true");
});

// §1.2：行タップで開閉するが、操作要素のクリックでは開閉しない。
it("stage-1 row tap toggles the thread action menu except on interactive children", () => {
  renderRow(confirmedRow(makeMessage({ id: "msg-tap" })), { onToggleThread: () => {} });
  const article = screen.getByTestId("message-row-msg-tap");
  const body = article.querySelector(".cv-body");
  expect(body).toBeTruthy();
  fireEvent.click(body as Element);
  expect(article.getAttribute("data-menu")).toBe("true");
  fireEvent.click(body as Element);
  expect(article.getAttribute("data-menu")).toBeNull();
  // 時刻トグル（button）は自身の操作だけを行い、メニューは開閉しない。
  fireEvent.click(screen.getByTestId("stage-time-msg-tap"));
  expect(article.getAttribute("data-menu")).toBeNull();
});

// §1.2：スレッド操作ボタンは従来どおりハンドラを呼び、メニューを閉じる。
it("stage-1 thread action button calls the toggle handler and closes the menu", () => {
  const toggle = vi.fn();
  renderRow(confirmedRow(makeMessage({ id: "msg-act" })), { onToggleThread: toggle });
  const article = screen.getByTestId("message-row-msg-act");
  fireEvent.contextMenu(article);
  expect(article.getAttribute("data-menu")).toBe("true");
  fireEvent.click(screen.getByTestId("thread-toggle-msg-act"));
  expect(toggle).toHaveBeenCalledTimes(1);
  expect(toggle).toHaveBeenCalledWith("msg-act");
  expect(article.getAttribute("data-menu")).toBeNull();
});

// §1.2／C2・C3：ポインタ起点のクリック（detail >= 1）では、メニューを閉じた後に
// ボタンへ残る DOM フォーカスを解放する。残ったままだと :focus-within の開示ルールが
// 効き続け、メニューが閉じても操作ボタンが見えたままになる。
it("stage-1 thread action button releases focus after a pointer click", () => {
  const toggle = vi.fn();
  renderRow(confirmedRow(makeMessage({ id: "msg-pointer" })), { onToggleThread: toggle });
  const article = screen.getByTestId("message-row-msg-pointer");
  fireEvent.contextMenu(article);
  expect(article.getAttribute("data-menu")).toBe("true");
  const action = screen.getByTestId("thread-toggle-msg-pointer");
  action.focus();
  expect(document.activeElement).toBe(action);
  fireEvent.click(action, { detail: 1 });
  expect(toggle).toHaveBeenCalledTimes(1);
  expect(toggle).toHaveBeenCalledWith("msg-pointer");
  expect(article.getAttribute("data-menu")).toBeNull();
  expect(document.activeElement).not.toBe(action);
});

// §1.2／C6：キーボード起動（Enter／Space は detail === 0 の click になる）では
// フォーカスを保持し、focus-within による可視化＝到達性を損なわない。
it("stage-1 thread action button keeps focus on keyboard activation", () => {
  const toggle = vi.fn();
  renderRow(confirmedRow(makeMessage({ id: "msg-key" })), { onToggleThread: toggle });
  const article = screen.getByTestId("message-row-msg-key");
  fireEvent.contextMenu(article);
  expect(article.getAttribute("data-menu")).toBe("true");
  const action = screen.getByTestId("thread-toggle-msg-key");
  action.focus();
  expect(document.activeElement).toBe(action);
  fireEvent.click(action, { detail: 0 });
  expect(toggle).toHaveBeenCalledTimes(1);
  expect(toggle).toHaveBeenCalledWith("msg-key");
  expect(article.getAttribute("data-menu")).toBeNull();
  expect(document.activeElement).toBe(action);
});

// §1.2：開いたメニューは Escape と行外のポインタ押下でも閉じる。
it("stage-1 row menu closes on Escape and on pointer-down outside the row", () => {
  renderRow(confirmedRow(makeMessage({ id: "msg-close" })), { onToggleThread: () => {} });
  const article = screen.getByTestId("message-row-msg-close");
  fireEvent.contextMenu(article);
  expect(article.getAttribute("data-menu")).toBe("true");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(article.getAttribute("data-menu")).toBeNull();

  fireEvent.contextMenu(article);
  expect(article.getAttribute("data-menu")).toBe("true");
  fireEvent.pointerDown(document.body);
  expect(article.getAttribute("data-menu")).toBeNull();
});

// §1.2：返信がある行（ThreadEntrance）と、ゲート外の行には行タップの開閉を付けない。
it("stage-1 rows without the thread action gate get no row tap menu", () => {
  mockThreadFetch(false);
  renderRow(confirmedRow(makeMessage({ id: "msg-replies" })), {
    threadInfo: { conversation_id: THREAD_ID, root_message_id: "msg-replies", reply_count: 3 },
    onToggleThread: () => {},
  });
  const withReplies = screen.getByTestId("message-row-msg-replies");
  fireEvent.click(withReplies.querySelector(".cv-body") as Element);
  expect(withReplies.getAttribute("data-menu")).toBeNull();
  cleanup();

  // onToggleThread が無い行（ゲート外）は操作もタップ開閉も持たない。
  renderRow(confirmedRow(makeMessage({ id: "msg-gated" })));
  const gated = screen.getByTestId("message-row-msg-gated");
  expect(screen.queryByTestId("thread-toggle-msg-gated")).toBeNull();
  fireEvent.click(gated.querySelector(".cv-body") as Element);
  expect(gated.getAttribute("data-menu")).toBeNull();
});

// §1.2：ProposalCard の <label> と <details><summary> は操作要素なので、そのクリックで
// 行のメニューを開閉しない（label の文字を押すと target は label、開閉は summary が受ける）。
it("stage-1 row tap ignores label and summary inside a proposal card", () => {
  const proposal = JSON.stringify({
    target_date: "2026-12-16",
    base_list_version: 1,
    add_user_tasks: [{ item_key: "item-1", title: "原稿の推敲" }],
    reorder_user_tasks: [{ item_key: "order-1", ordered_tasks: [{ item_key: "item-1" }] }],
    delegate_ai_tasks: [],
    link_documents: [],
  });
  renderRow(
    confirmedRow(
      makeMessage({
        id: "msg-proposal",
        sender_type: "ai_member",
        sender_member_id: "mem-ai-1",
        delivery_status: "completed",
        content_md: "整理案を提案します",
        structured_actions_json: proposal,
      }),
    ),
    { onToggleThread: () => {} },
  );
  const article = screen.getByTestId("message-row-msg-proposal");
  const label = article.querySelector("label");
  expect(label).toBeTruthy();
  fireEvent.click(label as Element);
  expect(article.getAttribute("data-menu")).toBeNull();
  const summary = article.querySelector("summary");
  expect(summary).toBeTruthy();
  fireEvent.click(summary as Element);
  expect(article.getAttribute("data-menu")).toBeNull();
  // 非インタラクティブ領域（本文）のタップでは従来どおり開閉する。
  fireEvent.click(article.querySelector(".cv-body") as Element);
  expect(article.getAttribute("data-menu")).toBe("true");
});

// §1.2：インライン展開スレッドは親と同じ <article> の中に描画されるため、スレッド内の
// タップ・右クリックを親行のメニュー開閉へ継承させない（スレッド自身の行が扱う）。
it("stage-1 row tap and context menu ignore the inside of an inline thread", () => {
  renderRow(confirmedRow(makeMessage({ id: "msg-inline" })), {
    onToggleThread: () => {},
    threadSlot: (
      <div data-cv-thread="">
        <p data-testid="inline-thread-body">スレッドの返信</p>
      </div>
    ),
  });
  const article = screen.getByTestId("message-row-msg-inline");
  const inside = screen.getByTestId("inline-thread-body");
  fireEvent.click(inside);
  expect(article.getAttribute("data-menu")).toBeNull();
  // スレッド内ではネイティブのコンテキストメニューを抑止しない。
  expect(fireEvent.contextMenu(inside)).toBe(true);
  expect(article.getAttribute("data-menu")).toBeNull();
  // 親行の本文タップは従来どおり開閉する。
  fireEvent.click(article.querySelector(".cv-body") as Element);
  expect(article.getAttribute("data-menu")).toBe("true");
});

/** 指定セレクタの最初の宣言ブロックを取り出す（整形の改行・字下げに依存しない）。 */
function ruleBody(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  return css.slice(open + 1, close);
}

it("stage-one stylesheet keeps the composer tools right-aligned when they wrap", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  expect(ruleBody(css, ".cv-tools")).toMatch(/margin-left:\s*auto;/);
});

// 項目6：共通ブロックに適用される値をスタイルシート側で静的に照合する。
it("stage-one stylesheet collates the shared message-block, name and body values", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  const block = ruleBody(css, ".cv-msg");
  expect(block).toMatch(/display:\s*flex;/);
  expect(block).toMatch(/align-items:\s*flex-start;/);
  expect(block).toMatch(/gap:\s*10px;/);
  // 幅区分（960px 以上）では 12px。
  const desktop = css.slice(css.indexOf("@media (min-width: 960px)"));
  expect(ruleBody(desktop, ".cv-msg")).toMatch(/gap:\s*12px;/);
  for (const selector of [".cv-name", ".cv-speaker > strong"]) {
    const name = ruleBody(css, selector);
    expect(name).toMatch(/font-size:\s*13\.5px;/);
    expect(name).toMatch(/font-weight:\s*600;/);
  }
  const body = ruleBody(css, ".cv-body");
  expect(body).toMatch(/font-size:\s*14px;/);
  expect(body).toMatch(/line-height:\s*20px;/);
});

// 件6：.cv-body 直下の Markdown ルート要素は leading-[var(--density-message-leading)]（1.625）を
// 持つため、本文行高 20px を .cv-body と一致させる上書き規則が存在することを照合する。
// 完了カード（CompletedCard）で確定発言を表示する経路は .cv-body > .cv-completed > div が
// Markdown ルートになるため、両経路に line-height: 20px が宣言されていることを照合する。
it("stage-one stylesheet overrides the markdown root line-height inside .cv-body to 20px", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  const body = flatRuleBody(css, ".cv-body");
  expect(body).toMatch(/line-height:\s*20px;/);
  for (const selector of [".cv-body > div", ".cv-body .cv-completed > div"]) {
    expect(selectorListRuleBody(css, selector)).toMatch(/line-height:\s*20px;/);
  }
});

/** セレクタリストを分解し、指定セレクタを単独で含む宣言ブロックを取り出す（カンマ併記に追従）。 */
function selectorListRuleBody(css: string, selector: string): string {
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\s+/g, " ");
  let found: string | undefined;
  for (const match of flat.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (match[1] ?? "").split(",").map((part) => part.trim());
    if (selectors.includes(selector)) {
      found = match[2] ?? "";
      break;
    }
  }
  expect(found).toBeDefined();
  return found ?? "";
}

/** 空白・改行の整形に依存せず、指定セレクタ文字列を含む宣言ブロックを取り出す。 */
function flatRuleBody(css: string, selectorFragment: string): string {
  const flat = css.replace(/\s+/g, " ");
  const start = flat.indexOf(`${selectorFragment} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  const open = flat.indexOf("{", start);
  const close = flat.indexOf("}", open);
  return flat.slice(open + 1, close);
}

it("完了カードは依頼だけを1行省略し、完了ピルとフッター操作を右端に置く", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  const header = flatRuleBody(css, ".cv-completed-header");
  expect(header).toMatch(/display:\s*flex;/);
  expect(header).toMatch(/flex-wrap:\s*nowrap;/);
  expect(header).toMatch(/justify-content:\s*space-between;/);
  const ref = flatRuleBody(css, ".cv-completed-ref");
  expect(ref).toMatch(/min-width:\s*0;/);
  expect(ref).toMatch(/overflow:\s*hidden;/);
  expect(ref).toMatch(/text-overflow:\s*ellipsis;/);
  expect(ref).toMatch(/white-space:\s*nowrap;/);
  const pill = flatRuleBody(css, ".cv-completed-pill");
  expect(pill).toMatch(/flex:\s*none;/);
  expect(pill).toMatch(/white-space:\s*nowrap;/);
  const footer = flatRuleBody(css, ".cv-completed-footer");
  expect(footer).toMatch(/border-top:\s*1px solid #a8dab5;/);
  expect(footer).toMatch(/display:\s*flex;/);
  expect(footer).toMatch(/justify-content:\s*flex-end;/);
});

// 修正1・2：共通メッセージブロック化で .cv-actions / .cv-replies は [data-scroll-content] の
// 直下子ではなくなったため、行ホバーでの分岐ボタン表示と開いているプレビューの強調は
// 直下子結合子ではなく子孫として照合する（旧アンカーは一致しないので残さない）。
it("stage-one stylesheet reveals the branch button on row hover without a direct-child anchor", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  const flat = css.replace(/\s+/g, " ");
  expect(flat).not.toContain("> [data-scroll-content] > .cv-actions");

  const reveal = flatRuleBody(
    css,
    "[data-cv-row]:hover [data-scroll-content] .cv-actions .cv-branch",
  );
  expect(reveal).toMatch(/opacity:\s*1;/);
  expect(reveal).toMatch(/pointer-events:\s*auto;/);
});

it("stage-one stylesheet highlights the open thread preview without a direct-child anchor", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  const flat = css.replace(/\s+/g, " ");
  expect(flat).not.toContain("> [data-scroll-content] > .cv-replies");

  const highlight = flatRuleBody(
    css,
    '[data-cv-row]:has(> section[data-thread-ready="true"]) [data-scroll-content] .cv-replies .cv-preview[data-open]',
  );
  expect(highlight).toMatch(/border-color:\s*#c2d7fa;/);
  expect(highlight).toMatch(/background:\s*#f4f8ff;/);
});

it("stage-one inline thread rows use the thread dimensions", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  const row = flatRuleBody(css, "[data-cv-pane] [data-cv-thread] [data-cv-row]");
  expect(row).toContain("padding: var(--cv-thread-padding);");
  expect(row).toContain("border-radius: var(--cv-thread-radius);");
  expect(row).toContain("--cv-bar-width: var(--cv-thread-line);");
  const avatar = flatRuleBody(css, "[data-cv-pane] [data-cv-thread] .cv-avatar");
  expect(avatar).toContain("width: var(--cv-thread-avatar);");
  expect(avatar).toContain("height: var(--cv-thread-avatar);");
});

/** 指定セレクタを単独で含む宣言ブロックを、@media 内の規則も含めてすべて列挙する。 */
function selectorListRuleBodies(css: string, selector: string): string[] {
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\s+/g, " ");
  const bodies: string[] = [];
  for (const match of flat.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (match[1] ?? "").split(",").map((part) => part.trim());
    if (selectors.includes(selector)) bodies.push(match[2] ?? "");
  }
  return bodies;
}

// AI（メンバー）発言は背景ボックスを持たない。アバター・話者名・本文はキャンバス上に直接置き、
// 左バー（--cv-ink）だけを残す。自発言の塗りバブル（#f1f3f4）だけが背景を持つ。
it("stage-one stylesheet gives AI rows no background box, only the member-colored left bar", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  const ai = selectorListRuleBody(css, '[data-cv-row="ai"]');
  expect(ai).not.toMatch(/background/);
  // B-02（G1）でメンバー別色 var(--cv-member-ink) を優先し、未設定時は blue へ落とす形へ変更（調整役是正）。
  expect(ai).toMatch(/--cv-ink:\s*var\(--cv-member-ink, var\(--color-member-blue\)\);/);
  // どの @media 内を含め、AI 行に背景を与える規則は存在しない。
  for (const selector of ['[data-cv-row="ai"]', '[data-cv-row="ai"]:hover']) {
    const bodies = selectorListRuleBodies(css, selector);
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) expect(body).not.toMatch(/background/);
  }
});

// 共有の [data-cv-row] 規則が background: transparent を宣言するため、Tailwind の
// bg-surface（@layer utilities）は打ち消され、AI 行は基本幅・hover・960px 以上・
// スレッド内のいずれでも背景を持たない。自発言は後方の [data-cv-row="self"] が
// 同特異性で上書きし、塗りバブル（#f1f3f4）を保つ。
it("stage-one stylesheet cancels the row utility background on the shared row rule", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  expect(selectorListRuleBody(css, "[data-cv-row]")).toMatch(/background:\s*transparent;/);
  // 自発言の塗りを上書きする self 規則が、共有規則より後方にあることも固定する。
  const flat = css.replace(/\/\*[\s\S]*?\*\//g, " ");
  const shared = flat.indexOf("[data-cv-row] {");
  const self = flat.indexOf('[data-cv-row="self"] {');
  expect(shared).toBeGreaterThanOrEqual(0);
  expect(self).toBeGreaterThan(shared);
});

// AI 行の水平インセットは自発言バブル（11px / 12px）と揃え、行間はメッセージリストの
// gap（20px）が担うため垂直パディングは 0。hover でも基本幅では padding は変わらない。
it("stage-one stylesheet gives AI rows zero vertical padding with the self row inset", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  const ai = selectorListRuleBody(css, '[data-cv-row="ai"]');
  expect(ai).toMatch(/padding:\s*0 11px;/);
  expect(ai).not.toMatch(/padding:\s*7px/);
  const desktop = css.slice(css.indexOf("@media (min-width: 960px)"));
  expect(ruleBody(desktop, '[data-cv-row="ai"]')).toMatch(/padding:\s*0 12px;/);
  expect(ruleBody(desktop, '[data-cv-row="ai"]:hover')).toMatch(/padding:\s*0 12px;/);
  // 上の 2 つの ruleBody は desktop 幅区分（960px 以上）の 0 12px を固定する。
  // こちらの selectorListRuleBody が返すのは最初に一致する宣言ブロック、すなわち
  // 基本幅の併記規則 [data-cv-row="ai"], [data-cv-row="ai"]:hover の 0 11px だけを固定する
  // （幅区分を問わない、という意味ではない）。
  expect(selectorListRuleBody(css, '[data-cv-row="ai"]:hover')).toMatch(/padding:\s*0 11px;/);
});

// 自発言の塗りバブルは変更しない。
it("stage-one stylesheet keeps the self row filled bubble unchanged", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  const self = selectorListRuleBody(css, '[data-cv-row="self"]');
  expect(self).toMatch(/background:\s*#f1f3f4;/);
  expect(self).toMatch(/padding:\s*8px 11px;/);
});
