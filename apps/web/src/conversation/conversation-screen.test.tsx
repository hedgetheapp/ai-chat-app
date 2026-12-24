/**
 * T-23 会話画面・コンポーネント単体／結合テスト（Vitest）。
 *
 * 分担：
 * - 発言行・送信箱統合＆409別枠・過去ログ位置保持＆新着導線・コンポーザ（送信固定／部分クリア／保存失敗／有効接続0件／アーカイブ）・
 *   スレッド展開・ジョブ状態欄操作＆経過時計停止・着地・A1 レイアウト＆ペイン境界リサイズ・S11（競合破棄／失敗保持）・小窓を
 *   JSDOM + Testing Library で決定的に担保する。
 * - 実ブラウザ上の PC／Android リロード復元・実 IDB 統合・ページ境界（B12 F-02 / F-03 / O-06 / J-06）および
 *   ウィンドウ操作は `apps/web/e2e/conversation.spec.ts` と `apps/web/e2e/windows.spec.ts` で担保する。
 */

import "fake-indexeddb/auto";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navigationTo } from "../board/landing";
import { beginRead, operationsFor } from "../board/store";
import { OutboxProvider, ProjectsProvider, UnsavedChangesProvider } from "../frame";
import {
  type ConfirmedMessage,
  type ConversationDisplayRow,
  InMemoryBroadcastBus,
  InMemoryLockManager,
  OutboxEngine,
  type OutboxEntry,
  type OutboxTransport,
} from "../lib/outbox";
import { outboxMessageLink } from "../outbox/outbox-message-link";
import { createAppRouter } from "../router";
import { WindowHost, WindowsProvider } from "../windows";
import { ConversationComposer } from "./composer";
import { ConversationView } from "./conversation-view";
import { InlineThread } from "./inline-thread";
import { JobStatusBar } from "./job-status-bar";
import { reach } from "./landing";
import { MessageRow } from "./message-row";
import { MainConversationScreen } from "./screens";
import { conversationSessionStore } from "./store";
import { conversationSession, useConversationSyncSession } from "./sync-session";
import { ThreadRepliesView } from "./thread-replies-view";
import type {
  ConversationDetail,
  ConversationMember,
  ConversationSyncResponse,
  SyncJobSnapshot,
  ThreadRepliesPageResponse,
  ThreadReplyListItem,
} from "./types";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createTestEngine(suffix: string, transport?: OutboxTransport): OutboxEngine {
  const bus = new InMemoryBroadcastBus();
  return new OutboxEngine({
    dbName: `t23_screen_${suffix}_${Math.random().toString(36).slice(2)}`,
    lockManager: new InMemoryLockManager(),
    broadcastChannel: bus.createChannel(),
    transport: transport ?? {
      sendMessage: async () => ({ status: 503, body: { error: "unavailable" } }),
    },
    pollIntervalMs: 600_000,
  });
}

const MEMBERS: readonly ConversationMember[] = [
  {
    id: "mem-ai-1",
    name: "アリス **強調なし**",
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
    id: "mem-archived",
    name: "退職メンバー",
    role_title: "旧担当",
    icon_preset_id: "preset-03",
    is_archived: true,
  },
];

const PROJECTS = [
  { id: "proj-alpha", name: "Alpha プロジェクト", status: "active" as const, sort_order: 1 },
  { id: "proj-beta", name: "Beta プロジェクト", status: "active" as const, sort_order: 2 },
  { id: "proj-old", name: "旧プロジェクト", status: "archived" as const, sort_order: 3 },
];

function makeConversationDetail(overrides: Partial<ConversationDetail> = {}): ConversationDetail {
  return {
    id: "conv-main",
    scope_type: "main",
    project_id: null,
    parent_conversation_id: null,
    root_message_id: null,
    title: "メイン会話",
    reply_count: 0,
    last_server_seq: 0,
    last_turn_seq: 0,
    last_message_at: null,
    is_archived: 0,
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
    project_status: null,
    project_is_archived: false,
    ...overrides,
  };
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

function makeSyncResponse(
  overrides: Partial<ConversationSyncResponse> = {},
): ConversationSyncResponse {
  return {
    conversation_id: "conv-main",
    boundary_seq: 0,
    applied_last_seq: null,
    has_more: false,
    reset_required: false,
    messages: [],
    job_snapshot: [],
    summary: { needs_attention: false, auto_progressing: false },
    thread_reply_counts: [],
    ...overrides,
  };
}

function makeLocalEntry(overrides: Partial<OutboxEntry> = {}): OutboxEntry {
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

function makeThreadReplyItem(overrides: Partial<ThreadReplyListItem> = {}): ThreadReplyListItem {
  return {
    id: "reply-1",
    conversation_id: "thread-1",
    project_id: "proj-alpha",
    server_seq: 1,
    turn_seq: 1,
    sender_type: "ai_member",
    sender_member_id: "mem-ai-2",
    content_md: "**Markdown見出し** の抜粋",
    delivery_status: "completed",
    job_id: "job-reply-1",
    created_at: "2026-12-15T02:00:00.000Z",
    updated_at: "2026-12-15T02:00:00.000Z",
    thread_title: "設計検討スレッド",
    thread_is_archived: 0,
    root_message_id: "msg-root-1",
    ...overrides,
  };
}

function renderWithRouter(
  initialPath: string,
  engine: OutboxEngine,
): { readonly router: ReturnType<typeof createAppRouter> } {
  const history = createMemoryHistory({ initialEntries: [initialPath] });
  const router = createAppRouter({ history, outboxEngine: engine });
  render(<RouterProvider router={router} />);
  return { router };
}

/** テスト用の ResizeObserver 制御ヘルパ */
class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  private readonly callback: ResizeObserverCallback;
  private readonly targets = new Set<Element>();

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    MockResizeObserver.instances.push(this);
  }

  observe(target: Element): void {
    this.targets.add(target);
  }

  unobserve(target: Element): void {
    this.targets.delete(target);
  }

  disconnect(): void {
    this.targets.clear();
  }

  triggerWidth(width: number): void {
    const entries: ResizeObserverEntry[] = [];
    for (const target of this.targets) {
      entries.push({
        target,
        contentRect: {
          width,
          height: 600,
          top: 0,
          left: 0,
          right: width,
          bottom: 600,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        },
        borderBoxSize: [],
        contentBoxSize: [],
        devicePixelContentBoxSize: [],
      });
    }
    if (entries.length > 0) {
      this.callback(entries, this as unknown as ResizeObserver);
    }
  }
}

describe("Conversation screen & component tests (T-23)", () => {
  const enginesToStop: OutboxEngine[] = [];
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    window.localStorage.clear();
    conversationSessionStore.resetForTest();
    MockResizeObserver.instances = [];
    // JSDOM には scrollIntoView / scrollTo がない場合がある
    Element.prototype.scrollIntoView = vi.fn();
    window.scrollTo = vi.fn();
  });

  afterEach(() => {
    cleanup();
    for (const engine of enginesToStop.splice(0)) {
      engine.stop();
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    globalThis.ResizeObserver = originalResizeObserver;
  });

  function renderInProviders(ui: ReactNode, engine: OutboxEngine) {
    enginesToStop.push(engine);
    return render(
      <OutboxProvider engine={engine}>
        <UnsavedChangesProvider>
          <WindowsProvider>
            <ProjectsProvider>{ui}</ProjectsProvider>
            <WindowHost />
          </WindowsProvider>
        </UnsavedChangesProvider>
      </OutboxProvider>,
    );
  }

  describe("MessageRow (発言行・Markdown限定・中断本文・到達通知・送信箱統合＆409別枠)", () => {
    it("renders AI row with 24px icon, current name (plain text), toggleable timestamp, Markdown body only, and partial cancelled badge", async () => {
      const engine = createTestEngine("msg-row-ai");
      enginesToStop.push(engine);
      const membersMap = new Map(MEMBERS.map((m) => [m.id, m]));

      const aiRow: ConversationDisplayRow = {
        kind: "confirmed",
        message_id: "msg-ai-1",
        server_seq: 1,
        message: makeMessage({
          id: "msg-ai-1",
          server_seq: 1,
          sender_type: "ai_member",
          sender_member_id: "mem-ai-1",
          content_md:
            "**本文の強調** と [安全リンク](https://example.com) <script>alert(1)</script>",
          delivery_status: "cancelled",
          job_id: "job-ai-1",
        }),
        display_category: "partial_cancelled",
        has_body: true,
        local_outbox: null,
      };

      const userRow: ConversationDisplayRow = {
        kind: "confirmed",
        message_id: "msg-user-1",
        server_seq: 2,
        message: makeMessage({
          id: "msg-user-1",
          server_seq: 2,
          sender_type: "user",
          sender_member_id: null,
          content_md: "本人の投稿",
          delivery_status: "accepted",
        }),
        display_category: "normal",
        has_body: true,
        local_outbox: null,
      };

      const noticeRow: ConversationDisplayRow = {
        kind: "confirmed",
        message_id: "msg-sys-1",
        server_seq: 3,
        message: makeMessage({
          id: "msg-sys-1",
          server_seq: 3,
          sender_type: "system",
          sender_member_id: null,
          content_md: "この本文は描画されてはいけない",
          delivery_status: "completed",
          // 実契約では状態通知メッセージ自体に job_id が入る（worker jobs/shared.ts の通知 INSERT）
          job_id: "job-sys-1",
          structured_actions_json: JSON.stringify({
            job_id: "job-sys-1",
            status: "failed",
            error_code: "runner_down",
            error_message: "**VM停止** により中断",
          }),
        }),
        display_category: "system_status_notice",
        has_body: false,
        local_outbox: null,
      };

      // RouterProvider なしで Link を描かない行のみなので最小プロバイダで描画
      renderInProviders(
        <div>
          <MessageRow
            row={aiRow}
            allRows={[userRow, aiRow, noticeRow]}
            jobsForOrigin={[]}
            membersById={membersMap}
            projects={PROJECTS}
            isMainConversation={true}
            viewProjectId={null}
            isThread={false}
            isArchived={false}
            hasZeroEnabledProviders={false}
            hasCaughtUpToBoundary={true}
            hasSyncError={false}
            frozenNowMs={null}
            onSyncNow={async () => true}
          />
          <MessageRow
            row={userRow}
            allRows={[userRow, aiRow, noticeRow]}
            jobsForOrigin={[]}
            membersById={membersMap}
            projects={PROJECTS}
            isMainConversation={true}
            viewProjectId={null}
            isThread={false}
            isArchived={false}
            hasZeroEnabledProviders={false}
            hasCaughtUpToBoundary={true}
            hasSyncError={false}
            frozenNowMs={null}
            onSyncNow={async () => true}
          />
          <MessageRow
            row={noticeRow}
            allRows={[userRow, aiRow, noticeRow]}
            jobsForOrigin={[]}
            membersById={membersMap}
            projects={PROJECTS}
            isMainConversation={true}
            viewProjectId={null}
            isThread={false}
            isArchived={false}
            hasZeroEnabledProviders={false}
            hasCaughtUpToBoundary={true}
            hasSyncError={false}
            frozenNowMs={null}
            onSyncNow={async () => true}
          />
        </div>,
        engine,
      );

      // AI 行：md アイコン（F-21：通常行は --member-icon-size-md、スレッド内は sm）・現在名はプレーンテキスト（**強調なし** が <strong> にならない）
      const aiEl = screen.getByTestId("message-row-msg-ai-1");
      const memberIconEl = aiEl.querySelector<HTMLElement>("[data-icon-kind][data-size='md']");
      expect(memberIconEl).not.toBeNull();
      expect(memberIconEl?.style.width).toBe("var(--member-icon-size-md)");
      expect(within(aiEl).getByText("アリス **強調なし**")).toBeInTheDocument();
      expect(within(aiEl).getByText("中断済み（途中まで）")).toBeInTheDocument();
      // 本文のみ Markdown（<strong> あり・<script> サニタイズ済み）
      const strongEl = within(aiEl).getByText("本文の強調");
      expect(strongEl.tagName.toLowerCase()).toBe("strong");
      expect(aiEl.querySelector("script")).toBeNull();

      // 日時ボタン：文脈短縮からクリックで完全日時（秒あり）に切替
      const timeBtn = within(aiEl).getByRole("button", { expanded: false });
      fireEvent.click(timeBtn);
      expect(timeBtn).toHaveAttribute("aria-expanded", "true");
      expect(timeBtn.textContent).toMatch(/2026年12月15日.*\d{2}:\d{2}:\d{2}/);

      // 本人行：アイコンなし、「清志」表示
      const userEl = screen.getByTestId("message-row-msg-user-1");
      expect(within(userEl).getByText("清志")).toBeInTheDocument();
      expect(userEl.querySelector("[data-icon-kind]")).toBeNull();

      // 到達通知行：ラベル・公開用理由（プレーンテキスト）・ジョブ詳細ボタンあり、content_md は描画しない
      const noticeEl = screen.getByTestId("message-row-system-msg-sys-1");
      expect(within(noticeEl).getByText("失敗")).toBeInTheDocument();
      expect(within(noticeEl).getByText("**VM停止** により中断")).toBeInTheDocument();
      expect(noticeEl.querySelector("strong")).toBeNull();
      expect(noticeEl.textContent).not.toContain("この本文は描画されてはいけない");
      expect(within(noticeEl).getByRole("button", { name: "ジョブ詳細" })).toBeInTheDocument();
    });

    it("renders local outbox rows, merges on confirmed arrival, and keeps 409 conflict separate", async () => {
      const releaseRef: {
        current: ((res: { readonly status: number; readonly body: unknown }) => void) | null;
      } = { current: null };

      const conflictEngine = createTestEngine("conflict-409", {
        sendMessage: async (_convId, req) => {
          if (req.content_md === "統合テスト通常本文") {
            return new Promise((resolve) => {
              releaseRef.current = resolve;
            });
          }
          if (req.content_md === "競合ローカル本文") {
            return {
              status: 409,
              body: { error: "fingerprint_mismatch", message: "別の内容で受付済み" },
            };
          }
          return { status: 503, body: { error: "temp" } };
        },
      });
      enginesToStop.push(conflictEngine);

      let syncMessages: ConfirmedMessage[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/runner/status")) {
          return jsonResponse({
            judged_at: new Date().toISOString(),
            online_window_sec: 150,
            runners: [],
          });
        }
        if (url.includes("/api/v1/providers")) {
          return jsonResponse({ providers: [{ id: "p1", name: "Claude", is_enabled: 1 }] });
        }
        if (url.includes("/api/v1/projects")) {
          return jsonResponse({ projects: PROJECTS });
        }
        if (url.includes("/api/v1/members")) {
          return jsonResponse({ members: MEMBERS });
        }
        if (url.includes("/api/v1/conversations/main")) {
          return jsonResponse(makeConversationDetail());
        }
        if (url.includes("/api/v1/conversations/conv-main/sync")) {
          return jsonResponse(
            makeSyncResponse({
              boundary_seq: syncMessages.length,
              applied_last_seq: syncMessages.length > 0 ? syncMessages.length : null,
              messages: syncMessages,
            }),
          );
        }
        return jsonResponse({}, 404);
      });

      renderWithRouter("/", conflictEngine);
      await waitFor(() => {
        expect(screen.getByTestId("conversation-view-conv-main")).toBeInTheDocument();
      });

      // 1) 通常送信 → まず local 行（送信中）で表示される
      const r1 = await conflictEngine.enqueue({
        conversation_id: "conv-main",
        content_md: "統合テスト通常本文",
        recipients: [{ member_id: "mem-ai-1" }],
      });
      expect(r1.ok).toBe(true);
      const id1 = r1.ok ? r1.entry.message_id : "";

      await waitFor(() => {
        expect(screen.getByTestId(`message-row-local-${id1}`)).toBeInTheDocument();
        expect(releaseRef.current).not.toBeNull();
      });

      // 送信応答 201 ack を返し、確定行として同一 message_id を適用 → local 行は統合され confirmed 行になる
      releaseRef.current?.({
        status: 201,
        body: { ack: true, message_id: id1, job_ids: ["j-1"], server_seq: 1, turn_seq: 1 },
      });
      syncMessages = [
        makeMessage({ id: id1, server_seq: 1, turn_seq: 1, content_md: "統合テスト通常本文" }),
      ];
      act(() => {
        conflictEngine.applyConfirmedMessages("conv-main", syncMessages, 1);
      });

      await waitFor(() => {
        expect(screen.queryByTestId(`message-row-local-${id1}`)).not.toBeInTheDocument();
        expect(screen.getByTestId(`message-row-${id1}`)).toBeInTheDocument();
      });

      // 2) 409 重複競合エントリ：サーバー確定行が同一 message_id で存在しても別枠として残る
      const rConflict = await conflictEngine.enqueue({
        conversation_id: "conv-main",
        content_md: "競合ローカル本文",
        recipients: [{ member_id: "mem-ai-1" }],
      });
      expect(rConflict.ok).toBe(true);
      const conflictId = rConflict.ok ? rConflict.entry.message_id : "";

      await waitFor(() => {
        const localRow = screen.getByTestId(`message-row-local-${conflictId}`);
        expect(localRow).toHaveTextContent("重複競合（別枠保持）");
        expect(within(localRow).getByRole("link", { name: "送信箱で対応する" })).toHaveAttribute(
          "href",
          "/outbox",
        );
      });

      syncMessages = [
        makeMessage({ id: id1, server_seq: 1, turn_seq: 1, content_md: "統合テスト通常本文" }),
        makeMessage({
          id: conflictId,
          server_seq: 2,
          turn_seq: 2,
          content_md: "サーバー受付済みの別本文",
        }),
      ];
      act(() => {
        conflictEngine.applyConfirmedMessages("conv-main", syncMessages, 2);
      });

      // 確定行と 409 別枠ローカル行の両方が同時に存在する（統合されない）
      await waitFor(() => {
        expect(screen.getByTestId(`message-row-${conflictId}`)).toHaveTextContent(
          "サーバー受付済みの別本文",
        );
        expect(screen.getByTestId(`message-row-local-${conflictId}`)).toHaveTextContent(
          "競合ローカル本文",
        );
        expect(screen.getByTestId(`message-row-local-${conflictId}`)).toHaveTextContent(
          "重複競合（別枠保持）",
        );
      });
    });
  });

  describe("ConversationComposer (送信固定・部分クリア・保存失敗元会話保持・有効接続0件・アーカイブ)", () => {
    it("locks submit during enqueue, clears only submitted prefix while keeping newly typed text", async () => {
      const engine = createTestEngine("composer-lock");
      enginesToStop.push(engine);

      let resolveEnqueue!: (val: { ok: true; entry: OutboxEntry }) => void;
      const enqueueSpy = vi.spyOn(engine, "enqueue").mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveEnqueue = resolve;
          }),
      );

      renderInProviders(
        <ConversationComposer
          conversationId="conv-main"
          targetLabel="メイン会話"
          candidateMembers={MEMBERS}
          isArchived={false}
          hasZeroEnabledProviders={false}
        />,
        engine,
      );

      const select = screen.getByTestId("composer-recipient-conv-main");
      const input = screen.getByTestId("composer-input-conv-main") as HTMLTextAreaElement;
      const submitBtn = screen.getByTestId("composer-submit-conv-main");

      // アーカイブ済みメンバーは指名候補に出ない
      expect(within(select).queryByText("退職メンバー")).not.toBeInTheDocument();

      fireEvent.change(select, { target: { value: "mem-ai-2" } });
      fireEvent.change(input, { target: { value: "最初の送信" } });

      // 送信クリック＋重ねクリック（二重送信防止）
      fireEvent.click(submitBtn);
      fireEvent.click(submitBtn);
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      expect(enqueueSpy).toHaveBeenCalledWith({
        conversation_id: "conv-main",
        content_md: "最初の送信",
        recipients: [{ member_id: "mem-ai-2" }],
      });

      // 保存完了待ちの間に書き足された入力
      fireEvent.change(input, { target: { value: "最初の送信の続き" } });

      await act(async () => {
        resolveEnqueue({ ok: true, entry: makeLocalEntry() });
        await Promise.resolve();
      });

      // 保存した部分のみクリアされ、書き足された「の続き」が残る
      expect(input.value).toBe("の続き");
    });

    it("keeps draft & error in the original conversation on save failure and does not leak to another conversation", async () => {
      const engine = createTestEngine("composer-fail");
      enginesToStop.push(engine);

      vi.spyOn(engine, "enqueue").mockResolvedValue({
        ok: false,
        error: "quota_exceeded",
        message: "端末容量が不足しています",
      });

      const { rerender } = render(
        <OutboxProvider engine={engine}>
          <ConversationComposer
            conversationId="conv-a"
            targetLabel="会話A"
            candidateMembers={MEMBERS}
            isArchived={false}
            hasZeroEnabledProviders={false}
          />
        </OutboxProvider>,
      );

      fireEvent.change(screen.getByTestId("composer-recipient-conv-a"), {
        target: { value: "mem-ai-2" },
      });
      fireEvent.change(screen.getByTestId("composer-input-conv-a"), {
        target: { value: "失敗する下書き" },
      });
      fireEvent.click(screen.getByTestId("composer-submit-conv-a"));

      await waitFor(() => {
        expect(screen.getByTestId("composer-save-error-conv-a")).toHaveTextContent(
          "保存できませんでした：端末容量が不足しています",
        );
      });
      // 本文と宛先が元会話に残る
      expect((screen.getByTestId("composer-input-conv-a") as HTMLTextAreaElement).value).toBe(
        "失敗する下書き",
      );
      expect((screen.getByTestId("composer-recipient-conv-a") as HTMLSelectElement).value).toBe(
        "mem-ai-2",
      );

      // 別会話へ切り替えてもエラーも本文も出ない
      rerender(
        <OutboxProvider engine={engine}>
          <ConversationComposer
            conversationId="conv-b"
            targetLabel="会話B"
            candidateMembers={MEMBERS}
            isArchived={false}
            hasZeroEnabledProviders={false}
          />
        </OutboxProvider>,
      );
      expect(screen.queryByTestId("composer-save-error-conv-b")).not.toBeInTheDocument();
      expect((screen.getByTestId("composer-input-conv-b") as HTMLTextAreaElement).value).toBe("");
    });

    it("disables submission when 0 enabled providers and renders read-only notice when archived", () => {
      const engine = createTestEngine("composer-disabled");
      enginesToStop.push(engine);

      const { rerender } = render(
        <OutboxProvider engine={engine}>
          <ConversationComposer
            conversationId="conv-zero"
            targetLabel="メイン会話"
            candidateMembers={MEMBERS}
            isArchived={false}
            hasZeroEnabledProviders={true}
          />
        </OutboxProvider>,
      );

      fireEvent.change(screen.getByTestId("composer-recipient-conv-zero"), {
        target: { value: "mem-ai-2" },
      });
      fireEvent.change(screen.getByTestId("composer-input-conv-zero"), {
        target: { value: "送信できない文" },
      });
      expect(screen.getByText("有効な AI 接続先がないため送信できません。")).toBeInTheDocument();
      expect(screen.getByTestId("composer-submit-conv-zero")).toBeDisabled();

      rerender(
        <OutboxProvider engine={engine}>
          <ConversationComposer
            conversationId="conv-zero"
            targetLabel="メイン会話"
            candidateMembers={MEMBERS}
            isArchived={true}
            hasZeroEnabledProviders={false}
          />
        </OutboxProvider>,
      );
      expect(screen.getByTestId("conversation-readonly-conv-zero")).toHaveTextContent(
        "閲覧専用。新規投稿とスレッド分岐はできません",
      );
      expect(screen.queryByTestId("composer-input-conv-zero")).not.toBeInTheDocument();
    });
  });

  describe("JobStatusBar (状態別操作・結果不明の非完了扱い・経過時計の整形と保持停止・S8 unresumable)", () => {
    it.each([
      { resolved: false, stageOne: true, focused: false, hasSyncError: false, visible: true },
      { resolved: true, stageOne: true, focused: false, hasSyncError: false, visible: false },
      { resolved: true, stageOne: true, focused: true, hasSyncError: false, visible: true },
      { resolved: true, stageOne: true, focused: false, hasSyncError: true, visible: true },
      { resolved: true, stageOne: false, focused: false, hasSyncError: false, visible: true },
    ])(
      "完了した起点の状態欄 resolved=$resolved stageOne=$stageOne focused=$focused error=$hasSyncError",
      ({ resolved, stageOne, focused, hasSyncError, visible }) => {
        const answer = makeMessage({
          id: "answer",
          server_seq: 2,
          sender_type: "ai_member",
          sender_member_id: "mem-ai-1",
          delivery_status: "completed",
          job_id: "job-1",
          content_md: "返答",
        });
        const row: ConversationDisplayRow = {
          kind: "confirmed",
          message_id: answer.id,
          server_seq: answer.server_seq,
          message: answer,
          display_category: "normal",
          has_body: true,
          local_outbox: null,
        };
        renderInProviders(
          <JobStatusBar
            stageOne={stageOne}
            focused={focused}
            originMessage={makeMessage()}
            jobs={[makeJob({ status: "completed", result_message_id: answer.id })]}
            confirmedRows={resolved ? [row] : []}
            membersById={new Map(MEMBERS.map((m) => [m.id, m]))}
            projects={PROJECTS}
            isMainConversation
            isArchived={false}
            hasZeroEnabledProviders={false}
            hasCaughtUpToBoundary
            hasSyncError={hasSyncError}
            frozenNowMs={null}
            onSyncNow={async () => true}
          />,
          createTestEngine("completed-origin"),
        );
        const bar = screen.queryByTestId("job-status-bar-msg-1");
        if (visible) expect(bar).toBeInTheDocument();
        else expect(bar).toBeNull();
        if (!resolved) expect(bar).toHaveTextContent("本文未取得");
      },
    );

    it("shows state-specific action buttons, handles uncertain action errors without completing, and manages elapsed clock", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-15T01:02:30.000Z"));

      const engine = createTestEngine("job-status-bar");
      enginesToStop.push(engine);
      const membersMap = new Map(MEMBERS.map((m) => [m.id, m]));
      const onSyncNow = vi.fn(async () => true);

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/jobs/job-wait/reject")) {
          return Promise.reject(new TypeError("network failed"));
        }
        if (url.includes("/api/v1/jobs/job-no-start/cancel")) {
          return jsonResponse({ status: "queued", cancel_requested: true });
        }
        if (url.includes("/api/v1/jobs/job-run/cancel")) {
          return jsonResponse({ status: "running", cancel_requested: true });
        }
        return jsonResponse({}, 200);
      });

      const origin = makeMessage({ id: "msg-origin" });
      const jobs: SyncJobSnapshot[] = [
        makeJob({
          job_id: "job-no-start",
          message_id: "msg-origin",
          status: "queued",
          started_at: null,
        }),
        makeJob({
          job_id: "job-run",
          message_id: "msg-origin",
          status: "running",
          started_at: "2026-12-15T01:02:00.000Z", // 30s elapsed
        }),
        makeJob({
          job_id: "job-handoff",
          message_id: "msg-origin",
          status: "handoff",
          started_at: "2026-12-15T01:00:00.000Z",
          ended_at: "2026-12-15T01:01:05.000Z", // 65s fixed duration
        }),
        makeJob({
          job_id: "job-wait",
          message_id: "msg-origin",
          status: "waiting_approval",
          error_message: "外部プロジェクト書き込みの承認が必要です",
        }),
        makeJob({
          job_id: "job-review",
          message_id: "msg-origin",
          status: "manual_review",
        }),
      ];

      const { rerender } = render(
        <OutboxProvider engine={engine}>
          <UnsavedChangesProvider>
            <WindowsProvider>
              <JobStatusBar
                originMessage={origin}
                jobs={jobs}
                confirmedRows={[]}
                membersById={membersMap}
                projects={PROJECTS}
                isMainConversation={true}
                isArchived={false}
                hasZeroEnabledProviders={false}
                hasCaughtUpToBoundary={true}
                hasSyncError={false}
                frozenNowMs={null}
                onSyncNow={onSyncNow}
              />
            </WindowsProvider>
          </UnsavedChangesProvider>
        </OutboxProvider>,
      );

      // 状態別ボタン表示
      expect(screen.getByTestId("job-cancel-job-no-start")).toBeInTheDocument();
      expect(screen.getByTestId("job-cancel-job-run")).toBeInTheDocument();
      expect(screen.getByTestId("job-confirm-handoff-job-handoff")).toBeInTheDocument();
      expect(screen.getByTestId("job-cancel-job-handoff")).toBeInTheDocument();
      expect(screen.getByTestId("job-approve-job-wait")).toBeInTheDocument();
      expect(screen.getByTestId("job-reject-job-wait")).toBeInTheDocument();
      expect(screen.getByTestId("job-confirm-handoff-job-review")).toBeInTheDocument();

      // 経過時間：started_at が null のジョブには経過欄を出さない
      expect(screen.queryByTestId("job-elapsed-job-no-start")).not.toBeInTheDocument();
      // handoff 確定実績は固定値表示（1分5秒）
      expect(screen.getByTestId("job-status-item-job-handoff")).toHaveTextContent("実績 1分5秒");
      // running は 30 秒 → 5 秒経過で 35 秒へ進む
      expect(screen.getByTestId("job-elapsed-job-run")).toHaveTextContent("30秒");
      act(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(screen.getByTestId("job-elapsed-job-run")).toHaveTextContent("35秒");

      // 更新失敗で保持表示中（hasSyncError=true, frozenNowMs）→ 時計停止
      const frozenAt = Date.parse("2026-12-15T01:02:35.000Z");
      rerender(
        <OutboxProvider engine={engine}>
          <UnsavedChangesProvider>
            <WindowsProvider>
              <JobStatusBar
                originMessage={origin}
                jobs={jobs}
                confirmedRows={[]}
                membersById={membersMap}
                projects={PROJECTS}
                isMainConversation={true}
                isArchived={false}
                hasZeroEnabledProviders={false}
                hasCaughtUpToBoundary={true}
                hasSyncError={true}
                frozenNowMs={frozenAt}
                onSyncNow={onSyncNow}
              />
            </WindowsProvider>
          </UnsavedChangesProvider>
        </OutboxProvider>,
      );

      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(screen.getByTestId("job-elapsed-job-run")).toHaveTextContent("35秒");

      // 書込対象が存在しないため承認の API は呼ばない。却下で通信喪失を再現。
      expect(screen.getByTestId("job-approve-job-wait")).toBeDisabled();
      fireEvent.click(screen.getByTestId("job-approve-job-wait"));
      expect(globalThis.fetch).not.toHaveBeenCalled();
      await act(async () => {
        fireEvent.click(screen.getByTestId("job-reject-job-wait"));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByTestId("job-status-item-job-wait")).toHaveTextContent(
        "操作後の状態は結果不明です。再同期して確認してください",
      );
      expect(onSyncNow).toHaveBeenCalled();
      expect(screen.getByTestId("job-reject-job-wait")).toBeDisabled();
      expect(screen.getByTestId("job-approve-job-wait")).toBeDisabled();
      expect(screen.getByTestId("job-cancel-job-run")).toBeEnabled();
      fireEvent.click(screen.getByText("操作結果を再照会"));
      expect(onSyncNow).toHaveBeenCalledTimes(2);

      await act(async () => {
        fireEvent.click(screen.getByTestId("job-cancel-job-no-start"));
      });
      const stopped = screen.getByTestId("job-status-item-job-no-start");
      expect(stopped).toHaveTextContent("停止要求済み（待機中）");
      expect(stopped).toHaveTextContent("操作は受理されました");
      expect(within(stopped).queryByRole("button", { name: "停止" })).not.toBeInTheDocument();
      expect(within(stopped).getByRole("button", { name: "操作結果を再照会" })).toBeEnabled();
    });

    it("wraps a long unbroken reason and keeps the message list from scrolling sideways", async () => {
      const engine = createTestEngine("hscroll-guard");
      enginesToStop.push(engine);
      // 本番の error_message は JSON 形状の診断文で、空白も改行もない長い連続トークンを含む。
      const longToken = `upstream_response_invalid_${"x".repeat(150)}`;
      const errorMessage = JSON.stringify({
        error_code: "CLI_RESPONSE_INVALID",
        detail: longToken,
      });
      const origin = makeMessage({ id: "msg-origin", conversation_id: "conv-main" });
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/members")) return jsonResponse({ members: MEMBERS });
        if (url.includes("/api/v1/conversations/conv-main/sync")) {
          return jsonResponse(
            makeSyncResponse({
              conversation_id: "conv-main",
              boundary_seq: 1,
              applied_last_seq: 1,
              messages: [origin],
              job_snapshot: [
                makeJob({
                  job_id: "job-failed",
                  message_id: "msg-origin",
                  status: "failed",
                  error_code: "CLI_RESPONSE_INVALID",
                  error_message: errorMessage,
                  ended_at: "2026-12-15T01:02:05.000Z",
                }),
              ],
            }),
          );
        }
        return jsonResponse({}, 404);
      });

      renderInProviders(
        <ConversationView
          conversationId="conv-main"
          displayTitle="メイン会話"
          isMainConversation
          projectId={null}
          isArchived={false}
          isInWindow
        />,
        engine,
      );

      // 理由は切り詰めずに全文を出す（表示文言は変えない）まま、折り返し制御だけを持たせる。
      const reasonParagraph = await screen.findByText(/^理由：/, { selector: "p" });
      expect(reasonParagraph).toHaveTextContent(longToken);
      expect(reasonParagraph.className).toContain("[overflow-wrap:anywhere]");

      // メッセージ列は横スクロールの箱にならない（縦スクロールと既存指定は保つ）。
      const list = screen.getByTestId("message-list-conv-main");
      expect(list.className).toContain("[overflow-x:clip]");
      expect(list.className).toContain("overflow-y-auto");
      expect(list.className).toContain("[overflow-anchor:none]");
    });
  });

  it.each(["lost", "failed-sync", "refused"] as const)(
    "keeps the target locked and only reads to resolve %s",
    async (mode) => {
      const engine = createTestEngine(`operation-${mode}`);
      const before = makeJob({ job_id: "target", status: "waiting_approval" });
      const other = makeJob({ job_id: "other", status: "waiting_approval" });
      let phase: "before" | "broken" | "same" | "after" = "before";
      const operationIds: string[] = [];
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith("/jobs/target/reject")) {
          const parsed = JSON.parse(String(init?.body));
          operationIds.push(parsed.operation_id);
          phase = mode === "failed-sync" ? "broken" : "same";
          if (mode === "lost") throw new TypeError("response lost");
          if (mode === "refused") {
            return jsonResponse(
              { error: "not_permitted", message: "却下は許可されていません" },
              403,
            );
          }
          return jsonResponse({});
        }
        if (url.includes("/sync")) {
          if (phase === "broken") return jsonResponse({ error: "unavailable" }, 503);
          return jsonResponse(
            makeSyncResponse({
              job_snapshot: [
                phase === "after" ? { ...before, status: "cancelled" } : before,
                other,
              ],
            }),
          );
        }
        throw new Error(`unexpected fetch: ${url}`);
      });
      const origin = makeMessage({
        structured_actions_json: JSON.stringify({ cross_reference_project_id: "proj-alpha" }),
      });
      // biome-ignore lint/correctness/noComponentHookFactories: テスト固有の状態（origin・モック）を閉じ込めるため、ハーネスをテスト内に意図的に定義する
      function ActionHarness() {
        const state = useConversationSyncSession(origin.conversation_id);
        return (
          <JobStatusBar
            originMessage={origin}
            jobs={state.jobSnapshots}
            confirmedRows={[]}
            membersById={new Map()}
            projects={PROJECTS}
            isMainConversation
            isArchived={false}
            hasZeroEnabledProviders={false}
            hasCaughtUpToBoundary={state.hasCaughtUpToBoundary}
            hasSyncError={state.syncError !== null}
            frozenNowMs={state.lastFetchedAtMs}
            onSyncNow={state.syncNow}
          />
        );
      }
      renderInProviders(<ActionHarness />, engine);
      const target = await screen.findByTestId("job-status-item-target");
      expect(target).toHaveTextContent("ジョブ：target");
      expect(screen.getByTestId("job-status-item-other")).toHaveTextContent("ジョブ：other");
      fireEvent.click(within(target).getByRole("button", { name: "承認" }));
      expect(fetch.mock.calls.every(([url]) => !String(url).endsWith("/approve"))).toBe(true);
      fireEvent.click(within(target).getByRole("button", { name: "却下" }));

      if (mode === "refused") {
        await waitFor(() => {
          expect(target).toHaveTextContent("操作は拒否されました");
          expect(within(target).getByRole("button", { name: "却下" })).toBeEnabled();
          expect(target).not.toHaveTextContent("再同期して確認");
        });
      } else {
        await waitFor(() => expect(target).toHaveTextContent("結果不明です"));
        if (mode === "failed-sync") {
          await waitFor(() => expect(target).toHaveTextContent("同期に失敗しました"));
          expect(target).toHaveTextContent("操作は受理されました");
        }
        const reject = within(target).getByRole("button", { name: "却下" });
        expect(reject).toBeDisabled();
        expect(screen.getByTestId("job-reject-other")).toBeEnabled();
        fireEvent.click(reject);
        phase = "same";
        await act(async () => {
          fireEvent.click(within(target).getByRole("button", { name: "操作結果を再照会" }));
        });
        expect(reject).toBeDisabled();
        expect(target).toHaveTextContent("結果不明です");
        phase = "after";
        fireEvent.click(within(target).getByRole("button", { name: "操作結果を再照会" }));
        await waitFor(() => expect(target).not.toHaveTextContent("再同期して確認"));
        expect(within(target).queryByRole("button", { name: "却下" })).not.toBeInTheDocument();
      }
      expect(operationIds).toHaveLength(1);
      expect(operationIds[0]).toMatch(/^[0-9a-f-]{36}$/i);
    },
  );

  it("R3 B: both parent links and child notices require the same inner and outer intersection", async () => {
    const { getByTestId } = render(
      <div data-testid="outer" data-sync-viewport="">
        <div data-testid="inner" data-sync-viewport="">
          <div data-row-kind="confirmed" data-message-id="m" data-conversation="thread">
            <div data-testid="job-status-bar-m">状態</div>
          </div>
        </div>
      </div>,
    );
    const outer = getByTestId("outer");
    const inner = getByTestId("inner");
    const bar = getByTestId("job-status-bar-m");
    const target = { id: "thread", kind: "confirmed" as const, messageId: "m" };
    const signal = new AbortController().signal;
    vi.spyOn(outer, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 100));
    vi.spyOn(inner, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 50, 320, 80));
    const bounds = vi.spyOn(bar, "getBoundingClientRect");
    for (const list of [outer, inner]) {
      bounds.mockReturnValue(new DOMRect(0, 10, 320, 10));
      expect(await reach(list, target, signal)).toBe(false);
      bounds.mockReturnValue(new DOMRect(0, 110, 320, 10));
      expect(await reach(list, target, signal)).toBe(false);
      bounds.mockReturnValue(new DOMRect(0, 65, 320, 10));
      expect(await reach(list, target, signal)).toBe(true);
      expect(bar).toHaveFocus();
    }
  });

  it("keeps both local rows visible on a failed first sync", async () => {
    const engine = createTestEngine("first-error-with-local-rows");
    vi.spyOn(engine, "getConversationDisplay").mockImplementation((id) => ({
      conversation_id: id,
      cursor_seq: 0,
      last_sync_error: null,
      rows: [
        {
          kind: "local",
          message_id: `pending-${id}`,
          enqueue_seq: 1,
          entry: makeLocalEntry({ conversation_id: id, message_id: `pending-${id}` }),
          is_conflict_separate: false,
          syncing_after_remote_delete: false,
        },
      ],
    }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/sync")) return jsonResponse({ error: "fetch_failed" }, 503);
      if (url.includes("/members")) return jsonResponse({ members: MEMBERS });
      if (url.endsWith("/thread-1"))
        return jsonResponse(
          makeConversationDetail({
            id: "thread-1",
            scope_type: "thread",
            parent_conversation_id: "conv-main",
            root_message_id: "msg-1",
          }),
        );
      return jsonResponse({}, 404);
    });
    renderInProviders(
      <>
        <ConversationView
          conversationId="conv-main"
          displayTitle="M"
          isMainConversation
          projectId={null}
          isArchived={false}
          isInWindow
        />
        <InlineThread
          threadConversationId="thread-1"
          title="T"
          threadIsArchived={false}
          parentIsArchived={false}
          isMainConversation
          viewProjectId={null}
          rootMessage={makeMessage()}
          membersById={new Map()}
          candidateMembers={MEMBERS}
          projects={[]}
          hasZeroEnabledProviders={false}
          verifiedParent
          onClose={() => {}}
        />
      </>,
      engine,
    );
    const parent = screen.getByTestId("message-list-conv-main");
    const child = screen.getByTestId("thread-message-list-thread-1");
    await waitFor(() => {
      expect(parent).toHaveTextContent("fetch_failed");
      expect(child).toHaveTextContent("fetch_failed");
    });
    expect(within(parent).getByTestId("message-row-local-pending-conv-main")).toBeVisible();
    expect(within(child).getByTestId("message-row-local-pending-thread-1")).toBeVisible();
  });

  describe("ConversationView integration (末尾追従／新着・スレッド展開・着地・小窓・未所属ノート)", () => {
    it("supports tail follow / past scroll + jump-to-latest, inline thread expansion, reply_count sync, mini-window deduplication, and unaffiliated notes link", async () => {
      const engine = createTestEngine("conv-view-full");
      enginesToStop.push(engine);

      const mainMessages: ConfirmedMessage[] = [
        makeMessage({ id: "msg-1", server_seq: 1, turn_seq: 1, content_md: "最初の投稿" }),
        makeMessage({
          id: "msg-2",
          server_seq: 2,
          turn_seq: 1,
          sender_type: "ai_member",
          sender_member_id: "mem-ai-2",
          content_md: "最初の AI 返答 **強調**",
          delivery_status: "completed",
        }),
      ];
      let replyCounts = [{ conversation_id: "thread-1", root_message_id: "msg-2", reply_count: 1 }];
      const threadMessages: ConfirmedMessage[] = [
        makeMessage({
          id: "th-msg-1",
          conversation_id: "thread-1",
          server_seq: 1,
          turn_seq: 1,
          content_md: "スレッド内の返信",
        }),
      ];

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/runner/status")) {
          return jsonResponse({
            judged_at: new Date().toISOString(),
            online_window_sec: 150,
            runners: [],
          });
        }
        if (url.includes("/api/v1/providers")) {
          return jsonResponse({ providers: [{ id: "p1", name: "Claude", is_enabled: 1 }] });
        }
        if (url.includes("/api/v1/projects/proj-alpha/members")) {
          return jsonResponse({
            assignments: [
              {
                id: "a1",
                project_id: "proj-alpha",
                member_id: "mem-ai-2",
                is_active: true,
                member: MEMBERS[1],
              },
            ],
          });
        }
        if (url.includes("/api/v1/projects")) {
          return jsonResponse({ projects: PROJECTS });
        }
        if (url.includes("/api/v1/members")) {
          return jsonResponse({ members: MEMBERS });
        }
        if (url.includes("/api/v1/conversations/main")) {
          return jsonResponse(makeConversationDetail());
        }
        if (url.includes("/api/v1/conversations?project_id=proj-alpha")) {
          return jsonResponse({
            conversations: [
              makeConversationDetail({
                id: "conv-proj-alpha",
                scope_type: "project_stream",
                project_id: "proj-alpha",
                title: "Alpha プロジェクト",
              }),
            ],
          });
        }
        if (url.includes("/api/v1/conversations/conv-main/sync")) {
          return jsonResponse(
            makeSyncResponse({
              conversation_id: "conv-main",
              boundary_seq: mainMessages.length,
              applied_last_seq: mainMessages.length,
              messages: mainMessages,
              thread_reply_counts: replyCounts,
            }),
          );
        }
        if (url.endsWith("/api/v1/conversations/thread-1")) {
          return jsonResponse(
            makeConversationDetail({
              id: "thread-1",
              scope_type: "thread",
              parent_conversation_id: "conv-main",
              root_message_id: "msg-2",
              title: "展開したスレッド",
            }),
          );
        }
        if (url.includes("/api/v1/conversations/thread-1/sync")) {
          return jsonResponse(
            makeSyncResponse({
              conversation_id: "thread-1",
              boundary_seq: threadMessages.length,
              applied_last_seq: threadMessages.length,
              messages: threadMessages,
            }),
          );
        }
        if (url.includes("/api/v1/conversations/conv-proj-alpha/sync")) {
          return jsonResponse(makeSyncResponse({ conversation_id: "conv-proj-alpha" }));
        }
        return jsonResponse({}, 404);
      });

      const { router } = renderWithRouter("/", engine);
      await waitFor(() => {
        expect(screen.getByTestId("message-row-msg-2")).toBeInTheDocument();
      });

      // 過去ログ位置へスクロール → followTail=false → 新着到着で「新着へ移動」表示
      const listEl = screen.getByTestId("message-list-conv-main");
      Object.defineProperty(listEl, "scrollHeight", { configurable: true, value: 1000 });
      Object.defineProperty(listEl, "clientHeight", { configurable: true, value: 400 });
      Object.defineProperty(listEl, "scrollTop", {
        configurable: true,
        writable: true,
        value: 100,
      });
      fireEvent.scroll(listEl);
      expect(conversationSessionStore.getViewState("conv-main").followTail).toBe(false);

      act(() => {
        const incoming = makeMessage({
          id: "msg-3",
          server_seq: 3,
          turn_seq: 2,
          content_md: "新着メッセージ",
        });
        mainMessages.push(incoming);
        engine.applyConfirmedMessages("conv-main", [incoming], 3);
      });

      const jumpBtn = await screen.findByTestId("jump-to-latest-conv-main");
      expect(jumpBtn).toHaveTextContent("新着へ移動");
      fireEvent.click(jumpBtn);
      expect(screen.queryByTestId("jump-to-latest-conv-main")).not.toBeInTheDocument();
      expect(conversationSessionStore.getViewState("conv-main").followTail).toBe(true);

      // スレッド展開：reply_count 表示 → クリックで分岐元出典＋独立コンポーザ＋返信を表示、小窓導線なし
      const threadToggle = screen.getByTestId("thread-toggle-msg-2");
      expect(threadToggle).toHaveTextContent("返信 1件");
      replyCounts = [{ conversation_id: "thread-1", root_message_id: "msg-2", reply_count: 2 }];
      fireEvent.click(threadToggle);

      const inlineThread = await screen.findByTestId("inline-thread-thread-1");
      expect(within(inlineThread).getByTestId("thread-origin-msg-2")).toHaveTextContent("分岐元：");
      expect(
        within(inlineThread).getByTestId("thread-origin-msg-2").querySelector("strong"),
      ).toHaveTextContent("強調");
      expect(
        await within(inlineThread).findByTestId("conversation-composer-thread-1"),
      ).toBeInTheDocument();
      await waitFor(() => {
        expect(within(inlineThread).getByTestId("message-row-th-msg-1")).toBeInTheDocument();
      });
      // スレッドは小窓化対象外
      expect(within(inlineThread).queryByText("別の会話を小窓で開く")).not.toBeInTheDocument();
      // 親会話の reply_count が再同期で更新される
      await waitFor(() => {
        expect(screen.getByTestId("thread-toggle-msg-2")).toHaveTextContent("返信 2件（閉じる）");
      });

      // 小窓：自会話（メイン会話）は候補に出ず、他プロジェクトを開くと同一対象 1 ウィンドウ
      fireEvent.click(screen.getByTestId("open-mini-window-menu-conv-main"));
      const menu = screen.getByTestId("mini-window-menu");
      expect(within(menu).queryByRole("menuitem", { name: "メイン会話" })).not.toBeInTheDocument();
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Alpha プロジェクト" }));

      await waitFor(() => {
        expect(screen.getByTestId("window-panel-conversation:conv-proj-alpha")).toBeInTheDocument();
      });

      // 同じ対象をもう一度開いても複製されない（1 ウィンドウのみ）
      fireEvent.click(screen.getByTestId("open-mini-window-menu-conv-main"));
      fireEvent.click(
        within(screen.getByTestId("mini-window-menu")).getByRole("menuitem", {
          name: "Alpha プロジェクト",
        }),
      );
      await waitFor(() => {
        expect(screen.getAllByTestId("window-panel-conversation:conv-proj-alpha")).toHaveLength(1);
      });

      // 常設の未所属ノート一覧へ遷移
      fireEvent.click(screen.getByTestId("s8-unaffiliated-notes-link"));
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/documents/unaffiliated");
        expect(screen.getByRole("heading", { name: "未所属ノート" })).toBeInTheDocument();
      });
    });

    it("ボードから本文取得済みの完了ジョブに移動すると、状態欄のない起点行に着地する", async () => {
      vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({
        length: 1,
      } as DOMRectList);
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, 0, 320, 80),
      );
      const engine = createTestEngine("board-completed-origin");
      enginesToStop.push(engine);
      const answer = makeMessage({
        id: "answer",
        server_seq: 2,
        sender_type: "ai_member",
        sender_member_id: "mem-ai-1",
        delivery_status: "completed",
        job_id: "job-1",
        content_md: "返答",
      });
      const job = makeJob({ status: "completed", result_message_id: answer.id });
      let initial = true;
      installMainRead(() => {
        const messages = initial ? [makeMessage(), answer] : [];
        initial = false;
        return jsonResponse(
          makeSyncResponse({ boundary_seq: 2, applied_last_seq: 2, messages, job_snapshot: [job] }),
        );
      });
      const { router } = renderWithRouter("/", engine);
      const origin = await screen.findByTestId("message-row-msg-1");
      const pane = screen.getByTestId("screen-s8-main-conversation");
      expect(origin.querySelector("[data-board-job]")).toBeNull();
      const go = navigationTo(router.navigate, undefined, () => router.history.location.href);
      await act(async () => {
        go({
          projectId: null,
          conversationId: "conv-main",
          messageId: job.message_id,
          jobId: job.job_id,
        });
      });
      await waitFor(() => expect(pane.dataset.landingPhase).toBe("settled"));
      expect(origin).toHaveFocus();
      expect(screen.queryByText("会話の該当箇所を取得できませんでした")).toBeNull();
    });

    it("lands on message parameter directly (focusing job status bar when origin) and expands thread when target is inside a thread", async () => {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, 0, 320, 80),
      );
      const engine = createTestEngine("landing");
      enginesToStop.push(engine);

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/runner/status")) {
          return jsonResponse({
            judged_at: new Date().toISOString(),
            online_window_sec: 150,
            runners: [],
          });
        }
        if (url.includes("/api/v1/providers")) {
          return jsonResponse({ providers: [{ id: "p1", name: "Claude", is_enabled: 1 }] });
        }
        if (url.includes("/api/v1/projects")) {
          return jsonResponse({ projects: PROJECTS });
        }
        if (url.includes("/api/v1/members")) {
          return jsonResponse({ members: MEMBERS });
        }
        if (url.includes("/api/v1/conversations/main")) {
          return jsonResponse(makeConversationDetail());
        }
        if (url.includes("/api/v1/conversations?parent_conversation_id=conv-main")) {
          return jsonResponse({
            conversations: [
              makeConversationDetail({
                id: "thread-99",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-root",
                title: "着地先スレッド",
              }),
            ],
          });
        }
        if (url.includes("/api/v1/conversations/conv-main/sync")) {
          return jsonResponse(
            makeSyncResponse({
              conversation_id: "conv-main",
              boundary_seq: 1,
              applied_last_seq: 1,
              messages: [
                makeMessage({
                  id: "msg-root",
                  server_seq: 1,
                  turn_seq: 1,
                  content_md: "ルート投稿",
                }),
              ],
              job_snapshot: [
                makeJob({ job_id: "job-root", message_id: "msg-root", status: "completed" }),
              ],
            }),
          );
        }
        if (url.includes("/api/v1/conversations/thread-99/sync")) {
          return jsonResponse(
            makeSyncResponse({
              conversation_id: "thread-99",
              boundary_seq: 1,
              applied_last_seq: 1,
              messages: [
                makeMessage({
                  id: "msg-in-thread",
                  conversation_id: "thread-99",
                  server_seq: 1,
                  turn_seq: 1,
                  content_md: "スレッド内の着地対象",
                }),
              ],
            }),
          );
        }
        return jsonResponse({}, 404);
      });

      // 1) スレッド内のメッセージ ID を ?message= で指定 → スレッドを自動展開して対象行を強調
      renderWithRouter("/?message=msg-in-thread", engine);
      const threadSection = await screen.findByTestId("inline-thread-thread-99");
      await waitFor(() => {
        const targetRow = within(threadSection).getByTestId("message-row-msg-in-thread");
        expect(targetRow.className).toContain("ring-2");
      });

      // 2) ジョブ起点行を直接 ?message= で指定 → 状態欄にフォーカス用 tabIndex=-1 が付く
      cleanup();
      conversationSessionStore.resetForTest();
      const engine2 = createTestEngine("landing-job-origin");
      enginesToStop.push(engine2);
      conversationSessionStore.updateViewState("conv-main", (view) => ({
        ...view,
        followTail: false,
        anchorMessageId: "msg-root",
        anchorOffsetPx: -900,
      }));
      renderWithRouter("/?message=msg-root", engine2);
      await waitFor(() => {
        expect(screen.getByTestId("job-status-bar-msg-root")).toHaveAttribute("tabindex", "-1");
        expect(screen.getByTestId("job-status-bar-msg-root")).toHaveFocus();
      });
    });
  });

  describe("A1 ProjectWorkspaceScreen (929px 境界・手動切替・退避＆復帰・ペイン境界・状態保持)", () => {
    it("switches layout at 929px boundary, evacuates/restores manual panes mode, clamps divider drag, resets on double-click, and preserves conversation state across tabs", async () => {
      globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
      const engine = createTestEngine("a1-workspace");
      enginesToStop.push(engine);

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/runner/status")) {
          return jsonResponse({
            judged_at: new Date().toISOString(),
            online_window_sec: 150,
            runners: [],
          });
        }
        if (url.includes("/api/v1/providers")) {
          return jsonResponse({ providers: [{ id: "p1", name: "Claude", is_enabled: 1 }] });
        }
        if (url.includes("/api/v1/projects/proj-alpha/members")) {
          return jsonResponse({
            assignments: [
              {
                id: "a1",
                project_id: "proj-alpha",
                member_id: "mem-ai-2",
                is_active: true,
                member: MEMBERS[1],
              },
            ],
          });
        }
        if (url.includes("/api/v1/projects")) {
          return jsonResponse({ projects: PROJECTS });
        }
        if (url.includes("/api/v1/members")) {
          return jsonResponse({ members: MEMBERS });
        }
        if (url.includes("/api/v1/conversations?project_id=proj-alpha")) {
          return jsonResponse({
            conversations: [
              makeConversationDetail({
                id: "conv-proj-alpha",
                scope_type: "project_stream",
                project_id: "proj-alpha",
                title: "Alpha プロジェクト",
              }),
            ],
          });
        }
        if (url.includes("/api/v1/conversations/conv-proj-alpha/sync")) {
          return jsonResponse(makeSyncResponse({ conversation_id: "conv-proj-alpha" }));
        }
        return jsonResponse({}, 404);
      });

      renderWithRouter("/projects/proj-alpha", engine);
      await waitFor(() => {
        expect(screen.getByTestId("conversation-view-conv-proj-alpha")).toBeInTheDocument();
      });

      const workspaceEl = screen.getByTestId("a1-pane-area");
      vi.spyOn(screen.getByTestId("s9-conversation-pane"), "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, 0, 500, 700),
      );
      vi.spyOn(workspaceEl, "getBoundingClientRect").mockReturnValue({
        left: 0,
        top: 0,
        width: 1100,
        height: 700,
        right: 1100,
        bottom: 700,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      // 929px 以上 → 自動モードで左右ペイン表示
      const observer = MockResizeObserver.instances[0];
      expect(observer).toBeDefined();
      act(() => {
        observer?.triggerWidth(1100);
      });
      expect(screen.getByTestId("a1-pane-divider")).toBeInTheDocument();
      expect(screen.getByTestId("s9-board-pane")).toBeInTheDocument();

      // 手動「左右ペイン」を選択し、ペイン境界ドラッグの下限・上限・ダブルクリック復帰を検証
      fireEvent.click(screen.getByTestId("layout-mode-panes"));
      const divider = screen.getByTestId("a1-pane-divider");
      fireEvent.pointerDown(divider, { clientX: 500, button: 0 });
      // 下限未満（200px）へドラッグ → 会話下限 340px でクランプ
      fireEvent(window, new PointerEvent("pointermove", { clientX: 200 }));
      expect(conversationSessionStore.getWorkspaceState("proj-alpha").conversationPaneWidthPx).toBe(
        340,
      );
      // ボード下限 588px + 1px を圧迫する値（800px）→ 1100 - 588 - 1 = 511px でクランプ
      fireEvent(window, new PointerEvent("pointermove", { clientX: 800 }));
      expect(conversationSessionStore.getWorkspaceState("proj-alpha").conversationPaneWidthPx).toBe(
        511,
      );
      fireEvent(window, new PointerEvent("pointerup"));

      // ダブルクリックで既定配分（null）へ復帰
      fireEvent.doubleClick(divider);
      expect(
        conversationSessionStore.getWorkspaceState("proj-alpha").conversationPaneWidthPx,
      ).toBeNull();

      // 手動「ビュー切替」で単独表示に切替、コンポーザに入力して別タブ移動→復帰で状態保持を確認
      fireEvent.click(screen.getByTestId("layout-mode-tabs"));
      expect(screen.queryByTestId("a1-pane-divider")).not.toBeInTheDocument();

      const composerInput = screen.getByTestId(
        "composer-input-conv-proj-alpha",
      ) as HTMLTextAreaElement;
      fireEvent.change(composerInput, { target: { value: "タブ切替で消えない下書き" } });

      fireEvent.click(screen.getByTestId("project-tab-board"));
      expect(screen.getByTestId("s14-board")).toBeInTheDocument();
      // 会話ペインは hidden だがアンマウントされない
      expect(screen.getByTestId("s9-conversation-pane").className).toContain("hidden");

      fireEvent.click(screen.getByTestId("project-tab-conversation"));
      expect(
        (screen.getByTestId("composer-input-conv-proj-alpha") as HTMLTextAreaElement).value,
      ).toBe("タブ切替で消えない下書き");

      // 手動「左右ペイン」にして、幅を 928px へ縮小 → ビュー切替へ退避（左右ペインボタン無効化）
      fireEvent.click(screen.getByTestId("layout-mode-panes"));
      expect(screen.getByTestId("a1-pane-divider")).toBeInTheDocument();

      act(() => {
        observer?.triggerWidth(928);
      });
      expect(screen.queryByTestId("a1-pane-divider")).not.toBeInTheDocument();
      expect(screen.getByTestId("layout-mode-panes")).toBeDisabled();

      // タブ選択ではなく、その後のペイン操作が退避先を決める。
      act(() => observer?.triggerWidth(1100));
      fireEvent.click(screen.getByTestId("project-tab-conversation"));
      fireEvent.pointerDown(screen.getByTestId("s9-board-pane"));
      act(() => observer?.triggerWidth(928));
      expect(screen.getByTestId("s9-conversation-pane")).toHaveClass("hidden");
      expect(screen.getByTestId("s9-board-pane")).toBeVisible();

      // 幅が 929px 以上に戻ると左右ペインへ自動復帰
      act(() => {
        observer?.triggerWidth(929);
      });
      expect(screen.getByTestId("layout-mode-panes")).not.toBeDisabled();
      expect(screen.getByTestId("a1-pane-divider")).toBeInTheDocument();
    });
  });

  describe("S11 ThreadRepliesView (表示項目・最新を取得競合破棄・次ページ失敗保持・スレッドを開く失敗保持)", () => {
    it("renders row fields (plain-text excerpt, archived badge, partial badge, known job state) and discards stale load-more after refresh", async () => {
      let resolveDelayedLoadMore!: (res: Response) => void;
      let initialFetchCount = 0;

      const page1Initial: ThreadRepliesPageResponse = {
        project_id: "proj-alpha",
        boundary_token: "b-1",
        next_cursor: "c-1",
        has_more: true,
        items: [
          makeThreadReplyItem({
            id: "r-old-1",
            thread_title: "アーカイブ議論",
            thread_is_archived: 1,
            delivery_status: "cancelled",
            content_md: "# Markdown見出し\n**太字** テキスト",
            job_id: "job-r1",
          }),
        ],
      };

      const page1Refreshed: ThreadRepliesPageResponse = {
        project_id: "proj-alpha",
        boundary_token: "b-2",
        next_cursor: "c-2",
        has_more: true,
        items: [
          makeThreadReplyItem({
            id: "r-new-1",
            thread_title: "最新スレッド",
            sender_type: "user",
            sender_member_id: null,
            delivery_status: "accepted",
            content_md: "最新の返信内容",
            job_id: null,
          }),
        ],
      };

      vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/members")) {
          return Promise.resolve(jsonResponse({ members: MEMBERS }));
        }
        if (url.includes("/thread-replies/query")) {
          return new Promise<Response>((resolve) => {
            resolveDelayedLoadMore = resolve;
          });
        }
        if (url.includes("/thread-replies?")) {
          initialFetchCount += 1;
          return Promise.resolve(
            jsonResponse(initialFetchCount === 1 ? page1Initial : page1Refreshed),
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      });

      const knownJobs = new Map<string, SyncJobSnapshot>([
        ["job-r1", makeJob({ job_id: "job-r1", status: "cancelled" })],
      ]);

      render(
        <ThreadRepliesView
          projectId="proj-alpha"
          projectName="Alpha プロジェクト"
          knownJobSnapshotsById={knownJobs}
          onOpenThreadReply={async () => true}
        />,
      );

      // 初期表示の行項目検証
      const firstRow = await screen.findByTestId("thread-reply-row-r-old-1");
      expect(firstRow).toHaveTextContent("アーカイブ議論");
      expect(firstRow).toHaveTextContent("アーカイブ済みスレッド");
      expect(firstRow).toHaveTextContent("ボブ");
      expect(firstRow).toHaveTextContent("中断済み（途中まで）");
      // プレーンテキスト抜粋（Markdown 描画されない）
      expect(firstRow).toHaveTextContent("# Markdown見出し **太字** テキスト");
      expect(firstRow.querySelector("strong")).toBeNull();
      expect(firstRow.querySelector("h1")).toBeNull();

      // 「さらに読み込む」を開始し、応答前に「最新を取得」を実行 → 旧境界の遅延応答は破棄される
      fireEvent.click(screen.getByTestId("thread-replies-load-more"));
      fireEvent.click(screen.getByTestId("thread-replies-refresh"));

      await waitFor(() => {
        expect(screen.getByTestId("thread-reply-row-r-new-1")).toBeInTheDocument();
      });

      // 旧境界の遅延応答を返しても一覧に混入しない
      await act(async () => {
        resolveDelayedLoadMore(
          jsonResponse({
            project_id: "proj-alpha",
            boundary_token: "b-1",
            next_cursor: null,
            has_more: false,
            items: [makeThreadReplyItem({ id: "r-stale-page2", content_md: "旧境界の2ページ目" })],
          }),
        );
        await Promise.resolve();
      });

      expect(screen.queryByTestId("thread-reply-row-r-stale-page2")).not.toBeInTheDocument();
      expect(screen.getByTestId("thread-reply-row-r-new-1")).toBeInTheDocument();
    });

    it("re-enables the load-more button when refresh supersedes an in-flight load-more", async () => {
      let resolveDelayedLoadMore!: (res: Response) => void;
      let initialFetchCount = 0;

      const pageInitial: ThreadRepliesPageResponse = {
        project_id: "proj-alpha",
        boundary_token: "b-1",
        next_cursor: "c-1",
        has_more: true,
        items: [makeThreadReplyItem({ id: "r-a-1", content_md: "初回の返信" })],
      };
      const pageRefreshed: ThreadRepliesPageResponse = {
        project_id: "proj-alpha",
        boundary_token: "b-2",
        next_cursor: "c-2",
        has_more: true,
        items: [makeThreadReplyItem({ id: "r-a-2", content_md: "更新後の返信" })],
      };

      vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/members")) {
          return Promise.resolve(jsonResponse({ members: MEMBERS }));
        }
        if (url.includes("/thread-replies/query")) {
          return new Promise<Response>((resolve) => {
            resolveDelayedLoadMore = resolve;
          });
        }
        if (url.includes("/thread-replies?")) {
          initialFetchCount += 1;
          return Promise.resolve(
            jsonResponse(initialFetchCount === 1 ? pageInitial : pageRefreshed),
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      });

      render(
        <ThreadRepliesView
          projectId="proj-alpha"
          projectName="Alpha プロジェクト"
          onOpenThreadReply={async () => true}
        />,
      );

      await screen.findByTestId("thread-reply-row-r-a-1");

      // 「さらに読み込む」開始 → ボタンは「読み込み中…」で無効化される
      fireEvent.click(screen.getByTestId("thread-replies-load-more"));
      const loadingButton = screen.getByTestId("thread-replies-load-more");
      expect(loadingButton).toBeDisabled();
      expect(loadingButton).toHaveTextContent("読み込み中…");

      // 応答前に「最新を取得」を実行 → 世代が進み、旧 load-more は破棄される
      fireEvent.click(screen.getByTestId("thread-replies-refresh"));
      await screen.findByTestId("thread-reply-row-r-a-2");

      // 回帰確認：ボタンが有効に戻り、通常ラベルになること（残留すると永久に無効のまま）
      await waitFor(() => {
        const button = screen.getByTestId("thread-replies-load-more");
        expect(button).not.toBeDisabled();
        expect(button).toHaveTextContent("さらに読み込む");
      });

      // 遅延した旧境界の応答を解決しても一覧に混入せず、ボタン状態も維持される
      await act(async () => {
        resolveDelayedLoadMore(
          jsonResponse({
            project_id: "proj-alpha",
            boundary_token: "b-1",
            next_cursor: null,
            has_more: false,
            items: [makeThreadReplyItem({ id: "r-a-stale", content_md: "旧境界の返信" })],
          }),
        );
        await Promise.resolve();
      });
      expect(screen.queryByTestId("thread-reply-row-r-a-stale")).not.toBeInTheDocument();
      expect(screen.getByTestId("thread-replies-load-more")).not.toBeDisabled();
    });

    it("re-enables the load-more button after a project switch during an in-flight load-more", async () => {
      let resolveDelayedLoadMore!: (res: Response) => void;

      vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/members")) {
          return Promise.resolve(jsonResponse({ members: MEMBERS }));
        }
        if (url.includes("/thread-replies/query")) {
          return new Promise<Response>((resolve) => {
            resolveDelayedLoadMore = resolve;
          });
        }
        if (url.includes("/projects/proj-alpha/thread-replies?")) {
          return Promise.resolve(
            jsonResponse({
              project_id: "proj-alpha",
              boundary_token: "b-a",
              next_cursor: "c-a",
              has_more: true,
              items: [makeThreadReplyItem({ id: "r-alpha-1", content_md: "Alpha の返信" })],
            } satisfies ThreadRepliesPageResponse),
          );
        }
        if (url.includes("/projects/proj-beta/thread-replies?")) {
          return Promise.resolve(
            jsonResponse({
              project_id: "proj-beta",
              boundary_token: "b-b",
              next_cursor: "c-b",
              has_more: true,
              items: [makeThreadReplyItem({ id: "r-beta-1", content_md: "Beta の返信" })],
            } satisfies ThreadRepliesPageResponse),
          );
        }
        return Promise.resolve(jsonResponse({}, 404));
      });

      const { rerender } = render(
        <ThreadRepliesView
          projectId="proj-alpha"
          projectName="Alpha プロジェクト"
          onOpenThreadReply={async () => true}
        />,
      );

      await screen.findByTestId("thread-reply-row-r-alpha-1");

      // 「さらに読み込む」開始（応答は保留したまま）
      fireEvent.click(screen.getByTestId("thread-replies-load-more"));
      expect(screen.getByTestId("thread-replies-load-more")).toBeDisabled();

      // 応答前にプロジェクトを切り替える
      rerender(
        <ThreadRepliesView
          projectId="proj-beta"
          projectName="Beta プロジェクト"
          onOpenThreadReply={async () => true}
        />,
      );
      await screen.findByTestId("thread-reply-row-r-beta-1");

      // 回帰確認：切替先でもボタンが有効に戻り、通常ラベルになること
      await waitFor(() => {
        const button = screen.getByTestId("thread-replies-load-more");
        expect(button).not.toBeDisabled();
        expect(button).toHaveTextContent("さらに読み込む");
      });

      // 旧プロジェクトの遅延応答を解決しても影響しない
      await act(async () => {
        resolveDelayedLoadMore(
          jsonResponse({
            project_id: "proj-alpha",
            boundary_token: "b-a",
            next_cursor: null,
            has_more: false,
            items: [],
          }),
        );
        await Promise.resolve();
      });
      expect(screen.getByTestId("thread-reply-row-r-beta-1")).toBeInTheDocument();
      expect(screen.getByTestId("thread-replies-load-more")).not.toBeDisabled();
    });

    it("preserves existing list on next-page failure and on open-thread-reply failure", async () => {
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/v1/members")) {
          return jsonResponse({ members: MEMBERS });
        }
        if (url.includes("/thread-replies/query")) {
          return jsonResponse({ error: "db_error" }, 500);
        }
        if (url.includes("/thread-replies?")) {
          return jsonResponse({
            project_id: "proj-alpha",
            boundary_token: "b-1",
            next_cursor: "c-1",
            has_more: true,
            items: [
              makeThreadReplyItem({
                id: "r-keep-1",
                thread_title: "保持対象スレッド",
                sender_type: "user",
                sender_member_id: null,
                delivery_status: "accepted",
                content_md: "保持される返信内容",
                job_id: null,
              }),
            ],
          } satisfies ThreadRepliesPageResponse);
        }
        return jsonResponse({}, 404);
      });

      const onOpenThreadReply = vi.fn(async () => false);
      render(
        <ThreadRepliesView
          projectId="proj-alpha"
          projectName="Alpha プロジェクト"
          onOpenThreadReply={onOpenThreadReply}
        />,
      );

      await screen.findByTestId("thread-reply-row-r-keep-1");

      // 次ページ失敗：既存一覧（r-keep-1）を保持しエラーと再試行を出す
      fireEvent.click(screen.getByTestId("thread-replies-load-more"));
      await waitFor(() => {
        expect(screen.getByText("続きを読み込めませんでした")).toBeInTheDocument();
      });
      expect(screen.getByTestId("thread-reply-row-r-keep-1")).toBeInTheDocument();

      // 「スレッドを開く」失敗：一覧保持＋「該当するスレッドを取得できませんでした」＋再試行／一覧に戻る
      fireEvent.click(screen.getByTestId("open-thread-reply-r-keep-1"));
      const openErr = await screen.findByTestId("thread-reply-open-error");
      expect(openErr).toHaveTextContent("該当するスレッドを取得できませんでした");
      expect(within(openErr).getByRole("button", { name: "同じ対象で再試行" })).toBeInTheDocument();
      expect(within(openErr).getByRole("button", { name: "一覧に戻る" })).toBeInTheDocument();
      expect(screen.getByTestId("thread-reply-row-r-keep-1")).toBeInTheDocument();
    });
  });

  it.each([true, false])(
    "blocks old next/retry while latest is pending, success=%s",
    async (ok) => {
      let latest = 0;
      let more = 0;
      let release!: (value: Response) => void;
      const page = (boundary: string) =>
        jsonResponse({
          project_id: "proj-alpha",
          boundary_token: boundary,
          next_cursor: boundary,
          has_more: true,
          items: [makeThreadReplyItem({ id: boundary })],
        });
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("/members")) return jsonResponse({ members: MEMBERS });
        if (url.includes("/thread-replies/query")) {
          more++;
          return jsonResponse({}, 503);
        }
        if (++latest === 1) return page("old");
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      });
      render(
        <ThreadRepliesView
          projectId="proj-alpha"
          projectName="Alpha"
          onOpenThreadReply={async () => true}
        />,
      );
      const button = await screen.findByTestId("thread-replies-load-more");
      fireEvent.click(button);
      const retry = await screen.findByRole("button", { name: "再試行" });
      fireEvent.click(screen.getByTestId("thread-replies-refresh"));
      expect(button).toBeDisabled();
      expect(retry).toBeDisabled();
      fireEvent.click(retry);
      fireEvent.click(button);
      expect(more).toBe(1);
      await act(async () => release(ok ? page("new") : jsonResponse({}, 503)));
      expect(
        await screen.findByTestId(ok ? "thread-reply-row-new" : "thread-reply-row-old"),
      ).toBeVisible();
      expect(button).toBeEnabled();
      fireEvent.click(button);
      await waitFor(() => expect(more).toBe(2));
    },
  );

  it("keeps one send lock after closing and reopening a second composer", async () => {
    const engine = createTestEngine("lock");
    enginesToStop.push(engine);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = vi.spyOn(engine, "enqueue").mockImplementation(async () => {
      await gate;
      return { ok: true as const, entry: makeLocalEntry() };
    });
    const composer = (key: string) => (
      <ConversationComposer
        key={key}
        conversationId="conv-main"
        targetLabel="M"
        candidateMembers={MEMBERS}
        isArchived={false}
        hasZeroEnabledProviders={false}
      />
    );
    const view = (open: boolean) => (
      <OutboxProvider engine={engine}>
        {composer("main")}
        {open ? composer("mini") : null}
      </OutboxProvider>
    );
    const { rerender } = render(view(true));
    const [recipient] = screen.getAllByLabelText("指名先メンバー");
    const [text] = screen.getAllByLabelText("Mへのメッセージ");
    const [, second] = screen.getAllByTestId("composer-submit-conv-main");
    if (!recipient || !text || !second) throw new Error("両表示が必要です");
    fireEvent.change(recipient, { target: { value: "mem-ai-2" } });
    fireEvent.change(text, { target: { value: "先頭" } });
    fireEvent.click(second);
    rerender(view(false));
    rerender(view(true));
    fireEvent.change(text, { target: { value: "先頭追記" } });
    for (const form of screen.getAllByTestId("conversation-composer-conv-main"))
      fireEvent.submit(form);
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => release());
    for (const input of screen.getAllByLabelText("Mへのメッセージ"))
      expect(input).toHaveValue("追記");
  });

  it.each(["409", "403", "acked"] as const)(
    "lands from the %s outbox Link on only the requested kind",
    async (purpose) => {
      const engine = createTestEngine("real-link");
      enginesToStop.push(engine);
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, 0, 320, 80),
      );
      let present = false;
      const entry = makeLocalEntry({ message_id: "same", state: "failed_permanent" });
      const read = engine.getConversationDisplay.bind(engine);
      vi.spyOn(engine, "getConversationDisplay").mockImplementation((id) => {
        const state = read(id);
        return {
          ...state,
          rows: [
            {
              kind: "local" as const,
              message_id: "same",
              entry,
              enqueue_seq: 1,
              is_conflict_separate: purpose === "409",
              syncing_after_remote_delete: false,
            },
            ...state.rows.filter((r) => r.kind === "confirmed"),
          ],
        };
      });
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("/members")) return jsonResponse({ members: MEMBERS });
        if (url.includes("/projects")) return jsonResponse({ projects: PROJECTS });
        if (url.endsWith("/conversations/main")) return jsonResponse(makeConversationDetail());
        if (url.includes("/conv-main/sync"))
          return jsonResponse(
            makeSyncResponse({
              boundary_seq: present ? 1 : 0,
              applied_last_seq: present ? 1 : null,
              messages: present ? [makeMessage({ id: "same" })] : [],
            }),
          );
        return jsonResponse({ providers: [] });
      });
      const root = createRootRoute();
      const link = createRoute({
        getParentRoute: () => root,
        path: "/outbox",
        component: () => outboxMessageLink({ to: "/" }, entry, purpose),
      });
      const home = createRoute({
        getParentRoute: () => root,
        path: "/",
        component: MainConversationScreen,
      });
      const history = createMemoryHistory({ initialEntries: ["/outbox"] });
      const router = createRouter({ history, routeTree: root.addChildren([link, home]) });
      renderInProviders(<RouterProvider router={router} />, engine);
      const anchor = await screen.findByRole("link");
      expect(anchor.getAttribute("href")).toContain(`#outbox:${purpose}:conv-main`);
      fireEvent.click(anchor);
      if (purpose !== "403") {
        await screen.findByText("指定されたメッセージを取得できませんでした");
        expect(screen.getByTestId("message-row-local-same")).not.toHaveFocus();
        present = true;
        fireEvent.click(screen.getByRole("button", { name: "再試行" }));
      }
      const target = await screen.findByTestId(
        purpose === "403" ? "message-row-local-same" : "message-row-same",
      );
      await waitFor(() => expect(target).toHaveFocus());
      expect(target).toHaveClass("ring-2");
      if (purpose === "409")
        expect(screen.getByTestId("message-row-local-same")).not.toHaveClass("ring-2");
    },
  );

  it.each([
    null,
    "{",
    "{}",
    '{"recipients":[]}',
    '{"recipients":[{"member_id":"mem-ai-1"},{"member_id":"mem-ai-2"}]}',
    '{"recipients":[{"member_id":"mem-archived"}]}',
    '{"recipients":[{"member_id":9}]}',
  ])("never substitutes the first member for uncertain recipients: %s", async (raw) => {
    const engine = createTestEngine("recipient");
    enginesToStop.push(engine);
    const send = vi.spyOn(engine, "enqueue");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/members")) return jsonResponse({ members: MEMBERS });
      if (url.includes("/projects")) return jsonResponse({ projects: PROJECTS });
      if (url.endsWith("/conversations/main")) return jsonResponse(makeConversationDetail());
      if (url.includes("/conv-main/sync"))
        return jsonResponse(
          makeSyncResponse({
            boundary_seq: 1,
            applied_last_seq: 1,
            messages: [makeMessage({ structured_actions_json: raw })],
            job_snapshot: [makeJob({ status: "unresumable" })],
          }),
        );
      return jsonResponse({ providers: [{ id: "p1", name: "Claude", is_enabled: 1 }] });
    });
    renderWithRouter("/", engine);
    const select = await screen.findByLabelText("絞り込み対象プロジェクト");
    fireEvent.change(select, { target: { value: "proj-alpha" } });
    const rerun = screen.getByRole("button", { name: "対象を絞って再実行" });
    expect(rerun).toBeDisabled();
    fireEvent.click(rerun);
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByText(/元の指名.*できません/)).toBeInTheDocument();
  });

  it("keeps the S11 list through missing target, communication failure, tab departure and retry", async () => {
    const engine = createTestEngine("s11-real");
    enginesToStop.push(engine);
    let mode = "missing";
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      // 親の中(0..80)でも子枠(0..20)から外れる配置。
      if (mode === "clipped") {
        if (this.dataset.testid === "thread-message-list-thread-1")
          return new DOMRect(0, 0, 320, 20);
        if (this.dataset.testid === "job-status-bar-reply-1") return new DOMRect(0, 40, 320, 20);
      }
      return new DOMRect(0, 0, 320, 80);
    });
    let detailCount = 0,
      pageCount = 0;
    let release!: () => void;
    const parent = makeConversationDetail({
      id: "stream",
      scope_type: "project_stream",
      project_id: "proj-alpha",
    });
    const thread = makeConversationDetail({
      id: "thread-1",
      scope_type: "thread",
      project_id: "proj-alpha",
      parent_conversation_id: "stream",
      root_message_id: "msg-root-1",
      title: "正しい題名",
      is_archived: 1,
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/thread-replies?")) {
        pageCount++;
        return jsonResponse({
          project_id: "proj-alpha",
          boundary_token: "one",
          next_cursor: null,
          has_more: false,
          items: [makeThreadReplyItem()],
        });
      }
      if (url.includes("/members")) return jsonResponse({ members: MEMBERS, assignments: [] });
      if (url.includes("/projects")) return jsonResponse({ projects: PROJECTS });
      if (url.includes("conversations?project_id="))
        return jsonResponse({ conversations: [parent] });
      if (url.includes("/stream/sync"))
        return jsonResponse(
          makeSyncResponse({
            conversation_id: "stream",
            boundary_seq: 1,
            applied_last_seq: 1,
            messages: [
              makeMessage({
                id: "msg-root-1",
                conversation_id: "stream",
                project_id: "proj-alpha",
              }),
            ],
          }),
        );
      if (url.endsWith("/conversations/thread-1")) {
        detailCount++;
        if (mode === "delay")
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return jsonResponse(thread);
      }
      if (url.includes("/thread-1/sync")) {
        if (mode === "offline") return jsonResponse({}, 503);
        const ok = mode === "found" || mode === "clipped";
        return jsonResponse(
          makeSyncResponse({
            conversation_id: "thread-1",
            boundary_seq: ok ? 1 : 0,
            applied_last_seq: ok ? 1 : null,
            messages: ok
              ? [
                  makeMessage({
                    id: "reply-1",
                    conversation_id: "thread-1",
                    project_id: "proj-alpha",
                  }),
                ]
              : [],
            job_snapshot: ok ? [makeJob({ message_id: "reply-1", status: "running" })] : [],
          }),
        );
      }
      return jsonResponse({ providers: [] });
    });
    renderWithRouter("/projects/proj-alpha", engine);
    await screen.findByTestId("message-row-msg-root-1");
    fireEvent.click(screen.getByTestId("project-tab-replies"));
    const open = await screen.findByTestId("open-thread-reply-reply-1");
    const pane = screen.getByTestId("thread-replies-view-proj-alpha").parentElement;
    if (!pane) throw new Error("一覧が必要です");
    pane.scrollTop = 125;
    fireEvent.click(open);
    await screen.findByTestId("thread-reply-open-error");
    expect(pane.scrollTop).toBe(125);
    mode = "offline";
    fireEvent.click(screen.getByRole("button", { name: "同じ対象で再試行" }));
    await waitFor(() => expect(detailCount).toBe(2));
    await screen.findByTestId("thread-reply-open-error");
    fireEvent.click(screen.getByRole("button", { name: "一覧に戻る" }));
    mode = "delay";
    fireEvent.click(open);
    await waitFor(() => expect(detailCount).toBe(3));
    fireEvent.click(screen.getByTestId("project-tab-documents"));
    await act(async () => release());
    expect(screen.getByTestId("project-tab-documents")).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByTestId("project-tab-replies"));
    mode = "clipped";
    await waitFor(() => expect(open).toBeEnabled());
    fireEvent.click(open);
    await screen.findByTestId("thread-reply-open-error");
    await waitFor(() => expect(pane.scrollTop).toBe(125));
    expect(screen.getByTestId("project-tab-replies")).toHaveAttribute("aria-selected", "true");
    mode = "found";
    fireEvent.click(screen.getByRole("button", { name: "同じ対象で再試行" }));
    await waitFor(() => expect(screen.getByTestId("job-status-bar-reply-1")).toHaveFocus());
    expect(screen.getByTestId("inline-thread-thread-1")).toHaveTextContent("正しい題名");
    expect(screen.getByTestId("conversation-readonly-thread-1")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-submit-thread-1")).toBeNull();
    expect(screen.getByTestId("job-cancel-job-1")).toBeEnabled();
    expect(pageCount).toBe(1);
  });

  it("revalidates the chosen project and original recipient before submission", async () => {
    const engine = createTestEngine("rerun-active");
    enginesToStop.push(engine);
    const rerun = vi.fn(async () => null);
    const origin = makeMessage({
      structured_actions_json: JSON.stringify({ recipients: [{ member_id: "mem-ai-2" }] }),
    });
    const view = (active: boolean) => (
      <OutboxProvider engine={engine}>
        <UnsavedChangesProvider>
          <WindowsProvider>
            <JobStatusBar
              originMessage={origin}
              jobs={[makeJob({ status: "unresumable" })]}
              confirmedRows={[]}
              membersById={new Map(MEMBERS.map((m) => [m.id, m]))}
              projects={PROJECTS.map((p) =>
                p.id === "proj-alpha" && !active ? { ...p, status: "archived" as const } : p,
              )}
              isMainConversation={true}
              isArchived={false}
              hasZeroEnabledProviders={false}
              hasCaughtUpToBoundary={true}
              hasSyncError={false}
              frozenNowMs={null}
              onSyncNow={async () => true}
              onRerunWithProject={rerun}
            />
          </WindowsProvider>
        </UnsavedChangesProvider>
      </OutboxProvider>
    );
    const root = createRootRoute({ component: () => view(true) });
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ["/"] }),
      routeTree: root,
    });
    const { rerender } = render(
      <RouterContextProvider router={router}>{view(true)}</RouterContextProvider>,
    );
    fireEvent.change(screen.getByLabelText("絞り込み対象プロジェクト"), {
      target: { value: "proj-alpha" },
    });
    const button = screen.getByRole("button", { name: "対象を絞って再実行" });
    expect(button).toBeEnabled();
    rerender(<RouterContextProvider router={router}>{view(false)}</RouterContextProvider>);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(rerun).not.toHaveBeenCalled();
    expect(screen.getByText(/対象プロジェクトが無効/)).toBeInTheDocument();
  });

  it.each([true, false])(
    "rejects A's late re-fetch (success=%s) after navigation to B",
    async (ok) => {
      const engine = createTestEngine("wrong-project");
      enginesToStop.push(engine);
      const enqueue = vi
        .spyOn(engine, "enqueue")
        .mockResolvedValue({ ok: true, entry: makeLocalEntry() });
      let release!: () => void;
      let a = 0;
      const stream = (id: string) =>
        makeConversationDetail({
          id: `stream-${id}`,
          scope_type: "project_stream",
          project_id: id,
        });
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("conversations?project_id=proj-alpha")) {
          if (++a === 1)
            return jsonResponse({ conversations: [stream("wrong"), makeConversationDetail()] });
          await new Promise<void>((done) => {
            release = done;
          });
          return ok
            ? jsonResponse({ conversations: [stream("proj-alpha")] })
            : jsonResponse({}, 503);
        }
        if (url.includes("conversations?project_id=proj-beta")) {
          return jsonResponse({ conversations: [stream("proj-alpha"), stream("proj-beta")] });
        }
        if (url.includes("/proj-beta/members"))
          return jsonResponse({
            assignments: [
              {
                id: "one",
                project_id: "proj-beta",
                member_id: "mem-ai-2",
                is_active: 1,
                member: MEMBERS[1],
              },
            ],
          });
        if (url.includes("/members")) return jsonResponse({ members: MEMBERS });
        if (url.includes("/projects")) return jsonResponse({ projects: PROJECTS });
        if (url.includes("/stream-proj-beta/sync"))
          return jsonResponse(makeSyncResponse({ conversation_id: "stream-proj-beta" }));
        return jsonResponse({ providers: [{ id: "p1", name: "Claude", is_enabled: 1 }] });
      });
      const { router } = renderWithRouter("/projects/proj-alpha", engine);
      fireEvent.click(
        await within(await screen.findByTestId("s9-conversation-pane")).findByRole("button", {
          name: /再試行|再取得/,
        }),
      );
      await waitFor(() => expect(a).toBe(2));
      await act(async () => {
        await router.navigate({ to: "/projects/$projectId", params: { projectId: "proj-beta" } });
      });
      const view = await screen.findByTestId("conversation-view-stream-proj-beta");
      await act(async () => release());
      expect(within(view).getByLabelText("Beta プロジェクトへのメッセージ")).toBeInTheDocument();
      expect(screen.queryByTestId("conversation-view-stream-proj-alpha")).toBeNull();
      const member = await within(view).findByRole("option", { name: "ボブ" });
      fireEvent.change(within(view).getByLabelText("指名先メンバー"), {
        target: { value: member.getAttribute("value") },
      });
      fireEvent.change(within(view).getByTestId("composer-input-stream-proj-beta"), {
        target: { value: "B宛" },
      });
      const submit = within(view).getByTestId("composer-submit-stream-proj-beta");
      await waitFor(() => expect(submit).toBeEnabled());
      fireEvent.click(submit);
      await waitFor(() =>
        expect(enqueue).toHaveBeenCalledWith({
          conversation_id: "stream-proj-beta",
          content_md: "B宛",
          recipients: [{ member_id: "mem-ai-2" }],
        }),
      );
    },
  );

  function installMainRead(
    read: () => Promise<Response> | Response,
    post?: (path: string) => Promise<Response>,
  ) {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/members")) return jsonResponse({ members: MEMBERS });
      if (url.includes("/projects")) return jsonResponse({ projects: PROJECTS });
      if (url.endsWith("/conversations/main")) return jsonResponse(makeConversationDetail());
      if (url.includes("/conv-main/sync")) return read();
      if (url.includes("/jobs/") && init?.method === "POST" && post) return post(url);
      return jsonResponse({ providers: [] });
    });
  }

  it.each([
    ["confirm-handoff", "handoff", "manual_review", "completed"],
    ["confirm-handoff", "handoff", "manual_review", "failed"],
    ["confirm-handoff", "manual_review", "handoff", "completed"],
    ["reject", "waiting_approval", "waiting_approval", "cancelled"],
    ["reject", "waiting_approval", "waiting_approval", "completed"],
    ["cancel", "running", "running", "cancelled"],
    ["cancel", "running", "running", "running"],
  ] as const)("R3 F: %s lost, %s → %s → %s", async (action, start, middle, end) => {
    const engine = createTestEngine("operations");
    enginesToStop.push(engine);
    const posts: string[] = [];
    let reads = 0;
    let stale!: () => void;
    let recheck!: () => void;
    const command = makeMessage({
      id: "proposal",
      server_seq: 2,
      sender_type: "ai_member",
      delivery_status: "completed",
      structured_actions_json: JSON.stringify({
        kind: "approval_request",
        approval_payload: { action: "deploy", target: "staging" },
      }),
    });
    const final = makeJob({
      status: end,
      cancel_requested: end === "running",
      error_code: end === "failed" ? "BATON_HOP_LIMIT" : null,
    });
    installMainRead(
      async () => {
        const n = ++reads;
        if (n === 2)
          await new Promise<void>((resolve) => {
            stale = resolve;
          });
        if (n === 3)
          await new Promise<void>((resolve) => {
            recheck = resolve;
          });
        const job =
          n === 1
            ? makeJob({ status: start, result_message_id: action === "reject" ? "proposal" : null })
            : n === 3
              ? makeJob({ status: middle })
              : n === 4 && end === "failed"
                ? { ...final, error_code: "CLI_TIMEOUT" }
                : final;
        return jsonResponse(
          makeSyncResponse({
            messages: n === 1 ? [makeMessage(), command] : [],
            boundary_seq: 2,
            applied_last_seq: 2,
            job_snapshot: [job],
          }),
        );
      },
      async (path) => {
        posts.push(path);
        throw new TypeError("response lost");
      },
    );
    renderWithRouter("/", engine);
    // 会話の返信待ち行では、cancel は会話全体で1個の共通停止ボタンが担う。
    const buttonId = action === "cancel" ? "conversation-stop-conv-main" : `job-${action}-job-1`;
    const button = await screen.findByTestId(buttonId);
    const item = screen.getByTestId(
      action === "cancel" ? "thinking-item-job-1" : "job-status-item-job-1",
    );
    if (action === "reject") {
      expect(screen.getByTestId("message-row-proposal")).toBeInTheDocument();
      const approve = screen.getByTestId("job-approve-job-1");
      expect(approve).toBeDisabled();
      fireEvent.click(approve);
      expect(posts).toHaveLength(0);
    }
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(reads).toBe(2));
    fireEvent.click(button);
    await waitFor(() => expect(item).toHaveTextContent("結果不明です"));
    expect(button).toBeDisabled();
    await act(async () => {
      stale();
    });
    await waitFor(() => expect(reads).toBe(3));
    expect(item).toHaveTextContent("操作結果を再照会");
    await act(async () => {
      recheck();
    });
    const locked = await screen.findByTestId(buttonId);
    expect(locked).toBeDisabled();
    fireEvent.click(locked);
    const query = () =>
      fireEvent.click(within(item).getByRole("button", { name: "操作結果を再照会" }));
    if (end === "failed") {
      await act(async () => {
        query();
      });
      expect(item).toHaveTextContent("操作結果を再照会");
    }
    query();
    if (start === "manual_review") {
      await waitFor(() => expect(reads).toBe(4));
      await waitFor(() => expect(screen.queryByTestId(buttonId)).toBeNull());
      expect(item).toHaveTextContent("操作結果を再照会");
    } else if (action === "cancel" && end === "cancelled") {
      // 終端到着で考え中表示の行自体が外れるため、画面全体で再照会が消えたことを見る。
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "操作結果を再照会" })).toBeNull(),
      );
    } else await waitFor(() => expect(item).not.toHaveTextContent("操作結果を再照会"));
    expect(item).not.toHaveTextContent("却下が反映");
    expect(screen.queryByTestId(buttonId)).toBeNull();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain(`/jobs/job-1/${action}`);
    expect(posts.filter((p) => p.endsWith("/approve"))).toEqual([]);
  });

  it.each([
    ["BATON_HOP_LIMIT", "連携回数が上限に達しました。"],
    ["EXECUTION_OUTCOME_UNKNOWN", "処理の成否を確認できませんでした。"],
    ["E_TEST", "詳しい理由を取得できませんでした。"],
    ["__proto__", "詳しい理由を取得できませんでした。"],
  ] as const)("R3 G: same public reason for %s in the job and the notice", async (code, reason) => {
    const engine = createTestEngine("reasons");
    enginesToStop.push(engine);
    const job = makeJob({ status: "failed", error_code: code });
    installMainRead(() =>
      jsonResponse(
        makeSyncResponse({
          boundary_seq: 2,
          applied_last_seq: 2,
          job_snapshot: [job],
          messages: [
            makeMessage(),
            makeMessage({
              server_seq: 2,
              id: "notice",
              sender_type: "system",
              delivery_status: "failed",
              structured_actions_json: JSON.stringify({ type: "job_state", ...job }),
            }),
          ],
        }),
      ),
    );
    renderWithRouter("/", engine);
    for (const id of ["job-status-item-job-1", "message-row-system-notice"]) {
      const node = await screen.findByTestId(id);
      expect(node).toHaveTextContent(reason);
      expect(node).not.toHaveTextContent(code);
    }
  });

  it.each([
    [true, "forward"],
    [false, "forward"],
    [false, "reverse"],
    [true, "reverse"],
    [true, "repeat"],
    [false, "repeat"],
  ] as const)(
    "R3 C: mini window keeps archive evidence until rechecked (archived=%s, %s)",
    async (archived, _run) => {
      const engine = createTestEngine("mini-conflict");
      enginesToStop.push(engine);
      const enqueue = vi.spyOn(engine, "enqueue");
      const id = "conv-proj-alpha";
      const detail = makeConversationDetail({
        id,
        scope_type: "project_stream",
        project_id: "proj-alpha",
        project_is_archived: true,
        project_status: "archived",
      });
      let release!: () => void;
      let rechecks = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("/projects/proj-alpha/members"))
          return jsonResponse({
            assignments: [
              {
                id: "a1",
                project_id: "proj-alpha",
                member_id: "mem-ai-1",
                is_active: true,
                member: MEMBERS[0],
              },
            ],
          });
        if (url.includes("/providers"))
          return jsonResponse({ providers: [{ id: "p1", name: "Claude", is_enabled: 1 }] });
        if (url.includes("/projects")) return jsonResponse({ projects: PROJECTS });
        if (url.includes("/members")) return jsonResponse({ members: MEMBERS });
        if (url.endsWith("/conversations/main")) return jsonResponse(makeConversationDetail());
        if (url.includes("/conversations?project_id="))
          return jsonResponse({ conversations: [detail] });
        if (url.endsWith(`/conversations/${id}`)) {
          rechecks++;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return jsonResponse({
            ...detail,
            project_is_archived: archived,
            project_status: archived ? "archived" : "active",
          });
        }
        if (url.includes("/conv-main/sync")) return jsonResponse(makeSyncResponse());
        if (url.includes(`/${id}/sync`))
          return jsonResponse(
            makeSyncResponse({
              conversation_id: id,
              boundary_seq: 1,
              applied_last_seq: 1,
              messages: [makeMessage({ conversation_id: id, project_id: "proj-alpha" })],
              job_snapshot: [makeJob()],
            }),
          );
        if (url.endsWith("/jobs/job-1/cancel")) throw new TypeError("lost");
        return jsonResponse({ providers: [] });
      });
      renderWithRouter("/", engine);
      fireEvent.click(await screen.findByTestId("open-mini-window-menu-conv-main"));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Alpha プロジェクト" }));
      const windowView = within(await screen.findByTestId(`conversation-view-${id}`));
      expect(await windowView.findByTestId(`conversation-readonly-${id}`)).toBeVisible();
      expect(windowView.queryByTestId(`composer-submit-${id}`)).toBeNull();
      expect(await windowView.findByTestId("message-row-msg-1")).toBeVisible();
      const cancel = windowView.getByTestId("job-cancel-job-1");
      expect(cancel).toBeEnabled();
      fireEvent.click(cancel);
      expect(await windowView.findByRole("button", { name: "操作結果を再照会" })).toBeEnabled();
      await act(async () => {
        release();
      });
      expect(rechecks).toBe(1);
      if (archived) {
        expect(windowView.getByTestId(`conversation-readonly-${id}`)).toBeVisible();
        expect(windowView.queryByTestId(`composer-input-${id}`)).toBeNull();
      } else {
        const input = await windowView.findByTestId(`composer-input-${id}`);
        expect(input).toBeVisible();
        expect(input).toBeEnabled();
      }
      expect(enqueue).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "I3: restore main from a rejected route unless already away (%s)",
    async (away) => {
      const engine = createTestEngine("return-main");
      enginesToStop.push(engine);
      installMainRead(() => jsonResponse(makeSyncResponse()));
      const { router } = renderWithRouter("/", engine);
      await screen.findByTestId("conversation-view-conv-main");
      const restore = vi.fn((href: string) => router.history.push(href));
      const go = navigationTo(
        vi.fn(async () => {
          router.history.push("/projects/proj-alpha");
          throw new Error("navigation rejected after location changed");
        }),
        restore,
        () => router.history.location.href,
      );
      await act(async () => {
        go({ projectId: "proj-alpha", conversationId: "unavailable", messageId: "x" });
      });
      const back = await screen.findByRole("button", { name: /^元の表示に戻る$/ });
      if (away) {
        await act(async () => {
          router.history.push("/projects/proj-beta");
        });
      }
      if (back.isConnected) fireEvent.click(back);
      await waitFor(() =>
        expect(router.history.location.href).toBe(away ? "/projects/proj-beta" : "/"),
      );
      expect(restore).toHaveBeenCalledTimes(away ? 0 : 1);
    },
  );

  it.each(["refused", "unknown", "requested", "terminal"] as const)(
    "I1: stale conversation cannot POST after other read (%s), even on reopen",
    async (kind) => {
      const engine = createTestEngine("independent-view");
      enginesToStop.push(engine);
      const scope = operationsFor(engine);
      const job = makeJob();
      const post = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        throw new TypeError("network");
      });
      const renderBar = () =>
        render(
          <OutboxProvider engine={engine}>
            <UnsavedChangesProvider>
              <WindowsProvider>
                <JobStatusBar
                  originMessage={makeMessage()}
                  jobs={[job]}
                  confirmedRows={[]}
                  membersById={new Map()}
                  projects={PROJECTS}
                  isMainConversation
                  isArchived={false}
                  hasZeroEnabledProviders={false}
                  hasCaughtUpToBoundary
                  hasSyncError={false}
                  frozenNowMs={null}
                  onSyncNow={async () => false}
                />
              </WindowsProvider>
            </UnsavedChangesProvider>
          </OutboxProvider>,
        );
      const first = renderBar();
      const action = () => screen.getByTestId("job-cancel-job-1");
      expect(action()).toBeEnabled();
      act(() => {
        scope.beginCancel(job.job_id, job.status);
        scope.finishCancel(
          null,
          job.job_id,
          job.status,
          kind === "requested"
            ? { status: "running", cancel_requested: true }
            : kind === "terminal"
              ? { status: "cancelled" }
              : kind,
        );
        // S14 succeeds; conversation and S13 GET have not followed.
        scope.reconcile(job.job_id, job.status, undefined, beginRead());
      });
      expect(action()).toBeDisabled();
      fireEvent.click(action());
      first.unmount();
      renderBar();
      expect(action()).toBeDisabled();
      fireEvent.click(action());
      expect(post.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    },
  );

  it.each([
    ["job-1", "other"],
    [null, "job-1"],
    ["job-1", null],
  ] as const)(
    "771e02f: mismatched/missing notice binding %s / %s never opens S13",
    async (rowId, payloadId) => {
      const engine = createTestEngine("notice-proof");
      enginesToStop.push(engine);
      installMainRead(() =>
        jsonResponse(
          makeSyncResponse({
            boundary_seq: 2,
            applied_last_seq: 2,
            messages: [
              makeMessage(),
              makeMessage({
                id: "notice",
                server_seq: 2,
                sender_type: "system",
                job_id: rowId,
                delivery_status: "completed",
                structured_actions_json: JSON.stringify({
                  type: "job_state",
                  status: "completed",
                  job_id: payloadId,
                }),
              }),
            ],
          }),
        ),
      );
      renderWithRouter("/", engine);
      const row = await screen.findByTestId("message-row-system-notice");
      expect(within(row).queryByRole("button", { name: "ジョブ詳細" })).toBeNull();
    },
  );

  it("R3 I: retries settle as missing and manual recovery clears both labels", async () => {
    const engine = createTestEngine("limited-body");
    enginesToStop.push(engine);
    let reads = 0;
    let release!: () => void;
    installMainRead(async () => {
      const n = ++reads;
      if (n === 9)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return jsonResponse(
        makeSyncResponse({
          boundary_seq: n === 9 ? 2 : 1,
          applied_last_seq: n === 9 ? 2 : 1,
          job_snapshot: [
            makeJob(n === 1 ? {} : { status: "completed", result_message_id: "answer" }),
          ],
          messages:
            n === 1
              ? [makeMessage()]
              : n === 9
                ? [
                    makeMessage({
                      id: "answer",
                      server_seq: 2,
                      delivery_status: "completed",
                      sender_type: "ai_member",
                    }),
                  ]
                : [],
        }),
      );
    });
    renderWithRouter("/", engine);
    const item = await screen.findByTestId("thinking-item-job-1");
    vi.useFakeTimers();
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(reads).toBe(8);
    // 考え中表示では「回答の反映待ち」として出し、本文未取得の表示は同期ツール側だけに残る。
    expect(item).toHaveTextContent("回答の反映待ち");
    expect(screen.getAllByText("本文未取得")).toHaveLength(1);
    expect(screen.queryByText(/本文を同期中/)).toBeNull();
    const retry = screen.getByRole("button", { name: "最新の状態を再取得" });
    expect(retry).toBeEnabled();
    fireEvent.click(retry);
    expect(retry).toBeDisabled();
    expect(screen.getAllByText(/本文を同期中/)).toHaveLength(1);
    await act(async () => {
      release();
    });
    expect(screen.getByTestId("message-row-answer")).toBeVisible();
    expect(screen.queryByText(/本文を同期中|本文未取得/)).toBeNull();
    expect(screen.queryByRole("button", { name: "最新の状態を再取得" })).toBeNull();
  });

  it("R3 E: parent and child coalesce scroll and remember empty visible turns", async () => {
    const engine = createTestEngine("scroll");
    enginesToStop.push(engine);
    const ids = ["conv-main", "child"];
    let visible = 80;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return new DOMRect(
        0,
        !this.dataset.turn || Number(this.dataset.turn) === visible ? 0 : 900,
        320,
        80,
      );
    });
    const reads: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.endsWith("/members")) return jsonResponse({ members: MEMBERS });
      if (url.pathname.endsWith("/projects")) return jsonResponse({ projects: PROJECTS });
      if (url.pathname.endsWith("/conversations/main"))
        return jsonResponse(makeConversationDetail());
      if (url.pathname.endsWith("/conversations/child"))
        return jsonResponse(
          makeConversationDetail({
            id: "child",
            scope_type: "thread",
            parent_conversation_id: "conv-main",
            root_message_id: "conv-main-80",
          }),
        );
      const id = ids.find((key) => url.pathname.endsWith(`/${key}/sync`));
      if (!id) return jsonResponse({ providers: [] });
      const turns = (url.searchParams.get("visible_turn_seqs") ?? "").split(",").map(Number);
      reads.push(id);
      return jsonResponse(
        makeSyncResponse({
          conversation_id: id,
          boundary_seq: 80,
          applied_last_seq: 80,
          messages: Number(url.searchParams.get("after_seq"))
            ? []
            : Array.from({ length: 80 }, (_, i) =>
                makeMessage({
                  conversation_id: id,
                  id: `${id}-${i + 1}`,
                  turn_seq: i + 1,
                  server_seq: i + 1,
                }),
              ),
          job_snapshot: turns.includes(1)
            ? [makeJob({ job_id: `${id}-old`, message_id: `${id}-1`, status: "completed" })]
            : [],
          thread_reply_counts:
            id === "conv-main"
              ? [{ root_message_id: "conv-main-80", conversation_id: "child", reply_count: 80 }]
              : [],
        }),
      );
    });
    renderWithRouter("/", engine);
    fireEvent.click(await screen.findByTestId("thread-toggle-conv-main-80"));
    await screen.findByTestId("message-row-child-80");
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    });
    // 既知範囲を明示してからアイドルにする。追加読取は可視ターンの変更だけで起こす。
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    for (const id of ids) expect(screen.queryByTestId(`job-status-item-${id}-old`)).toBeNull();
    vi.useFakeTimers();
    const scroll = async (turn: number) => {
      visible = turn;
      await act(async () => {
        for (const id of ["message-list-conv-main", "thread-message-list-child"]) {
          const list = screen.getByTestId(id);
          for (let i = 0; i < 5; i++) fireEvent.scroll(list);
        }
        await vi.advanceTimersByTimeAsync(300);
      });
      return reads.splice(0).sort();
    };
    reads.length = 0;
    expect(await scroll(80)).toEqual([]);
    expect(await scroll(1)).toEqual(["child", "conv-main"]);
    for (const id of ids)
      expect(screen.getByTestId(`job-status-item-${id}-old`)).toBeInTheDocument();
    expect(await scroll(2)).toEqual(["child", "conv-main"]);
    expect(await scroll(1)).toEqual([]);
    expect(await scroll(2)).toEqual([]);
  });

  it.each(["empty", "partial", "system", "normal", "conflict"] as const)(
    "R3 D: normal vs reset classification, body wake and notice jump (%s)",
    async (kind) => {
      const inspect = async (reset: boolean) => {
        const engine = createTestEngine("display-contract");
        enginesToStop.push(engine);
        const raw = engine.getConversationDisplay.bind(engine);
        const entry = makeLocalEntry({ message_id: "answer", state: "failed_permanent" });
        const queued = makeLocalEntry({ message_id: "optimistic" });
        vi.spyOn(engine, "getConversationDisplay").mockImplementation((id) => {
          const view = raw(id);
          const local = (value: OutboxEntry, separate: boolean) => ({
            kind: "local" as const,
            message_id: value.message_id,
            enqueue_seq: value.enqueue_seq,
            entry: value,
            is_conflict_separate: separate,
            syncing_after_remote_delete: false,
          });
          return {
            ...view,
            rows: [
              ...view.rows,
              local(queued, false),
              ...(kind === "conflict" ? [local(entry, true)] : []),
            ],
          };
        });
        const answer = makeMessage({
          id: "answer",
          server_seq: 2,
          sender_type: kind === "system" ? "system" : "ai_member",
          delivery_status: kind === "partial" ? "cancelled" : "completed",
          content_md: kind === "empty" ? "" : "返答",
          job_id: "job-1",
        });
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
          new DOMRect(0, 0, 320, 80),
        );
        let reads = 0;
        installMainRead(() => {
          const n = ++reads;
          return jsonResponse(
            makeSyncResponse({
              reset_required: reset && n === 1,
              boundary_seq: n === 1 ? 1 : 2,
              applied_last_seq: n === 1 ? 1 : 2,
              messages: n === 1 ? [makeMessage()] : n === 2 ? [answer] : [],
              job_snapshot: [
                makeJob(n === 1 ? {} : { status: "completed", result_message_id: "answer" }),
              ],
            }),
          );
        });
        renderWithRouter("/", engine);
        await screen.findByTestId("thinking-item-job-1");
        vi.useFakeTimers();
        await act(async () => {
          window.dispatchEvent(new Event("online"));
          await vi.advanceTimersByTimeAsync(1700);
        });
        const snapshot = conversationSession(engine, "conv-main").snapshot();
        const confirmed = snapshot.displayState.rows.find(
          (row) => row.kind === "confirmed" && row.message_id === "answer",
        );
        if (confirmed?.kind !== "confirmed") throw new Error("確定行なし");
        const available =
          confirmed.has_body && confirmed.display_category !== "system_status_notice";
        expect(snapshot.pendingBodies).toBe(!available);
        expect(reads).toBe(available ? 2 : 3);
        expect(screen.getByTestId("message-row-local-optimistic")).toBeVisible();
        if (kind === "conflict")
          expect(screen.getByTestId("message-row-local-answer")).toBeVisible();
        const jump = within(screen.getByTestId("completed-notices-conv-main")).getByRole("button", {
          name: "対象行へ移動",
        });
        await act(async () => {
          fireEvent.click(jump);
          await vi.advanceTimersByTimeAsync(100);
        });
        const target = document.activeElement?.getAttribute("data-testid");
        expect(target).toBe(available ? "message-row-answer" : "thinking-bar-msg-1");
        const result = [
          confirmed.display_category,
          confirmed.has_body,
          snapshot.pendingBodies,
          target,
          reads,
        ];
        cleanup();
        vi.useRealTimers();
        vi.restoreAllMocks();
        conversationSessionStore.resetForTest();
        return result;
      };
      const normal = await inspect(false);
      expect(await inspect(true)).toEqual(normal);
    },
  );

  it("keeps parent-archived threads readable with accepted job actions and code-only notices", async () => {
    const engine = createTestEngine("parent-archive");
    enginesToStop.push(engine);
    const enqueue = vi.spyOn(engine, "enqueue");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/members")) return jsonResponse({ members: MEMBERS });
      if (url.includes("/projects")) return jsonResponse({ projects: PROJECTS });
      if (url.endsWith("/conversations/main"))
        return jsonResponse(makeConversationDetail({ is_archived: 1 }));
      if (url.includes("/conv-main/sync"))
        return jsonResponse(
          makeSyncResponse({
            messages: [makeMessage()],
            boundary_seq: 1,
            applied_last_seq: 1,
            thread_reply_counts: [
              { root_message_id: "msg-1", conversation_id: "child", reply_count: 1 },
            ],
          }),
        );
      if (url.endsWith("/conversations/child"))
        return jsonResponse(
          makeConversationDetail({
            id: "child",
            scope_type: "thread",
            parent_conversation_id: "conv-main",
            root_message_id: "msg-1",
            title: "継続ログ",
          }),
        );
      if (url.includes("/child/sync"))
        return jsonResponse(
          makeSyncResponse({
            conversation_id: "child",
            boundary_seq: 2,
            applied_last_seq: 2,
            messages: [
              makeMessage({ conversation_id: "child", id: "old" }),
              makeMessage({
                conversation_id: "child",
                id: "notice",
                server_seq: 2,
                sender_type: "system",
                delivery_status: "failed",
                structured_actions_json: JSON.stringify({
                  job_id: "old-job",
                  status: "failed",
                  error_code: "E_TEST",
                }),
              }),
            ],
            job_snapshot: [makeJob({ message_id: "old", status: "running" })],
          }),
        );
      return jsonResponse({ providers: [] });
    });
    renderWithRouter("/", engine);
    fireEvent.click(await screen.findByTestId("thread-toggle-msg-1"));
    await screen.findByText("継続ログ");
    expect(await screen.findByTestId("message-row-old")).toBeVisible();
    expect(screen.getByTestId("message-row-system-notice")).toHaveTextContent(
      "詳しい理由を取得できませんでした。",
    );
    expect(screen.getByTestId("message-row-system-notice")).not.toHaveTextContent("E_TEST");
    expect(screen.getByTestId("job-cancel-job-1")).toBeEnabled();
    expect(screen.getByTestId("conversation-readonly-child")).toBeVisible();
    expect(screen.queryByTestId("composer-submit-child")).toBeNull();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("settles the integrated parent with multiple children; never polls in a hidden tab", async () => {
    const engine = createTestEngine("parent-bounded");
    enginesToStop.push(engine);
    const calls: string[] = [];
    const roots = ["a", "b"];
    let replies = 1;
    let auto = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/members")) return jsonResponse({ members: MEMBERS });
      if (url.includes("/projects")) return jsonResponse({ projects: PROJECTS });
      if (url.endsWith("/conversations/main")) return jsonResponse(makeConversationDetail());
      const match = /conversations\/(conv-main|child-a|child-b)(\/sync)?/.exec(url);
      const id = match?.[1];
      if (!id) return jsonResponse({ providers: [] });
      if (!match?.[2])
        return jsonResponse(
          makeConversationDetail({
            id,
            scope_type: "thread",
            root_message_id: id.at(-1),
            parent_conversation_id: "conv-main",
          }),
        );
      calls.push(id);
      if (calls.length > 24) return jsonResponse({}, 503);
      const parent = id === "conv-main";
      const size = parent ? 2 : id === "child-a" ? replies : 1;
      return jsonResponse(
        makeSyncResponse({
          conversation_id: id,
          boundary_seq: size,
          applied_last_seq: size,
          messages: Array.from({ length: size }, (_, i) =>
            makeMessage({
              id: parent ? (roots[i] ?? "x") : `${id}-${i}`,
              conversation_id: id,
              server_seq: i + 1,
              turn_seq: i + 1,
            }),
          ),
          thread_reply_counts: parent
            ? roots.map((root) => ({
                conversation_id: `child-${root}`,
                root_message_id: root,
                reply_count: root === "a" ? replies : 1,
              }))
            : [],
          summary: { auto_progressing: auto, needs_attention: false },
        }),
      );
    });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    renderWithRouter("/", engine);
    await screen.findByTestId("thread-toggle-b");
    vi.useFakeTimers();
    const advance = async (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    fireEvent.click(screen.getByTestId("thread-toggle-a"));
    await advance(100);
    const single = calls.length;
    await advance(6000);
    expect(calls).toHaveLength(single);
    expect(single).toBeLessThan(6);
    fireEvent.click(screen.getByTestId("thread-toggle-b"));
    await advance(200);
    const both = calls.length;
    fireEvent.change(screen.getByTestId("composer-input-conv-main"), { target: { value: "文字" } });
    fireEvent.scroll(screen.getByTestId("message-list-conv-main"));
    await advance(6000);
    expect(calls).toHaveLength(both);
    expect(both).toBeLessThan(10);
    expect(screen.getByTestId("message-row-child-b-0")).toBeInTheDocument();
    replies = 2;
    act(() =>
      engine.applyConfirmedMessages(
        "child-a",
        [makeMessage({ id: "child-a-1", server_seq: 2, conversation_id: "child-a" })],
        2,
      ),
    );
    await advance(150);
    expect(screen.getByTestId("thread-toggle-a")).toHaveTextContent("返信 2件");
    // 往復2残件Dで、エンジン側に新しい確定行が現れた子は所有者として一度だけ再照会する。
    // そのため増加は「子の再照会1回＋親の集約リフレッシュ1回＋usePreview の count 依存による
    // 返信件数増加時のプレビュー再取得1回」の3回（意図的な変更）。
    expect(calls).toHaveLength(both + 3);
    auto = true;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(100);
    });
    visibility.mockReturnValue("hidden");
    const hidden = calls.length;
    await advance(16000);
    expect(calls).toHaveLength(hidden);
  });
});
