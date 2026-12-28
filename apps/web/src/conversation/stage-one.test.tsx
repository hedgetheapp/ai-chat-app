// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import { parseConversationSyncResponse } from "./api";
import { ConversationComposer, explicitRecipients } from "./composer";
import { landingIdentity } from "./conversation-view";
import { JobStatusBar } from "./job-status-bar";
import { type LocalDisplayRow, MessageRow } from "./message-row";
import { RelatedNotePill } from "./proposal-card";
import {
  BatonTargets,
  CompletedCard,
  CompletionPills,
  holdNew,
  LimitNotice,
  LiveMembers,
  previousOrigin,
  StageFields,
  scopedThreadInfo,
  stageFieldsOf,
  ThreadEntrance,
} from "./stage-one";
import { conversationSessionStore, selectedRecipientIds } from "./store";
import type {
  ConversationDetail,
  ConversationMember,
  ConversationSyncResponse,
  SyncJobSnapshot,
  ThreadReplyCountEntry,
} from "./types";

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ to, children }: { to?: string; children?: ReactNode }) => (
    <a href={typeof to === "string" ? to : undefined}>{children}</a>
  ),
}));

const engines: OutboxEngine[] = [];
afterEach(() => {
  cleanup();
  conversationSessionStore.resetForTest();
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
  {
    id: "proj-alpha",
    name: "Alpha プロジェクト",
    status: "active" as const,
    sort_order: 1,
    icon_preset_id: null,
    icon_image_data: null,
  },
];
const PROJECTS_WITH_BETA: readonly ProjectSummary[] = [
  ...PROJECTS,
  {
    id: "proj-beta",
    name: "Beta プロジェクト",
    status: "active",
    sort_order: 2,
    icon_preset_id: null,
    icon_image_data: null,
  },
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

function localRow(
  entry: OutboxEntry,
  overrides: { readonly is_conflict_separate?: boolean } = {},
): ConversationDisplayRow {
  return {
    kind: "local",
    message_id: entry.message_id,
    enqueue_seq: entry.enqueue_seq,
    entry,
    is_conflict_separate: overrides.is_conflict_separate ?? false,
    syncing_after_remote_delete: false,
  };
}

interface RowExtra {
  readonly isArchived?: boolean;
  readonly replyToDisplayed?: (id: string) => void;
  readonly onQuoteMessage?: (id: string) => void;
  readonly threadInfo?: ThreadReplyCountEntry;
  readonly isThreadExpanded?: boolean;
  readonly onToggleThread?: (rootMessageId: string, openOnly?: boolean) => void;
  readonly onResendLocal?: (row: LocalDisplayRow) => void;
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
          isArchived={extra.isArchived ?? false}
          replyToDisplayed={extra.replyToDisplayed}
          onQuoteMessage={extra.onQuoteMessage}
          hasZeroEnabledProviders={false}
          hasCaughtUpToBoundary
          hasSyncError={false}
          frozenNowMs={null}
          threadInfo={extra.threadInfo ?? null}
          isThreadExpanded={extra.isThreadExpanded}
          onToggleThread={extra.onToggleThread}
          onResendLocal={extra.onResendLocal}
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
    b9_revision: 0,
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
    for (const indexed of [false, true]) {
      it(`independent public fields L=${label} S=${steps} indexed=${indexed}`, () => {
        const { container } = render(
          <StageFields
            label={label ? "work_started" : undefined}
            steps={steps ? ["checks_finished"] : []}
            index={indexed ? 1 : undefined}
          />,
        );
        expect(!!screen.queryByText("作業を開始")).toBe(label);
        // No public session identifier has been defined; a history exists independently.
        expect(container.textContent).not.toContain("#");
        const button = screen.queryByRole("button", { name: "工程履歴" });
        expect(!!button).toBe(steps);
        if (button) {
          expect(button.textContent).toContain(indexed ? "1/1" : "1");
          expect(button.getAttribute("aria-expanded")).toBe("false");
          fireEvent.click(button);
          expect(button.getAttribute("aria-expanded")).toBe("true");
          expect(screen.getByText("チェック完了")).toBeTruthy();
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
  const label = selected ? "返信 3件（閉じる）" : "スレッドで返信（返信 3件）";
  expect(button.textContent).toContain(label);
  expect(button).toHaveAccessibleName(label);
  expect(button).toHaveAttribute("aria-expanded", String(selected));
  expect(screen.getByText(selected ? "閉じる" : "スレッドで返信 ›")).toBeVisible();
  expect(button).toHaveAccessibleName(label);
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
  expect(screen.getByText("保存先情報未取得")).toBeTruthy();
  expect(header?.querySelector(":scope > .cv-completed-pill")?.textContent).toBe("完了・4分38秒");

  const button = screen.getByRole("button", { name: "差分・全文を開く ›", expanded: false });
  expect(container.querySelector(".cv-completed > .cv-completed-footer:last-child > button")).toBe(
    button,
  );
  expect(container.querySelector(".cv-excerpt")?.textContent).toBe(
    "公開要約未取得（全文を開けます）",
  );
  expect(container.textContent).not.toContain("結果3");
  fireEvent.click(button);
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(button.textContent).toBe("全文を閉じる");
  expect(container.querySelector(".cv-excerpt")).toBeNull();
  expect(container.textContent).toContain(text);
  fireEvent.click(button);
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(button.textContent).toBe("差分・全文を開く ›");
  expect(container.querySelector(".cv-excerpt")?.textContent).toBe(
    "公開要約未取得（全文を開けます）",
  );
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
  const strip = screen.getByTestId("public-run-job-run");
  expect(item.contains(strip)).toBe(false);
  expect(strip.getAttribute("data-cv-running")).toBe("true");
  // 常時表示の 1 行目（状態タイトル）と経過表示は維持される。
  expect(strip.querySelector(".cv-run-title")?.textContent).toContain("作業中");
  expect(screen.getByTestId("job-elapsed-job-run")).toBeTruthy();
  // 段階ラベル（L）・工程履歴（S）・セッションID（I）は現行契約から取得できないため出さない。
  expect(item.querySelector(".cv-step-label")).toBeNull();
  expect(strip.querySelector(".cv-step-label")).toBeNull();
  expect(strip.querySelector(".cv-step-list")).toBeNull();
  expect(screen.queryByRole("button", { name: "工程履歴" })).toBeNull();
  expect(item.querySelector(".cv-step-list")).toBeNull();
  expect(item.textContent ?? "").not.toContain("#");
});

// 項目3：状態通知だけで埋まった直近 12 件でも、契約の範囲で最後の実発言まで遡る。
it("reply preview: displays the latest real reply even when the last 12 entries are all status notices", async () => {
  mockThreadFetch(true);
  renderRow(confirmedRow(makeMessage({ id: ROOT_ID, content_md: "起点の依頼" })), {
    threadInfo: b2ThreadFixture(ROOT_ID, 3),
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
    threadInfo: b2ThreadFixture(ROOT_ID, 3),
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
      threadInfo: b2ThreadFixture(ROOT_ID, 3),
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
      threadInfo: b2ThreadFixture(ROOT_ID, 4),
      onToggleThread: () => {},
    }),
  );
  await waitFor(() => expect(screen.getByText("増えた返信の本文")).toBeTruthy());
  expect(screen.queryByText("直近の実返信の本文")).toBeNull();
});

it("B21–23: zero-reply orchestration renders explicit thread and published work, not an inferred handoff", () => {
  const info: ThreadReplyCountEntry = {
    conversation_id: THREAD_ID,
    root_message_id: ROOT_ID,
    reply_count: 0,
    thread_kind: "orchestration",
    public_status: "waiting_approval",
    public_stages: [
      { member_id: "mem-ai-1", fact: "candidate_saved", state: "completed", duration_sec: 65 },
    ],
  };
  const view = render(
    <ThreadEntrance
      info={info}
      members={MEMBERS_BY_ID}
      selected={false}
      title="設計"
      previews={{ items: [], status: "pending" }}
      toggle={() => {}}
    />,
  );
  expect(screen.getByText("候補を保存")).toBeVisible();
  expect(view.container.querySelector('[data-state="waiting_approval"]')).not.toBeNull();
  expect(view.container.textContent).toContain("1分5秒");
  view.rerender(
    <ThreadEntrance
      info={{ ...info, thread_kind: "discussion" }}
      selected={false}
      title="設計"
      previews={{ items: [], status: "pending" }}
      toggle={() => {}}
    />,
  );
  expect(view.container.querySelector(".cv-autonomous")).toBeNull();
});

it("B24–25: only public work facts are projected; no execution/session identifier fallback", () => {
  const job = makeJob({
    public_phase: "checks_started",
    public_work_steps: ["checks_finished"],
    public_step_number: 1,
  });
  expect(stageFieldsOf(job)).toEqual({
    label: "checks_started",
    steps: ["checks_finished"],
    index: 1,
  });
  const legacy = makeJob({ live_summary: "未承認の合成要約", live_phase: "未定義の合成工程" });
  expect(stageFieldsOf(legacy).label).toBeUndefined();
});

it("B30–31: notice jumps to its own result and dismissal is independent", () => {
  const jump = vi.fn(),
    dismiss = vi.fn();
  const notice = {
    jobId: "result-job",
    messageId: "root",
    resultMessageId: "done",
    conversationId: "conv",
    detectedAt: 1,
  };
  const job = makeJob({
    job_id: "result-job",
    message_id: "root",
    result_message_id: "done",
    target_member_id: "mem-ai-1",
  });
  render(
    <CompletionPills
      ownerConversationId="conv"
      notices={[notice]}
      jobs={[job]}
      members={MEMBERS_BY_ID}
      jump={jump}
      dismiss={dismiss}
    />,
  );
  expect(screen.getByTestId("completed-notices-conv")).toBeInTheDocument();
  const ownJump = screen.getByRole("button", { name: "対象行へ移動" });
  expect(ownJump).toHaveTextContent("↓ アリスの完了報告を見る");
  expect(ownJump).toHaveAccessibleDescription("↓ アリスの完了報告を見る");
  fireEvent.click(ownJump);
  expect(jump).toHaveBeenCalledWith(notice);
  expect(dismiss).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "アリスの完了通知を閉じる" }));
  expect(dismiss).toHaveBeenCalledWith("result-job");
});

// 項目5：時刻は常時 HH:MM の静的 span。クリックしても完全日時（年月日＋時分秒）へ切り替わらない。
it("stage-1 normal message row: static span showing HH:MM even after click", () => {
  const createdAt = "2026-12-15T01:02:03.000Z";
  renderRow(confirmedRow(makeMessage({ id: "msg-time", created_at: createdAt })));
  const time = screen.getByTestId("stage-time-msg-time");
  expect(time.tagName).toBe("SPAN");
  expect(time.textContent).toBe(hourMinute(createdAt));
  expect(time.textContent).toMatch(/^\d{2}:\d{2}$/);
  expect(time.getAttribute("aria-expanded")).toBeNull();
  fireEvent.click(time);
  expect(time.textContent).toBe(hourMinute(createdAt));
  expect(time.textContent).toMatch(/^\d{2}:\d{2}$/);
  expect(time.textContent).not.toMatch(/年|月|日|:\d{2}:\d{2}/);
  expect(time.querySelector("time")).toBeNull();
});

// 項目5：送信箱行も同じく常時 HH:MM の静的 span。クリックしても完全日時へ切り替わらない。
it("stage-1 outbox row: static span showing HH:MM even after click", () => {
  const enqueuedAt = Date.parse("2026-12-15T01:00:00.000Z");
  renderRow(localRow(makeEntry({ message_id: "local-1", enqueued_at: enqueuedAt })));
  const time = screen.getByTestId("stage-time-local-1");
  expect(time.tagName).toBe("SPAN");
  expect(time.textContent).toBe(hourMinute(enqueuedAt));
  expect(time.textContent).toMatch(/^\d{2}:\d{2}$/);
  expect(time.getAttribute("aria-expanded")).toBeNull();
  fireEvent.click(time);
  expect(time.textContent).toBe(hourMinute(enqueuedAt));
  expect(time.textContent).toMatch(/^\d{2}:\d{2}$/);
  expect(time.textContent).not.toMatch(/年|月|日|:\d{2}:\d{2}/);
  expect(time.querySelector("time")).toBeNull();
});

/** 確定行・送信箱行で共通のメッセージブロック構造（U-07 B2：自発言はアバターなし）。 */
function expectCommonMessageBlock(article: Element) {
  const block = article.querySelector(".cv-msg");
  expect(block).toBeTruthy();
  // 自発言はアバターなしが正本（U-07）。送信箱行は非表示のアバター要素を残す場合があるため、
  // 共通構造としては cv-msg-main を末尾の主ブロックとして持つことだけを固定する。
  const children = Array.from(block?.children ?? []).map((child) => child.className);
  expect(children[children.length - 1]).toBe("cv-msg-main");
  expect(children.filter((name) => name !== "cv-avatar")).toEqual(["cv-msg-main"]);
  expect(block?.querySelector(".cv-msg-main")).toBeTruthy();
  // 本文はバブル内（.cv-bubble > .cv-body）または main 直下のどちらでも、main 配下にあること。
  expect(block?.querySelector(".cv-msg-main .cv-body")).toBeTruthy();
  expect(block?.querySelector("[data-stage-time]")).toBeTruthy();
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

// U-26: confirmed rows mount the action panel in a portal, and only while open.
// An existing reply preview is a separate navigation control, not a menu trigger.
function b2Bubble(id: string): HTMLElement {
  const bubble = screen
    .getByTestId(`message-row-${id}`)
    .querySelector<HTMLElement>("[data-cv-bubble]");
  if (!bubble) throw Error(`missing confirmed bubble: ${id}`);
  return bubble;
}

// The native button owns the popup state; the bubble remains a separately
// programmatically focusable group and the target of body gestures.
function b2Trigger(bubble: HTMLElement) {
  const trigger = within(bubble).getByRole("button", { name: "メッセージの操作を開く" });
  expect(trigger).toBeInstanceOf(HTMLButtonElement);
  expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
  expect(trigger).toHaveClass("sr-only", "focus:not-sr-only");
  expect(bubble).toHaveAttribute("tabindex", "-1");
  expect(bubble).not.toHaveAttribute("aria-expanded");
  expect(bubble).not.toHaveAttribute("aria-haspopup");
  return trigger;
}

function b2Menu() {
  return screen.getByRole("dialog", { name: "メッセージの操作" });
}

function openPcMenu(id: string, x = 40, y = 50) {
  expect(fireEvent.contextMenu(b2Bubble(id), { clientX: x, clientY: y })).toBe(false);
  expect(b2Trigger(b2Bubble(id))).toHaveAttribute("aria-expanded", "true");
  return b2Menu();
}

function b2ThreadFixture(root: string, replies: number): ThreadReplyCountEntry {
  // Use the same wire parser/parent identity as a real confirmation; no gate override.
  const entry = wireFor({ conversation_id: THREAD_ID, root_message_id: root, reply_count: replies })
    .thread_reply_counts[0];
  if (!entry) throw Error("invalid confirmed thread fixture");
  return entry;
}

function threadMenuAction(menu: HTMLElement, label: string) {
  const action = within(menu).getByRole("button", { name: "スレッドで話す" });
  expect(action.getAttribute("aria-description")).toBe(label);
  expect(action).toHaveTextContent("スレッドで話す");
  return action;
}

// A query that ignores inaccessible elements can mistake the 100ms inert close for removal.
async function expectB2Closed(id: string, panel: HTMLElement) {
  expect(b2Trigger(b2Bubble(id))).toHaveAttribute("aria-expanded", "false");
  await waitFor(() => expect(panel).not.toBeInTheDocument());
}

it("U-26: no button before reveal; a branchable row exposes the create action in the menu", () => {
  renderRow(confirmedRow(makeMessage({ id: "msg-actions" })), { onToggleThread: () => {} });
  const article = screen.getByTestId("message-row-msg-actions");
  expect(screen.queryByRole("button", { name: "発言の操作" })).toBeNull();
  expect(article.querySelector(".cv-trigger")).toBeNull();
  expect(screen.queryByTestId("thread-toggle-msg-actions")).toBeNull();
  expect(screen.queryByTestId("message-copy-msg-actions")).toBeNull();
  expect(b2Trigger(b2Bubble("msg-actions"))).toHaveAttribute("aria-expanded", "false");
  fireEvent.mouseOver(b2Bubble("msg-actions"));
  expect(screen.queryByTestId("thread-toggle-msg-actions")).toBeNull();
  const menu = openPcMenu("msg-actions");
  expect(threadMenuAction(menu, "スレッドを作成")).toBeEnabled();
});

it("U-26: an existing empty thread opens rather than creates and has no permanent menu trigger", () => {
  renderRow(confirmedRow(makeMessage({ id: "msg-open" })), {
    threadInfo: b2ThreadFixture("msg-open", 0),
    onToggleThread: () => {},
  });
  expect(screen.queryByRole("button", { name: "発言の操作" })).toBeNull();
  expect(screen.queryByTestId("message-copy-msg-open")).toBeNull();
  const menu = openPcMenu("msg-open");
  expect(threadMenuAction(menu, "スレッドを開く")).toBeEnabled();
  const actions = within(menu).getAllByRole("button", { name: "スレッドで話す" });
  expect(actions).toHaveLength(1);
  expect(actions[0]?.getAttribute("aria-description")).toBe("スレッドを開く");
});

it("U-26: PC context menu suppresses the native menu and opens at the cursor", () => {
  renderRow(confirmedRow(makeMessage({ id: "msg-ctx" })), { onToggleThread: () => {} });
  expect(b2Trigger(b2Bubble("msg-ctx"))).toHaveAttribute("aria-expanded", "false");
  const menu = openPcMenu("msg-ctx", 24, 32);
  expect(menu).toHaveStyle({ left: "24px", top: "32px" });
  expect(screen.getByTestId("message-row-msg-ctx")).not.toContainElement(menu);
  expect(
    within(menu)
      .getAllByRole("button")
      .slice(0, 3)
      .map((b) => b.textContent),
  ).toEqual(["引用して返信", "スレッドで話す", "全文をコピー"]);
});

it("U-26: Android tap and interactive children never open the menu; a 300ms body hold opens it", () => {
  const originalMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
  const originalUa = Object.getOwnPropertyDescriptor(navigator, "userAgent");
  const restore = (object: object, key: string, previous?: PropertyDescriptor) => {
    if (previous) Object.defineProperty(object, key, previous);
    else Reflect.deleteProperty(object, key);
  };
  const touch = (target: Element, type: "pointerdown" | "pointerup") => {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: 20,
      clientY: 30,
    });
    Object.defineProperties(event, {
      pointerId: { value: 7 },
      pointerType: { value: "touch" },
      isPrimary: { value: true },
    });
    fireEvent(target, event);
  };
  vi.useFakeTimers();
  try {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (q: string) => ({
        matches: q === "(max-width: 959px)",
        media: q,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
      }),
    });
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (Linux; Android 14)",
    });
    renderRow(
      confirmedRow(makeMessage({ id: "msg-tap", content_md: "本文 [参照](https://example.org/)" })),
      {
        onToggleThread: () => {},
      },
    );
    const bubble = b2Bubble("msg-tap");
    const body = bubble.querySelector(".cv-body");
    if (!body) throw Error("missing message body");
    const link = within(bubble).getByRole("link", { name: "参照" });
    const expectClosed = () => {
      expect(b2Trigger(bubble)).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByTestId("message-copy-msg-tap")).toBeNull();
    };
    for (const target of [body, screen.getByTestId("stage-time-msg-tap")]) {
      touch(target, "pointerdown");
      touch(target, "pointerup");
      fireEvent.click(target);
      expectClosed();
    }
    touch(link, "pointerdown");
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expectClosed();
    touch(link, "pointerup");
    expect(fireEvent.contextMenu(link)).toBe(true);
    expectClosed();
    touch(body, "pointerdown");
    act(() => {
      vi.advanceTimersByTime(299);
    });
    expectClosed();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    const panel = b2Menu();
    expect(b2Trigger(bubble)).toHaveAttribute("aria-expanded", "true");
    expect(
      within(panel)
        .getAllByRole("button")
        .slice(0, 4)
        .map((b) => b.textContent),
    ).toEqual(["引用して返信", "スレッドで話す", "全文をコピー", "テキストを選択"]);
    touch(body, "pointerup");
  } finally {
    cleanup();
    vi.useRealTimers();
    restore(navigator, "userAgent", originalUa);
    restore(window, "matchMedia", originalMedia);
  }
});

it("U-26: thread action calls the correct root handler once and closes the panel", async () => {
  const toggle = vi.fn();
  renderRow(confirmedRow(makeMessage({ id: "msg-act" })), { onToggleThread: toggle });
  const menu = openPcMenu("msg-act");
  const action = threadMenuAction(menu, "スレッドを作成");
  fireEvent.click(action, { detail: 1 });
  fireEvent.click(action, { detail: 1 }); // a second event during the closing animation is inert
  expect(toggle).toHaveBeenCalledTimes(1);
  expect(toggle).toHaveBeenCalledWith("msg-act", true);
  await expectB2Closed("msg-act", menu);
});

it("U-26: pointer activation releases focus from the disappearing item", async () => {
  const toggle = vi.fn();
  renderRow(confirmedRow(makeMessage({ id: "msg-pointer" })), { onToggleThread: toggle });
  const bubble = b2Bubble("msg-pointer");
  expect(bubble.contains(document.activeElement)).toBe(false);
  const menu = openPcMenu("msg-pointer");
  const action = threadMenuAction(menu, "スレッドを作成");
  action.focus();
  expect(document.activeElement).toBe(action);
  fireEvent.click(action, { detail: 1 });
  expect(toggle).toHaveBeenCalledTimes(1);
  expect(toggle).toHaveBeenCalledWith("msg-pointer", true);
  await expectB2Closed("msg-pointer", menu);
  expect(action).not.toHaveFocus();
  expect(bubble).toHaveFocus();
  expect(b2Trigger(bubble)).not.toHaveFocus();
});

it("U-26: keyboard activation closes the panel and preserves a reachable focus target", async () => {
  const toggle = vi.fn();
  renderRow(confirmedRow(makeMessage({ id: "msg-key" })), { onToggleThread: toggle });
  const bubble = b2Bubble("msg-key");
  bubble.focus();
  expect(bubble).toHaveFocus();
  expect(fireEvent.keyDown(bubble, { key: "F10", shiftKey: true })).toBe(false);
  const menu = b2Menu();
  expect(b2Trigger(bubble)).toHaveAttribute("aria-expanded", "true");
  const action = threadMenuAction(menu, "スレッドを作成");
  expect(action).toHaveFocus(); // quote is unavailable for this fixture
  fireEvent.click(action, { detail: 0 }); // native keyboard activation dispatches detail=0
  expect(toggle).toHaveBeenCalledTimes(1);
  expect(toggle).toHaveBeenCalledWith("msg-key", true);
  await expectB2Closed("msg-key", menu);
  expect(bubble).toHaveFocus();
  fireEvent.keyDown(bubble, { key: "ContextMenu" });
  expect(threadMenuAction(b2Menu(), "スレッドを作成")).toHaveFocus();
});

it("U-26: the dedicated keyboard trigger opens, closes and receives focus again", async () => {
  const toggle = vi.fn();
  const id = "msg-key-trigger";
  renderRow(confirmedRow(makeMessage({ id })), { onToggleThread: toggle });
  const trigger = b2Trigger(b2Bubble(id));
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  trigger.focus();
  expect(trigger).toHaveFocus();

  expect(fireEvent.keyDown(trigger, { key: "F10", shiftKey: true })).toBe(false);
  const menu = b2Menu();
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  const action = threadMenuAction(menu, "スレッドを作成");
  expect(action).toHaveFocus();
  fireEvent.click(action, { detail: 0 });
  expect(toggle).toHaveBeenCalledTimes(1);
  expect(toggle).toHaveBeenCalledWith(id, true);
  await expectB2Closed(id, menu);
  expect(trigger).toHaveFocus();

  // Enter/Space on a native button produce a click; exercise that dispatch.
  fireEvent.click(trigger, { detail: 0 });
  const reopened = b2Menu();
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(false);
  await expectB2Closed(id, reopened);
  expect(trigger).toHaveFocus();
  expect(toggle).toHaveBeenCalledTimes(1);
});

it("U-26: Escape and outside pointer-down each dismiss an open panel", async () => {
  renderRow(confirmedRow(makeMessage({ id: "msg-close" })), { onToggleThread: () => {} });
  const first = openPcMenu("msg-close");
  expect(fireEvent.keyDown(document, { key: "Escape" })).toBe(false);
  await expectB2Closed("msg-close", first);
  const second = openPcMenu("msg-close");
  fireEvent.pointerDown(document.body);
  await expectB2Closed("msg-close", second);
});

it("U-26: an existing reply entrance is permanent; copying never depends on thread eligibility", () => {
  mockThreadFetch(false);
  renderRow(confirmedRow(makeMessage({ id: "msg-replies" })), {
    threadInfo: b2ThreadFixture("msg-replies", 3),
    onToggleThread: () => {},
  });
  const entrance = screen.getByTestId("thread-toggle-msg-replies");
  expect(entrance).toBeVisible();
  expect(entrance).toHaveAccessibleName(/返信 3件/);
  expect(screen.queryByTestId("message-copy-msg-replies")).toBeNull();
  const menu = openPcMenu("msg-replies");
  expect(menu).not.toContainElement(entrance);
  expect(threadMenuAction(menu, "スレッドを開く")).toBeEnabled();
  expect(within(menu).getByRole("button", { name: "全文をコピー" })).toBeEnabled();
  cleanup();
  const row = "msg-gated";
  renderRow(confirmedRow(makeMessage({ id: row })));
  expect(screen.queryByTestId("thread-toggle-msg-gated")).toBeNull();
  const gated = openPcMenu(row);
  expect(threadMenuAction(gated, "スレッドを作成")).toBeDisabled();
  expect(within(gated).getByRole("button", { name: "全文をコピー" })).toBeEnabled();
});

// Unit B helpers are scoped to the migrated tests; no non-stageOne test installs these shims.
function unitBCase(run: () => void | Promise<void>, mobile = false) {
  return async () => {
    const media = Object.getOwnPropertyDescriptor(window, "matchMedia");
    const ua = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    const proto = HTMLDialogElement.prototype;
    const show = Object.getOwnPropertyDescriptor(proto, "showModal");
    const close = Object.getOwnPropertyDescriptor(proto, "close");
    const fallback = typeof proto.showModal !== "function" || typeof proto.close !== "function";
    const previous = new WeakMap<HTMLDialogElement, HTMLElement>();
    try {
      if (mobile)
        Object.defineProperty(navigator, "userAgent", {
          configurable: true,
          value: "Mozilla/5.0 (Linux; Android 14)",
        });
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: (query: string) => ({
          matches: mobile && query === "(max-width: 959px)",
          media: query,
          addEventListener() {},
          removeEventListener() {},
          addListener() {},
          removeListener() {},
        }),
      });
      if (fallback) {
        // jsdom without modal methods: model open/close and native focus restoration only.
        Object.defineProperty(proto, "showModal", {
          configurable: true,
          value(this: HTMLDialogElement) {
            if (document.activeElement instanceof HTMLElement)
              previous.set(this, document.activeElement);
            this.setAttribute("open", "");
          },
        });
        Object.defineProperty(proto, "close", {
          configurable: true,
          value(this: HTMLDialogElement) {
            this.removeAttribute("open");
            previous.get(this)?.focus();
            previous.delete(this);
          },
        });
      }
      await run();
    } finally {
      cleanup();
      if (ua) Object.defineProperty(navigator, "userAgent", ua);
      else Reflect.deleteProperty(navigator, "userAgent");
      if (media) Object.defineProperty(window, "matchMedia", media);
      else Reflect.deleteProperty(window, "matchMedia");
      if (fallback) {
        if (show) Object.defineProperty(proto, "showModal", show);
        else Reflect.deleteProperty(proto, "showModal");
        if (close) Object.defineProperty(proto, "close", close);
        else Reflect.deleteProperty(proto, "close");
      }
    }
  };
}

function unitBBubble(article: HTMLElement) {
  const node = article.querySelector<HTMLElement>("[data-cv-bubble]");
  if (!node) throw new Error("missing Unit B message bubble");
  return node;
}

const unitBDialog = () => screen.queryByRole("dialog", { name: "メッセージの操作" });
function unitBOpen(article: HTMLElement) {
  expect(unitBDialog()).toBeNull();
  expect(fireEvent.contextMenu(unitBBubble(article))).toBe(false);
  const dialog = screen.getByRole("dialog", { name: "メッセージの操作" });
  if (unitBBubble(article).classList.contains("cv-b2-bubble")) {
    expect(b2Trigger(unitBBubble(article))).toHaveAttribute("aria-expanded", "true");
    expect(article).not.toContainElement(dialog);
  } else {
    expect(dialog).toBeInstanceOf(HTMLDialogElement);
    expect(dialog).toHaveAttribute("open");
  }
}
function unitBTouch(target: Element, type: "pointerdown" | "pointerup") {
  const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: 10, clientY: 10 });
  Object.defineProperties(event, {
    pointerType: { value: "touch" },
    pointerId: { value: 1 },
    isPrimary: { value: true },
  });
  fireEvent(target, event);
}

it(
  "stage-1 branchable row without replies renders no permanent trigger, only the thread action",
  unitBCase(async () => {
    renderRow(confirmedRow(makeMessage({ id: "msg-actions" })), { onToggleThread: () => {} });
    const article = screen.getByTestId("message-row-msg-actions");
    expect(article.querySelector(".cv-trigger")).toBeNull();
    expect(screen.queryByRole("button", { name: "発言の操作" })).toBeNull();
    expect(screen.queryByTestId("thread-toggle-msg-actions")).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: /スレッドを作成|スレッドを開く|スレッドで話す|全文をコピー/,
      }),
    ).toBeNull();
    unitBOpen(article);
    expect(
      within(screen.getByRole("dialog", { name: "メッセージの操作" })).getByRole("button", {
        name: /^スレッド(?:で話す|を開く|を作成)$/,
      }),
    ).toBeEnabled();
  }),
);

// 返信0件の既存スレッドも、常設ボタンではなく操作バブルから到達する。
it(
  "stage-1 empty thread has no permanent trigger and has a dialog action",
  unitBCase(async () => {
    renderRow(confirmedRow(makeMessage({ id: "msg-open" })), {
      threadInfo: b2ThreadFixture("msg-open", 0),
      onToggleThread: () => {},
    });
    const article = screen.getByTestId("message-row-msg-open");
    expect(article.querySelector(".cv-trigger")).toBeNull();
    expect(screen.queryByRole("button", { name: "発言の操作" })).toBeNull();
    expect(screen.queryByTestId("thread-toggle-msg-open")).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: /スレッドを作成|スレッドを開く|スレッドで話す|全文をコピー/,
      }),
    ).toBeNull();
    unitBOpen(article);
    expect(
      within(screen.getByRole("dialog", { name: "メッセージの操作" })).getByRole("button", {
        name: /^スレッド(?:で話す|を開く|を作成)$/,
      }),
    ).toBeEnabled();
  }),
);

// PCの本文バブルの右クリックはネイティブメニューを抑止する。
it(
  "stage-1 row context menu opens the thread action menu",
  unitBCase(async () => {
    renderRow(confirmedRow(makeMessage({ id: "msg-ctx" })), { onToggleThread: () => {} });
    const article = screen.getByTestId("message-row-msg-ctx");
    unitBOpen(article);
    expect(screen.getByTestId("message-context-msg-ctx")).toBe(unitBDialog());
    expect(
      within(screen.getByRole("dialog", { name: "メッセージの操作" })).getByRole("button", {
        name: /^スレッド(?:で話す|を開く|を作成)$/,
      }),
    ).toBeEnabled();
  }),
);

// 狭幅タッチは単タップで開かない。300ms継続した時だけシートを開く。
it(
  "stage-1 touch requires a 300ms press; a tap does not open actions",
  unitBCase(async () => {
    renderRow(confirmedRow(makeMessage({ id: "msg-tap" })), { onToggleThread: () => {} });
    const article = screen.getByTestId("message-row-msg-tap");
    const body = article.querySelector(".cv-body");
    expect(body).toBeTruthy();
    vi.useFakeTimers();
    try {
      const target = body as Element;
      unitBTouch(target, "pointerdown");
      unitBTouch(target, "pointerup");
      fireEvent.click(target);
      fireEvent.click(screen.getByTestId("stage-time-msg-tap"));
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(unitBDialog()).toBeNull();
      unitBTouch(target, "pointerdown");
      act(() => {
        vi.advanceTimersByTime(299);
      });
      expect(unitBDialog()).toBeNull();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.getByTestId("message-menu-sheet-msg-tap")).toBe(unitBDialog());
      unitBTouch(target, "pointerup");
    } finally {
      vi.useRealTimers();
    }
  }, true),
);

// §1.2：スレッド操作ボタンは従来どおりハンドラを呼び、メニューを閉じる。
it(
  "stage-1 thread action button requests open-only and closes the menu",
  unitBCase(async () => {
    const toggle = vi.fn();
    renderRow(confirmedRow(makeMessage({ id: "msg-act" })), {
      onToggleThread: toggle,
      threadInfo: b2ThreadFixture("msg-act", 0),
    });
    const article = screen.getByTestId("message-row-msg-act");
    unitBOpen(article);
    const action = within(screen.getByRole("dialog", { name: "メッセージの操作" })).getByRole(
      "button",
      { name: /^スレッド(?:で話す|を開く|を作成)$/ },
    );
    action.focus();
    expect(document.activeElement).toBe(action);
    fireEvent.click(action, { detail: 1 });
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveBeenCalledWith("msg-act", true);
    await waitFor(() => expect(unitBDialog()).toBeNull());
  }),
);

// 操作ボタンはダイアログと一緒に消え、ポインタ操作後にフォーカスを残さない。
it(
  "stage-1 thread action button releases focus after a pointer click",
  unitBCase(async () => {
    const toggle = vi.fn();
    renderRow(confirmedRow(makeMessage({ id: "msg-pointer" })), {
      onToggleThread: toggle,
      threadInfo: b2ThreadFixture("msg-pointer", 0),
    });
    const article = screen.getByTestId("message-row-msg-pointer");
    unitBOpen(article);
    const action = within(screen.getByRole("dialog", { name: "メッセージの操作" })).getByRole(
      "button",
      { name: /^スレッド(?:で話す|を開く|を作成)$/ },
    );
    action.focus();
    expect(document.activeElement).toBe(action);
    fireEvent.click(action, { detail: 1 });
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveBeenCalledWith("msg-pointer", true);
    await waitFor(() => expect(unitBDialog()).toBeNull());
    expect(document.activeElement).not.toBe(action);
    expect(unitBBubble(article)).toHaveFocus();
  }),
);

// キーボード起動後は、取り除かれたメニュー項目ではなく起点バブルで再操作できる。
it(
  "stage-1 keyboard activation restores focus to the invoking bubble",
  unitBCase(async () => {
    const toggle = vi.fn();
    renderRow(confirmedRow(makeMessage({ id: "msg-key" })), {
      onToggleThread: toggle,
      threadInfo: b2ThreadFixture("msg-key", 0),
    });
    const article = screen.getByTestId("message-row-msg-key");
    const bubble = unitBBubble(article);
    bubble.focus();
    expect(document.activeElement).toBe(bubble);
    expect(fireEvent.keyDown(bubble, { key: "F10", shiftKey: true })).toBe(false);
    expect(unitBDialog()).not.toBeNull();
    const action = within(screen.getByRole("dialog", { name: "メッセージの操作" })).getByRole(
      "button",
      { name: /^スレッド(?:で話す|を開く|を作成)$/ },
    );
    action.focus();
    expect(document.activeElement).toBe(action);
    fireEvent.click(action, { detail: 0 });
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveBeenCalledWith("msg-key", true);
    await waitFor(() => expect(unitBDialog()).toBeNull());
    expect(document.activeElement).toBe(bubble);
    expect(fireEvent.keyDown(bubble, { key: "ContextMenu" })).toBe(false);
    expect(unitBDialog()).not.toBeNull();
  }),
);

// native cancel とダイアログ背景のクリックはいずれも閉じる。
it(
  "stage-1 dialog dismisses on native cancel and backdrop click",
  unitBCase(async () => {
    // The ordinary confirmed portal is covered separately for Escape and outside-pointer dismissal.
    // Here exercise an actual Unit B native dialog, not an element imitating the dialog API.
    renderRow(localRow(makeEntry({ message_id: "local-native-close" })));
    const article = screen.getByTestId("message-row-local-local-native-close");
    unitBOpen(article);
    const dialog = screen.getByRole("dialog", { name: "メッセージの操作" });
    expect(fireEvent(dialog, new Event("cancel", { bubbles: false, cancelable: true }))).toBe(
      false,
    );
    await waitFor(() => expect(unitBDialog()).toBeNull());
    unitBOpen(article);
    const reopened = screen.getByRole("dialog", { name: "メッセージの操作" });
    const bounds = reopened.getBoundingClientRect();
    fireEvent.click(reopened, { clientX: bounds.left - 1, clientY: bounds.top - 1 });
    await waitFor(() => expect(unitBDialog()).toBeNull());
  }),
);

// R8：コピーの可否はスレッド分岐条件から分離され、親会話の stageOne 行は分岐条件によらずメニューへ到達できる。
it(
  "stage-1 dialog retains copy when the thread action is disabled",
  unitBCase(async () => {
    mockThreadFetch(false);
    renderRow(confirmedRow(makeMessage({ id: "msg-replies" })), {
      threadInfo: b2ThreadFixture("msg-replies", 3),
      onToggleThread: () => {},
    });
    expect(screen.getByTestId("thread-toggle-msg-replies")).toBeInTheDocument();
    const withReplies = screen.getByTestId("message-row-msg-replies");
    unitBOpen(withReplies);
    expect(screen.getByTestId("message-copy-msg-replies")).toBeInTheDocument();
    cleanup();

    renderRow(confirmedRow(makeMessage({ id: "msg-gated" })));
    const gated = screen.getByTestId("message-row-msg-gated");
    expect(screen.queryByTestId("thread-toggle-msg-gated")).toBeNull();
    unitBOpen(gated);
    expect(
      within(screen.getByRole("dialog", { name: "メッセージの操作" })).getByRole("button", {
        name: /^スレッド(?:で話す|を開く|を作成)$/,
      }),
    ).toBeDisabled();
    expect(screen.getByTestId("message-copy-msg-gated")).toBeInTheDocument();
  }),
);

// §1.2：ProposalCard の <label> と <details><summary> は操作要素なので、そのクリックで
// 行のメニューを開閉しない（label の文字を押すと target は label、開閉は summary が受ける）。
it(
  "stage-1 row tap ignores label and summary inside a proposal card",
  unitBCase(async () => {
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
    expect(unitBDialog()).toBeNull();
    expect(fireEvent.contextMenu(label as Element)).toBe(true);
    expect(unitBDialog()).toBeNull();
    const summary = article.querySelector("summary");
    expect(summary).toBeTruthy();
    fireEvent.click(summary as Element);
    expect(unitBDialog()).toBeNull();
    expect(fireEvent.contextMenu(summary as Element)).toBe(true);
    expect(unitBDialog()).toBeNull();
    unitBOpen(article);
  }),
);

// Inline thread events must remain its own; only the parent's bubble can open the parent portal.
it("U-26: inline thread taps and context menus do not open or consume the parent menu", () => {
  renderRow(confirmedRow(makeMessage({ id: "msg-inline" })), {
    onToggleThread: () => {},
    threadSlot: (
      <div data-cv-thread="">
        <p data-testid="inline-thread-body">スレッドの返信</p>
      </div>
    ),
  });
  const inside = screen.getByTestId("inline-thread-body");
  const bubble = b2Bubble("msg-inline");
  fireEvent.click(inside);
  expect(b2Trigger(bubble)).toHaveAttribute("aria-expanded", "false");
  expect(fireEvent.contextMenu(inside)).toBe(true);
  expect(screen.queryByTestId("message-copy-msg-inline")).toBeNull();
  fireEvent.click(bubble);
  expect(b2Trigger(bubble)).toHaveAttribute("aria-expanded", "false");
  expect(threadMenuAction(openPcMenu("msg-inline"), "スレッドを作成")).toBeEnabled();
});

// §1.2：インライン展開スレッドは親と同じ <article> の中に描画されるため、スレッド内の
// タップ・右クリックを親行のメニュー開閉へ継承させない（スレッド自身の行が扱う）。
it(
  "stage-1 row tap and context menu ignore the inside of an inline thread",
  unitBCase(async () => {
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
    expect(unitBDialog()).toBeNull();
    // スレッド内ではネイティブのコンテキストメニューを抑止しない。
    expect(fireEvent.contextMenu(inside)).toBe(true);
    expect(unitBDialog()).toBeNull();
    unitBOpen(article);
  }),
);

/** 指定セレクタの最初の宣言ブロックを取り出す（整形の改行・字下げに依存しない）。 */
function ruleBody(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  return css.slice(open + 1, close);
}

it("stageOne は宛先ピッカーだけを表示し、未選択時に補助行を追加しない", async () => {
  const engine = createTestEngine("recipient-label-nowrap");
  await engine.start();
  render(
    <OutboxProvider engine={engine}>
      <ConversationComposer
        stageOne
        conversationId="recipient-label-conv"
        targetLabel="テスト"
        candidateMembers={MEMBERS}
        isArchived={false}
        hasZeroEnabledProviders={false}
      />
    </OutboxProvider>,
  );
  const summary = screen.getByLabelText("宛先の選択");
  expect(summary.tagName).toBe("SUMMARY");
  expect(summary).toHaveTextContent("宛先：全員 ▾");
  expect(screen.queryByLabelText("指名先メンバー")).toBeNull();
  expect(screen.queryByText("1名を指名：")).toBeNull();
  expect(screen.queryByText("未確定")).toBeNull();
  expect(screen.queryByText(/送信する1名を選択/)).toBeNull();
});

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
  // U-07 B2：スレッド行はバブル寸法変数で表す（最大幅82%／padding 7px 11px／アバター24px）。
  const row = flatRuleBody(css, "[data-cv-pane] [data-cv-thread] [data-cv-row]");
  expect(row).toContain("--cv-bubble-max-width: 82%;");
  expect(row).toContain("--cv-bubble-padding: 7px 11px;");
  expect(row).toContain("--cv-bubble-avatar-size: 24px;");
  const aiRow = flatRuleBody(css, '[data-cv-pane] [data-cv-thread] [data-cv-row="ai"]');
  expect(aiRow).toContain("--cv-bubble-radius: 4px 14px 14px 14px;");
  const selfRow = flatRuleBody(css, '[data-cv-pane] [data-cv-thread] [data-cv-row="self"]');
  expect(selfRow).toContain("--cv-bubble-radius: 14px 14px 4px 14px;");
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

// U-07 B2：AI（メンバー）発言の行自体は背景を持たず、本文バブルだけが極薄メンバー色を持つ。
// 左バーは廃止し、バブル角丸は 4px 16px 16px 16px。
it("stage-one stylesheet gives AI rows no background; the bubble carries the pale member color", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  const ai = selectorListRuleBody(css, '[data-cv-row="ai"]');
  expect(ai).not.toMatch(/background/);
  expect(ai).toMatch(/--cv-ink:\s*var\(--agent-color, var\(--cv-member-ink, #5f6368\)\);/);
  expect(ai).toMatch(/--cv-bubble-radius:\s*4px 16px 16px 16px;/);
  // 行規則（@media 内を含む）に背景を与える規則は存在しない。背景はバブル側だけ。
  for (const body of selectorListRuleBodies(css, '[data-cv-row="ai"]')) {
    expect(body).not.toMatch(/background/);
  }
  expect(css).toContain("background: var(--member-color-bubble, #f0f4f9);");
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

// U-07 B2：行は透明・左バーなし。寸法はバブル変数（基本 82%／9px 13px／28px、
// PC 72%／9px 14px／30px）で表し、列 gap は 6px、時刻は mono のまま。
it("B01 B05 B06 (U-07): bubble dimensions, compensated gap and mono times", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  const row = selectorListRuleBody(css, "[data-cv-row]");
  expect(row).toMatch(/--cv-bubble-max-width:\s*82%;/);
  expect(row).toMatch(/--cv-bubble-padding:\s*9px 13px;/);
  expect(row).toMatch(/--cv-bubble-avatar-size:\s*28px;/);
  expect(row).toMatch(/padding:\s*6px 0 0;/);
  expect(row).not.toMatch(/border-left/);
  expect(css).toContain("font-family: var(--font-mono)");
  expect(selectorListRuleBody(css, "[data-cv-column].cv-message-list")).toMatch(/gap:\s*6px;/);
  const desktop = css.slice(css.indexOf("@media (min-width: 960px)"));
  const desktopRow = ruleBody(desktop, "[data-cv-row]");
  expect(desktopRow).toMatch(/--cv-bubble-max-width:\s*72%;/);
  expect(desktopRow).toMatch(/--cv-bubble-padding:\s*9px 14px;/);
  expect(desktopRow).toMatch(/--cv-bubble-avatar-size:\s*30px;/);
});

it("stage-one stylesheet aligns conversation column and bottom stack padding at mobile and desktop", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  const mobile = css.slice(0, css.indexOf("@media (min-width: 960px)"));
  const desktop = css.slice(css.indexOf("@media (min-width: 960px)"));
  expect(ruleBody(mobile, "[data-cv-pane] > [data-sync-viewport]")).toMatch(
    /padding-inline:\s*12px;/,
  );
  expect(selectorListRuleBodies(mobile, "[data-cv-bottom]").join("\n")).toMatch(
    /padding:\s*0 12px 12px;/,
  );
  expect(ruleBody(desktop, "[data-cv-pane] > [data-sync-viewport]")).toMatch(
    /padding-inline:\s*0;/,
  );
  expect(selectorListRuleBodies(desktop, "[data-cv-bottom]").join("\n")).toMatch(
    /padding:\s*0 0 8px;/,
  );
  expect(selectorListRuleBody(desktop, "[data-cv-column]")).toMatch(
    /max-width:\s*var\(--container-chat-max\);/,
  );
  expect(selectorListRuleBody(desktop, "[data-cv-bottom]")).toMatch(
    /max-width:\s*var\(--container-chat-max\);/,
  );
});

// U-07 B2：自発言の塗り（#f1f3f4）は行ではなく本文バブル側が持ち、角丸は 16px 16px 4px 16px。
it("stage-one stylesheet keeps the self filled bubble on the bubble, not the row", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  const self = selectorListRuleBody(css, '[data-cv-row="self"]');
  expect(self).not.toMatch(/background/);
  expect(self).toMatch(/--cv-bubble-radius:\s*16px 16px 4px 16px;/);
  expect(css).toContain("background: #f1f3f4;");
});

it("B07–08: explicitly selected set only, no implicit all or partial fan-out if a recipient disappears", () => {
  const a = MEMBERS.find((m) => m.id === "mem-ai-1");
  if (!a) throw Error("member fixture");
  const b = { ...a, id: "member-b" },
    c = { ...a, id: "new-seat" };
  expect(explicitRecipients([], [a, b])).toBeNull();
  expect(explicitRecipients([a.id, b.id, a.id], [a, b, c])).toBeNull();
  expect(explicitRecipients([a.id], [a, b, c])).toEqual([a.id]);
  expect(explicitRecipients([a.id, b.id], [a])).toBeNull();
  expect(explicitRecipients([a.id, b.id], [a, { ...b, is_archived: true }])).toBeNull();
});
it("B10–13: approval precedes running, only matching member jobs are counted", () => {
  const nav = vi.fn(),
    a = MEMBERS.find((m) => m.id === "mem-ai-1");
  if (!a) throw Error("member fixture");
  const job = makeJob({ job_id: "one", status: "waiting_approval", target_member_id: a.id });
  render(
    <LiveMembers
      members={[a]}
      working={new Set()}
      stale={false}
      jobs={[
        job,
        makeJob({ job_id: "two", status: "waiting_approval", target_member_id: "elsewhere" }),
      ]}
      navigateTo={nav}
    />,
  );
  const button = screen.getByRole("button");
  expect(button).toHaveTextContent("承認1");
  expect(button.closest("li")).toHaveAttribute("data-awaiting", "true");
  fireEvent.click(button);
  expect(nav).toHaveBeenCalledWith(a.id, job, button);
});
it("B28–29: lack of an approved summary is not replaced with two lines of the original", () => {
  const body = "本文を要約として流用しない";
  render(
    <CompletedCard
      origin={{
        message: makeMessage({ content_md: "別の依頼" }),
        job: makeJob({ status: "completed" }),
      }}
      text={body}
      full={<span>{body}</span>}
    />,
  );
  expect(screen.queryByText(body)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "差分・全文を開く ›" }));
  expect(screen.getByText(body)).toBeVisible();
});

it("B18–19: baton chip only for the known handoff from the exact origin; absence is not a limit warning", () => {
  const j = makeJob({
    message_id: "r",
    baton_source_type: "ai_handoff",
    baton_source_member_id: "src",
    target_member_id: "mem-ai-1",
  });
  const view = render(
    <>
      <BatonTargets origin="other" sender="src" jobs={[j]} members={MEMBERS_BY_ID} />
      <LimitNotice />
    </>,
  );
  expect(view.container.textContent).toBe("");
  view.rerender(
    <>
      <BatonTargets origin="r" sender="src" jobs={[j, j]} members={MEMBERS_BY_ID} />
      <LimitNotice state="reached" />
    </>,
  );
  expect(screen.getAllByText("→ アリスへ指示")).toHaveLength(1);
  expect(screen.getByRole("status")).toHaveTextContent("バトン上限に達しました");
});

it("B07–09: main and thread placeholders, unconfirmed all never enables send without selection", () => {
  const engine = createTestEngine("g4-composer");
  const renderComposer = (thread: boolean) => (
    <OutboxProvider engine={engine}>
      <ConversationComposer
        stageOne
        thread={thread}
        conversationId="g4-draft-test"
        targetLabel="テスト"
        candidateMembers={MEMBERS}
        isArchived={false}
        hasZeroEnabledProviders={false}
      />
    </OutboxProvider>
  );
  const view = render(renderComposer(false));
  const input = screen.getByPlaceholderText("メッセージを入力");
  fireEvent.change(input, { target: { value: "テスト" } });
  expect(screen.getByRole("button", { name: "送信" })).toBeDisabled();
  view.rerender(renderComposer(true));
  expect(screen.getByPlaceholderText("メッセージを入力")).toBeVisible();
});
it("B34: a resolved related note is a named pill link with its original destination", () => {
  render(<RelatedNotePill title="設計v2" href="/documents/test-note" />);
  expect(screen.getByRole("link", { name: "関連ノート：設計v2" })).toHaveAttribute(
    "href",
    "/documents/test-note",
  );
  expect(screen.getByRole("link")).toHaveClass("cv-note-pill");
});

function wireFor(
  entry: Record<string, unknown>,
  jobs: Record<string, unknown>[] = [],
  reset = false,
) {
  const parsed = parseConversationSyncResponse({
    ...makeSync([]),
    conversation_id: "conv-main",
    thread_reply_counts: [entry],
    job_snapshot: jobs,
    reset_required: reset,
  });
  if (!parsed) throw Error("invalid synthetic sync");
  return parsed;
}
const rootEntry = {
  conversation_id: THREAD_ID,
  root_message_id: ROOT_ID,
  reply_count: 0,
};
const emptyPreview = { items: [], status: "pending" as const };

it("R2: wire metadata is shared with count entries, replaced on missing/reset and scoped by identity", () => {
  const received = wireFor({
    ...rootEntry,
    thread_kind: "orchestration",
    public_status: "running",
    baton_limit_state: "reached",
    public_stages: [
      {
        member_id: "mem-ai-1",
        state: "running",
        duration_sec: 5,
        milestone_code: "checks_started",
      },
    ],
  }).thread_reply_counts[0];
  if (!received) throw Error("entry");
  conversationSessionStore.expandThread("conv-main", {
    threadConversationId: received.conversation_id,
    rootMessageId: ROOT_ID,
    title: "設計",
    isArchived: false,
  });
  const expanded = conversationSessionStore.getViewState("conv-main").expandedThreads[ROOT_ID];
  if (!expanded?.threadConversationId) throw Error("expanded");
  const scoped = scopedThreadInfo(received, "conv-main", ROOT_ID, expanded.threadConversationId);
  if (!scoped) throw Error("scope");
  const view = render(
    <>
      <ThreadEntrance
        info={scoped}
        selected={false}
        title="設計"
        previews={emptyPreview}
        toggle={() => {}}
      />
      <LimitNotice state={scoped.baton_limit_state} />
    </>,
  );
  expect(view.container.querySelector(".cv-autonomous")).not.toBeNull();
  expect(screen.getByText("試験を開始")).toBeVisible();
  expect(screen.getByText(/バトン上限に達しました/)).toBeVisible();
  const near = wireFor({ ...rootEntry, baton_limit_state: "near", thread_kind: "discussion" })
    .thread_reply_counts[0];
  if (!near) throw Error("near");
  view.rerender(<LimitNotice state={near.baton_limit_state} />);
  expect(screen.getByText(/バトン上限に近づいています/)).toBeVisible();
  const oldWorker = wireFor(rootEntry).thread_reply_counts[0];
  if (!oldWorker) throw Error("old worker");
  // Explicit undefined values clear a prior object-spread merge.
  expect({ ...received, ...oldWorker }.baton_limit_state).toBeUndefined();
  expect({ ...received, ...oldWorker }.thread_kind).toBeUndefined();
  const reset = wireFor({ ...rootEntry, baton_limit_state: "reached" }, [], true)
    .thread_reply_counts[0];
  expect(reset?.baton_limit_state).toBeUndefined();
  expect(scopedThreadInfo(received, "conv-main", "another-root")).toBeNull();
  expect(scopedThreadInfo(received, "conv-main", ROOT_ID, "another-child")).toBeNull();
  expect(
    scopedThreadInfo(received, "conv-main", ROOT_ID, THREAD_ID, false)?.baton_limit_state,
  ).toBeUndefined();
});

it("R3: wire free text, out-of-range indexes, oversized and partially invalid lists never become public output", () => {
  const parsed = wireFor(
    {
      ...rootEntry,
      thread_kind: "orchestration",
      baton_limit_state: "not-a-limit",
      public_stages: [
        { member_id: "mem-ai-1", state: "running", duration_sec: 1, summary: "合成の未承認要約" },
        { member_id: "mem-ai-1", state: "not-a-state", duration_sec: 2 },
      ],
    },
    [
      {
        ...makeJob(),
        live_summary: "合成の未承認文",
        live_phase: "not-a-phase",
        public_milestone_codes: ["received", "not-a-code"],
        public_step_number: 99,
        public_result_summary: "未承認の保存結果",
        public_saved_note: "未承認の保存メモ",
      },
    ],
  );
  const entry = parsed.thread_reply_counts[0],
    job = parsed.job_snapshot[0];
  if (!entry || !job) throw Error("fixture");
  expect(entry.public_stages).toBeUndefined();
  expect(entry.baton_limit_state).toBeUndefined();
  expect(job.public_work_steps).toBeUndefined();
  expect(job.public_step_number).toBeUndefined();
  expect(stageFieldsOf(job).label).toBeUndefined();
  expect(job).not.toHaveProperty("public_result_summary");
  expect(job).not.toHaveProperty("public_saved_note");
  expect(
    wireFor({ ...rootEntry, public_stages: Array.from({ length: 65 }, () => ({})) })
      .thread_reply_counts[0]?.public_stages,
  ).toBeUndefined();
  const valid = wireFor(rootEntry, [
    {
      ...makeJob(),
      live_phase: "checks_started",
      public_milestone_codes: ["received"],
      public_step_number: 2,
    },
  ]).job_snapshot[0];
  expect(valid?.public_phase).toBe("checks_started");
  expect(valid?.public_step_number).toBeUndefined();
});

it("R5: old worker, discussion and explicit orchestration keep verified origin facts without inferring kind", () => {
  const job = makeJob({
    job_id: "old-fact",
    message_id: ROOT_ID,
    status: "completed",
    started_at: "2026-12-15T01:00:00Z",
    ended_at: "2026-12-15T01:01:05Z",
  });
  const makeEntrance = (info: ThreadReplyCountEntry, stale = false) => (
    <ThreadEntrance
      info={info}
      selected={false}
      title="設計"
      previews={emptyPreview}
      toggle={() => {}}
      originJobs={[job]}
      stale={stale}
    />
  );
  const view = render(makeEntrance(rootEntry));
  expect(view.container.querySelector(".cv-autonomous")).toBeNull();
  expect(screen.getByTestId("origin-job-fact-old-fact")).toHaveTextContent("1分5秒");
  view.rerender(makeEntrance({ ...rootEntry, thread_kind: "discussion" }));
  expect(view.container.querySelector(".cv-autonomous")).toBeNull();
  expect(screen.getByTestId("origin-job-fact-old-fact")).toHaveTextContent("完了");
  view.rerender(makeEntrance({ ...rootEntry, thread_kind: "orchestration" }));
  expect(view.container.querySelector(".cv-autonomous")).not.toBeNull();
  expect(screen.getByTestId("origin-job-fact-old-fact")).toHaveTextContent("1分5秒");
  view.rerender(makeEntrance({ ...rootEntry, thread_kind: "orchestration" }, true));
  expect(view.container.querySelector(".cv-autonomous")).toBeNull();
  expect(screen.getByTestId("origin-job-fact-old-fact")).toHaveTextContent("最終取得時");
});

it("R5: no invented time, multiple exact origin jobs and no cross-origin facts", () => {
  render(
    <ThreadEntrance
      info={rootEntry}
      selected={false}
      title="設計"
      previews={emptyPreview}
      toggle={() => {}}
      originJobs={[
        makeJob({
          job_id: "no-time",
          message_id: ROOT_ID,
          status: "completed",
          started_at: null,
          ended_at: null,
        }),
        makeJob({ job_id: "second", message_id: ROOT_ID, status: "waiting_approval" }),
        makeJob({ job_id: "wrong", message_id: "other-root", status: "completed" }),
      ]}
    />,
  );
  expect(screen.getByTestId("origin-job-fact-no-time")).not.toHaveTextContent(/経過|実績/);
  expect(screen.getByTestId("origin-job-fact-second")).toBeVisible();
  expect(screen.queryByTestId("origin-job-fact-wrong")).toBeNull();
});

it("R4: current-owner notices and the old authorized window notices have distinct destinations", () => {
  const first = {
    jobId: "j-one",
    messageId: "r-one",
    resultMessageId: "a-one",
    conversationId: "conv",
    detectedAt: 1,
  };
  const second = {
    jobId: "j-two",
    messageId: "r-two",
    resultMessageId: "a-two",
    conversationId: "conv",
    detectedAt: 2,
  };
  const cross = {
    jobId: "j-cross",
    messageId: "r-cross",
    resultMessageId: "a-cross",
    conversationId: "other",
    detectedAt: 3,
  };
  const jump = vi.fn(),
    dismiss = vi.fn();
  const makePills = (isWindow: boolean) => (
    <CompletionPills
      ownerConversationId="conv"
      isWindow={isWindow}
      notices={[first, second, cross]}
      jobs={[]}
      members={MEMBERS_BY_ID}
      jump={jump}
      dismiss={dismiss}
    />
  );
  const view = render(makePills(false));
  const ownedJumps = screen.getAllByRole("button", { name: "対象行へ移動" });
  expect(ownedJumps).toHaveLength(2);
  for (const button of ownedJumps) {
    expect(button).toHaveTextContent("↓ 完了報告を見る");
    expect(button).toHaveAccessibleDescription("↓ 完了報告を見る");
  }
  expect(screen.queryByText("↓ 別会話の完了報告を見る")).toBeNull();
  view.rerender(makePills(true));
  const windowJumps = screen.getAllByRole("button", { name: "対象行へ移動" });
  expect(windowJumps).toHaveLength(3);
  const crossJump = windowJumps.find((button) =>
    button.textContent?.includes("別会話の完了報告を見る"),
  );
  if (!crossJump) throw Error("cross");
  expect(crossJump).toHaveAccessibleDescription("↓ 別会話の完了報告を見る");
  fireEvent.click(crossJump);
  expect(jump).toHaveBeenCalledWith(cross);
  expect(dismiss).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "別会話の完了通知を閉じる" }));
  expect(dismiss).toHaveBeenCalledWith("j-cross");
  const buttons = screen
    .getAllByRole("button", { name: "対象行へ移動" })
    .filter((button) => button.textContent?.trim() === "↓ 完了報告を見る");
  expect(buttons).toHaveLength(2);
  const secondButton = buttons[1];
  if (!secondButton) throw Error("second");
  fireEvent.click(secondButton);
  expect(jump).toHaveBeenLastCalledWith(second);
});

it("R4: the independent unread jump is not suppressed by a completion notice", () => {
  const source = readFileSync(resolve(import.meta.dirname, "conversation-view.tsx"), "utf-8");
  // U3b: 未読ジャンプは完了通知と1枠に統合し、hasUnreadNew をそのまま渡す。
  // 未読の立つ条件は完了通知の有無に依存しない（従来の不変条件）。
  expect(source).toMatch(/floatingUnread=\{\{ hasUnreadNew, jumpLatest: scrollToBottom \}\}/);
  expect(source).not.toMatch(/hasUnreadNew\s*&&\s*!session\.completedNotices/);
  expect(source).toMatch(/if \(currentCount > before\.count\)/);
  expect(source).not.toContain("currentCount > before.count || newNotice");
  // The same landing target survives an equivalent recreated route object.
  // A different kind, owner or target never inherits the prior failure.
  const request = { messageId: "same", purpose: "409" as const };
  const key = landingIdentity("conv-main", null, request);
  expect(landingIdentity("conv-main", null, { ...request })).toBe(key);
  expect(landingIdentity("conv-main", null, { ...request, purpose: "403" })).not.toBe(key);
  expect(landingIdentity("conv-main", null, { ...request, messageId: "other" })).not.toBe(key);
  expect(
    landingIdentity("conv-main", null, { ...request, targetConversationId: "other" }),
  ).not.toBe(key);
  expect(landingIdentity("other", null, request)).not.toBe(key);
  expect(landingIdentity("conv-main", "p", request)).not.toBe(key);
  expect(landingIdentity("conv-main", null, null)).toBeNull();
});

const R1_CANDIDATES: readonly ConversationMember[] = [
  ...MEMBERS,
  { id: "mem-ai-2", name: "ボブ", role_title: "", icon_preset_id: null, is_archived: false },
];

function r1Composer(
  engine: OutboxEngine,
  conversationId: string,
  candidateMembers: readonly ConversationMember[],
  hasZeroEnabledProviders = false,
) {
  return (
    <OutboxProvider engine={engine}>
      <ConversationComposer
        stageOne
        conversationId={conversationId}
        targetLabel="テスト"
        candidateMembers={candidateMembers}
        isArchived={false}
        hasZeroEnabledProviders={hasZeroEnabledProviders}
      />
    </OutboxProvider>
  );
}

it("R1: mutating the caller's ID array cannot change the stored or enqueued recipient", async () => {
  const engine = createTestEngine("owned-recipients");
  await engine.start();
  const spy = vi.spyOn(engine, "enqueue");
  const id = "r1-owned";
  const ids = ["mem-ai-1"];
  conversationSessionStore.setComposerDraft(id, {
    content: "配列の所有権",
    recipientMemberIds: ids,
  });
  ids[0] = "mem-ai-2";
  expect(selectedRecipientIds(conversationSessionStore.getViewState(id).composerDraft)).toEqual([
    "mem-ai-1",
  ]);
  render(r1Composer(engine, id, R1_CANDIDATES));
  await act(async () => {
    fireEvent.submit(screen.getByTestId(`conversation-composer-${id}`));
    await spy.mock.results[0]?.value;
  });
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy).toHaveBeenCalledWith({
    conversation_id: id,
    content_md: "配列の所有権",
    recipients: [{ member_id: "mem-ai-1" }],
  });
});

it("R1: selecting all with one candidate does not include a later arrival in the send", async () => {
  const engine = createTestEngine("all-snapshot");
  await engine.start();
  const spy = vi.spyOn(engine, "enqueue");
  const id = "r1-all-snapshot";
  const selected = () =>
    selectedRecipientIds(conversationSessionStore.getViewState(id).composerDraft);
  conversationSessionStore.setComposerDraft(id, { content: "選択時の全員" });
  const view = render(r1Composer(engine, id, MEMBERS));
  const summary = screen.getByLabelText("宛先の選択");
  fireEvent.click(summary);
  const details = summary.closest("details");
  if (details) details.open = true;
  fireEvent.click(screen.getByRole("button", { name: "宛先：全員 ▾" }));
  expect(selected()).toEqual(["mem-ai-1"]);
  view.rerender(r1Composer(engine, id, R1_CANDIDATES));
  expect(selected()).toEqual(["mem-ai-1"]);
  expect(screen.getByRole("checkbox", { name: "ボブ" })).not.toBeChecked();
  await act(async () => {
    fireEvent.submit(screen.getByTestId(`conversation-composer-${id}`));
    await spy.mock.results[0]?.value;
  });
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy).toHaveBeenCalledWith({
    conversation_id: id,
    content_md: "選択時の全員",
    recipients: [{ member_id: "mem-ai-1" }],
  });
});

it("R1: all select, explicit ID updates, one-element enqueue and live gates", async () => {
  const engine = createTestEngine("single-contract");
  await engine.start();
  const spy = vi.spyOn(engine, "enqueue");
  const allowed = R1_CANDIDATES;
  const id = "r1-conv";
  const draft = () => conversationSessionStore.getViewState(id).composerDraft;
  conversationSessionStore.setComposerDraft(id, { content: "依頼" });
  const ui = (members: readonly ConversationMember[], disabled = false, conversationId = id) =>
    r1Composer(engine, conversationId, members, disabled);
  const view = render(ui(allowed));
  const submit = () => fireEvent.submit(screen.getByTestId(`conversation-composer-${id}`));
  submit();
  expect(spy).not.toHaveBeenCalled();
  const summary = screen.getByLabelText("宛先の選択");
  fireEvent.click(summary);
  const details = summary.closest("details");
  if (details) details.open = true;
  fireEvent.click(screen.getByRole("button", { name: "宛先：全員 ▾" }));
  expect(selectedRecipientIds(draft())).toHaveLength(2);
  expect(screen.getByRole("button", { name: "送信" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "選択解除" }));
  expect(selectedRecipientIds(draft())).toEqual([]);
  expect(screen.getByRole("button", { name: "送信" })).toBeDisabled();
  submit();
  expect(spy).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "宛先：全員 ▾" }));
  expect(selectedRecipientIds(draft())).toHaveLength(2);
  submit();
  expect(spy).not.toHaveBeenCalled();
  // U2-5(a): stageOne でも複数宛先時は理由文言を表示する（送信自体は従来どおり不可）。
  expect(screen.queryByText(/複数宛先への送信は未対応/)).not.toBeNull();
  const bob = screen.getByRole("checkbox", { name: "ボブ" });
  expect(bob).toBeChecked();
  fireEvent.click(bob);
  expect(selectedRecipientIds(draft())).toEqual(["mem-ai-1"]);
  expect(spy).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "宛先：全員 ▾" }));
  expect(selectedRecipientIds(draft())).toHaveLength(2);
  act(() =>
    conversationSessionStore.setComposerDraft(id, (prev) => ({
      ...prev,
      recipientMemberIds: ["mem-ai-2"],
    })),
  );
  expect(selectedRecipientIds(draft())).toEqual(["mem-ai-2"]);
  view.rerender(ui(MEMBERS)); // departed/archived roster must not route to the other seat.
  submit();
  expect(spy).not.toHaveBeenCalled();
  view.rerender(ui(allowed, true));
  submit();
  expect(spy).not.toHaveBeenCalled();
  view.rerender(ui(allowed, false, "elsewhere"));
  expect(
    selectedRecipientIds(conversationSessionStore.getViewState("elsewhere").composerDraft),
  ).toEqual([]);
  view.rerender(ui(allowed));
  expect(selectedRecipientIds(draft())).toEqual(["mem-ai-2"]);
  submit();
  submit();
  await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
  expect(spy).toHaveBeenLastCalledWith({
    conversation_id: id,
    content_md: "依頼",
    recipients: [{ member_id: "mem-ai-2" }],
  });
});

it("R1: stopped auth and an uncertain enqueue never permit a second enqueue", async () => {
  const engine = createTestEngine("blocked-contract");
  await engine.start();
  const snapshot = engine.getSnapshot();
  if (!snapshot.meta) throw Error("outbox meta");
  const auth = vi
    .spyOn(engine, "getSnapshot")
    .mockReturnValue({ ...snapshot, meta: { ...snapshot.meta, auth_paused: true } });
  const spy = vi
    .spyOn(engine, "enqueue")
    .mockRejectedValueOnce(new Error("synthetic unknown save"));
  const id = "r1-auth";
  conversationSessionStore.setComposerDraft(id, {
    content: "保持する内容",
    recipientMemberIds: ["mem-ai-1"],
  });
  const ui = r1Composer(engine, id, R1_CANDIDATES);
  const stopped = render(ui);
  fireEvent.submit(screen.getByTestId(`conversation-composer-${id}`));
  expect(spy).not.toHaveBeenCalled();
  // meta: null はローカルの表示未反映。停止中とは異なり、送信箱への保存入口だけは利用できる。
  stopped.unmount();
  auth.mockReturnValue({ ...snapshot, meta: null });
  const pending = render(ui);
  expect(screen.getByTestId(`composer-submit-${id}`)).toBeEnabled();
  expect(screen.queryByText("認証が停止中のため送信できません。")).toBeNull();
  fireEvent.submit(screen.getByTestId(`conversation-composer-${id}`));
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy).toHaveBeenCalledWith({
    conversation_id: id,
    content_md: "保持する内容",
    recipients: [{ member_id: "mem-ai-1" }],
  });
  await waitFor(() =>
    expect(conversationSessionStore.getViewState(id).composerDraft.saveOutcomeUnknown).toBe(true),
  );
  expect(screen.getByTestId(`composer-submit-${id}`)).toBeDisabled();
  expect(screen.getByRole("button", { name: "再試行" })).toBeDisabled();
  fireEvent.submit(screen.getByTestId(`conversation-composer-${id}`));
  expect(spy).toHaveBeenCalledTimes(1);

  // 表示に meta が反映されても保存結果不明は解消されない。入力・宛先を保持し、重複保存しない。
  pending.unmount();
  auth.mockRestore();
  render(ui);
  fireEvent.submit(screen.getByTestId(`conversation-composer-${id}`));
  expect(spy).toHaveBeenCalledTimes(1);
  const draft = conversationSessionStore.getViewState(id).composerDraft;
  expect(draft.saveOutcomeUnknown).toBe(true);
  expect(draft.content).toBe("保持する内容");
  expect(selectedRecipientIds(draft)).toEqual(["mem-ai-1"]);

  // Leave a non-empty message and exactly one different, eligible recipient.
  fireEvent.change(screen.getByTestId(`composer-input-${id}`), { target: { value: "編集後" } });
  const summary = screen.getByLabelText("宛先の選択");
  fireEvent.click(summary);
  const details = summary.closest("details");
  if (details) details.open = true;
  fireEvent.click(screen.getByRole("checkbox", { name: "アリス" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "ボブ" }));
  const edited = conversationSessionStore.getViewState(id).composerDraft;
  expect(edited.content).toBe("編集後");
  expect(selectedRecipientIds(edited)).toEqual(["mem-ai-2"]);
  expect(edited.saveOutcomeUnknown).toBe(true);
  // Even a new draft explicitly setting false cannot clear the uncertain outcome.
  act(() => conversationSessionStore.setComposerDraft(id, { saveOutcomeUnknown: false }));
  expect(conversationSessionStore.getViewState(id).composerDraft.saveOutcomeUnknown).toBe(true);
  expect(screen.getByTestId(`composer-submit-${id}`)).toBeDisabled();
  expect(screen.getByRole("button", { name: "再試行" })).toBeDisabled();
  fireEvent.submit(screen.getByTestId(`conversation-composer-${id}`));
  expect(spy).toHaveBeenCalledTimes(1);
});

it.each(["queued", "running", "completed"] as const)(
  "R6: thread status %s stays separate from missing reply body",
  (status) => {
    const engine = createTestEngine("reply-state");
    const origin = makeMessage({ id: "origin-body", job_id: "body-job" });
    const job = makeJob({
      job_id: "body-job",
      message_id: origin.id,
      status,
      result_message_id: status === "completed" ? "not-yet-synced" : null,
      public_phase: "checks_started",
    });
    render(
      <OutboxProvider engine={engine}>
        <UnsavedChangesProvider>
          <WindowsProvider>
            <JobStatusBar
              stageThread
              originMessage={origin}
              jobs={[job]}
              confirmedRows={[]}
              membersById={MEMBERS_BY_ID}
              projects={PROJECTS}
              isMainConversation={false}
              isArchived={false}
              hasZeroEnabledProviders={false}
              hasCaughtUpToBoundary={status === "running"}
              hasSyncError={false}
              frozenNowMs={null}
              onSyncNow={async () => true}
            />
          </WindowsProvider>
        </UnsavedChangesProvider>
      </OutboxProvider>,
    );
    if (status === "running") {
      const strip = screen.getByTestId("public-run-body-job");
      expect(strip.querySelector(".cv-step-label")).toHaveTextContent("試験を開始");
    } else {
      expect(screen.queryByTestId("public-run-body-job")).toBeNull();
      expect(screen.getByTestId("public-body-wait-body-job")).toHaveTextContent(
        /返答待ち|本文未取得/,
      );
    }
  },
);

// R1（レビュー f36d）：未読ジャンプピルは正本 §1.5 の寸法・影・入退場に従う。
function floatingPills(hasUnreadNew: boolean) {
  return (
    <CompletionPills
      ownerConversationId="conv"
      notices={[]}
      jobs={[]}
      members={MEMBERS_BY_ID}
      jump={vi.fn()}
      dismiss={vi.fn()}
      floatingUnread={{ hasUnreadNew, jumpLatest: vi.fn() }}
    />
  );
}

function mockReducedMotion(reduced: boolean) {
  const original = Object.getOwnPropertyDescriptor(window, "matchMedia");
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)" && reduced,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
  return () => {
    if (original) Object.defineProperty(window, "matchMedia", original);
    else Reflect.deleteProperty(window, "matchMedia");
  };
}

it("R1: floating unread pill matches the canon §1.5 padding and shadow", () => {
  render(floatingPills(true));
  const button = screen.getByTestId("jump-to-latest-conv");
  expect(button.style.paddingBlock).toBe("6px");
  expect(button.style.paddingInline).toBe("14px");
  const surface = button.parentElement;
  expect(surface?.style.boxShadow).toContain("0px 4px 12px");
  expect(surface?.style.boxShadow).toContain("rgba(0, 0, 0, 0.18)");
  expect(surface?.classList.contains("cv-floating-pill")).toBe(true);
});

it("R1: floating pill enter/exit motion is defined in stage-one.css with reduced-motion cover", () => {
  const css = readFileSync(resolve(import.meta.dirname, "stage-one.css"), "utf-8");
  expect(css).toMatch(/@keyframes cv-floating-pill-enter\s*\{[^}]*translateY\(8px\)/s);
  expect(css).toMatch(/\.cv-floating-pill\s*\{[^}]*animation:\s*cv-floating-pill-enter 160ms/s);
  expect(css).toMatch(
    /@keyframes cv-floating-pill-exit\s*\{\s*from\s*\{[^}]*\}\s*to\s*\{[^}]*translateY\(8px\)/s,
  );
  expect(css).toMatch(
    /\.cv-floating-pill\[data-exiting="true"\]\s*\{[^}]*animation:\s*cv-floating-pill-exit 140ms/s,
  );
  expect(css).toMatch(
    /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.cv-floating-pill[^}]*animation:\s*none/s,
  );
});

it("R1: the pill stays for the 140ms exit after the unread condition clears, then unmounts", () => {
  const restore = mockReducedMotion(false);
  vi.useFakeTimers();
  try {
    const view = render(floatingPills(true));
    expect(screen.getByTestId("jump-to-latest-conv")).toBeInTheDocument();
    view.rerender(floatingPills(false));
    const exiting = view.container.querySelector('[data-exiting="true"]');
    expect(exiting).not.toBeNull();
    expect(screen.getByTestId("jump-to-latest-conv")).toBeInTheDocument();
    // 退場中は操作を受け付けない。
    expect((screen.getByTestId("jump-to-latest-conv") as HTMLButtonElement).disabled).toBe(true);
    act(() => {
      vi.advanceTimersByTime(139);
    });
    expect(screen.getByTestId("jump-to-latest-conv")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId("jump-to-latest-conv")).toBeNull();
  } finally {
    vi.useRealTimers();
    restore();
  }
});

it("R1: with reduced motion the pill unmounts immediately without an exit phase", () => {
  const restore = mockReducedMotion(true);
  vi.useFakeTimers();
  try {
    const view = render(floatingPills(true));
    expect(screen.getByTestId("jump-to-latest-conv")).toBeInTheDocument();
    view.rerender(floatingPills(false));
    expect(screen.queryByTestId("jump-to-latest-conv")).toBeNull();
    expect(view.container.querySelector('[data-exiting="true"]')).toBeNull();
  } finally {
    vi.useRealTimers();
    restore();
  }
});

// R8：操作メニューのコピー／再送（確定行の既存返信つき・ローカル行・失敗行・競合別枠）。
function mockClipboard() {
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  return {
    writeText,
    restore: () => {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    },
  };
}

it("R8/U-26: with replies the permanent entrance remains after copying the exact displayed source", async () => {
  mockThreadFetch(false);
  const clipboard = mockClipboard();
  try {
    renderRow(confirmedRow(makeMessage({ id: "msg-r8-replies", content_md: "返信つきの本文" })), {
      threadInfo: b2ThreadFixture("msg-r8-replies", 3),
      onToggleThread: () => {},
    });
    const entrance = screen.getByTestId("thread-toggle-msg-r8-replies");
    expect(entrance).toBeVisible();
    expect(screen.queryByTestId("message-copy-msg-r8-replies")).toBeNull();
    const menu = openPcMenu("msg-r8-replies");
    const copy = within(menu).getByRole("button", { name: "全文をコピー" });
    expect(copy).toBe(screen.getByTestId("message-copy-msg-r8-replies"));
    fireEvent.click(copy);
    expect(clipboard.writeText).toHaveBeenCalledTimes(1);
    expect(clipboard.writeText).toHaveBeenCalledWith("返信つきの本文");
    await expectB2Closed("msg-r8-replies", menu);
    expect(entrance).toBeVisible();
  } finally {
    clipboard.restore();
  }
});

it(
  "R8: stage-1 confirmed row with existing replies exposes copy and writes content to clipboard",
  unitBCase(async () => {
    mockThreadFetch(false);
    const clipboard = mockClipboard();
    try {
      renderRow(confirmedRow(makeMessage({ id: "msg-r8-replies", content_md: "返信つきの本文" })), {
        threadInfo: b2ThreadFixture("msg-r8-replies", 3),
        onToggleThread: () => {},
      });
      expect(screen.getByTestId("thread-toggle-msg-r8-replies")).toBeInTheDocument();
      const article = screen.getByTestId("message-row-msg-r8-replies");
      unitBOpen(article);
      const copyButton = screen.getByTestId("message-copy-msg-r8-replies");
      fireEvent.click(copyButton);
      expect(clipboard.writeText).toHaveBeenCalledTimes(1);
      expect(clipboard.writeText).toHaveBeenCalledWith("返信つきの本文");
      await waitFor(() => expect(unitBDialog()).toBeNull());
    } finally {
      clipboard.restore();
    }
  }),
);

it(
  "R8: stage-1 local row exposes copy and writes content to clipboard",
  unitBCase(async () => {
    const clipboard = mockClipboard();
    try {
      renderRow(
        localRow(
          makeEntry({
            message_id: "local-r8-copy",
            request: {
              message_id: "local-r8-copy",
              content_md: "ローカル本文コピー",
              recipients: [{ member_id: "mem-ai-1" }],
            },
          }),
        ),
      );
      const article = screen.getByTestId("message-row-local-local-r8-copy");
      unitBOpen(article);
      const copyButton = screen.getByTestId("message-copy-local-r8-copy");
      fireEvent.click(copyButton);
      expect(clipboard.writeText).toHaveBeenCalledTimes(1);
      expect(clipboard.writeText).toHaveBeenCalledWith("ローカル本文コピー");
      await waitFor(() => expect(unitBDialog()).toBeNull());
    } finally {
      clipboard.restore();
    }
  }),
);

it(
  "R8: stage-1 failed local row shows resend and calls onResendLocal, except for conflict-separate rows",
  unitBCase(async () => {
    const failedRow = localRow(
      makeEntry({
        message_id: "local-r8-fail",
        state: "failed_permanent",
        last_error_message: "失敗しました",
      }),
    );
    const onResendLocal = vi.fn();
    renderRow(failedRow, { onResendLocal });
    const article = screen.getByTestId("message-row-local-local-r8-fail");
    unitBOpen(article);
    const resendButton = screen.getByTestId("message-resend-local-r8-fail");
    expect(resendButton.textContent).toBe("再送");
    fireEvent.click(resendButton);
    expect(onResendLocal).toHaveBeenCalledTimes(1);
    expect(onResendLocal).toHaveBeenCalledWith(failedRow);
    await waitFor(() => expect(unitBDialog()).toBeNull());

    cleanup();

    const conflictRow = localRow(
      makeEntry({
        message_id: "local-r8-conflict",
        state: "failed_permanent",
      }),
      { is_conflict_separate: true },
    );
    renderRow(conflictRow, { onResendLocal: vi.fn() });
    const conflictArticle = screen.getByTestId("message-row-local-local-r8-conflict");
    unitBOpen(conflictArticle);
    expect(screen.getByTestId("message-copy-local-r8-conflict")).toBeInTheDocument();
    expect(screen.queryByTestId("message-resend-local-r8-conflict")).toBeNull();
  }),
);

for (const mobile of [false, true]) {
  it(
    `proposal whitespace and heading do not open parent actions (mobile=${mobile})`,
    unitBCase(() => {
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
      const card = article.querySelector<HTMLElement>('[data-proposal-id="msg-proposal"]');
      const heading = card?.querySelector<HTMLElement>("[data-proposal-heading]");
      const body = article.querySelector<HTMLElement>(".cv-body");
      if (!card || !heading || !body) throw new Error("proposal card or ordinary body missing");
      expect(card).toHaveAttribute("data-cv-proposal");
      vi.useFakeTimers();
      try {
        for (const target of [card, heading]) {
          if (mobile) {
            unitBTouch(target, "pointerdown");
            act(() => {
              vi.advanceTimersByTime(310);
            });
            unitBTouch(target, "pointerup");
          } else {
            expect(fireEvent.contextMenu(target)).toBe(true);
          }
          expect(unitBDialog()).toBeNull();
        }
        if (mobile) {
          unitBTouch(body, "pointerdown");
          act(() => {
            vi.advanceTimersByTime(300);
          });
          unitBTouch(body, "pointerup");
        } else {
          expect(fireEvent.contextMenu(body)).toBe(false);
        }
        expect(unitBDialog()).not.toBeNull();
      } finally {
        vi.useRealTimers();
      }
    }, mobile),
  );
}

for (const state of ["closed", "open", "draft"] as const) {
  it(
    `keeps one known thread entrance and opens without toggling: ${state}`,
    unitBCase(() => {
      mockThreadFetch(false);
      const selected = state !== "closed";
      const toggle = vi.fn();
      const id = "one-entrance";
      const body = selected ? (
        <textarea aria-label="試験下書き" defaultValue={state === "draft" ? "作業中" : ""} />
      ) : null;
      renderRow(confirmedRow(makeMessage({ id })), {
        threadInfo: b2ThreadFixture(id, 3),
        isThreadExpanded: selected,
        onToggleThread: toggle,
        threadSlot: body,
      });
      const row = screen.getByTestId("message-row-one-entrance");
      const entrance = screen.getByTestId("thread-toggle-one-entrance");
      expect(row.querySelectorAll("[data-cv-unitb-preview] button")).toHaveLength(1);
      expect(entrance).toHaveAttribute("aria-expanded", String(selected));
      expect(row.querySelector(".cv-thread-reply-entry")).toBeNull();
      unitBOpen(row);
      fireEvent.click(
        within(screen.getByRole("dialog", { name: "メッセージの操作" })).getByRole("button", {
          name: /^スレッド(?:で話す|を開く|を作成)$/,
        }),
      );
      if (selected) {
        expect(toggle).toHaveBeenCalledTimes(1);
        expect(toggle).toHaveBeenCalledWith(id, true);
        expect(screen.getByRole("textbox", { name: "試験下書き" })).toHaveValue(
          state === "draft" ? "作業中" : "",
        );
      } else {
        expect(toggle).toHaveBeenCalledWith(id, true);
      }
      toggle.mockClear();
      fireEvent.click(entrance);
      expect(toggle).toHaveBeenCalledTimes(1);
      expect(toggle).toHaveBeenCalledWith(id);
    }),
  );
}

it("integration: one quote targets the displayed row; the main adapter is a fallback, not a second delivery", () => {
  const id = "both-quote-adapters";
  const row = confirmedRow(makeMessage({ id }));
  const canonical = vi.fn(),
    fallback = vi.fn();
  renderRow(row, { replyToDisplayed: canonical, onQuoteMessage: fallback });
  fireEvent.click(within(openPcMenu(id)).getByRole("button", { name: "引用して返信" }));
  expect(canonical).toHaveBeenCalledTimes(1);
  expect(canonical).toHaveBeenCalledWith(id);
  expect(fallback).not.toHaveBeenCalled();
  cleanup();
  renderRow(row, { onQuoteMessage: fallback });
  fireEvent.click(within(openPcMenu(id)).getByRole("button", { name: "引用して返信" }));
  expect(fallback).toHaveBeenCalledTimes(1);
  expect(fallback).toHaveBeenCalledWith(id);
});

it("integration: an archived ordinary row allows copy but neither quote adapter", () => {
  const id = "archived-quote";
  const canonical = vi.fn(),
    fallback = vi.fn();
  renderRow(confirmedRow(makeMessage({ id })), {
    isArchived: true,
    replyToDisplayed: canonical,
    onQuoteMessage: fallback,
  });
  const menu = openPcMenu(id);
  const reply = within(menu).getByRole("button", { name: "引用して返信" });
  expect(reply).toBeDisabled();
  fireEvent.click(reply);
  expect(canonical).not.toHaveBeenCalled();
  expect(fallback).not.toHaveBeenCalled();
  expect(within(menu).getByRole("button", { name: "全文をコピー" })).toBeEnabled();
});
