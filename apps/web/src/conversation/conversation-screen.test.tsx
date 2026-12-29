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
import { type ReactNode, useState } from "react";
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
import { ThreadIndex } from "./thread-index";
import type { ThreadCard } from "./thread-index-model";
import { ThreadPanels } from "./thread-panels";
import { ThreadWorkspace, useThreadWorkspace } from "./thread-workspace";
import type {
  ConversationDetail,
  ConversationMember,
  ConversationSyncResponse,
  SyncJobSnapshot,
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
  {
    id: "proj-alpha",
    name: "Alpha プロジェクト",
    status: "active" as const,
    sort_order: 1,
    icon_preset_id: null,
    icon_image_data: null,
  },
  {
    id: "proj-beta",
    name: "Beta プロジェクト",
    status: "active" as const,
    sort_order: 2,
    icon_preset_id: null,
    icon_image_data: null,
  },
  {
    id: "proj-old",
    name: "旧プロジェクト",
    status: "archived" as const,
    sort_order: 3,
    icon_preset_id: null,
    icon_image_data: null,
  },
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
    b9_revision: 0,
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

// Phase 1 no longer opens a conversation via the header. The R3 C cases
// supply the same embedded view directly, with its read-only state
// controlled by its owner.
function WindowFixture({
  conversationId,
  archived,
}: {
  conversationId: string;
  archived: boolean;
}) {
  const [readOnly, setReadOnly] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setReadOnly(archived)}>
        試験用状態を確定
      </button>
      <ConversationView
        conversationId={conversationId}
        displayTitle="Alpha プロジェクト"
        isMainConversation={false}
        projectId="proj-alpha"
        isArchived={readOnly}
        isInWindow
      />
    </>
  );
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
    vi.useRealTimers();
    cleanup();
    for (const engine of enginesToStop.splice(0)) {
      engine.stop();
    }
    vi.restoreAllMocks();
    globalThis.ResizeObserver = originalResizeObserver;
  });

  // biome-ignore lint/correctness/noComponentHookFactories: テスト内でフックを使う検証用コンポーネントのため
  function TestHost() {
    const c = useThreadWorkspace();
    return c?.target ? <ThreadPanels project={c.target.ref.project_id} /> : null;
  }
  function renderInProviders(ui: ReactNode, engine: OutboxEngine, ownPanel = false) {
    enginesToStop.push(engine);
    return render(
      <OutboxProvider engine={engine}>
        <UnsavedChangesProvider>
          <WindowsProvider>
            <ProjectsProvider>
              <ThreadWorkspace>
                {ui}
                <WindowHost />
                {!ownPanel && <TestHost />}
              </ThreadWorkspace>
            </ProjectsProvider>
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
    it("U-23 R2: 編成変更の通知で会話側の候補を取り直し、全員送信へ反映する", async () => {
      const engine = createTestEngine("conv-view-roster-refresh");
      enginesToStop.push(engine);
      await engine.start();
      const enqueueSpy = vi.spyOn(engine, "enqueue");
      let rosterIds = ["mem-ai-1"];
      let rosterFetches = 0;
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
          rosterFetches += 1;
          return jsonResponse({
            assignments: rosterIds.map((memberId, index) => ({
              id: `a-${memberId}`,
              project_id: "proj-alpha",
              member_id: memberId,
              is_active: true,
              member: MEMBERS.find((m) => m.id === memberId),
            })),
          });
        }
        if (url.includes("/api/v1/projects")) {
          return jsonResponse({ projects: PROJECTS });
        }
        if (url.includes("/api/v1/members")) {
          return jsonResponse({ members: MEMBERS });
        }
        if (url.includes("/api/v1/conversations/conv-proj-alpha/sync")) {
          return jsonResponse(makeSyncResponse({ conversation_id: "conv-proj-alpha" }));
        }
        return jsonResponse({}, 404);
      });

      renderInProviders(
        <ConversationView
          conversationId="conv-proj-alpha"
          displayTitle="Alpha プロジェクト"
          isMainConversation={false}
          projectId="proj-alpha"
          isArchived={false}
          isInWindow
        />,
        engine,
      );

      const input = await screen.findByTestId("composer-input-conv-proj-alpha");
      await waitFor(() => expect(rosterFetches).toBe(1));
      fireEvent.change(input, { target: { value: "編成前の全員送信" } });
      await act(async () => {
        fireEvent.submit(screen.getByTestId("conversation-composer-conv-proj-alpha"));
        await Promise.resolve();
      });
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      expect(enqueueSpy).toHaveBeenLastCalledWith({
        conversation_id: "conv-proj-alpha",
        content_md: "編成前の全員送信",
        recipients: [{ member_id: "mem-ai-1" }],
      });

      // サーバ側の編成だけが変わっても、通知がなければ会話側は取り直さない
      rosterIds = ["mem-ai-1", "mem-ai-2"];
      expect(rosterFetches).toBe(1);

      // 編成画面（ProjectMembersScreen）が保存・完了時に出す通知と同じ経路
      act(() => {
        conversationSessionStore.notifyProjectMembersChanged("proj-alpha");
      });
      await waitFor(() => expect(rosterFetches).toBe(2));

      fireEvent.change(input, { target: { value: "編成後の全員送信" } });
      // 再取得が完了し、新しい候補で送信可能になるまで待つ
      await waitFor(() => {
        expect(screen.getByTestId("composer-submit-conv-proj-alpha")).not.toBeDisabled();
        const select = screen.getByTestId(
          "composer-recipient-conv-proj-alpha",
        ) as HTMLSelectElement;
        expect([...select.options].map((o) => o.value)).toContain("mem-ai-2");
      });
      await act(async () => {
        fireEvent.submit(screen.getByTestId("conversation-composer-conv-proj-alpha"));
        await Promise.resolve();
      });
      await waitFor(() => expect(enqueueSpy).toHaveBeenCalledTimes(2));
      expect(enqueueSpy).toHaveBeenLastCalledWith({
        conversation_id: "conv-proj-alpha",
        content_md: "編成後の全員送信",
        recipients: [{ member_id: "mem-ai-1" }, { member_id: "mem-ai-2" }],
      });
    });

    it("supports tail follow, inline threads and reply counts without the removed Phase 1 shortcuts", async () => {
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

      renderWithRouter("/", engine);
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
      // 正本 §1.5 の退場 140ms を経てから消える（条件の消滅と要素の消去は分ける）。
      await waitFor(() => {
        expect(screen.queryByTestId("jump-to-latest-conv-main")).not.toBeInTheDocument();
      });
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

      const main = within(screen.getByTestId("conversation-view-conv-main"));
      expect(main.queryByRole("button", { name: "別の会話を小窓で開く" })).toBeNull();
      expect(main.queryByTestId("mini-window-menu")).toBeNull();
      expect(main.queryByTestId("s8-unaffiliated-notes-link")).toBeNull();
      expect(main.queryByRole("link", { name: "未所属ノート" })).toBeNull();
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
      const { router } = renderWithRouter("/?message=msg-in-thread", engine);
      const threadSection = await screen.findByTestId("inline-thread-thread-99");
      await waitFor(() => {
        const targetRow = within(threadSection).getByTestId("message-row-msg-in-thread");
        expect(targetRow.className).toContain("ring-2");
      });

      // 同じ accepted message の409確認を、送信箱から別routeに着地する実経路でも固定する。
      await act(async () => {
        await router.navigate({ to: "/outbox" });
      });
      await act(async () => {
        await router.navigate({
          to: "/",
          search: { message: "msg-in-thread" },
          hash: "outbox:409:thread-99",
        });
      });
      const newHost = await screen.findByTestId("inline-thread-thread-99");
      await waitFor(() =>
        expect(within(newHost).getByTestId("message-row-msg-in-thread")).toHaveClass("ring-2"),
      );
      expect(newHost.closest(".g3-host")).not.toBeNull();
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
    it("switches layout at 929px boundary, evacuates/restores manual panes mode, keeps board in the companion, and preserves conversation state across tabs", async () => {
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

      // 929px 以上 → 自動モードで左右ペイン表示（ただしボードは右コンパニオン専任のため区切りは無い）
      const observer = MockResizeObserver.instances[0];
      expect(observer).toBeDefined();
      act(() => {
        observer?.triggerWidth(1100);
      });
      expect(screen.queryByTestId("a1-pane-divider")).not.toBeInTheDocument();
      expect(screen.getByTestId("s9-board-pane")).toBeInTheDocument();
      expect(screen.getByTestId("s9-board-pane")).not.toBeVisible();
      expect(screen.getByTestId("s9-conversation-pane")).not.toHaveClass("hidden");
      expect(screen.getByTestId("s9-conversation-pane")).toBeVisible();

      // 手動「左右ペイン」を選んでも、中央にボードは無いためペイン区切りは表示されない
      fireEvent.click(screen.getByTestId("layout-mode-panes"));
      expect(screen.queryByTestId("a1-pane-divider")).not.toBeInTheDocument();

      // 手動「ビュー切替」で単独表示に切替、コンポーザに入力して別タブ移動→復帰で状態保持を確認
      fireEvent.click(screen.getByTestId("layout-mode-tabs"));
      expect(screen.queryByTestId("a1-pane-divider")).not.toBeInTheDocument();

      const composerInput = screen.getByTestId(
        "composer-input-conv-proj-alpha",
      ) as HTMLTextAreaElement;
      fireEvent.change(composerInput, { target: { value: "タブ切替で消えない下書き" } });

      // U-12 追随：ボードは右コンパニオン専任のため、PC 幅で activeTab が board になると
      // 右コンパニオンのボードが開き、中央は会話タブへ戻る。
      act(() => {
        conversationSessionStore.setActiveTab("proj-alpha", "board");
      });
      await waitFor(() => {
        const companion = screen.getByRole("complementary", { name: "コンパニオン" });
        expect(within(companion).getByTestId("s14-board")).toBeVisible();
      });
      expect(screen.getByTestId("s9-conversation-pane")).not.toHaveClass("hidden");
      expect(screen.getByTestId("s9-conversation-pane")).toBeVisible();
      expect(screen.getByTestId("s9-board-pane")).not.toBeVisible();

      fireEvent.click(screen.getByTestId("project-tab-conversation"));
      expect(
        (screen.getByTestId("composer-input-conv-proj-alpha") as HTMLTextAreaElement).value,
      ).toBe("タブ切替で消えない下書き");

      // 手動「左右ペイン」に戻して幅を 928px へ縮小 → ビュー切替へ退避（左右ペインボタン無効化）
      fireEvent.click(screen.getByTestId("layout-mode-panes"));
      expect(screen.queryByTestId("a1-pane-divider")).not.toBeInTheDocument();

      act(() => {
        observer?.triggerWidth(928);
      });
      expect(screen.queryByTestId("a1-pane-divider")).not.toBeInTheDocument();
      expect(screen.getByTestId("layout-mode-panes")).toBeDisabled();

      // 中央にボードペインは存在しないため、幅 1100 で会話タブを選んでから 928px へ縮小しても
      // 中央の会話ペインが表示され、中央のボードペインは表示されない。
      act(() => observer?.triggerWidth(1100));
      fireEvent.click(screen.getByTestId("project-tab-conversation"));
      act(() => observer?.triggerWidth(928));
      expect(screen.getByTestId("s9-conversation-pane")).not.toHaveClass("hidden");
      expect(screen.getByTestId("s9-conversation-pane")).toBeVisible();
      expect(screen.getByTestId("s9-board-pane")).not.toBeVisible();

      // 幅が 929px 以上に戻ると左右ペインボタンは有効に戻るが、ペイン区切りは出ない
      act(() => {
        observer?.triggerWidth(929);
      });
      expect(screen.getByTestId("layout-mode-panes")).not.toBeDisabled();
      expect(screen.queryByTestId("a1-pane-divider")).not.toBeInTheDocument();
    });

    it("opens the companion board and resets activeTab to conversation when board is selected in wide panes layout", async () => {
      globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
      const engine = createTestEngine("a1-workspace-panes-board");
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

      // 929px 以上の広幅で左右ペイン表示にする
      const observer = MockResizeObserver.instances[0];
      expect(observer).toBeDefined();
      act(() => {
        observer?.triggerWidth(1100);
      });
      fireEvent.click(screen.getByTestId("layout-mode-panes"));

      // U-12: 左右ペイン表示中に activeTab が board になっても中央ボードは表示せず、
      // 右コンパニオンのボードを開いて会話タブへ戻す。
      act(() => {
        conversationSessionStore.setActiveTab("proj-alpha", "board");
      });

      await waitFor(() => {
        const companion = screen.getByRole("complementary", { name: "コンパニオン" });
        expect(within(companion).getByTestId("s14-board")).toBeVisible();
      });
      expect(screen.getByTestId("s9-board-pane")).not.toBeVisible();
      expect(screen.getByTestId("s9-conversation-pane")).not.toHaveClass("hidden");
      expect(screen.getByTestId("s9-conversation-pane")).toBeVisible();
      expect(screen.getByTestId("project-tab-conversation")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(conversationSessionStore.getWorkspaceState("proj-alpha").activeTab).toBe(
        "conversation",
      );
    });
  });

  describe("S11 スレッド一覧（旧6件の操作契約を移行）", () => {
    const as_of = "2026-12-15T02:00:00.000Z";
    function card(id: string, patch: Partial<ThreadCard> = {}): ThreadCard {
      return {
        id,
        parent_id: "stream",
        root_id: "msg-root-1",
        project_id: "proj-alpha",
        project_name: "Alpha",
        title: id,
        is_archived: 0,
        replies: 1,
        updated: as_of,
        excerpt: "公開済みの返信",
        sender_type: "ai_member",
        sender_member_id: "mem-ai-2",
        actors: ["member:mem-ai-2"],
        started_at: null,
        state: "approval",
        ...patch,
      };
    }
    const listed = (...items: ThreadCard[]) => jsonResponse({ version: 1, as_of, items });
    const list = (project = "proj-alpha", visible = true) => (
      <ThreadIndex origin="chat" project={project} visible={visible} />
    );
    const triggerAutoRefresh = () => {
      const prev = Object.getOwnPropertyDescriptor(document, "visibilityState");
      try {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "hidden",
        });
        act(() => {
          document.dispatchEvent(new Event("visibilitychange"));
        });
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        });
        act(() => {
          document.dispatchEvent(new Event("visibilitychange"));
        });
      } finally {
        if (prev) Object.defineProperty(document, "visibilityState", prev);
        else delete (document as { visibilityState?: unknown }).visibilityState;
      }
    };
    const retryReload = (container?: HTMLElement) =>
      fireEvent.click(
        container
          ? within(container).getByRole("button", { name: "再取得" })
          : screen.getByRole("button", { name: "再取得" }),
      );
    it("shows confirmed thread fields and discards stale latest read (旧行項目・最新競合)", async () => {
      let phase = 0,
        late!: (value: Response) => void;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("/members")) return jsonResponse({ members: MEMBERS });
        if (url.includes("view=thread-index-v1"))
          return phase === 0
            ? listed(
                card("アーカイブ議論", {
                  is_archived: 1,
                  excerpt: "# Markdown見出し **太字** テキスト",
                }),
              )
            : phase === 1
              ? new Promise<Response>((r) => {
                  late = r;
                })
              : listed(card("最新スレッド"));
        return jsonResponse({}, 404);
      });
      render(<ThreadWorkspace>{list()}</ThreadWorkspace>);
      const old = (await screen.findByText("アーカイブ議論")).closest("button");
      if (!old) throw Error("card missing");
      await waitFor(() => expect(old).toHaveTextContent("ボブ"));
      expect(old).toHaveTextContent("アーカイブ済み");
      // U-07〜U-13 追随：状態チップの文言は approval="確認"（thread-index.tsx の labels）
      expect(old).toHaveTextContent("確認");
      expect(old).toHaveTextContent("# Markdown見出し **太字** テキスト");
      expect(old.querySelector("strong")).toBeNull();
      expect(old.querySelector("h1")).toBeNull();
      phase = 1;
      triggerAutoRefresh();
      await waitFor(() => expect(late).toBeDefined());
      phase = 2;
      retryReload();
      await screen.findByText("最新スレッド");
      await act(async () => late(listed(card("旧応答"))));
      expect(screen.queryByText("旧応答")).toBeNull();
      expect(screen.getByText("最新スレッド")).toBeVisible();
    });
    it("latest read recovers after superseding a pending read (旧 more 再有効化)", async () => {
      let n = 0,
        late!: (value: Response) => void,
        aborted = false;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        if (String(input).includes("/members")) return jsonResponse({ members: MEMBERS });
        if (!String(input).includes("view=thread-index-v1")) return jsonResponse({}, 404);
        if (++n === 1) return listed(card("first"));
        if (n === 2) {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
          });
          return new Promise<Response>((r) => {
            late = r;
          });
        }
        return listed(card("latest"));
      });
      render(<ThreadWorkspace>{list()}</ThreadWorkspace>);
      await screen.findByText("first");
      triggerAutoRefresh();
      await waitFor(() => expect(n).toBe(2));
      retryReload();
      await screen.findByText("latest");
      expect(aborted).toBe(true);
      await act(async () => late(listed(card("stale"))));
      expect(screen.queryByText("stale")).toBeNull();
      expect(screen.queryByText(/現在は未確認/)).toBeNull();
      expect(screen.getByRole("button", { name: "進行中 1" })).toBeVisible();
      triggerAutoRefresh();
      await waitFor(() => expect(n).toBe(4));
      await screen.findByText("latest");
      expect(screen.queryByText(/現在は未確認/)).toBeNull();
    });
    it("scope switch never adopts another project's rows (旧 project 切替)", async () => {
      let pending!: (value: Response) => void,
        n = 0;
      const alpha = card("Alpha の返信"),
        beta = card("Beta の返信", {
          project_id: "proj-beta",
          project_name: "Beta",
          parent_id: "stream-beta",
        });
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        if (String(input).includes("/members")) return jsonResponse({ members: MEMBERS });
        if (!String(input).includes("view=thread-index-v1")) return jsonResponse({}, 404);
        if (++n === 1) return listed(alpha, beta);
        return new Promise<Response>((r) => {
          pending = r;
        });
      });
      const { rerender } = render(<ThreadWorkspace>{list()}</ThreadWorkspace>);
      await screen.findByText("Alpha の返信");
      triggerAutoRefresh();
      await waitFor(() => expect(n).toBe(2));
      rerender(<ThreadWorkspace>{list("proj-beta")}</ThreadWorkspace>);
      expect(screen.queryByText("Alpha の返信")).toBeNull();
      await act(async () => pending(listed(alpha, beta)));
      await screen.findByText("Beta の返信");
      expect(screen.queryByText("Alpha の返信")).toBeNull();
      expect(screen.queryByText(/現在は未確認/)).toBeNull();
      expect(screen.getByRole("button", { name: "進行中 1" })).toBeVisible();
    });
    it("preserves last successful list on read and exact-card open failures (旧次ページ・着地失敗)", async () => {
      const engine = createTestEngine("index-ownership");
      let failRead = false,
        wrong = true;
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
        if (url.includes("view=thread-index-v1"))
          return failRead
            ? jsonResponse({}, 503)
            : listed(card("thread-1", { title: "保持対象スレッド" }));
        if (url.endsWith("/conversations/thread-1")) return jsonResponse(thread);
        if (url.endsWith("/conversations/stream")) return jsonResponse(parent);
        if (url.endsWith("/stream/messages/msg-root-1"))
          return jsonResponse(
            makeMessage({
              id: "msg-root-1",
              conversation_id: "stream",
              project_id: wrong ? "proj-beta" : "proj-alpha",
            }),
          );
        if (url.includes("/thread-1/sync"))
          return jsonResponse(
            makeSyncResponse({
              conversation_id: "thread-1",
              messages: [
                makeMessage({
                  id: "reply-1",
                  conversation_id: "thread-1",
                  project_id: "proj-alpha",
                }),
              ],
              boundary_seq: 1,
              applied_last_seq: 1,
            }),
          );
        if (url.includes("/members")) return jsonResponse({ members: MEMBERS, assignments: [] });
        if (url.includes("/projects")) return jsonResponse({ projects: PROJECTS });
        return jsonResponse({ providers: [] });
      });
      // Real detail uses the same provider/host, while a dedicated list stays in the center.
      renderInProviders(
        <>
          <ThreadIndex origin="chat" project="proj-alpha" />
          <ThreadPanels project="proj-alpha" />
        </>,
        engine,
        true,
      );
      const center = screen.getAllByRole("region", { name: "全スレッド一覧" })[0];
      if (!center) throw Error("list");
      const open = (await within(center).findByText("保持対象スレッド")).closest("button");
      if (!open) throw Error("card");
      failRead = true;
      triggerAutoRefresh();
      await within(center).findByText(/一覧を取得できません/);
      expect(open).toBeVisible();
      fireEvent.click(open);
      await screen.findByText(/宛先または分岐元を確認できません/);
      expect(screen.queryByTestId("composer-submit-thread-1")).toBeNull();
      expect(open).toBeVisible();
      wrong = false;
      const panel = screen.getByLabelText("スレッドパネル");
      fireEvent.click(within(panel).getByRole("button", { name: "再取得" }));
      await screen.findByTestId("inline-thread-thread-1");
      expect(await screen.findByTestId("message-row-reply-1")).toBeVisible();
      expect(screen.getByTestId("conversation-readonly-thread-1")).toBeVisible();
    });
    it.each([true, false])(
      "pending latest never restores obsolete paging or a false current count; success=%s",
      async (ok) => {
        let n = 0,
          release!: (value: Response) => void,
          obsolete = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
          const url = String(input);
          if (url.includes("/members")) return jsonResponse({ members: MEMBERS });
          if (url.includes("/thread-replies")) {
            obsolete++;
            return jsonResponse({}, 500);
          }
          if (!url.includes("view=thread-index-v1")) return jsonResponse({}, 404);
          if (++n === 1) return listed(card("old"));
          if (n === 2)
            return new Promise<Response>((r) => {
              release = r;
            });
          return listed(card("recovered"));
        });
        render(<ThreadWorkspace>{list()}</ThreadWorkspace>);
        await screen.findByText("old");
        triggerAutoRefresh();
        await waitFor(() => expect(n).toBe(2));
        expect(screen.getByText("old")).toBeVisible();
        expect(screen.getByRole("button", { name: /進行中 —（前回 1）/ })).toBeVisible();
        expect(screen.queryByRole("button", { name: "さらに読み込む" })).toBeNull();
        await act(async () => release(ok ? listed(card("new")) : jsonResponse({}, 422)));
        expect(await screen.findByText(ok ? "new" : "old")).toBeVisible();
        if (!ok) {
          await screen.findByText(/一覧上限/);
          expect(screen.getByRole("button", { name: /進行中 —（前回 1）/ })).toBeVisible();
          retryReload();
        } else {
          triggerAutoRefresh();
        }
        await screen.findByText("recovered");
        expect(obsolete).toBe(0);
      },
    );
  });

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

  it("keeps S11 through mismatched origin, failed read, tab departure and retry (real detail)", async () => {
    const engine = createTestEngine("s11-real");
    enginesToStop.push(engine);
    let mode = "missing",
      indexReads = 0,
      detailReads = 0;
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
    const card: ThreadCard = {
      id: thread.id,
      parent_id: parent.id,
      root_id: "msg-root-1",
      project_id: "proj-alpha",
      project_name: "Alpha",
      title: "正しい題名",
      is_archived: 1,
      replies: 1,
      updated: "2026-12-15T02:00:00Z",
      excerpt: "公開済み返信",
      sender_type: "user",
      sender_member_id: null,
      actors: ["user"],
      started_at: null,
      state: "approval",
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("view=thread-index-v1")) {
        indexReads++;
        return jsonResponse({ version: 1, as_of: "2026-12-15T02:00:00Z", items: [card] });
      }
      if (url.includes("/members")) return jsonResponse({ members: MEMBERS, assignments: [] });
      if (url.includes("/projects")) return jsonResponse({ projects: PROJECTS });
      if (url.includes("conversations?project_id="))
        return jsonResponse({ conversations: [parent] });
      if (url.endsWith("/conversations/stream")) return jsonResponse(parent);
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
        detailReads++;
        if (mode === "offline") return jsonResponse({}, 503);
        return jsonResponse({
          ...thread,
          parent_conversation_id: mode === "missing" ? "other" : parent.id,
        });
      }
      if (url.endsWith("/stream/messages/msg-root-1"))
        return jsonResponse(
          makeMessage({ id: "msg-root-1", conversation_id: "stream", project_id: "proj-alpha" }),
        );
      if (url.includes("/thread-1/sync"))
        return jsonResponse(
          makeSyncResponse({
            conversation_id: "thread-1",
            boundary_seq: 1,
            applied_last_seq: 1,
            messages: [
              makeMessage({ id: "reply-1", conversation_id: "thread-1", project_id: "proj-alpha" }),
            ],
            job_snapshot: [makeJob({ message_id: "reply-1", status: "running" })],
          }),
        );
      return jsonResponse({ providers: [] });
    });
    renderWithRouter("/projects/proj-alpha", engine);
    await screen.findByTestId("message-row-msg-root-1");
    // U-12 追随：返信一覧は右パネル側へ移り中央タブに無いため、中央ペインの一覧表示はタブ状態（store）で切り替える。
    act(() => {
      conversationSessionStore.setActiveTab("proj-alpha", "replies");
    });
    const list = await screen.findAllByRole("region", { name: "全スレッド一覧" });
    const center = screen.getByRole("main");
    const mainList = list.find((e) => center.contains(e));
    if (!mainList) throw Error("center list missing");
    const contents = mainList.querySelector<HTMLDivElement>(".g3-items");
    if (!contents) throw Error("scroll list missing");
    const open = (await within(mainList).findByText("正しい題名")).closest("button");
    if (!open) throw Error("card missing");
    contents.scrollTop = 125;
    fireEvent.click(open);
    const panel = await screen.findByLabelText("スレッドパネル");
    await within(panel).findByText(/宛先または分岐元を確認できません/);
    expect(contents.scrollTop).toBe(125);
    expect(screen.queryByTestId("composer-submit-thread-1")).toBeNull();
    mode = "offline";
    fireEvent.click(within(panel).getByRole("button", { name: "再取得" }));
    await waitFor(() => expect(detailReads).toBe(2));
    await within(panel).findByText(/宛先または分岐元を確認できません/);
    fireEvent.click(within(panel).getByRole("button", { name: "一覧に戻る" }));
    fireEvent.click(screen.getByTestId("project-tab-documents"));
    expect(screen.getByTestId("project-tab-documents")).toHaveAttribute("aria-selected", "true");
    act(() => {
      conversationSessionStore.setActiveTab("proj-alpha", "replies");
    });
    mode = "found";
    fireEvent.click(await within(mainList).findByRole("button", { name: /正しい題名/ }));
    expect(await screen.findByTestId("inline-thread-thread-1")).toHaveTextContent("正しい題名");
    expect(await screen.findByTestId("message-row-reply-1")).toBeVisible();
    expect(screen.getByTestId("conversation-readonly-thread-1")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-submit-thread-1")).toBeNull();
    expect(screen.getByTestId("job-cancel-job-1")).toBeEnabled();
    expect(indexReads).toBeGreaterThanOrEqual(1);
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
      fireEvent.click(within(view).getByLabelText("宛先の選択"));
      fireEvent.click(await within(view).findByRole("checkbox", { name: "ボブ" }));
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

  it.each([true, false])(
    "R3 C: an embedded conversation respects its owner's confirmed archive state (%s)",
    async (archived) => {
      const engine = createTestEngine("mini-conflict");
      const enqueue = vi.spyOn(engine, "enqueue");
      const id = "conv-proj-alpha";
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
      renderInProviders(<WindowFixture conversationId={id} archived={archived} />, engine);
      const windowView = within(await screen.findByTestId(`conversation-view-${id}`));
      expect(await windowView.findByTestId(`conversation-readonly-${id}`)).toBeVisible();
      expect(windowView.queryByTestId(`composer-submit-${id}`)).toBeNull();
      expect(await windowView.findByTestId("message-row-msg-1")).toBeVisible();
      const cancel = windowView.getByTestId("job-cancel-job-1");
      expect(cancel).toBeEnabled();
      fireEvent.click(cancel);
      expect(await windowView.findByRole("button", { name: "操作結果を再照会" })).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "試験用状態を確定" }));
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

  it("R3 J: header never shows a syncing indicator while polling, and sync still applies updates", async () => {
    const engine = createTestEngine("no-header-syncing");
    enginesToStop.push(engine);
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    installMainRead(async () => {
      const n = ++reads;
      // 初回以降の読み取りを保留し、応答待ちポーリング中の「同期中」状態を保持する。
      if (n >= 2) await gate;
      return jsonResponse(
        makeSyncResponse({
          boundary_seq: n === 1 ? 1 : 2,
          applied_last_seq: n === 1 ? 1 : 2,
          job_snapshot: [
            makeJob(n === 1 ? {} : { status: "completed", result_message_id: "answer" }),
          ],
          messages:
            n === 1
              ? [makeMessage()]
              : [
                  makeMessage({
                    id: "answer",
                    server_seq: 2,
                    sender_type: "ai_member",
                    delivery_status: "completed",
                  }),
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
    // ポーリング読み取りが保留中＝同期中の状態であることを先に固定する。
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(conversationSession(engine, "conv-main").snapshot().isSyncing).toBe(true);
    // 同期中でも会話ヘッダーに「同期中…」を出さない（出入りでレイアウトがずれるため）。
    expect(screen.queryByText("同期中…")).toBeNull();
    // 同期自体は止めない：保留を解放すると回答が反映される。
    await act(async () => {
      release();
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.getByTestId("message-row-answer")).toBeVisible();
    expect(screen.queryByText("同期中…")).toBeNull();
  });

  describe("U-26③ スレッド永続化契約（fetch / Outbox 境界）", () => {
    function setupDialogAndMedia() {
      const media = Object.getOwnPropertyDescriptor(window, "matchMedia");
      const proto = HTMLDialogElement.prototype;
      const show = Object.getOwnPropertyDescriptor(proto, "showModal");
      const close = Object.getOwnPropertyDescriptor(proto, "close");
      const fallback = typeof proto.showModal !== "function" || typeof proto.close !== "function";
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: (query: string) => ({
          matches: false,
          media: query,
          addEventListener() {},
          removeEventListener() {},
          addListener() {},
          removeListener() {},
        }),
      });
      if (fallback) {
        Object.defineProperty(proto, "showModal", {
          configurable: true,
          value(this: HTMLDialogElement) {
            this.setAttribute("open", "");
          },
        });
        Object.defineProperty(proto, "close", {
          configurable: true,
          value(this: HTMLDialogElement) {
            this.removeAttribute("open");
            this.dispatchEvent(new Event("close"));
          },
        });
      }
      return () => {
        if (media) Object.defineProperty(window, "matchMedia", media);
        else delete (window as { matchMedia?: unknown }).matchMedia;
        if (fallback) {
          if (show) Object.defineProperty(proto, "showModal", show);
          else delete (proto as { showModal?: unknown }).showModal;
          if (close) Object.defineProperty(proto, "close", close);
          else delete (proto as { close?: unknown }).close;
        }
      };
    }

    function openThreadFromMenu(rowTestId: string) {
      const article = screen.getByTestId(rowTestId);
      const bubble = article.querySelector<HTMLElement>("[data-cv-bubble]");
      if (!bubble) throw new Error(`missing bubble for ${rowTestId}`);
      fireEvent.contextMenu(bubble);
      const dialog = screen.getByRole("dialog", { name: "メッセージの操作" });
      fireEvent.click(within(dialog).getByRole("button", { name: "スレッドで話す" }));
    }

    function selectStageOneRecipient(composer: HTMLElement, memberName: string) {
      const details = composer.querySelector("details.cv-picker");
      if (!details) throw new Error("missing recipient picker");
      details.setAttribute("open", "");
      fireEvent.click(within(composer).getByLabelText(memberName));
    }

    function setupPersistenceFetch(options?: {
      readonly createStatus?: number;
      readonly createThreadId?: string;
      readonly existingRootId?: string;
      readonly existingThreadId?: string;
      readonly onPostThread?: (body: unknown) => void;
    }) {
      const postThreads: { url: string; body: unknown }[] = [];
      const threadGets: string[] = [];
      const threadSyncs: string[] = [];
      const createdId = options?.createThreadId ?? "thread-created-1";
      let createStatus = options?.createStatus ?? 200;
      const existingRootId = options?.existingRootId;
      const existingThreadId = options?.existingThreadId ?? "thread-existing-1";
      let created = false;

      const mainMessages: ConfirmedMessage[] = [
        makeMessage({
          id: "msg-new",
          server_seq: 1,
          turn_seq: 1,
          content_md: "新規スレッド起点",
        }),
        ...(existingRootId
          ? [
              makeMessage({
                id: existingRootId,
                server_seq: 2,
                turn_seq: 2,
                content_md: "既存スレッド起点",
              }),
            ]
          : []),
      ];

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? "GET").toUpperCase();

        if (method === "POST" && url.includes("/api/v1/conversations/conv-main/threads")) {
          const parsedBody: unknown =
            typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
          postThreads.push({ url, body: parsedBody });
          options?.onPostThread?.(parsedBody);
          if (createStatus >= 400) {
            return jsonResponse(
              { error: "internal_error", message: "スレッド作成に失敗しました" },
              createStatus,
            );
          }
          created = true;
          return jsonResponse(
            makeConversationDetail({
              id: createdId,
              scope_type: "thread",
              parent_conversation_id: "conv-main",
              root_message_id: "msg-new",
              title: "確定スレッド",
              is_archived: 0,
            }),
          );
        }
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
              conversation_id: "conv-main",
              boundary_seq: mainMessages.length,
              applied_last_seq: mainMessages.length,
              messages: mainMessages,
              thread_reply_counts: existingRootId
                ? [
                    {
                      conversation_id: existingThreadId,
                      root_message_id: existingRootId,
                      reply_count: 1,
                    },
                  ]
                : [],
            }),
          );
        }
        if (url.endsWith(`/api/v1/conversations/${createdId}`)) {
          threadGets.push(url);
          if (!created) return jsonResponse({ error: "not_found" }, 404);
          return jsonResponse(
            makeConversationDetail({
              id: createdId,
              scope_type: "thread",
              parent_conversation_id: "conv-main",
              root_message_id: "msg-new",
              title: "確定スレッド",
              is_archived: 0,
            }),
          );
        }
        if (url.includes(`/api/v1/conversations/${createdId}/sync`)) {
          threadSyncs.push(url);
          return jsonResponse(
            makeSyncResponse({
              conversation_id: createdId,
              boundary_seq: 0,
              applied_last_seq: 0,
              messages: [],
            }),
          );
        }
        if (existingRootId && url.endsWith(`/api/v1/conversations/${existingThreadId}`)) {
          threadGets.push(url);
          return jsonResponse(
            makeConversationDetail({
              id: existingThreadId,
              scope_type: "thread",
              parent_conversation_id: "conv-main",
              root_message_id: existingRootId,
              title: "既存スレッド",
              is_archived: 0,
            }),
          );
        }
        if (existingRootId && url.includes(`/api/v1/conversations/${existingThreadId}/sync`)) {
          threadSyncs.push(url);
          return jsonResponse(
            makeSyncResponse({
              conversation_id: existingThreadId,
              boundary_seq: 1,
              applied_last_seq: 1,
              messages: [
                makeMessage({
                  id: "th-existing-msg-1",
                  conversation_id: existingThreadId,
                  server_seq: 1,
                  turn_seq: 1,
                  content_md: "既存の返信",
                }),
              ],
            }),
          );
        }
        if (url.includes("/api/v1/conversations/pending")) {
          threadGets.push(url);
          return jsonResponse({ error: "must_not_fetch_pending" }, 500);
        }
        return jsonResponse({}, 404);
      });

      return {
        postThreads,
        threadGets,
        threadSyncs,
        setCreateStatus: (status: number) => {
          createStatus = status;
        },
      };
    }

    beforeEach(() => {
      window.localStorage.clear();
      conversationSessionStore.resetForTest();
    });

    it("1. メニューから開いて未送信で閉じると POST /threads は0回で下書きとローカル状態が破棄される", async () => {
      const restore = setupDialogAndMedia();
      try {
        const net = setupPersistenceFetch();
        const engine = createTestEngine("u26-unsent-close");
        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");

        const pendingThread = await screen.findByTestId("inline-thread-pending-msg-new");
        expect(pendingThread.closest(".g3-host")).not.toBeNull();
        const detailWrapper = pendingThread.closest("[data-g3-parent]");
        expect(detailWrapper).toHaveAttribute("data-g3-verified", "false");
        expect(detailWrapper).not.toHaveAttribute("data-g3-thread");

        // 未確定の間は起点発言とコンポーザだけを表示し、詳細取得も同期セッションも開始しない
        expect(within(pendingThread).getByTestId("thread-origin-msg-new")).toBeVisible();
        const input = within(pendingThread).getByTestId("composer-input-pending-msg-new");
        expect(pendingThread.querySelector("[data-sync-viewport]")).toBeNull();
        expect(net.postThreads).toHaveLength(0);
        expect(net.threadGets).toHaveLength(0);
        expect(net.threadSyncs).toHaveLength(0);

        const composer = within(pendingThread).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(input, { target: { value: "未送信の下書き" } });
        selectStageOneRecipient(composer, "ボブ");
        expect(
          window.localStorage.getItem("ai_chat_app:v1:expanded_threads") ?? "{}",
        ).not.toContain("msg-new");

        fireEvent.click(within(pendingThread).getByRole("button", { name: "スレッドを閉じる" }));
        await waitFor(() =>
          expect(screen.queryByTestId("inline-thread-pending-msg-new")).toBeNull(),
        );
        expect(net.postThreads).toHaveLength(0);
        expect(conversationSessionStore.getViewState("conv-main").expandedThreads).toEqual({});

        // 再オープン時は未送信の下書きも破棄されている
        openThreadFromMenu("message-row-msg-new");
        const reopened = await screen.findByTestId("inline-thread-pending-msg-new");
        expect(within(reopened).getByTestId("composer-input-pending-msg-new")).toHaveValue("");
        expect(net.postThreads).toHaveLength(0);
      } finally {
        restore();
      }
    });

    it("2. 初回送信の瞬間にだけ POST /threads が1回走り、その後で発言が実スレッドへ送信される", async () => {
      const restore = setupDialogAndMedia();
      try {
        const events: string[] = [];
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        const net = setupPersistenceFetch({
          createThreadId: "thread-real-2",
          onPostThread: () => events.push("post-thread"),
        });
        const engine = createTestEngine("u26-first-send", {
          sendMessage: async (conversationId, payload) => {
            events.push(`send:${conversationId}`);
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-1",
                conversation_id: conversationId,
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        });
        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");

        const pendingThread = await screen.findByTestId("inline-thread-pending-msg-new");
        const composer = within(pendingThread).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(within(composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "最初の返信" },
        });
        selectStageOneRecipient(composer, "ボブ");
        expect(net.postThreads).toHaveLength(0);

        fireEvent.click(within(composer).getByTestId("composer-submit-pending-msg-new"));

        await waitFor(() => expect(sentMessages).toHaveLength(1));
        expect(net.postThreads).toHaveLength(1);
        expect(net.postThreads[0]?.body).toEqual({ root_message_id: "msg-new" });
        expect(events).toEqual(["post-thread", "send:thread-real-2"]);
        expect(sentMessages[0]).toEqual({
          conversation_id: "thread-real-2",
          content_md: "最初の返信",
        });

        const confirmed = await screen.findByTestId("inline-thread-thread-real-2");
        await waitFor(() => expect(confirmed).toHaveAttribute("data-thread-ready", "true"));
        expect(confirmed.closest("[data-g3-thread]")).toHaveAttribute(
          "data-g3-thread",
          "thread-real-2",
        );
        expect(within(confirmed).getByTestId("composer-input-thread-real-2")).toHaveValue("");
      } finally {
        restore();
      }
    });

    it("3. 作成成功・送信失敗後の再試行では確定済み実スレッドIDを再利用し POST /threads は増えない", async () => {
      const restore = setupDialogAndMedia();
      try {
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        const net = setupPersistenceFetch({ createThreadId: "thread-real-3" });
        const engine = createTestEngine("u26-retry-after-enqueue-fail", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-3",
                conversation_id: conversationId,
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        });
        const realEnqueue = engine.enqueue.bind(engine);
        const enqueueSpy = vi
          .spyOn(engine, "enqueue")
          .mockResolvedValueOnce({ ok: false, error: "lock_unavailable", message: "一時保存失敗" })
          .mockImplementation((req) => realEnqueue(req));

        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");

        const pendingThread = await screen.findByTestId("inline-thread-pending-msg-new");
        const composer = within(pendingThread).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(within(composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "再試行する本文" },
        });
        selectStageOneRecipient(composer, "ボブ");
        fireEvent.click(within(composer).getByTestId("composer-submit-pending-msg-new"));

        const confirmed = await screen.findByTestId("inline-thread-thread-real-3");
        await waitFor(() => expect(confirmed).toHaveAttribute("data-thread-ready", "true"));
        expect(net.postThreads).toHaveLength(1);
        expect(enqueueSpy).toHaveBeenCalledTimes(1);
        expect(
          within(confirmed).getByTestId("composer-save-error-thread-real-3"),
        ).toHaveTextContent("一時保存失敗");
        expect(within(confirmed).getByTestId("composer-input-thread-real-3")).toHaveValue(
          "再試行する本文",
        );

        fireEvent.click(within(confirmed).getByRole("button", { name: "再試行" }));
        await waitFor(() => expect(sentMessages).toHaveLength(1));
        expect(net.postThreads).toHaveLength(1);
        expect(sentMessages[0]).toEqual({
          conversation_id: "thread-real-3",
          content_md: "再試行する本文",
        });
      } finally {
        restore();
      }
    });

    it("4. 既存スレッド（threadReplyCounts あり）の開閉は POST /threads なしで従来どおり開く", async () => {
      const restore = setupDialogAndMedia();
      try {
        const net = setupPersistenceFetch({
          existingRootId: "msg-existing",
          existingThreadId: "thread-existing-4",
        });
        const engine = createTestEngine("u26-existing-thread");
        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("thread-toggle-msg-existing");
        openThreadFromMenu("message-row-msg-existing");

        const existing = await screen.findByTestId("inline-thread-thread-existing-4");
        await waitFor(() => expect(existing).toHaveAttribute("data-thread-ready", "true"));
        expect(await within(existing).findByTestId("message-row-th-existing-msg-1")).toBeVisible();
        expect(net.postThreads).toHaveLength(0);

        fireEvent.click(within(existing).getByRole("button", { name: "スレッドを閉じる" }));
        await waitFor(() =>
          expect(screen.queryByTestId("inline-thread-thread-existing-4")).toBeNull(),
        );
        expect(net.postThreads).toHaveLength(0);
      } finally {
        restore();
      }
    });

    it("5. スレッド作成失敗時は送信せずエラー表示と下書き保持を行い、再送で作成・送信できる", async () => {
      const restore = setupDialogAndMedia();
      try {
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        const net = setupPersistenceFetch({
          createStatus: 500,
          createThreadId: "thread-real-5",
        });
        const engine = createTestEngine("u26-create-failure", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-5",
                conversation_id: conversationId,
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        });
        const enqueueSpy = vi.spyOn(engine, "enqueue");

        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");

        const pendingThread = await screen.findByTestId("inline-thread-pending-msg-new");
        const composer = within(pendingThread).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(within(composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "作成失敗時の下書き" },
        });
        selectStageOneRecipient(composer, "ボブ");
        fireEvent.click(within(composer).getByTestId("composer-submit-pending-msg-new"));

        await waitFor(() =>
          expect(
            within(pendingThread).getByTestId("composer-save-error-pending-msg-new"),
          ).toHaveTextContent("スレッド作成に失敗しました"),
        );
        expect(net.postThreads).toHaveLength(1);
        expect(enqueueSpy).not.toHaveBeenCalled();
        expect(sentMessages).toHaveLength(0);
        expect(within(pendingThread).getByTestId("composer-input-pending-msg-new")).toHaveValue(
          "作成失敗時の下書き",
        );

        net.setCreateStatus(200);
        fireEvent.click(within(pendingThread).getByRole("button", { name: "再試行" }));

        await waitFor(() => expect(sentMessages).toHaveLength(1));
        expect(net.postThreads).toHaveLength(2);
        expect(sentMessages[0]).toEqual({
          conversation_id: "thread-real-5",
          content_md: "作成失敗時の下書き",
        });
      } finally {
        restore();
      }
    });

    it("6. 遅延 POST /threads 中は閉じる・切替を止め、空スレッドと本文喪失を防ぐ", async () => {
      const restore = setupDialogAndMedia();
      let releasePost: (() => void) | undefined;
      try {
        const postGate = new Promise<void>((resolve) => {
          releasePost = resolve;
        });
        let postCount = 0;
        let created = false;
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST" && url.includes("/api/v1/conversations/conv-main/threads")) {
            postCount++;
            await postGate;
            created = true;
            return jsonResponse(
              makeConversationDetail({
                id: "thread-delayed-1",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "遅延作成スレッド",
                is_archived: 0,
              }),
            );
          }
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
          if (url.includes("/api/v1/projects")) return jsonResponse({ projects: PROJECTS });
          if (url.includes("/api/v1/members")) return jsonResponse({ members: MEMBERS });
          if (url.includes("/api/v1/conversations/conv-main/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "conv-main",
                boundary_seq: 2,
                applied_last_seq: 2,
                messages: [
                  makeMessage({
                    id: "msg-new",
                    server_seq: 1,
                    turn_seq: 1,
                    content_md: "新規スレッド起点",
                  }),
                  makeMessage({
                    id: "msg-other",
                    server_seq: 2,
                    turn_seq: 2,
                    content_md: "別メッセージ起点",
                  }),
                ],
              }),
            );
          }
          if (url.endsWith("/api/v1/conversations/thread-delayed-1")) {
            if (!created) return jsonResponse({ error: "not_found" }, 404);
            return jsonResponse(
              makeConversationDetail({
                id: "thread-delayed-1",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "遅延作成スレッド",
                is_archived: 0,
              }),
            );
          }
          if (url.includes("/api/v1/conversations/thread-delayed-1/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "thread-delayed-1",
                boundary_seq: 0,
                applied_last_seq: 0,
                messages: [],
              }),
            );
          }
          return jsonResponse({}, 404);
        });
        const engine = createTestEngine("u26-delayed-close", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-delayed",
                conversation_id: conversationId,
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        });
        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const pendingThread = await screen.findByTestId("inline-thread-pending-msg-new");
        const composer = within(pendingThread).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(within(composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "遅延作成でも送られる本文" },
        });
        selectStageOneRecipient(composer, "ボブ");
        fireEvent.click(within(composer).getByTestId("composer-submit-pending-msg-new"));

        await waitFor(() => expect(postCount).toBe(1));
        const closeBtn = within(pendingThread).getByRole("button", { name: "スレッドを閉じる" });
        expect(closeBtn).toBeDisabled();
        fireEvent.click(closeBtn);
        expect(screen.getByTestId("inline-thread-pending-msg-new")).toBeVisible();

        // 他面への切替（別メッセージでスレッドを開く）も作成待ち中は止める
        openThreadFromMenu("message-row-msg-other");
        expect(screen.getByTestId("inline-thread-pending-msg-new")).toBeVisible();
        expect(screen.queryByTestId("inline-thread-pending-msg-other")).toBeNull();
        expect(
          within(screen.getByLabelText("スレッドパネル")).getByRole("alert"),
        ).toHaveTextContent(/スレッド作成中/);

        await act(async () => releasePost?.());
        await waitFor(() => expect(sentMessages).toHaveLength(1), { timeout: 5000 });
        expect(postCount).toBe(1);
        expect(sentMessages[0]).toEqual({
          conversation_id: "thread-delayed-1",
          content_md: "遅延作成でも送られる本文",
        });
        const confirmed = await screen.findByTestId("inline-thread-thread-delayed-1");
        await waitFor(() => expect(confirmed).toHaveAttribute("data-thread-ready", "true"));
        expect(within(confirmed).getByTestId("composer-input-thread-delayed-1")).toHaveValue("");
      } finally {
        releasePost?.();
        restore();
      }
    }, 15000);

    it("7. 閉じて同じ起点を開き直しても、古い作成POSTは新しい編集面を昇格させない", async () => {
      const restore = setupDialogAndMedia();
      let releaseStalePost: (() => void) | undefined;
      try {
        const staleGate = new Promise<void>((resolve) => {
          releaseStalePost = resolve;
        });
        let postCount = 0;
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST" && url.includes("/api/v1/conversations/conv-main/threads")) {
            postCount++;
            await staleGate;
            return jsonResponse(
              makeConversationDetail({
                id: "thread-stale-1",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "古い要求のスレッド",
                is_archived: 0,
              }),
            );
          }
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
          if (url.includes("/api/v1/projects")) return jsonResponse({ projects: PROJECTS });
          if (url.includes("/api/v1/members")) return jsonResponse({ members: MEMBERS });
          if (url.includes("/api/v1/conversations/conv-main/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "conv-main",
                boundary_seq: 1,
                applied_last_seq: 1,
                messages: [
                  makeMessage({
                    id: "msg-new",
                    server_seq: 1,
                    turn_seq: 1,
                    content_md: "新規スレッド起点",
                  }),
                ],
              }),
            );
          }
          return jsonResponse({}, 404);
        });
        const engine = createTestEngine("u26-stale-reopen", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-stale",
                conversation_id: conversationId,
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        });
        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const firstPending = await screen.findByTestId("inline-thread-pending-msg-new");
        const firstComposer = within(firstPending).getByTestId(
          "conversation-composer-pending-msg-new",
        );
        fireEvent.change(within(firstComposer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "古いセッションの本文" },
        });
        selectStageOneRecipient(firstComposer, "ボブ");
        fireEvent.click(within(firstComposer).getByTestId("composer-submit-pending-msg-new"));
        await waitFor(() => expect(postCount).toBe(1));

        // ストア経由で強制的に閉じて同じ起点を開き直す（別セッション）
        act(() => {
          conversationSessionStore.collapseThread("conv-main", "msg-new");
        });
        await waitFor(() =>
          expect(screen.queryByTestId("inline-thread-pending-msg-new")).toBeNull(),
        );
        openThreadFromMenu("message-row-msg-new");
        const reopened = await screen.findByTestId("inline-thread-pending-msg-new");
        const reopenedInput = within(reopened).getByTestId("composer-input-pending-msg-new");
        expect(reopenedInput).toHaveValue("");
        fireEvent.change(reopenedInput, { target: { value: "新しいセッションの下書き" } });

        await act(async () => releaseStalePost?.());
        await waitFor(
          () =>
            expect(conversationSessionStore.isPendingThreadSubmitting("conv-main", "msg-new")).toBe(
              false,
            ),
          { timeout: 5000 },
        );

        // 新しい編集面は昇格せず、下書きを保持し、自動送信もしない
        expect(screen.getByTestId("inline-thread-pending-msg-new")).toBeVisible();
        expect(screen.queryByTestId("inline-thread-thread-stale-1")).toBeNull();
        expect(within(reopened).getByTestId("composer-input-pending-msg-new")).toHaveValue(
          "新しいセッションの下書き",
        );
        expect(sentMessages).toHaveLength(0);
        // 古い要求の本文・宛先は回復先（thread-stale-1）に保持される
        const recovery = conversationSessionStore.getViewState("thread-stale-1").composerDraft;
        expect(recovery.content).toBe("古いセッションの本文");
        expect(recovery.recipientMemberIds).toEqual(["mem-ai-2"]);
        expect(recovery.saveError).toMatch(/編集状態が変わった/);
      } finally {
        releaseStalePost?.();
        restore();
      }
    }, 15000);

    it("8. 既存の実IDスレッドの下書き／送信ロックと競合した場合、既存本文・宛先を上書きしない", async () => {
      const restore = setupDialogAndMedia();
      try {
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        const net = setupPersistenceFetch({ createThreadId: "thread-conflict-1" });
        const engine = createTestEngine("u26-real-conflict", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-conflict",
                conversation_id: conversationId,
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        });
        // 既存スレッド側に未送信下書き・宛先を事前配置
        conversationSessionStore.setComposerDraft("thread-conflict-1", {
          content: "既存スレッドの大切な下書き",
          recipientMemberIds: ["mem-ai-1"],
          saveError: null,
        });

        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const pendingThread = await screen.findByTestId("inline-thread-pending-msg-new");
        const composer = within(pendingThread).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(within(composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "新規側の本文" },
        });
        selectStageOneRecipient(composer, "ボブ");
        fireEvent.click(within(composer).getByTestId("composer-submit-pending-msg-new"));

        await waitFor(() =>
          expect(
            within(pendingThread).getByTestId("composer-save-error-pending-msg-new"),
          ).toHaveTextContent(/未送信の下書き/),
        );
        expect(net.postThreads).toHaveLength(1);
        expect(sentMessages).toHaveLength(0);
        expect(screen.getByTestId("inline-thread-pending-msg-new")).toBeVisible();
        expect(screen.queryByTestId("inline-thread-thread-conflict-1")).toBeNull();
        // 既存実IDスレッドの本文・宛先は上書きされない
        expect(conversationSessionStore.getViewState("thread-conflict-1").composerDraft).toEqual({
          content: "既存スレッドの大切な下書き",
          recipientMemberIds: ["mem-ai-1"],
          saveError: null,
          saveOutcomeUnknown: false,
        });
        // 新規側の本文・宛先も保持される
        expect(
          conversationSessionStore.getPendingThreadDraft("conv-main", "msg-new"),
        ).toMatchObject({
          content: "新規側の本文",
          recipientMemberIds: ["mem-ai-2"],
        });

        // 既存下書きを空にした状態で送信ロック競合を発生させる
        conversationSessionStore.setComposerDraft("thread-conflict-1", {
          content: "",
          recipientMemberIds: [],
          saveError: null,
        });
        const releaseRealLock = conversationSessionStore.beginSend("thread-conflict-1");
        expect(releaseRealLock).not.toBeNull();
        try {
          fireEvent.click(within(pendingThread).getByRole("button", { name: "再試行" }));
          await waitFor(() =>
            expect(
              within(pendingThread).getByTestId("composer-save-error-pending-msg-new"),
            ).toHaveTextContent(/別の表示で送信中/),
          );
          expect(screen.getByTestId("inline-thread-pending-msg-new")).toBeVisible();
          expect(screen.queryByTestId("inline-thread-thread-conflict-1")).toBeNull();
          expect(sentMessages).toHaveLength(0);
          expect(
            conversationSessionStore.getPendingThreadDraft("conv-main", "msg-new"),
          ).toMatchObject({
            content: "新規側の本文",
            recipientMemberIds: ["mem-ai-2"],
          });
          expect(conversationSessionStore.getViewState("thread-conflict-1").composerDraft).toEqual({
            content: "",
            recipientMemberIds: [],
            saveError: null,
            saveOutcomeUnknown: false,
          });
        } finally {
          releaseRealLock?.();
        }
      } finally {
        restore();
      }
    });

    it("9. 展開済みだが見えていないスレッドをメニューから再表示でき、表示中は閉じず下書きを維持する", async () => {
      const restore = setupDialogAndMedia();
      try {
        const net = setupPersistenceFetch({
          existingRootId: "msg-existing",
          existingThreadId: "thread-recall-1",
        });
        const engine = createTestEngine("u26-hidden-thread-recall");
        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("thread-toggle-msg-existing");
        openThreadFromMenu("message-row-msg-existing");
        const existing = await screen.findByTestId("inline-thread-thread-recall-1");
        await waitFor(() => expect(existing).toHaveAttribute("data-thread-ready", "true"));

        const input = within(existing).getByTestId("composer-input-thread-recall-1");
        fireEvent.change(input, { target: { value: "残件2の下書き" } });

        // 既に表示中にメニューから「スレッドで話す」を選んでも閉じない
        openThreadFromMenu("message-row-msg-existing");
        expect(screen.getByTestId("inline-thread-thread-recall-1")).toBeVisible();
        expect(within(existing).getByTestId("composer-input-thread-recall-1")).toHaveValue(
          "残件2の下書き",
        );

        // 一覧タブへ切り替えると隠れるが、メニューから再表示でき下書きが維持される
        const panel = screen.getByLabelText("スレッドパネル");
        fireEvent.click(within(panel).getByRole("button", { name: "← 一覧へ" }));
        expect(existing).not.toBeVisible();
        openThreadFromMenu("message-row-msg-existing");
        expect(existing).toBeVisible();
        expect(within(existing).getByTestId("composer-input-thread-recall-1")).toHaveValue(
          "残件2の下書き",
        );

        // ボードタブへ切り替えた後も同様にメニューから再表示でき下書きが維持される
        fireEvent.click(within(panel).getByRole("button", { name: /^ボード$/ }));
        expect(existing).not.toBeVisible();
        openThreadFromMenu("message-row-msg-existing");
        expect(existing).toBeVisible();
        expect(within(existing).getByTestId("composer-input-thread-recall-1")).toHaveValue(
          "残件2の下書き",
        );

        // 明示の入口（toggle）は従来どおり閉じる
        fireEvent.click(screen.getByTestId("thread-toggle-msg-existing"));
        await waitFor(() =>
          expect(screen.queryByTestId("inline-thread-thread-recall-1")).toBeNull(),
        );
        expect(net.postThreads).toHaveLength(0);
      } finally {
        restore();
      }
    }, 15000);

    it("10. 世代変化と実ID側の既存下書き／送信ロックが重なっても両方残り、重複送信せず回復先から再開できる", async () => {
      const restore = setupDialogAndMedia();
      let releaseStalePost: (() => void) | undefined;
      let releaseRealLock: (() => void) | null = null;
      try {
        const staleGate = new Promise<void>((resolve) => {
          releaseStalePost = resolve;
        });
        let postCount = 0;
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST" && url.includes("/api/v1/conversations/conv-main/threads")) {
            postCount++;
            await staleGate;
            return jsonResponse(
              makeConversationDetail({
                id: "thread-stale-conflict-1",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "競合回復スレッド",
                is_archived: 0,
              }),
            );
          }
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
          if (url.includes("/api/v1/projects")) return jsonResponse({ projects: PROJECTS });
          if (url.includes("/api/v1/members")) return jsonResponse({ members: MEMBERS });
          if (url.includes("/api/v1/conversations/conv-main/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "conv-main",
                boundary_seq: 1,
                applied_last_seq: 1,
                messages: [
                  makeMessage({
                    id: "msg-new",
                    server_seq: 1,
                    turn_seq: 1,
                    content_md: "新規スレッド起点",
                  }),
                ],
              }),
            );
          }
          if (url.endsWith("/api/v1/conversations/thread-stale-conflict-1")) {
            return jsonResponse(
              makeConversationDetail({
                id: "thread-stale-conflict-1",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "競合回復スレッド",
                is_archived: 0,
              }),
            );
          }
          if (url.includes("/api/v1/conversations/thread-stale-conflict-1/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "thread-stale-conflict-1",
                boundary_seq: 0,
                applied_last_seq: 0,
                messages: [],
              }),
            );
          }
          return jsonResponse({}, 404);
        });
        const engine = createTestEngine("u26-stale-real-conflict", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-stale-conflict",
                conversation_id: conversationId,
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        });
        const enqueueSpy = vi.spyOn(engine, "enqueue");

        // 実ID側に既存下書きと送信ロックを事前配置
        conversationSessionStore.setComposerDraft("thread-stale-conflict-1", {
          content: "実ID側の既存本文",
          recipientMemberIds: ["mem-ai-1"],
          saveError: null,
        });
        releaseRealLock = conversationSessionStore.beginSend("thread-stale-conflict-1");
        expect(releaseRealLock).not.toBeNull();

        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const firstPending = await screen.findByTestId("inline-thread-pending-msg-new");
        const firstComposer = within(firstPending).getByTestId(
          "conversation-composer-pending-msg-new",
        );
        fireEvent.change(within(firstComposer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "古いセッションの本文" },
        });
        selectStageOneRecipient(firstComposer, "ボブ");
        fireEvent.click(within(firstComposer).getByTestId("composer-submit-pending-msg-new"));
        await waitFor(() => expect(postCount).toBe(1));

        // 作成POST中に閉じて開き直す（別セッション）
        act(() => {
          conversationSessionStore.collapseThread("conv-main", "msg-new");
        });
        await waitFor(() =>
          expect(screen.queryByTestId("inline-thread-pending-msg-new")).toBeNull(),
        );
        openThreadFromMenu("message-row-msg-new");
        const reopened = await screen.findByTestId("inline-thread-pending-msg-new");
        fireEvent.change(within(reopened).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "新しいセッションの下書き" },
        });

        await act(async () => releaseStalePost?.());
        await waitFor(
          () =>
            expect(conversationSessionStore.isPendingThreadSubmitting("conv-main", "msg-new")).toBe(
              false,
            ),
          { timeout: 5000 },
        );

        // 旧本文は専用回復レコードへ保持され、実IDの既存下書き・ロック・新セッション下書きをすべて保持
        expect(enqueueSpy).not.toHaveBeenCalled();
        expect(sentMessages).toHaveLength(0);
        expect(
          conversationSessionStore.getViewState("thread-stale-conflict-1").composerDraft,
        ).toEqual({
          content: "実ID側の既存本文",
          recipientMemberIds: ["mem-ai-1"],
          saveError: null,
          saveOutcomeUnknown: false,
        });
        expect(conversationSessionStore.isSubmitting("thread-stale-conflict-1")).toBe(true);
        expect(within(reopened).getByTestId("composer-input-pending-msg-new")).toHaveValue(
          "新しいセッションの下書き",
        );

        const recoveries = conversationSessionStore.getPendingSendRecoveries("conv-main");
        expect(recoveries).toHaveLength(1);
        expect(recoveries[0]).toMatchObject({
          parentConversationId: "conv-main",
          rootMessageId: "msg-new",
          threadConversationId: "thread-stale-conflict-1",
          content: "古いセッションの本文",
          recipientMemberIds: ["mem-ai-2"],
        });

        const recoveryRegion = await screen.findByTestId("pending-send-recoveries");
        expect(recoveryRegion).toHaveTextContent("古いセッションの本文");
        expect(recoveryRegion).toHaveTextContent("競合回復スレッド");
        expect(recoveryRegion).toHaveTextContent("ボブ");

        // ロック中は再開を拒否し、実ID・新セッション・回復レコードをすべて保持
        const resumeBtn = within(recoveryRegion).getByRole("button", { name: "確認して再開" });
        fireEvent.click(resumeBtn);
        expect(within(recoveryRegion).getByRole("status")).toHaveTextContent(/送信中/);
        expect(conversationSessionStore.getPendingSendRecoveries("conv-main")).toHaveLength(1);
        expect(
          conversationSessionStore.getViewState("thread-stale-conflict-1").composerDraft.content,
        ).toBe("実ID側の既存本文");

        // ロック解除後も実IDに既存下書きがある間は再開を拒否
        act(() => {
          releaseRealLock?.();
          releaseRealLock = null;
        });
        fireEvent.click(resumeBtn);
        expect(within(recoveryRegion).getByRole("status")).toHaveTextContent(/未送信の下書き/);
        expect(
          conversationSessionStore.getViewState("thread-stale-conflict-1").composerDraft.content,
        ).toBe("実ID側の既存本文");
        expect(conversationSessionStore.getPendingSendRecoveries("conv-main")).toHaveLength(1);

        // 実IDと新セッションを整理してから再開すると、作成POSTを増やさず実IDへ直接結び付く
        act(() => {
          conversationSessionStore.setComposerDraft("thread-stale-conflict-1", {
            content: "",
            recipientMemberIds: [],
            saveError: null,
          });
          conversationSessionStore.collapseThread("conv-main", "msg-new");
        });
        fireEvent.click(resumeBtn);
        const confirmed = await screen.findByTestId("inline-thread-thread-stale-conflict-1");
        await waitFor(() => expect(confirmed).toHaveAttribute("data-thread-ready", "true"));
        expect(postCount).toBe(1);
        expect(sentMessages).toHaveLength(0);
        expect(within(confirmed).getByTestId("composer-input-thread-stale-conflict-1")).toHaveValue(
          "古いセッションの本文",
        );
        expect(
          conversationSessionStore.getViewState("thread-stale-conflict-1").composerDraft
            .recipientMemberIds,
        ).toEqual(["mem-ai-2"]);
        // 明示的に破棄するまでは回復レコードを残す
        expect(conversationSessionStore.getPendingSendRecoveries("conv-main")).toHaveLength(1);
        fireEvent.click(within(recoveryRegion).getByRole("button", { name: "破棄" }));
        expect(conversationSessionStore.getPendingSendRecoveries("conv-main")).toHaveLength(0);
        expect(screen.queryByTestId("pending-send-recoveries")).toBeNull();
      } finally {
        releaseStalePost?.();
        releaseRealLock?.();
        restore();
      }
    }, 15000);

    it("11. 作成成功後にロック取得失敗で止まった場合、回復先から再開しても作成POSTの総数は増えない", async () => {
      const restore = setupDialogAndMedia();
      let releaseRealLock: (() => void) | null = null;
      try {
        const net = setupPersistenceFetch({ createThreadId: "thread-lock-recovery-1" });
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        const engine = createTestEngine("u26-lock-recovery-resume", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-lock-rec",
                conversation_id: conversationId,
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        });
        releaseRealLock = conversationSessionStore.beginSend("thread-lock-recovery-1");
        expect(releaseRealLock).not.toBeNull();

        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const pendingThread = await screen.findByTestId("inline-thread-pending-msg-new");
        const composer = within(pendingThread).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(within(composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "ロック失敗後の回復本文" },
        });
        selectStageOneRecipient(composer, "ボブ");
        fireEvent.click(within(composer).getByTestId("composer-submit-pending-msg-new"));

        await waitFor(() =>
          expect(
            within(pendingThread).getByTestId("composer-save-error-pending-msg-new"),
          ).toHaveTextContent(/別の表示で送信中/),
        );
        expect(net.postThreads).toHaveLength(1);
        expect(sentMessages).toHaveLength(0);

        const recoveryRegion = await screen.findByTestId("pending-send-recoveries");
        expect(recoveryRegion).toHaveTextContent("確定済みスレッド：確定スレッド");
        expect(recoveryRegion).toHaveTextContent("ロック失敗後の回復本文");

        // ロック中は再開できない
        const resumeBtn = within(recoveryRegion).getByRole("button", { name: "確認して再開" });
        fireEvent.click(resumeBtn);
        expect(within(recoveryRegion).getByRole("status")).toHaveTextContent(/送信中/);
        expect(net.postThreads).toHaveLength(1);

        // ロック解除後に回復先から再開すると作成POSTなしで実スレッドへ直結し送信できる
        act(() => {
          releaseRealLock?.();
          releaseRealLock = null;
        });
        fireEvent.click(resumeBtn);
        const confirmed = await screen.findByTestId("inline-thread-thread-lock-recovery-1");
        await waitFor(() => expect(confirmed).toHaveAttribute("data-thread-ready", "true"));
        expect(net.postThreads).toHaveLength(1);
        expect(sentMessages).toHaveLength(0);
        expect(within(confirmed).getByTestId("composer-input-thread-lock-recovery-1")).toHaveValue(
          "ロック失敗後の回復本文",
        );

        fireEvent.click(within(confirmed).getByTestId("composer-submit-thread-lock-recovery-1"));
        await waitFor(() => expect(sentMessages).toHaveLength(1));
        expect(net.postThreads).toHaveLength(1);
        expect(sentMessages[0]).toEqual({
          conversation_id: "thread-lock-recovery-1",
          content_md: "ロック失敗後の回復本文",
        });
        expect(conversationSessionStore.getPendingSendRecoveries("conv-main")).toHaveLength(1);
        fireEvent.click(within(recoveryRegion).getByRole("button", { name: "破棄" }));
        expect(conversationSessionStore.getPendingSendRecoveries("conv-main")).toHaveLength(0);
      } finally {
        releaseRealLock?.();
        restore();
      }
    }, 15000);

    it("12. 作成POST失敗と世代変化が重なっても確定実IDなしで本文・宛先が専用レコードに残る", async () => {
      const restore = setupDialogAndMedia();
      let releaseFailedPost: (() => void) | undefined;
      try {
        const failGate = new Promise<void>((resolve) => {
          releaseFailedPost = resolve;
        });
        let postCount = 0;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST" && url.includes("/api/v1/conversations/conv-main/threads")) {
            postCount++;
            await failGate;
            return jsonResponse({ error: "internal_error", message: "作成失敗" }, 500);
          }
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
          if (url.includes("/api/v1/projects")) return jsonResponse({ projects: PROJECTS });
          if (url.includes("/api/v1/members")) return jsonResponse({ members: MEMBERS });
          if (url.includes("/api/v1/conversations/conv-main/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "conv-main",
                boundary_seq: 1,
                applied_last_seq: 1,
                messages: [
                  makeMessage({
                    id: "msg-new",
                    server_seq: 1,
                    turn_seq: 1,
                    content_md: "新規スレッド起点",
                  }),
                ],
              }),
            );
          }
          return jsonResponse({}, 404);
        });
        const engine = createTestEngine("u26-create-fail-stale");
        const enqueueSpy = vi.spyOn(engine, "enqueue");

        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const firstPending = await screen.findByTestId("inline-thread-pending-msg-new");
        const firstComposer = within(firstPending).getByTestId(
          "conversation-composer-pending-msg-new",
        );
        fireEvent.change(within(firstComposer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "作成失敗で残すべき本文" },
        });
        selectStageOneRecipient(firstComposer, "ボブ");
        fireEvent.click(within(firstComposer).getByTestId("composer-submit-pending-msg-new"));
        await waitFor(() => expect(postCount).toBe(1));

        act(() => {
          conversationSessionStore.collapseThread("conv-main", "msg-new");
        });
        await waitFor(() =>
          expect(screen.queryByTestId("inline-thread-pending-msg-new")).toBeNull(),
        );
        await act(async () => releaseFailedPost?.());
        await waitFor(
          () =>
            expect(conversationSessionStore.isPendingThreadSubmitting("conv-main", "msg-new")).toBe(
              false,
            ),
          { timeout: 5000 },
        );

        expect(enqueueSpy).not.toHaveBeenCalled();
        const recoveries = conversationSessionStore.getPendingSendRecoveries("conv-main");
        expect(recoveries).toHaveLength(1);
        expect(recoveries[0]).toMatchObject({
          threadConversationId: null,
          content: "作成失敗で残すべき本文",
          recipientMemberIds: ["mem-ai-2"],
        });

        const recoveryRegion = await screen.findByTestId("pending-send-recoveries");
        expect(recoveryRegion).toHaveTextContent("スレッド未作成");
        fireEvent.click(within(recoveryRegion).getByRole("button", { name: "確認して再開" }));
        const reopened = await screen.findByTestId("inline-thread-pending-msg-new");
        expect(within(reopened).getByTestId("composer-input-pending-msg-new")).toHaveValue(
          "作成失敗で残すべき本文",
        );
        expect(
          conversationSessionStore.getPendingThreadDraft("conv-main", "msg-new").recipientMemberIds,
        ).toEqual(["mem-ai-2"]);
        expect(enqueueSpy).not.toHaveBeenCalled();
        fireEvent.click(within(recoveryRegion).getByRole("button", { name: "破棄" }));
        expect(conversationSessionStore.getPendingSendRecoveries("conv-main")).toHaveLength(0);
      } finally {
        releaseFailedPost?.();
        restore();
      }
    }, 15000);

    it("13. Aの作成POST中に拒否された未展開Bは、A完了後に同じメニューを選び直すと入力面が見えBの作成POSTは0", async () => {
      const restore = setupDialogAndMedia();
      let releasePost: (() => void) | undefined;
      try {
        const postGate = new Promise<void>((resolve) => {
          releasePost = resolve;
        });
        const postBodies: unknown[] = [];
        let created = false;
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST" && url.includes("/api/v1/conversations/conv-main/threads")) {
            postBodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : init?.body);
            await postGate;
            created = true;
            return jsonResponse(
              makeConversationDetail({
                id: "thread-delayed-a",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "Aのスレッド",
                is_archived: 0,
              }),
            );
          }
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
          if (url.includes("/api/v1/projects")) return jsonResponse({ projects: PROJECTS });
          if (url.includes("/api/v1/members")) return jsonResponse({ members: MEMBERS });
          if (url.includes("/api/v1/conversations/conv-main/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "conv-main",
                boundary_seq: 2,
                applied_last_seq: 2,
                messages: [
                  makeMessage({
                    id: "msg-new",
                    server_seq: 1,
                    turn_seq: 1,
                    content_md: "Aの起点",
                  }),
                  makeMessage({
                    id: "msg-other",
                    server_seq: 2,
                    turn_seq: 2,
                    content_md: "Bの起点",
                  }),
                ],
              }),
            );
          }
          if (url.endsWith("/api/v1/conversations/thread-delayed-a")) {
            if (!created) return jsonResponse({ error: "not_found" }, 404);
            return jsonResponse(
              makeConversationDetail({
                id: "thread-delayed-a",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "Aのスレッド",
                is_archived: 0,
              }),
            );
          }
          if (url.includes("/api/v1/conversations/thread-delayed-a/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "thread-delayed-a",
                boundary_seq: 0,
                applied_last_seq: 0,
                messages: [],
              }),
            );
          }
          return jsonResponse({}, 404);
        });
        const engine = createTestEngine("u26-reselect-b-after-reject", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-a",
                conversation_id: conversationId,
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        });
        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const pendingA = await screen.findByTestId("inline-thread-pending-msg-new");
        const composerA = within(pendingA).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(within(composerA).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "Aの送信本文" },
        });
        selectStageOneRecipient(composerA, "ボブ");
        fireEvent.click(within(composerA).getByTestId("composer-submit-pending-msg-new"));

        await waitFor(() => expect(postBodies).toHaveLength(1));

        // Aの作成POST中に未展開Bのメニューを選ぶと拒否され、Bは仮展開されない
        openThreadFromMenu("message-row-msg-other");
        expect(screen.getByTestId("inline-thread-pending-msg-new")).toBeVisible();
        expect(screen.queryByTestId("inline-thread-pending-msg-other")).toBeNull();
        expect(
          conversationSessionStore.getViewState("conv-main").expandedThreads["msg-other"],
        ).toBeUndefined();
        expect(
          within(screen.getByLabelText("スレッドパネル")).getByRole("alert"),
        ).toHaveTextContent(/スレッド作成中/);

        // Aの作成・送信完了を待つ
        await act(async () => releasePost?.());
        await waitFor(() => expect(sentMessages).toHaveLength(1), { timeout: 5000 });
        const confirmedA = await screen.findByTestId("inline-thread-thread-delayed-a");
        await waitFor(() => expect(confirmedA).toHaveAttribute("data-thread-ready", "true"));

        // 同じBのメニューを選び直すとBの入力面が見え、未送信なのでBの作成POSTは0
        openThreadFromMenu("message-row-msg-other");
        const pendingB = await screen.findByTestId("inline-thread-pending-msg-other");
        expect(pendingB).toBeVisible();
        expect(within(pendingB).getByTestId("composer-input-pending-msg-other")).toBeVisible();
        expect(postBodies).toHaveLength(1);
        expect(
          postBodies.filter((body) => JSON.stringify(body).includes("msg-other")),
        ).toHaveLength(0);
      } finally {
        releasePost?.();
        restore();
      }
    }, 15000);

    it("11b. 停止後に同じ入力面を編集してから古い操作を再開しても、A/B両方の本文・宛先が残り余計な作成・送信がない", async () => {
      const restore = setupDialogAndMedia();
      let releaseRealLock: (() => void) | null = null;
      try {
        const net = setupPersistenceFetch({ createThreadId: "thread-same-surface-edit-1" });
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        const engine = createTestEngine("u26-same-surface-edit-after-stop", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-same-surface",
                conversation_id: conversationId,
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        });
        releaseRealLock = conversationSessionStore.beginSend("thread-same-surface-edit-1");
        expect(releaseRealLock).not.toBeNull();

        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const pendingThread = await screen.findByTestId("inline-thread-pending-msg-new");
        const composer = within(pendingThread).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(within(composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "古い本文A" },
        });
        selectStageOneRecipient(composer, "ボブ");
        fireEvent.click(within(composer).getByTestId("composer-submit-pending-msg-new"));

        await waitFor(() =>
          expect(
            within(pendingThread).getByTestId("composer-save-error-pending-msg-new"),
          ).toHaveTextContent(/別の表示で送信中/),
        );
        expect(net.postThreads).toHaveLength(1);

        // 入力面を閉じずに B/Y へ編集し、ロックを解放する
        fireEvent.change(within(composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "新しい本文B" },
        });
        selectStageOneRecipient(composer, "ボブ");
        selectStageOneRecipient(composer, "アリス **強調なし**");
        act(() => {
          releaseRealLock?.();
          releaseRealLock = null;
        });

        // 古い A/X の「確認して再開」を押しても拒否され、A/X と B/Y の両方が残る
        const recoveryRegion = await screen.findByTestId("pending-send-recoveries");
        fireEvent.click(within(recoveryRegion).getByRole("button", { name: "確認して再開" }));
        expect(within(recoveryRegion).getByRole("status")).toHaveTextContent(/別の未送信入力/);
        expect(screen.getByTestId("inline-thread-pending-msg-new")).toBeVisible();
        expect(within(composer).getByTestId("composer-input-pending-msg-new")).toHaveValue(
          "新しい本文B",
        );
        expect(
          conversationSessionStore.getPendingThreadDraft("conv-main", "msg-new"),
        ).toMatchObject({
          content: "新しい本文B",
          recipientMemberIds: ["mem-ai-1"],
        });
        expect(conversationSessionStore.getPendingSendRecoveries("conv-main")[0]).toMatchObject({
          threadConversationId: "thread-same-surface-edit-1",
          content: "古い本文A",
          recipientMemberIds: ["mem-ai-2"],
          resumedAt: null,
        });
        expect(
          conversationSessionStore.getViewState("thread-same-surface-edit-1").composerDraft.content,
        ).toBe("");
        expect(net.postThreads).toHaveLength(1);
        expect(sentMessages).toHaveLength(0);

        // 同じ本文・宛先へ戻しても編集済み参照なので自動上書きしない
        act(() => {
          conversationSessionStore.setPendingThreadDraft("conv-main", "msg-new", {
            content: "古い本文A",
            recipientMemberIds: ["mem-ai-2"],
            saveError: null,
          });
        });
        fireEvent.click(within(recoveryRegion).getByRole("button", { name: "確認して再開" }));
        expect(within(recoveryRegion).getByRole("status")).toHaveTextContent(/別の未送信入力/);
        expect(
          conversationSessionStore.getViewState("thread-same-surface-edit-1").composerDraft.content,
        ).toBe("");

        // 結果不明状態が立っている場合も自動破棄しない
        act(() => {
          conversationSessionStore.setPendingThreadDraft("conv-main", "msg-new", {
            content: "結果不明の入力",
            recipientMemberIds: ["mem-ai-1"],
            saveError: "保存結果が未確認",
            saveOutcomeUnknown: true,
          });
        });
        fireEvent.click(within(recoveryRegion).getByRole("button", { name: "確認して再開" }));
        expect(within(recoveryRegion).getByRole("status")).toHaveTextContent(/未確認/);
        expect(
          conversationSessionStore.getPendingThreadDraft("conv-main", "msg-new").saveOutcomeUnknown,
        ).toBe(true);
        expect(net.postThreads).toHaveLength(1);
        expect(sentMessages).toHaveLength(0);
      } finally {
        releaseRealLock?.();
        restore();
      }
    }, 15000);

    it("11c. 作成POST中に同じ入力面を編集してゲート不成立で止まった場合も、古い操作の再開で新入力は消えない", async () => {
      const restore = setupDialogAndMedia();
      let releasePost: (() => void) | undefined;
      try {
        const postGate = new Promise<void>((resolve) => {
          releasePost = resolve;
        });
        let postCount = 0;
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST" && url.includes("/api/v1/conversations/conv-main/threads")) {
            postCount++;
            await postGate;
            return jsonResponse(
              makeConversationDetail({
                id: "thread-edit-during-post-1",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "POST中編集スレッド",
                is_archived: 0,
              }),
            );
          }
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
          if (url.includes("/api/v1/projects")) return jsonResponse({ projects: PROJECTS });
          if (url.includes("/api/v1/members")) return jsonResponse({ members: MEMBERS });
          if (url.includes("/api/v1/conversations/conv-main/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "conv-main",
                boundary_seq: 1,
                applied_last_seq: 1,
                messages: [
                  makeMessage({
                    id: "msg-new",
                    server_seq: 1,
                    turn_seq: 1,
                    content_md: "新規スレッド起点",
                  }),
                ],
              }),
            );
          }
          return jsonResponse({}, 404);
        });
        const engine = createTestEngine("u26-edit-during-post", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-edit-post",
                conversation_id: conversationId,
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        });

        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const pendingThread = await screen.findByTestId("inline-thread-pending-msg-new");
        const composer = within(pendingThread).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(within(composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "POST前の本文A" },
        });
        selectStageOneRecipient(composer, "ボブ");
        fireEvent.click(within(composer).getByTestId("composer-submit-pending-msg-new"));
        await waitFor(() => expect(postCount).toBe(1));

        // 待機中に同じ入力面の本文を変更する
        fireEvent.change(within(composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "POST中の新しい本文B" },
        });

        await act(async () => releasePost?.());
        await waitFor(() =>
          expect(conversationSessionStore.isPendingThreadSubmitting("conv-main", "msg-new")).toBe(
            false,
          ),
        );

        const recoveryRegion = await screen.findByTestId("pending-send-recoveries");
        fireEvent.click(within(recoveryRegion).getByRole("button", { name: "確認して再開" }));
        expect(within(recoveryRegion).getByRole("status")).toHaveTextContent(/別の未送信入力/);
        expect(
          conversationSessionStore.getPendingThreadDraft("conv-main", "msg-new"),
        ).toMatchObject({
          content: "POST中の新しい本文B",
          recipientMemberIds: ["mem-ai-2"],
        });
        expect(conversationSessionStore.getPendingSendRecoveries("conv-main")[0]).toMatchObject({
          threadConversationId: "thread-edit-during-post-1",
          content: "POST前の本文A",
          recipientMemberIds: ["mem-ai-2"],
          resumedAt: null,
        });
        expect(
          conversationSessionStore.getViewState("thread-edit-during-post-1").composerDraft.content,
        ).toBe("");
        expect(postCount).toBe(1);
        expect(sentMessages).toHaveLength(0);
      } finally {
        releasePost?.();
        restore();
      }
    }, 15000);

    it("11d. ロック失敗直後にロック解除後、元のpending面の通常「送信」を押しても新規作成POSTを繰り返さない", async () => {
      const restore = setupDialogAndMedia();
      let releaseRealLock: (() => void) | null = null;
      try {
        const net = setupPersistenceFetch({ createThreadId: "thread-normal-retry-1" });
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        const engine = createTestEngine("u26-normal-send-known-thread", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-normal-retry",
                conversation_id: conversationId,
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        });
        releaseRealLock = conversationSessionStore.beginSend("thread-normal-retry-1");
        expect(releaseRealLock).not.toBeNull();

        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const pendingThread = await screen.findByTestId("inline-thread-pending-msg-new");
        const composer = within(pendingThread).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(within(composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "通常送信で回復する本文" },
        });
        selectStageOneRecipient(composer, "ボブ");
        fireEvent.click(within(composer).getByTestId("composer-submit-pending-msg-new"));

        await waitFor(() =>
          expect(
            within(pendingThread).getByTestId("composer-save-error-pending-msg-new"),
          ).toHaveTextContent(/別の表示で送信中/),
        );
        expect(net.postThreads).toHaveLength(1);
        expect(
          within(pendingThread).getByTestId("composer-known-thread-pending-msg-new"),
        ).toHaveTextContent(/新規作成は行いません/);

        act(() => {
          releaseRealLock?.();
          releaseRealLock = null;
        });

        // 回復バナーではなく元の pending 面の通常「送信」を押しても作成POSTは増えない
        fireEvent.click(within(composer).getByTestId("composer-submit-pending-msg-new"));
        await waitFor(() => expect(sentMessages).toHaveLength(1));
        expect(net.postThreads).toHaveLength(1);
        expect(sentMessages[0]).toEqual({
          conversation_id: "thread-normal-retry-1",
          content_md: "通常送信で回復する本文",
        });
        const confirmed = await screen.findByTestId("inline-thread-thread-normal-retry-1");
        await waitFor(() => expect(confirmed).toHaveAttribute("data-thread-ready", "true"));
      } finally {
        releaseRealLock?.();
        restore();
      }
    }, 15000);

    it("7b. 失効時に空・未ロックのTへ自己退避された下書きは、未変更なら上書きせずTを開ける（別編集・結果不明・送信ロックは保護）", async () => {
      const restore = setupDialogAndMedia();
      let releaseStalePost: (() => void) | undefined;
      let releaseLock: (() => void) | null = null;
      const acquireLock = (id: string) => {
        releaseLock = conversationSessionStore.beginSend(id);
      };
      const freeLock = () => {
        const fn = releaseLock;
        releaseLock = null;
        fn?.();
      };
      try {
        const staleGate = new Promise<void>((resolve) => {
          releaseStalePost = resolve;
        });
        let postCount = 0;
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST" && url.includes("/api/v1/conversations/conv-main/threads")) {
            postCount++;
            await staleGate;
            return jsonResponse(
              makeConversationDetail({
                id: "thread-own-preserved-1",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "自己退避回復スレッド",
                is_archived: 0,
              }),
            );
          }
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
          if (url.includes("/api/v1/projects")) return jsonResponse({ projects: PROJECTS });
          if (url.includes("/api/v1/members")) return jsonResponse({ members: MEMBERS });
          if (url.includes("/api/v1/conversations/conv-main/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "conv-main",
                boundary_seq: 1,
                applied_last_seq: 1,
                messages: [
                  makeMessage({
                    id: "msg-new",
                    server_seq: 1,
                    turn_seq: 1,
                    content_md: "新規スレッド起点",
                  }),
                ],
              }),
            );
          }
          if (url.endsWith("/api/v1/conversations/thread-own-preserved-1")) {
            return jsonResponse(
              makeConversationDetail({
                id: "thread-own-preserved-1",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "自己退避回復スレッド",
                is_archived: 0,
              }),
            );
          }
          if (url.includes("/api/v1/conversations/thread-own-preserved-1/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "thread-own-preserved-1",
                boundary_seq: 0,
                applied_last_seq: 0,
                messages: [],
              }),
            );
          }
          return jsonResponse({}, 404);
        });
        const engine = createTestEngine("u26-own-preserved-resume", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-own-preserved",
                conversation_id: conversationId,
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        });
        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const firstPending = await screen.findByTestId("inline-thread-pending-msg-new");
        const firstComposer = within(firstPending).getByTestId(
          "conversation-composer-pending-msg-new",
        );
        fireEvent.change(within(firstComposer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "自己退避される本文" },
        });
        selectStageOneRecipient(firstComposer, "ボブ");
        fireEvent.click(within(firstComposer).getByTestId("composer-submit-pending-msg-new"));
        await waitFor(() => expect(postCount).toBe(1));

        // 作成POST中に閉じて開き直す（新セッションへ別下書きを入力）
        act(() => {
          conversationSessionStore.collapseThread("conv-main", "msg-new");
        });
        await waitFor(() =>
          expect(screen.queryByTestId("inline-thread-pending-msg-new")).toBeNull(),
        );
        openThreadFromMenu("message-row-msg-new");
        const reopened = await screen.findByTestId("inline-thread-pending-msg-new");
        fireEvent.change(within(reopened).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "新セッションの下書き" },
        });

        await act(async () => releaseStalePost?.());
        await waitFor(() =>
          expect(conversationSessionStore.isPendingThreadSubmitting("conv-main", "msg-new")).toBe(
            false,
          ),
        );

        const initialPreserved =
          conversationSessionStore.getViewState("thread-own-preserved-1").composerDraft;
        expect(initialPreserved).toMatchObject({
          content: "自己退避される本文",
          recipientMemberIds: ["mem-ai-2"],
        });
        expect(initialPreserved.saveError).toMatch(/編集状態が変わった/);

        // 新セッション下書きがある間は保護して拒否
        const recoveryRegion = await screen.findByTestId("pending-send-recoveries");
        const resumeBtn = within(recoveryRegion).getByRole("button", { name: "確認して再開" });
        fireEvent.click(resumeBtn);
        expect(within(recoveryRegion).getByRole("status")).toHaveTextContent(/別の未送信入力/);

        // 新セッションを整理して閉じた後、ロック中は従来どおり拒否
        act(() => {
          conversationSessionStore.collapseThread("conv-main", "msg-new");
          acquireLock("thread-own-preserved-1");
        });
        fireEvent.click(resumeBtn);
        expect(within(recoveryRegion).getByRole("status")).toHaveTextContent(/送信中/);
        act(() => {
          freeLock();
        });

        // 自己退避された変更されていない版であれば、上書きせず T を直接開ける
        fireEvent.click(resumeBtn);
        const confirmed = await screen.findByTestId("inline-thread-thread-own-preserved-1");
        await waitFor(() => expect(confirmed).toHaveAttribute("data-thread-ready", "true"));
        expect(conversationSessionStore.getViewState("thread-own-preserved-1").composerDraft).toBe(
          initialPreserved,
        );
        expect(postCount).toBe(1);
        expect(sentMessages).toHaveLength(0);

        // ストア検証: 自己退避後に別編集または結果不明が起きた場合は従来どおり thread_has_draft / thread_save_outcome_unknown で保護
        conversationSessionStore.expandThread("conv-main", {
          threadConversationId: null,
          rootMessageId: "msg-check-edit",
          title: "スレッド",
          isArchived: false,
        });
        const editEntry =
          conversationSessionStore.getViewState("conv-main").expandedThreads["msg-check-edit"];
        const editSessionId =
          editEntry && editEntry.threadConversationId === null
            ? (editEntry.pendingSessionId ?? "")
            : "";
        const staleMsg =
          "送信前に編集状態が変わったため自動送信を停止しました。内容を確認して再送してください。";
        const preservedEdit = conversationSessionStore.preservePendingDraftForRecovery(
          "thread-own-modified",
          "元の本文",
          ["mem-ai-2"],
          staleMsg,
        );
        const recEdit = conversationSessionStore.recordPendingSendRecovery(
          {
            generation: 1,
            parentConversationId: "conv-main",
            rootMessageId: "msg-check-edit",
            pendingSessionId: editSessionId,
            threadConversationId: "thread-own-modified",
            threadTitle: "別編集スレッド",
            threadIsArchived: false,
            content: "元の本文",
            recipientMemberIds: ["mem-ai-2"],
            reason: staleMsg,
          },
          { preservedThreadDraft: preservedEdit },
        );
        conversationSessionStore.collapseThread("conv-main", "msg-check-edit");
        conversationSessionStore.setComposerDraft("thread-own-modified", {
          content: "別の編集内容",
          recipientMemberIds: ["mem-ai-1"],
          saveError: null,
        });
        expect(conversationSessionStore.resumePendingSendRecovery(recEdit.id)).toMatchObject({
          ok: false,
          reason: "thread_has_draft",
        });
        conversationSessionStore.setComposerDraft("thread-own-modified", {
          content: "元の本文",
          recipientMemberIds: ["mem-ai-2"],
          saveError: null,
          saveOutcomeUnknown: true,
        });
        expect(conversationSessionStore.resumePendingSendRecovery(recEdit.id)).toMatchObject({
          ok: false,
          reason: "thread_save_outcome_unknown",
        });
      } finally {
        releaseStalePost?.();
        freeLock();
        restore();
      }
    }, 15000);

    it("12b. 実ID未確定で復帰した回復レコードは、後の送信で作成成功したTを覚え、閉じて再び開くときに作成POSTが不要", async () => {
      const restore = setupDialogAndMedia();
      let releaseFailedPost: (() => void) | undefined;
      try {
        const failGate = new Promise<void>((resolve) => {
          releaseFailedPost = resolve;
        });
        let postCount = 0;
        let created = false;
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST" && url.includes("/api/v1/conversations/conv-main/threads")) {
            postCount++;
            if (postCount === 1) {
              await failGate;
              return jsonResponse({ error: "internal_error", message: "作成失敗" }, 500);
            }
            created = true;
            return jsonResponse(
              makeConversationDetail({
                id: "thread-after-retry-1",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "再作成成功スレッド",
                is_archived: 0,
              }),
            );
          }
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
          if (url.includes("/api/v1/projects")) return jsonResponse({ projects: PROJECTS });
          if (url.includes("/api/v1/members")) return jsonResponse({ members: MEMBERS });
          if (url.includes("/api/v1/conversations/conv-main/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "conv-main",
                boundary_seq: 1,
                applied_last_seq: 1,
                messages: [
                  makeMessage({
                    id: "msg-new",
                    server_seq: 1,
                    turn_seq: 1,
                    content_md: "新規スレッド起点",
                  }),
                ],
              }),
            );
          }
          if (url.endsWith("/api/v1/conversations/thread-after-retry-1")) {
            if (!created) return jsonResponse({ error: "not_found" }, 404);
            return jsonResponse(
              makeConversationDetail({
                id: "thread-after-retry-1",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "再作成成功スレッド",
                is_archived: 0,
              }),
            );
          }
          if (url.includes("/api/v1/conversations/thread-after-retry-1/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "thread-after-retry-1",
                boundary_seq: 0,
                applied_last_seq: 0,
                messages: [],
              }),
            );
          }
          return jsonResponse({}, 404);
        });
        const engine = createTestEngine("u26-unconfirmed-recovery-learns-thread", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-after-retry",
                conversation_id: conversationId,
                server_seq: sentMessages.length,
                turn_seq: sentMessages.length,
              },
            };
          },
        });

        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const firstPending = await screen.findByTestId("inline-thread-pending-msg-new");
        const firstComposer = within(firstPending).getByTestId(
          "conversation-composer-pending-msg-new",
        );
        fireEvent.change(within(firstComposer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "再試行後に成功する本文" },
        });
        selectStageOneRecipient(firstComposer, "ボブ");
        fireEvent.click(within(firstComposer).getByTestId("composer-submit-pending-msg-new"));
        await waitFor(() => expect(postCount).toBe(1));

        act(() => {
          conversationSessionStore.collapseThread("conv-main", "msg-new");
        });
        await waitFor(() =>
          expect(screen.queryByTestId("inline-thread-pending-msg-new")).toBeNull(),
        );
        await act(async () => releaseFailedPost?.());
        await waitFor(() =>
          expect(conversationSessionStore.isPendingThreadSubmitting("conv-main", "msg-new")).toBe(
            false,
          ),
        );

        // 実ID未確定で復帰
        const recoveryRegion = await screen.findByTestId("pending-send-recoveries");
        expect(recoveryRegion).toHaveTextContent("スレッド未作成");
        fireEvent.click(within(recoveryRegion).getByRole("button", { name: "確認して再開" }));
        const reopened = await screen.findByTestId("inline-thread-pending-msg-new");

        // 復帰した入力面から送信し、今度は作成成功して T が返る
        fireEvent.click(within(reopened).getByTestId("composer-submit-pending-msg-new"));
        await waitFor(() => expect(sentMessages).toHaveLength(1), { timeout: 5000 });
        expect(postCount).toBe(2);
        expect(sentMessages[0]).toEqual({
          conversation_id: "thread-after-retry-1",
          content_md: "再試行後に成功する本文",
        });
        const confirmed = await screen.findByTestId("inline-thread-thread-after-retry-1");
        await waitFor(() => expect(confirmed).toHaveAttribute("data-thread-ready", "true"));
        expect(recoveryRegion).toHaveTextContent("確定済みスレッド：再作成成功スレッド");
        expect(conversationSessionStore.getPendingSendRecoveries("conv-main")[0]).toMatchObject({
          threadConversationId: "thread-after-retry-1",
          threadTitle: "再作成成功スレッド",
        });

        // 実スレッドを閉じて、同じ残存レコードの「開く」を押すと実IDに戻り、新しい作成POSTが不要
        act(() => {
          conversationSessionStore.collapseThread("conv-main", "msg-new");
        });
        await waitFor(() =>
          expect(screen.queryByTestId("inline-thread-thread-after-retry-1")).toBeNull(),
        );
        fireEvent.click(within(recoveryRegion).getByRole("button", { name: "開く" }));
        const reopenedConfirmed = await screen.findByTestId("inline-thread-thread-after-retry-1");
        await waitFor(() => expect(reopenedConfirmed).toHaveAttribute("data-thread-ready", "true"));
        expect(screen.queryByTestId("inline-thread-pending-msg-new")).toBeNull();
        expect(postCount).toBe(2);
      } finally {
        releaseFailedPost?.();
        restore();
      }
    }, 15000);

    it("11e. 作成POST中に本文をA→B→Aへ戻して停止しても、古い操作の再開は拒否され現在の面・元レコードの両方が残る", async () => {
      const restore = setupDialogAndMedia();
      let releasePost: (() => void) | undefined;
      try {
        const postGate = new Promise<void>((resolve) => {
          releasePost = resolve;
        });
        let postCount = 0;
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST" && url.includes("/api/v1/conversations/conv-main/threads")) {
            postCount++;
            await postGate;
            return jsonResponse(
              makeConversationDetail({
                id: "thread-edit-aba-during-post-1",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "POST中往復編集スレッド",
                is_archived: 0,
              }),
            );
          }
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
          if (url.includes("/api/v1/projects")) return jsonResponse({ projects: PROJECTS });
          if (url.includes("/api/v1/members")) return jsonResponse({ members: MEMBERS });
          if (url.includes("/api/v1/conversations/conv-main/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "conv-main",
                boundary_seq: 1,
                applied_last_seq: 1,
                messages: [
                  makeMessage({
                    id: "msg-new",
                    server_seq: 1,
                    turn_seq: 1,
                    content_md: "新規スレッド起点",
                  }),
                ],
              }),
            );
          }
          return jsonResponse({}, 404);
        });
        const engine = createTestEngine("u26-edit-aba-during-post", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-edit-aba",
                conversation_id: conversationId,
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        });

        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const pendingThread = await screen.findByTestId("inline-thread-pending-msg-new");
        const composer = within(pendingThread).getByTestId("conversation-composer-pending-msg-new");
        const input = within(composer).getByTestId("composer-input-pending-msg-new");
        fireEvent.change(input, { target: { value: "本文A" } });
        selectStageOneRecipient(composer, "ボブ");
        fireEvent.click(within(composer).getByTestId("composer-submit-pending-msg-new"));
        await waitFor(() => expect(postCount).toBe(1), { timeout: 5000 });

        // 待機中に A → B → A と編集する（宛先は X のまま）
        fireEvent.change(input, { target: { value: "本文B" } });
        fireEvent.change(input, { target: { value: "本文A" } });

        await act(async () => releasePost?.());
        await waitFor(
          () =>
            expect(conversationSessionStore.isPendingThreadSubmitting("conv-main", "msg-new")).toBe(
              false,
            ),
          { timeout: 5000 },
        );

        const recoveryRegion = await screen.findByTestId("pending-send-recoveries");
        fireEvent.click(within(recoveryRegion).getByRole("button", { name: "確認して再開" }));
        expect(within(recoveryRegion).getByRole("status")).toHaveTextContent(/別の未送信入力/);
        expect(screen.getByTestId("inline-thread-pending-msg-new")).toBeVisible();
        expect(screen.queryByTestId("inline-thread-thread-edit-aba-during-post-1")).toBeNull();
        expect(within(composer).getByTestId("composer-input-pending-msg-new")).toHaveValue("本文A");
        expect(
          conversationSessionStore.getPendingThreadDraft("conv-main", "msg-new"),
        ).toMatchObject({
          content: "本文A",
          recipientMemberIds: ["mem-ai-2"],
        });
        expect(conversationSessionStore.getPendingSendRecoveries("conv-main")[0]).toMatchObject({
          threadConversationId: "thread-edit-aba-during-post-1",
          content: "本文A",
          recipientMemberIds: ["mem-ai-2"],
          resumedAt: null,
        });
        expect(
          conversationSessionStore.getViewState("thread-edit-aba-during-post-1").composerDraft
            .content,
        ).toBe("");
        expect(postCount).toBe(1);
        expect(sentMessages).toHaveLength(0);
      } finally {
        releasePost?.();
        restore();
      }
    }, 15000);

    it("12c. 未確定回復レコードを別の空入力面S2で明示的に「開く」した後、S2で作成成功したTを覚え閉じて開くと作成なしに戻る", async () => {
      const restore = setupDialogAndMedia();
      let releaseFailedPost: (() => void) | undefined;
      try {
        const failGate = new Promise<void>((resolve) => {
          releaseFailedPost = resolve;
        });
        let postCount = 0;
        let created = false;
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST" && url.includes("/api/v1/conversations/conv-main/threads")) {
            postCount++;
            if (postCount === 1) {
              await failGate;
              return jsonResponse({ error: "internal_error", message: "作成失敗" }, 500);
            }
            created = true;
            return jsonResponse(
              makeConversationDetail({
                id: "thread-after-reopen-s2-1",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "S2再作成成功スレッド",
                is_archived: 0,
              }),
            );
          }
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
          if (url.includes("/api/v1/projects")) return jsonResponse({ projects: PROJECTS });
          if (url.includes("/api/v1/members")) return jsonResponse({ members: MEMBERS });
          if (url.includes("/api/v1/conversations/conv-main/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "conv-main",
                boundary_seq: 1,
                applied_last_seq: 1,
                messages: [
                  makeMessage({
                    id: "msg-new",
                    server_seq: 1,
                    turn_seq: 1,
                    content_md: "新規スレッド起点",
                  }),
                ],
              }),
            );
          }
          if (url.endsWith("/api/v1/conversations/thread-after-reopen-s2-1")) {
            if (!created) return jsonResponse({ error: "not_found" }, 404);
            return jsonResponse(
              makeConversationDetail({
                id: "thread-after-reopen-s2-1",
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "S2再作成成功スレッド",
                is_archived: 0,
              }),
            );
          }
          if (url.includes("/api/v1/conversations/thread-after-reopen-s2-1/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "thread-after-reopen-s2-1",
                boundary_seq: 0,
                applied_last_seq: 0,
                messages: [],
              }),
            );
          }
          return jsonResponse({}, 404);
        });
        const engine = createTestEngine("u26-unconfirmed-recovery-reopen-empty-s2", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-after-reopen-s2",
                conversation_id: conversationId,
                server_seq: sentMessages.length,
                turn_seq: sentMessages.length,
              },
            };
          },
        });

        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const firstPending = await screen.findByTestId("inline-thread-pending-msg-new");
        const firstComposer = within(firstPending).getByTestId(
          "conversation-composer-pending-msg-new",
        );
        fireEvent.change(within(firstComposer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "最初の本文" },
        });
        selectStageOneRecipient(firstComposer, "ボブ");
        fireEvent.click(within(firstComposer).getByTestId("composer-submit-pending-msg-new"));
        await waitFor(() => expect(postCount).toBe(1), { timeout: 5000 });

        act(() => {
          conversationSessionStore.collapseThread("conv-main", "msg-new");
        });
        await waitFor(
          () => expect(screen.queryByTestId("inline-thread-pending-msg-new")).toBeNull(),
          { timeout: 5000 },
        );
        await act(async () => releaseFailedPost?.());
        await waitFor(
          () =>
            expect(conversationSessionStore.isPendingThreadSubmitting("conv-main", "msg-new")).toBe(
              false,
            ),
          { timeout: 5000 },
        );

        // 1. 「確認して再開」して S1 に移す
        const recoveryRegion = await screen.findByTestId("pending-send-recoveries");
        expect(recoveryRegion).toHaveTextContent("スレッド未作成");
        fireEvent.click(within(recoveryRegion).getByRole("button", { name: "確認して再開" }));
        const s1Panel = await screen.findByTestId("inline-thread-pending-msg-new");
        const s1Entry =
          conversationSessionStore.getViewState("conv-main").expandedThreads["msg-new"];
        const s1Id = s1Entry?.threadConversationId === null ? s1Entry.pendingSessionId : undefined;
        expect(s1Id).toBeTruthy();

        // 2. 送信前に本文・宛先を空にして閉じる
        const s1Composer = within(s1Panel).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(within(s1Composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "" },
        });
        selectStageOneRecipient(s1Composer, "ボブ");
        act(() => {
          conversationSessionStore.collapseThread("conv-main", "msg-new");
        });
        await waitFor(
          () => expect(screen.queryByTestId("inline-thread-pending-msg-new")).toBeNull(),
          { timeout: 5000 },
        );

        // 3. 通常メニューから新しい空の入力面 S2 を開き、S2 上で元レコードの「開く」を明示的に押す
        openThreadFromMenu("message-row-msg-new");
        const s2Panel = await screen.findByTestId("inline-thread-pending-msg-new");
        const s2Entry =
          conversationSessionStore.getViewState("conv-main").expandedThreads["msg-new"];
        const s2Id = s2Entry?.threadConversationId === null ? s2Entry.pendingSessionId : undefined;
        expect(s2Id).toBeTruthy();
        expect(s2Id).not.toBe(s1Id);

        const targetRec = conversationSessionStore.getPendingSendRecoveries("conv-main")[0];
        expect(targetRec).toBeDefined();
        if (!targetRec) throw new Error("expected recovery record");
        // 無関係な同一起点の未確定レコードは S2 を開いても結び付かないことを確認するための対照レコード
        const unrelatedRec = conversationSessionStore.recordPendingSendRecovery({
          generation: 99,
          parentConversationId: "conv-main",
          rootMessageId: "msg-new",
          pendingSessionId: "pending-unrelated-origin",
          threadConversationId: null,
          threadTitle: null,
          threadIsArchived: false,
          content: "無関係な操作",
          recipientMemberIds: ["mem-ai-1"],
          reason: "作成失敗",
        });

        const reopenButtons = within(recoveryRegion).getAllByRole("button", { name: "開く" });
        const reopenBtn = reopenButtons[0];
        if (!reopenBtn) throw new Error("expected reopen button");
        fireEvent.click(reopenBtn);
        expect(screen.getByTestId("inline-thread-pending-msg-new")).toBeVisible();

        // 4. S2 で本文・宛先を入力して送信し、T の作成と送信が成功する
        const s2Composer = within(s2Panel).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(within(s2Composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "S2からの本文" },
        });
        selectStageOneRecipient(s2Composer, "ボブ");
        fireEvent.click(within(s2Composer).getByTestId("composer-submit-pending-msg-new"));
        await waitFor(() => expect(sentMessages).toHaveLength(1), { timeout: 5000 });
        expect(postCount).toBe(2);
        expect(sentMessages[0]).toEqual({
          conversation_id: "thread-after-reopen-s2-1",
          content_md: "S2からの本文",
        });
        const confirmed = await screen.findByTestId("inline-thread-thread-after-reopen-s2-1");
        await waitFor(() => expect(confirmed).toHaveAttribute("data-thread-ready", "true"), {
          timeout: 5000,
        });

        const afterTargetRec = conversationSessionStore
          .getPendingSendRecoveries("conv-main")
          .find((r) => r.id === targetRec.id);
        const afterUnrelatedRec = conversationSessionStore
          .getPendingSendRecoveries("conv-main")
          .find((r) => r.id === unrelatedRec.id);
        expect(afterTargetRec).toMatchObject({
          threadConversationId: "thread-after-reopen-s2-1",
          threadTitle: "S2再作成成功スレッド",
        });
        expect(afterUnrelatedRec?.threadConversationId).toBeNull();

        // 5. T を閉じて同じレコードから再度「開く」と、作成を経ずに T に戻れる
        act(() => {
          conversationSessionStore.collapseThread("conv-main", "msg-new");
        });
        await waitFor(
          () => expect(screen.queryByTestId("inline-thread-thread-after-reopen-s2-1")).toBeNull(),
          { timeout: 5000 },
        );
        const reopenAgainButtons = within(recoveryRegion).getAllByRole("button", { name: "開く" });
        const reopenAgainBtn = reopenAgainButtons[0];
        if (!reopenAgainBtn) throw new Error("expected reopen button");
        fireEvent.click(reopenAgainBtn);
        const reopenedConfirmed = await screen.findByTestId(
          "inline-thread-thread-after-reopen-s2-1",
        );
        await waitFor(
          () => expect(reopenedConfirmed).toHaveAttribute("data-thread-ready", "true"),
          { timeout: 5000 },
        );
        expect(screen.queryByTestId("inline-thread-pending-msg-new")).toBeNull();
        expect(postCount).toBe(2);

        // 明示的に「開く」を押していない別セッション S3 の作成成功は無関係なレコードへ結び付かない
        conversationSessionStore.bindConfirmedThreadToPendingSession(
          "conv-main",
          "msg-new",
          "pending-unrelated-s3",
          {
            threadConversationId: "thread-unrelated-s3",
            title: "無関係S3スレッド",
            isArchived: false,
          },
        );
        expect(
          conversationSessionStore
            .getPendingSendRecoveries("conv-main")
            .find((r) => r.id === unrelatedRec.id)?.threadConversationId,
        ).toBeNull();
      } finally {
        releaseFailedPost?.();
        restore();
      }
    }, 15000);

    it("12d. 再開済み未確定Rを選ばずに別空入力面S2の送信でT作成成功した後、RからTを明示的に開くとRだけがTを保持し既存入力を壊さず次回も作成なしに戻る", async () => {
      const restore = setupDialogAndMedia();
      let releaseFailedPost: (() => void) | undefined;
      try {
        const failGate = new Promise<void>((resolve) => {
          releaseFailedPost = resolve;
        });
        let postCount = 0;
        let created = false;
        const threadId = "thread-after-s2-first-1";
        const sentMessages: { conversation_id: string; content_md: string }[] = [];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST" && url.includes("/api/v1/conversations/conv-main/threads")) {
            postCount++;
            if (postCount === 1) {
              await failGate;
              return jsonResponse({ error: "internal_error", message: "作成失敗" }, 500);
            }
            created = true;
            return jsonResponse(
              makeConversationDetail({
                id: threadId,
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "S2先行作成成功スレッド",
                is_archived: 0,
              }),
            );
          }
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
          if (url.includes("/api/v1/projects")) return jsonResponse({ projects: PROJECTS });
          if (url.includes("/api/v1/members")) return jsonResponse({ members: MEMBERS });
          if (url.includes("/api/v1/conversations/conv-main/sync")) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: "conv-main",
                boundary_seq: 1,
                applied_last_seq: 1,
                messages: [
                  makeMessage({
                    id: "msg-new",
                    server_seq: 1,
                    turn_seq: 1,
                    content_md: "新規スレッド起点",
                  }),
                ],
              }),
            );
          }
          if (url.endsWith(`/api/v1/conversations/${threadId}`)) {
            if (!created) return jsonResponse({ error: "not_found" }, 404);
            return jsonResponse(
              makeConversationDetail({
                id: threadId,
                scope_type: "thread",
                parent_conversation_id: "conv-main",
                root_message_id: "msg-new",
                title: "S2先行作成成功スレッド",
                is_archived: 0,
              }),
            );
          }
          if (url.includes(`/api/v1/conversations/${threadId}/sync`)) {
            return jsonResponse(
              makeSyncResponse({
                conversation_id: threadId,
                boundary_seq: 0,
                applied_last_seq: 0,
                messages: [],
              }),
            );
          }
          return jsonResponse({}, 404);
        });
        const engine = createTestEngine("u26-unconfirmed-recovery-s2-created-before-reopen", {
          sendMessage: async (conversationId, payload) => {
            sentMessages.push({
              conversation_id: conversationId,
              content_md: payload.content_md,
            });
            return {
              status: 200,
              body: {
                id: "srv-msg-after-s2-first",
                conversation_id: conversationId,
                server_seq: sentMessages.length,
                turn_seq: sentMessages.length,
              },
            };
          },
        });

        renderInProviders(
          <ConversationView
            conversationId="conv-main"
            displayTitle="メイン会話"
            isMainConversation
            projectId={null}
            isArchived={false}
          />,
          engine,
        );
        await screen.findByTestId("message-row-msg-new");
        openThreadFromMenu("message-row-msg-new");
        const firstPending = await screen.findByTestId("inline-thread-pending-msg-new");
        const firstComposer = within(firstPending).getByTestId(
          "conversation-composer-pending-msg-new",
        );
        fireEvent.change(within(firstComposer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "最初の本文" },
        });
        selectStageOneRecipient(firstComposer, "ボブ");
        fireEvent.click(within(firstComposer).getByTestId("composer-submit-pending-msg-new"));
        await waitFor(() => expect(postCount).toBe(1), { timeout: 5000 });

        act(() => {
          conversationSessionStore.collapseThread("conv-main", "msg-new");
        });
        await waitFor(
          () => expect(screen.queryByTestId("inline-thread-pending-msg-new")).toBeNull(),
          { timeout: 5000 },
        );
        await act(async () => releaseFailedPost?.());
        await waitFor(
          () =>
            expect(conversationSessionStore.isPendingThreadSubmitting("conv-main", "msg-new")).toBe(
              false,
            ),
          { timeout: 5000 },
        );

        // 1. R を S1 へ再開する（初回再開）
        const recoveryRegion = await screen.findByTestId("pending-send-recoveries");
        fireEvent.click(within(recoveryRegion).getByRole("button", { name: "確認して再開" }));
        const s1Panel = await screen.findByTestId("inline-thread-pending-msg-new");
        const s1Entry =
          conversationSessionStore.getViewState("conv-main").expandedThreads["msg-new"];
        const s1Id = s1Entry?.threadConversationId === null ? s1Entry.pendingSessionId : undefined;
        expect(s1Id).toBeTruthy();

        const targetRec = conversationSessionStore.getPendingSendRecoveries("conv-main")[0];
        expect(targetRec).toBeDefined();
        if (!targetRec) throw new Error("expected recovery record");
        expect(targetRec.resumedAt).not.toBeNull();
        expect(targetRec.threadConversationId).toBeNull();

        // 再開済みでない同一起点の別レコード（対照）
        const unresumedRec = conversationSessionStore.recordPendingSendRecovery({
          generation: 99,
          parentConversationId: "conv-main",
          rootMessageId: "msg-new",
          pendingSessionId: "pending-unresumed-control",
          threadConversationId: null,
          threadTitle: null,
          threadIsArchived: false,
          content: "未再開の別操作",
          recipientMemberIds: ["mem-ai-1"],
          reason: "作成失敗",
        });

        // 2. 送信前に空にして閉じる
        const s1Composer = within(s1Panel).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(within(s1Composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "" },
        });
        selectStageOneRecipient(s1Composer, "ボブ");
        act(() => {
          conversationSessionStore.collapseThread("conv-main", "msg-new");
        });
        await waitFor(
          () => expect(screen.queryByTestId("inline-thread-pending-msg-new")).toBeNull(),
          { timeout: 5000 },
        );

        // 3. 同じ起点の通常メニューから新しい空の入力面 S2 を開く
        openThreadFromMenu("message-row-msg-new");
        const s2Panel = await screen.findByTestId("inline-thread-pending-msg-new");
        const s2Entry =
          conversationSessionStore.getViewState("conv-main").expandedThreads["msg-new"];
        const s2Id = s2Entry?.threadConversationId === null ? s2Entry.pendingSessionId : undefined;
        expect(s2Id).toBeTruthy();
        expect(s2Id).not.toBe(s1Id);

        // 4. R の「開く」を押さずに、S2 の通常送信で T の作成に成功する
        const s2Composer = within(s2Panel).getByTestId("conversation-composer-pending-msg-new");
        fireEvent.change(within(s2Composer).getByTestId("composer-input-pending-msg-new"), {
          target: { value: "S2先行の本文" },
        });
        selectStageOneRecipient(s2Composer, "ボブ");
        fireEvent.click(within(s2Composer).getByTestId("composer-submit-pending-msg-new"));
        await waitFor(() => expect(sentMessages).toHaveLength(1), { timeout: 5000 });
        expect(postCount).toBe(2);
        const confirmed = await screen.findByTestId(`inline-thread-${threadId}`);
        await waitFor(() => expect(confirmed).toHaveAttribute("data-thread-ready", "true"), {
          timeout: 5000,
        });

        // 明示的な「開く」より前には R も未再開の別レコードも T に結び付かない
        expect(
          conversationSessionStore
            .getPendingSendRecoveries("conv-main")
            .find((r) => r.id === targetRec.id)?.threadConversationId,
        ).toBeNull();
        expect(
          conversationSessionStore
            .getPendingSendRecoveries("conv-main")
            .find((r) => r.id === unresumedRec.id)?.threadConversationId,
        ).toBeNull();

        // T 側に既存の未送信入力を置き、R の「開く」で上書きされないことを確認する
        const threadComposerInput = within(confirmed).getByTestId(`composer-input-${threadId}`);
        fireEvent.change(threadComposerInput, { target: { value: "T側の既存下書き" } });
        expect(conversationSessionStore.getViewState(threadId).composerDraft.content).toBe(
          "T側の既存下書き",
        );

        // 5. その後、本人が R を選んで「開く」を押す
        fireEvent.click(within(recoveryRegion).getByTestId(`recovery-resume-${targetRec.id}`));
        const afterTargetRec = conversationSessionStore
          .getPendingSendRecoveries("conv-main")
          .find((r) => r.id === targetRec.id);
        const afterUnresumedRec = conversationSessionStore
          .getPendingSendRecoveries("conv-main")
          .find((r) => r.id === unresumedRec.id);
        expect(afterTargetRec).toMatchObject({
          threadConversationId: threadId,
          threadTitle: "S2先行作成成功スレッド",
        });
        expect(afterUnresumedRec?.threadConversationId).toBeNull();
        expect(conversationSessionStore.getViewState(threadId).composerDraft.content).toBe(
          "T側の既存下書き",
        );
        expect(recoveryRegion).toHaveTextContent("確定済みスレッド：S2先行作成成功スレッド");

        // 6. T を閉じて再度 R の「開く」を押すと pending ではなく T に戻り、作成POSTは増えない
        act(() => {
          conversationSessionStore.collapseThread("conv-main", "msg-new");
        });
        await waitFor(() => expect(screen.queryByTestId(`inline-thread-${threadId}`)).toBeNull(), {
          timeout: 5000,
        });
        fireEvent.click(within(recoveryRegion).getByTestId(`recovery-resume-${targetRec.id}`));
        const reopenedConfirmed = await screen.findByTestId(`inline-thread-${threadId}`);
        await waitFor(
          () => expect(reopenedConfirmed).toHaveAttribute("data-thread-ready", "true"),
          { timeout: 5000 },
        );
        expect(screen.queryByTestId("inline-thread-pending-msg-new")).toBeNull();
        expect(postCount).toBe(2);
        expect(conversationSessionStore.getViewState(threadId).composerDraft.content).toBe(
          "T側の既存下書き",
        );
        expect(
          conversationSessionStore
            .getPendingSendRecoveries("conv-main")
            .find((r) => r.id === unresumedRec.id)?.threadConversationId,
        ).toBeNull();
      } finally {
        releaseFailedPost?.();
        restore();
      }
    }, 15000);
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
          // サーバー契約（conversations/routes.ts）：reset_required の応答は本文ページを
          // 伴わず applied_last_seq は null。reset 時は先にその形を1回返し、以降は
          // 通常 run の n-1 番目の応答を返す（余分な読み直し1回分だけずれる）。
          if (reset && n === 1) {
            return jsonResponse(
              makeSyncResponse({
                reset_required: true,
                boundary_seq: 1,
                applied_last_seq: null,
                messages: [],
                job_snapshot: [makeJob({})],
              }),
            );
          }
          const m = reset ? n - 1 : n;
          return jsonResponse(
            makeSyncResponse({
              boundary_seq: m === 1 ? 1 : 2,
              applied_last_seq: m === 1 ? 1 : 2,
              messages: m === 1 ? [makeMessage()] : m === 2 ? [answer] : [],
              job_snapshot: [
                makeJob(m === 1 ? {} : { status: "completed", result_message_id: "answer" }),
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
        expect(reads).toBe((available ? 2 : 3) + (reset ? 1 : 0));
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
      const resetResult = await inspect(true);
      // 最終状態は通常 run と同一。読み回数だけ reset の読み直し分（+1）が増える。
      expect(resetResult.slice(0, 4)).toEqual(normal.slice(0, 4));
      expect(resetResult[4]).toBe((normal[4] as number) + 1);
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
    // Aは閉じているため現時点の件数は再取得前には確定させない。
    // 新しい専用パネルは1子のみ。別の子からの更新はアクティブなBへ混ぜない。
    expect(screen.queryByTestId("inline-thread-child-a")).toBeNull();
    expect(screen.getByTestId("message-row-child-b-0")).toBeVisible();
    // 旧Aを明示的に開き直して、追加返信の正しい所有・親との収束を検証する。
    // メインの未保存入力は先に利用者が解消し、切替で黙って捨てない。
    fireEvent.change(screen.getByTestId("composer-input-conv-main"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("thread-toggle-a"));
    await advance(200);
    expect(screen.getByTestId("inline-thread-child-a")).toBeInTheDocument();
    expect(screen.queryByTestId("inline-thread-child-b")).toBeNull();
    expect(screen.getByTestId("message-row-child-a-1")).toBeVisible();
    expect(screen.getByTestId("thread-toggle-a")).toHaveTextContent("返信 2件");
    expect(calls.slice(both).filter((id) => id === "conv-main").length).toBeLessThanOrEqual(3);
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
