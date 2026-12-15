import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CancelResult,
  type ConversationDisplayState,
  createInitialMetaRecord,
  isPendingOutboxState,
  type OutboxEngine,
  type OutboxEntry,
  type OutboxMetaRecord,
  type OutboxReplaceInput,
  type OutboxSnapshot,
  type PendingCountState,
  type ReplaceResult,
} from "../lib/outbox";
import { createAppRouter } from "../router";
import { isStorageUnreadable } from "./model";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeEntry(overrides: Partial<OutboxEntry> = {}): OutboxEntry {
  const messageId = overrides.message_id ?? "msg-0001";
  return {
    message_id: messageId,
    conversation_id: "conv-main",
    request: {
      message_id: messageId,
      content_md: "テストメッセージ",
      recipients: [{ member_id: "mem-1" }],
    },
    enqueue_seq: 1,
    enqueued_at: Date.now() - 180_000,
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

function makeSnapshot(
  overrides: Partial<OutboxSnapshot> = {},
  metaOverrides: Partial<OutboxMetaRecord> = {},
): OutboxSnapshot {
  const meta: OutboxMetaRecord | null =
    overrides.meta !== undefined
      ? overrides.meta
      : {
          ...createInitialMetaRecord(Date.now() - 600_000),
          ...metaOverrides,
        };
  return {
    entries: [],
    meta,
    storageStatus: "ready",
    lockStatus: "available",
    isLeader: true,
    readOnly: false,
    pendingAckCommitCount: 0,
    snapshotSeq: 1,
    updatedAt: Date.now(),
    ...overrides,
  };
}

class StubOutboxEngine {
  private snapshot: OutboxSnapshot;
  private readonly snapshotListeners = new Set<(snapshot: OutboxSnapshot) => void>();
  private readonly pendingListeners = new Set<(state: PendingCountState) => void>();
  private readonly displayByConv = new Map<string, ConversationDisplayState>();

  readonly start = vi.fn(async () => {});
  readonly stop = vi.fn();
  readonly cancel = vi.fn(
    async (messageId: string): Promise<CancelResult> => ({ ok: true, message_id: messageId }),
  );
  readonly replaceFailed = vi.fn(
    async (messageId: string, input: OutboxReplaceInput): Promise<ReplaceResult> => ({
      ok: true,
      entry: makeEntry({
        message_id: `${messageId}-replaced`,
        replaces_message_id: messageId,
        request: {
          message_id: `${messageId}-replaced`,
          content_md: input.content_md,
          recipients: input.recipients,
        },
      }),
    }),
  );
  readonly resumeProlongedFailure = vi.fn(async () => true);
  readonly retryStorageAndSync = vi.fn(async () => {});
  readonly syncConversation = vi.fn(async (_conversationId: string) => true);

  constructor(initialSnapshot: OutboxSnapshot) {
    this.snapshot = initialSnapshot;
  }

  getSnapshot = (): OutboxSnapshot => this.snapshot;

  getPendingCount = (): PendingCountState => {
    if (isStorageUnreadable(this.snapshot.storageStatus)) {
      return { available: false, reason: this.snapshot.storageStatus };
    }
    const count = this.snapshot.entries.filter((e) => isPendingOutboxState(e.state)).length;
    return { available: true, count };
  };

  subscribeSnapshot = (listener: (snapshot: OutboxSnapshot) => void): (() => void) => {
    this.snapshotListeners.add(listener);
    return () => {
      this.snapshotListeners.delete(listener);
    };
  };

  subscribePendingCount = (listener: (state: PendingCountState) => void): (() => void) => {
    this.pendingListeners.add(listener);
    return () => {
      this.pendingListeners.delete(listener);
    };
  };

  getConversationDisplay = (conversationId: string): ConversationDisplayState => {
    return (
      this.displayByConv.get(conversationId) ?? {
        conversation_id: conversationId,
        cursor_seq: 0,
        rows: [],
        last_sync_error: null,
      }
    );
  };

  setConversationDisplay(conversationId: string, state: ConversationDisplayState): void {
    this.displayByConv.set(conversationId, state);
  }

  setSnapshotSilently(next: OutboxSnapshot): void {
    this.snapshot = next;
  }

  emitSnapshot(next: OutboxSnapshot): void {
    this.snapshot = next;
    const pending = this.getPendingCount();
    for (const listener of this.snapshotListeners) {
      listener(next);
    }
    for (const listener of this.pendingListeners) {
      listener(pending);
    }
  }

  asEngine(): OutboxEngine {
    return this as unknown as OutboxEngine;
  }
}

interface MockLookupOptions {
  readonly conversations?: readonly {
    readonly id: string;
    readonly scope_type: "main" | "project_stream" | "thread";
    readonly project_id: string | null;
    readonly parent_conversation_id: string | null;
    readonly title: string | null;
  }[];
  readonly members?: readonly {
    readonly id: string;
    readonly name: string;
    readonly is_archived: 0 | 1 | boolean;
  }[];
  readonly projects?: readonly {
    readonly id: string;
    readonly name: string;
    readonly status: "active" | "archived";
    readonly sort_order: number;
  }[];
  readonly conversationsHandler?: () => Promise<Response> | Response;
  readonly membersHandler?: () => Promise<Response> | Response;
}

function mockOutboxApis(options: MockLookupOptions = {}) {
  const conversations = options.conversations ?? [
    {
      id: "conv-main",
      scope_type: "main" as const,
      project_id: null,
      parent_conversation_id: null,
      title: null,
    },
    {
      id: "conv-proj-1",
      scope_type: "project_stream" as const,
      project_id: "proj-1",
      parent_conversation_id: null,
      title: "仕様議論",
    },
  ];
  const members = options.members ?? [
    { id: "mem-1", name: "司会 AI", is_archived: false },
    { id: "mem-2", name: "設計 AI", is_archived: false },
    { id: "mem-archived", name: "旧メンバー", is_archived: true },
  ];
  const projects = options.projects ?? [
    { id: "proj-1", name: "開発プロジェクト", status: "active" as const, sort_order: 1 },
  ];

  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

    if (url.includes("/api/v1/conversations")) {
      return options.conversationsHandler
        ? await options.conversationsHandler()
        : jsonResponse({ conversations });
    }
    if (url.includes("/api/v1/members")) {
      return options.membersHandler ? await options.membersHandler() : jsonResponse({ members });
    }
    if (url.includes("/api/v1/projects")) {
      return jsonResponse({ projects });
    }
    if (url.includes("/api/v1/runner/status")) {
      return jsonResponse({
        judged_at: new Date().toISOString(),
        online_window_sec: 150,
        runners: [],
      });
    }
    if (url.includes("/api/v1/providers")) {
      return jsonResponse({
        providers: [
          {
            id: "prov-1",
            provider_key: "claude-code",
            display_name: "Claude Code",
            adapter_type: "claude_code_cli",
            is_enabled: 1,
          },
        ],
      });
    }
    if (url.includes("/api/v1/auth/me")) {
      return jsonResponse({ authenticated: false }, 401);
    }

    return new Response("Not Found", { status: 404 });
  });
}

function renderOutboxScreen(stub: StubOutboxEngine) {
  const history = createMemoryHistory({ initialEntries: ["/outbox"] });
  const router = createAppRouter({
    history,
    outboxEngine: stub.asEngine(),
  });
  render(<RouterProvider router={router} />);
  return { router, history };
}

describe("S21 OutboxScreen", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, "");
  });

  // 1. ヘッダ：要約文言（内訳）と保証範囲文言、戻る導線
  it("1. renders header summary breakdown, guarantee notice, and back link (メイン会話へ when no TSR history)", async () => {
    window.history.replaceState(null, "");
    mockOutboxApis();
    const stub = new StubOutboxEngine(
      makeSnapshot({
        entries: [
          makeEntry({
            message_id: "m-failed",
            state: "failed_permanent",
            last_error_class: "http_400",
            attempt_count: 1,
            enqueue_seq: 1,
          }),
          makeEntry({
            message_id: "m-retry",
            state: "queued",
            attempt_count: 2,
            last_error_class: "network",
            enqueue_seq: 2,
          }),
          makeEntry({
            message_id: "m-untried",
            state: "queued",
            attempt_count: 0,
            enqueue_seq: 3,
          }),
          makeEntry({
            message_id: "m-acked",
            state: "acked",
            attempt_count: 1,
            enqueue_seq: 4,
          }),
        ],
      }),
    );

    renderOutboxScreen(stub);

    const screenEl = await screen.findByTestId("outbox-screen");
    expect(within(screenEl).getByRole("heading", { level: 1, name: "送信箱" })).toBeTruthy();
    expect(screen.getByTestId("outbox-summary")).toHaveTextContent(
      "未達 3件（要対応 1件・再試行待ち 1件・未試行 1件）",
    );
    expect(screen.getByTestId("outbox-guarantee-notice")).toHaveTextContent(
      "送信箱に保存済み。アプリを開いたときに再開",
    );
    const mainLink = screen.getByTestId("outbox-main-link");
    expect(mainLink).toHaveTextContent("メイン会話へ");
    expect(mainLink.getAttribute("href")).toBe("/");
  });

  it("1b. renders 元の画面に戻る button when __TSR_index >= 1", async () => {
    window.history.replaceState({ __TSR_index: 2 }, "");
    mockOutboxApis();
    const stub = new StubOutboxEngine(makeSnapshot());

    renderOutboxScreen(stub);

    const backBtn = await screen.findByTestId("outbox-back-button");
    expect(backBtn).toHaveTextContent("元の画面に戻る");
  });

  // 2. グループ表示：要対応会話が先、会話名リンク（解決済み／仮表示）、先頭 failed_permanent の案内行
  it("2. orders failed_permanent group first, shows resolved/fallback links, and toggles other-conversations notice by globalPause", async () => {
    mockOutboxApis();
    const entries: OutboxEntry[] = [
      // conv-unknown-99999 has earlier seq=1, no failed_permanent
      makeEntry({
        message_id: "u-1",
        conversation_id: "conv-unknown-99999",
        state: "queued",
        attempt_count: 0,
        enqueue_seq: 1,
      }),
      // conv-proj-1 has later seq=2, head failed_permanent + 2 trailing
      makeEntry({
        message_id: "p-1",
        conversation_id: "conv-proj-1",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        enqueue_seq: 2,
      }),
      makeEntry({
        message_id: "p-2",
        conversation_id: "conv-proj-1",
        state: "queued",
        attempt_count: 0,
        enqueue_seq: 3,
      }),
      makeEntry({
        message_id: "p-3",
        conversation_id: "conv-proj-1",
        state: "queued",
        attempt_count: 0,
        enqueue_seq: 4,
      }),
    ];

    const stub = new StubOutboxEngine(makeSnapshot({ entries }));
    renderOutboxScreen(stub);

    await waitFor(() => {
      expect(screen.getByTestId("outbox-group-conv-proj-1")).toHaveTextContent(
        "開発プロジェクト／仕様議論",
      );
    });

    const groupsContainer = screen.getByTestId("outbox-conversation-groups");
    const sections = Array.from(groupsContainer.querySelectorAll(":scope > section"));
    expect(sections.map((el) => el.getAttribute("data-testid"))).toEqual([
      "outbox-group-conv-proj-1",
      "outbox-group-conv-unknown-99999",
    ]);

    // Resolved conversation has link to /projects/proj-1
    const projGroup = screen.getByTestId("outbox-group-conv-proj-1");
    const projHeading = within(projGroup).getByRole("heading", { level: 2 });
    const projHeadingLink = within(projHeading).getByRole("link", {
      name: "開発プロジェクト／仕様議論",
    });
    expect(projHeadingLink.getAttribute("href")).toBe("/projects/proj-1");

    // Unresolved conversation shows fallback label without link
    const unknownGroup = screen.getByTestId("outbox-group-conv-unknown-99999");
    expect(within(unknownGroup).getByRole("heading", { level: 2 })).toHaveTextContent(
      "会話 conv-unk",
    );
    expect(within(unknownGroup).queryByRole("link", { name: "会話 conv-unk" })).toBeNull();

    // Head failed_permanent blocked notice WITH "他の会話の送信は継続されます" when no global pause
    const blockedNotice = screen.getByTestId("outbox-group-blocked-conv-proj-1");
    expect(blockedNotice).toHaveTextContent(
      "先頭の未確認行が要対応のため、この会話の後続 2件 は順序を保って停止中です。他の会話の送信は継続されます。",
    );

    // Activate global pause (rate limit) -> "他の会話の送信は継続されます" must disappear
    act(() => {
      stub.emitSnapshot(
        makeSnapshot({ entries, snapshotSeq: 2 }, { rate_limit_until: Date.now() + 120_000 }),
      );
    });

    await waitFor(() => {
      const updated = screen.getByTestId("outbox-group-blocked-conv-proj-1");
      expect(updated).toHaveTextContent(
        "先頭の未確認行が要対応のため、この会話の後続 2件 は順序を保って停止中です",
      );
      expect(updated.textContent).not.toContain("他の会話の送信は継続されます");
    });
  });

  // 3. 未試行 queued の取り消し
  it("3. confirms untried queued cancel, handles already_started and generic failure", async () => {
    mockOutboxApis();
    const entry = makeEntry({
      message_id: "m-cancel-1",
      state: "queued",
      attempt_count: 0,
      acceptance_unknown: false,
    });
    const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
    renderOutboxScreen(stub);

    const row = await screen.findByTestId("outbox-row-m-cancel-1");

    // (a) success
    fireEvent.click(within(row).getByRole("button", { name: "取り消し" }));
    const dialog1 = screen.getByTestId("outbox-cancel-dialog-m-cancel-1");
    expect(dialog1).toHaveTextContent("この未送信メッセージを取り消しますか？");
    fireEvent.click(within(dialog1).getByRole("button", { name: "取り消す" }));

    await waitFor(() => {
      expect(stub.cancel).toHaveBeenCalledWith("m-cancel-1");
    });
    expect(screen.queryByTestId("outbox-row-feedback-m-cancel-1")).toBeNull();

    // (b) already_started
    stub.cancel.mockResolvedValueOnce({
      ok: false,
      error: "already_started",
      message: "already started",
    });
    fireEvent.click(within(row).getByRole("button", { name: "取り消し" }));
    fireEvent.click(
      within(screen.getByTestId("outbox-cancel-dialog-m-cancel-1")).getByRole("button", {
        name: "取り消す",
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("outbox-row-feedback-m-cancel-1")).toHaveTextContent(
        "送信が開始されたため取り消せませんでした",
      );
    });

    // (c) other error
    stub.cancel.mockResolvedValueOnce({
      ok: false,
      error: "write_error",
      message: "idb write failed",
    });
    fireEvent.click(within(row).getByRole("button", { name: "取り消し" }));
    fireEvent.click(
      within(screen.getByTestId("outbox-cancel-dialog-m-cancel-1")).getByRole("button", {
        name: "取り消す",
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("outbox-row-feedback-m-cancel-1")).toHaveTextContent(
        "変更は反映されていません",
      );
    });
  });

  // 4. failed_permanent（400）の修正して再送
  it("4. opens inline edit form with fixed conversation, submits replaceFailed, requires confirm for acceptance_unknown, and shows error on failure", async () => {
    mockOutboxApis();
    const normalFailed = makeEntry({
      message_id: "m-400-normal",
      conversation_id: "conv-main",
      state: "failed_permanent",
      last_error_class: "http_400",
      last_error_message: "入力不正",
      attempt_count: 1,
      acceptance_unknown: false,
      enqueue_seq: 1,
      request: {
        message_id: "m-400-normal",
        content_md: "元の本文",
        recipients: [{ member_id: "mem-1" }],
      },
    });
    const unknownFailed = makeEntry({
      message_id: "m-400-unknown",
      conversation_id: "conv-main",
      state: "failed_permanent",
      last_error_class: "http_400",
      last_error_message: "入力不正2",
      attempt_count: 2,
      acceptance_unknown: true,
      enqueue_seq: 2,
      request: {
        message_id: "m-400-unknown",
        content_md: "不明な本文",
        recipients: [{ member_id: "mem-1" }],
      },
    });

    const stub = new StubOutboxEngine(makeSnapshot({ entries: [normalFailed, unknownFailed] }));
    renderOutboxScreen(stub);

    await waitFor(() => {
      expect(screen.getByTestId("outbox-group-conv-main")).toHaveTextContent("メイン会話");
    });

    // (a) normal 400: edit content & recipient -> replaceFailed called directly
    const row1 = screen.getByTestId("outbox-row-m-400-normal");
    fireEvent.click(within(row1).getByRole("button", { name: "修正して再送" }));
    const form1 = screen.getByTestId("outbox-edit-form-m-400-normal");
    expect(form1).toHaveTextContent("投稿先の会話（固定）：メイン会話");

    await waitFor(() => {
      const select = within(form1).getByLabelText("指名先メンバー") as HTMLSelectElement;
      expect(select.options.length).toBeGreaterThanOrEqual(2);
    });
    fireEvent.change(within(form1).getByLabelText("指名先メンバー"), {
      target: { value: "mem-2" },
    });
    fireEvent.change(within(form1).getByLabelText("本文"), {
      target: { value: "修正後の本文" },
    });
    fireEvent.click(within(form1).getByRole("button", { name: "修正して再送を確定" }));

    await waitFor(() => {
      expect(stub.replaceFailed).toHaveBeenCalledWith("m-400-normal", {
        content_md: "修正後の本文",
        recipients: [{ member_id: "mem-2" }],
      });
    });

    // (b) acceptance_unknown=true: confirmation dialog appears before replaceFailed, and failure shows error
    stub.replaceFailed.mockResolvedValueOnce({
      ok: false,
      error: "write_error",
      message: "write failed",
    });
    const row2 = screen.getByTestId("outbox-row-m-400-unknown");
    expect(screen.getByTestId("outbox-row-acceptance-unknown-m-400-unknown")).toHaveTextContent(
      "過去の試行がすでにサーバーで受付済みである可能性があります",
    );
    fireEvent.click(within(row2).getByRole("button", { name: "修正して再送" }));
    const form2 = screen.getByTestId("outbox-edit-form-m-400-unknown");
    fireEvent.change(within(form2).getByLabelText("本文"), {
      target: { value: "再送テスト" },
    });
    fireEvent.click(within(form2).getByRole("button", { name: "修正して再送を確定" }));

    const confirmDialog = await screen.findByTestId("outbox-replace-confirm-dialog-m-400-unknown");
    expect(confirmDialog).toHaveTextContent(
      "過去の試行がすでにサーバーで受付済みである可能性があります",
    );
    expect(stub.replaceFailed).toHaveBeenCalledTimes(1);

    fireEvent.click(within(confirmDialog).getByRole("button", { name: "続ける" }));
    await waitFor(() => {
      expect(stub.replaceFailed).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("outbox-row-feedback-m-400-unknown")).toHaveTextContent(
        "変更は反映されていません",
      );
    });
  });

  // 5. failed_permanent（403）
  it("5. shows 原因を確認（対象会話へ） and 取り消し for 403 failed_permanent without relogin button", async () => {
    mockOutboxApis();
    const entry = makeEntry({
      message_id: "m-403",
      conversation_id: "conv-proj-1",
      state: "failed_permanent",
      last_error_class: "http_403",
      last_error_message: "認可拒否",
      attempt_count: 1,
    });
    const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
    renderOutboxScreen(stub);

    const row = await screen.findByTestId("outbox-row-m-403");
    await waitFor(() => {
      const checkLink = within(row).getByRole("link", { name: "原因を確認（対象会話へ）" });
      expect(checkLink.getAttribute("href")).toBe("/projects/proj-1");
    });
    expect(within(row).getByRole("button", { name: "取り消し" })).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "再ログイン" })).toBeNull();
    expect(within(row).queryByRole("button", { name: "修正して再送" })).toBeNull();
    expect(screen.getByTestId("outbox-row-reason-m-403")).toHaveTextContent(
      "送信が拒否されました（認可拒否）",
    );
  });

  // 6. failed_permanent（409）：sync_failed へ分離した新仕様に合わせて更新（I-3）
  it("6. renders 3 ordered actions for 409, checks existing accepted message (checking -> found / sync_failed), and preserves acceptance_unknown (I-3)", async () => {
    mockOutboxApis();
    const entry = makeEntry({
      message_id: "m-409",
      conversation_id: "conv-main",
      state: "failed_permanent",
      last_error_class: "http_409",
      acceptance_unknown: true,
      attempt_count: 2,
    });
    const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));

    let resolveSync1: ((ok: boolean) => void) | null = null;
    stub.syncConversation.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSync1 = resolve;
        }),
    );

    renderOutboxScreen(stub);

    const row = await screen.findByTestId("outbox-row-m-409");
    await waitFor(() => {
      expect(screen.getByTestId("outbox-group-conv-main")).toHaveTextContent("メイン会話");
    });

    // Verify 3 action buttons in exact spec order
    const actionButtons = within(row)
      .getAllByRole("button")
      .map((btn) => btn.textContent?.trim());
    expect(actionButtons).toEqual([
      "既存の受付メッセージを確認する",
      "このローカル行を取り消す",
      "新しいメッセージとして別に送信する",
    ]);

    // acceptance_unknown notice is displayed
    expect(screen.getByTestId("outbox-row-acceptance-unknown-m-409")).toHaveTextContent(
      "過去の試行がすでにサーバーで受付済みである可能性があります",
    );

    // Click check -> shows 確認中
    fireEvent.click(within(row).getByRole("button", { name: "既存の受付メッセージを確認する" }));
    expect(screen.getByTestId("outbox-row-conflict-check-m-409")).toHaveTextContent("確認中");

    // Resolve sync with confirmed message matching message_id -> shows found + link
    stub.setConversationDisplay("conv-main", {
      conversation_id: "conv-main",
      cursor_seq: 10,
      last_sync_error: null,
      rows: [
        {
          kind: "confirmed",
          message_id: "m-409",
          server_seq: 10,
          display_category: "normal",
          has_body: true,
          local_outbox: null,
          message: {
            id: "m-409",
            conversation_id: "conv-main",
            project_id: null,
            server_seq: 10,
            turn_seq: 1,
            sender_type: "user",
            sender_member_id: null,
            content_md: "existing",
            delivery_status: "accepted",
            job_id: "job-1",
            created_at: "2026-12-14T00:00:00Z",
            updated_at: "2026-12-14T00:00:00Z",
          },
        },
      ],
    });
    await act(async () => {
      resolveSync1?.(true);
    });

    await waitFor(() => {
      const checkBox = screen.getByTestId("outbox-row-conflict-check-m-409");
      expect(checkBox).toHaveTextContent("サーバーで受付済みのメッセージがあります");
      const openLink = within(checkBox).getByRole("link", { name: "対象会話を開く" });
      expect(openLink.getAttribute("href")).toBe("/");
    });
    // acceptance_unknown still preserved
    expect(screen.getByTestId("outbox-row-acceptance-unknown-m-409")).toBeTruthy();

    // Now test sync_failed when syncConversation returns false (I-3: separated from not_confirmed)
    stub.syncConversation.mockResolvedValueOnce(false);
    fireEvent.click(within(row).getByRole("button", { name: "既存の受付メッセージを確認する" }));
    await waitFor(() => {
      const checkBox = screen.getByTestId("outbox-row-conflict-check-m-409");
      expect(checkBox).toHaveTextContent("確定一覧の同期に失敗しました");
      expect(within(checkBox).getByRole("button", { name: "再取得" })).toBeTruthy();
    });
    expect(screen.getByTestId("outbox-row-acceptance-unknown-m-409")).toBeTruthy();
  });

  // 7. paused_auth 行
  it("7. renders paused_auth row with relogin navigation to /login?redirect=/outbox and does not duplicate auth banner inside S21", async () => {
    mockOutboxApis();
    const entry = makeEntry({
      message_id: "m-auth",
      state: "paused_auth",
      attempt_count: 1,
    });
    const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }, { auth_paused: true }));
    const { router } = renderOutboxScreen(stub);

    const row = await screen.findByTestId("outbox-row-m-auth");
    expect(screen.getByTestId("outbox-row-state-m-auth")).toHaveTextContent(
      "未確認・再ログインが必要",
    );
    // C1 auth-paused-banner is present, S21 outbox-banners is absent
    expect(screen.getByTestId("auth-paused-banner")).toBeTruthy();
    expect(screen.queryByTestId("outbox-banners")).toBeNull();

    fireEvent.click(within(row).getByRole("button", { name: "再ログイン" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/login");
      expect((router.state.location.search as { redirect?: string }).redirect).toBe("/outbox");
    });
  });

  // 8. 全体帯：429・長期停止・Web Locks 不可・version_outdated・quota_exceeded・storage_evicted
  it("8a. renders 429 rate-limit banner and prolonged-failure banner with resume action and failure feedback", async () => {
    mockOutboxApis();
    const rateLimitUntil = Date.now() + 90_000;
    const entry = makeEntry({
      message_id: "m-prolonged",
      state: "queued",
      attempt_count: 4,
      last_error_class: "http_5xx",
    });
    const stub = new StubOutboxEngine(
      makeSnapshot(
        { entries: [entry] },
        {
          rate_limit_until: rateLimitUntil,
          prolonged_failure_paused: true,
        },
      ),
    );
    stub.resumeProlongedFailure.mockResolvedValueOnce(false);
    renderOutboxScreen(stub);

    const rateBanner = await screen.findByTestId("outbox-banner-rate-limit");
    expect(rateBanner).toHaveTextContent("送信制限中");
    expect(rateBanner).toHaveTextContent("送信制限の解除時刻");
    expect(rateBanner).toHaveTextContent("滞留 1件");
    expect(rateBanner.querySelector("time")?.getAttribute("datetime")).toBe(
      new Date(rateLimitUntil).toISOString(),
    );

    const prolongedBanner = screen.getByTestId("outbox-banner-prolonged-failure");
    fireEvent.click(within(prolongedBanner).getByRole("button", { name: "送信を再開する" }));

    await waitFor(() => {
      expect(stub.resumeProlongedFailure).toHaveBeenCalledTimes(1);
      expect(prolongedBanner).toHaveTextContent("変更は反映されていません");
    });
  });

  it("8b. renders Web Locks unavailable banner and disables mutation buttons", async () => {
    mockOutboxApis();
    const failedEntry = makeEntry({
      message_id: "m-lock-failed",
      state: "failed_permanent",
      last_error_class: "http_400",
      attempt_count: 1,
      enqueue_seq: 1,
    });
    const untriedEntry = makeEntry({
      message_id: "m-lock-untried",
      state: "queued",
      attempt_count: 0,
      enqueue_seq: 2,
    });
    const stub = new StubOutboxEngine(
      makeSnapshot({
        entries: [failedEntry, untriedEntry],
        lockStatus: "unavailable",
      }),
    );
    renderOutboxScreen(stub);

    expect(await screen.findByTestId("outbox-banner-lock-unavailable")).toHaveTextContent(
      "Web Locks",
    );
    const failedRow = screen.getByTestId("outbox-row-m-lock-failed");
    expect(within(failedRow).getByRole("button", { name: "修正して再送" })).toHaveProperty(
      "disabled",
      true,
    );
    expect(within(failedRow).getByRole("button", { name: "取り消し" })).toHaveProperty(
      "disabled",
      true,
    );
    const untriedRow = screen.getByTestId("outbox-row-m-lock-untried");
    expect(within(untriedRow).getByRole("button", { name: "取り消し" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("8c. renders version_outdated banner with reload button and quota_exceeded banner with retry button", async () => {
    mockOutboxApis();
    const stub = new StubOutboxEngine(makeSnapshot({ storageStatus: "version_outdated" }));
    renderOutboxScreen(stub);

    const versionBanner = await screen.findByTestId("outbox-banner-version-outdated");
    expect(versionBanner).toHaveTextContent("このタブでの送信を停止しました");
    expect(within(versionBanner).getByRole("button", { name: "再読み込み" })).toBeTruthy();

    act(() => {
      stub.emitSnapshot(makeSnapshot({ storageStatus: "quota_exceeded", snapshotSeq: 2 }));
    });
    const quotaBanner = await screen.findByTestId("outbox-banner-quota-exceeded");
    expect(quotaBanner).toHaveTextContent("保存容量が不足しています");
    fireEvent.click(within(quotaBanner).getByRole("button", { name: "再試行" }));
    await waitFor(() => {
      expect(stub.retryStorageAndSync).toHaveBeenCalledTimes(1);
    });
  });

  it("8d. renders storage_evicted banner and separate resync result row for both failure and success", async () => {
    mockOutboxApis();
    const evictedSnap = makeSnapshot(
      { storageStatus: "storage_evicted" },
      { storage_evicted: true },
    );
    const stub = new StubOutboxEngine(evictedSnap);
    renderOutboxScreen(stub);

    const evictedBanner = await screen.findByTestId("outbox-banner-storage-evicted");
    expect(evictedBanner).toHaveTextContent("送信箱データの消失を検出しました");

    // 1st attempt: still storage_evicted -> storage_failed row with 再取得 (I-4)
    stub.retryStorageAndSync.mockImplementationOnce(async () => {});
    fireEvent.click(within(evictedBanner).getByRole("button", { name: "再取得" }));
    await waitFor(() => {
      const resultRow = screen.getByTestId("outbox-evicted-resync-result");
      expect(resultRow).toHaveTextContent(
        "端末の保存状態を復旧できなかったため、サーバーの確定一覧を再取得できませんでした",
      );
      expect(within(resultRow).getByRole("button", { name: "再取得" })).toBeTruthy();
    });

    // 2nd attempt: recovers to ready & all conversations sync -> banner disappears, success row persists
    stub.retryStorageAndSync.mockImplementationOnce(async () => {
      stub.emitSnapshot(
        makeSnapshot({ storageStatus: "ready", snapshotSeq: 2 }, { storage_evicted: false }),
      );
    });
    fireEvent.click(
      within(screen.getByTestId("outbox-evicted-resync-result")).getByRole("button", {
        name: "再取得",
      }),
    );

    await waitFor(() => {
      expect(screen.queryByTestId("outbox-banner-storage-evicted")).toBeNull();
      expect(screen.getByTestId("outbox-evicted-resync-result")).toHaveTextContent(
        "サーバーの確定一覧を再取得しました",
      );
      expect(stub.syncConversation).toHaveBeenCalledWith("conv-main");
      expect(stub.syncConversation).toHaveBeenCalledWith("conv-proj-1");
    });
  });

  // 9. 取得不可
  it("9. shows unreadable alert without 0-count or empty state on read_error and unavailable", async () => {
    mockOutboxApis();
    const stub = new StubOutboxEngine(makeSnapshot({ storageStatus: "read_error" }));
    renderOutboxScreen(stub);

    const alertBox = await screen.findByTestId("outbox-storage-unreadable");
    expect(alertBox).toHaveTextContent("送信箱を読み取れませんでした（取得不可）");
    expect(screen.getByTestId("outbox-summary")).toHaveTextContent("取得不可");
    expect(screen.getByTestId("outbox-summary").textContent).not.toContain("0件");
    expect(screen.queryByTestId("outbox-empty-state")).toBeNull();

    // Transition to unavailable
    act(() => {
      stub.emitSnapshot(makeSnapshot({ storageStatus: "unavailable", snapshotSeq: 2 }));
    });
    await waitFor(() => {
      const updated = screen.getByTestId("outbox-storage-unreadable");
      expect(updated).toHaveTextContent("送信機能を停止しています");
      expect(updated).toHaveTextContent("メモリのみでの送信は行いません");
      expect(screen.queryByTestId("outbox-empty-state")).toBeNull();
    });
  });

  // 10. 空状態
  it("10. shows empty state only when pending=0, acked=0, pendingAckCommitCount=0; hides empty state while acked exists", async () => {
    mockOutboxApis();
    const stub = new StubOutboxEngine(makeSnapshot({ entries: [] }));
    renderOutboxScreen(stub);

    expect(await screen.findByTestId("outbox-empty-state")).toHaveTextContent(
      "未達のメッセージはありません",
    );

    act(() => {
      stub.emitSnapshot(
        makeSnapshot({
          snapshotSeq: 2,
          entries: [makeEntry({ message_id: "m-ack-only", state: "acked", attempt_count: 1 })],
        }),
      );
    });

    await waitFor(() => {
      expect(screen.queryByTestId("outbox-empty-state")).toBeNull();
      expect(screen.getByTestId("outbox-acked-section")).toBeTruthy();
    });
  });

  // 11. acked セクション
  it("11. renders normal acked row without actions, reconcile_failed row with resync and link, and pendingAckCommitCount notice", async () => {
    mockOutboxApis();
    const normalAcked = makeEntry({
      message_id: "ack-ok",
      conversation_id: "conv-main",
      state: "acked",
      reconcile_failed: false,
      enqueue_seq: 1,
    });
    const failedAcked = makeEntry({
      message_id: "ack-ng",
      conversation_id: "conv-proj-1",
      state: "acked",
      reconcile_failed: true,
      enqueue_seq: 2,
    });
    const stub = new StubOutboxEngine(
      makeSnapshot({
        entries: [normalAcked, failedAcked],
        pendingAckCommitCount: 2,
      }),
    );
    renderOutboxScreen(stub);

    const section = await screen.findByTestId("outbox-acked-section");
    await waitFor(() => {
      expect(section).toHaveTextContent("開発プロジェクト／仕様議論");
    });

    // pendingAckCommitCount notice
    const commitNotice = screen.getByTestId("outbox-pending-ack-commit-notice");
    expect(commitNotice).toHaveTextContent("サーバー受付済み・端末への記録未完了");
    fireEvent.click(within(commitNotice).getByRole("button", { name: "記録の再試行" }));
    await waitFor(() => {
      expect(stub.retryStorageAndSync).toHaveBeenCalledTimes(1);
    });

    // normal acked row: no buttons
    const okRow = screen.getByTestId("outbox-acked-row-ack-ok");
    expect(okRow).toHaveTextContent("サーバー受付済み（同期中）");
    expect(within(okRow).queryAllByRole("button")).toHaveLength(0);

    // reconcile_failed row: notice + resync button + conversation link
    const ngRow = screen.getByTestId("outbox-acked-row-ack-ng");
    expect(ngRow).toHaveTextContent("サーバーで受付済みですが、確定一覧との照合が完了していません");
    expect(within(ngRow).getByRole("link", { name: "対象会話を開く" }).getAttribute("href")).toBe(
      "/projects/proj-1",
    );
    fireEvent.click(within(ngRow).getByRole("button", { name: "確定一覧を再取得" }));
    await waitFor(() => {
      expect(stub.syncConversation).toHaveBeenCalledWith("conv-proj-1");
    });
  });

  // 12. 行の表示項目：本文展開、滞留・試行回数、replaces_message_id 目印、理由と次回試行時刻
  it("12. renders expandable long body, elapsed/attempt count, replaces_message_id marker, reason, and next attempt time", async () => {
    mockOutboxApis();
    const longBodyText = "あ".repeat(160);
    const nextAttemptAt = Date.now() + 30_000;

    const untriedReplaced = makeEntry({
      message_id: "m-long-untried",
      state: "queued",
      attempt_count: 0,
      replaces_message_id: "m-old-1",
      enqueue_seq: 1,
      enqueued_at: Date.now() - 180_000,
      request: {
        message_id: "m-long-untried",
        content_md: longBodyText,
        recipients: [{ member_id: "mem-1" }],
      },
    });
    const retryEntry = makeEntry({
      message_id: "m-retry-info",
      state: "queued",
      attempt_count: 3,
      last_attempt_at: Date.now() - 10_000,
      last_error_class: "timeout",
      next_attempt_at: nextAttemptAt,
      enqueue_seq: 2,
      enqueued_at: Date.now() - 300_000,
    });

    const stub = new StubOutboxEngine(makeSnapshot({ entries: [untriedReplaced, retryEntry] }));
    renderOutboxScreen(stub);

    const row1 = await screen.findByTestId("outbox-row-m-long-untried");
    expect(row1).toHaveTextContent("修正後の再送（元の順序を引き継ぎ）");
    expect(row1).toHaveTextContent("未試行");
    expect(row1).toHaveTextContent("滞留");

    // Expand & collapse long body
    const bodyEl = screen.getByTestId("outbox-row-body-m-long-untried");
    expect(bodyEl.className).toContain("line-clamp-3");
    const expandBtn = within(row1).getByRole("button", { name: "本文をすべて表示" });
    fireEvent.click(expandBtn);
    expect(bodyEl.className).not.toContain("line-clamp-3");
    const collapseBtn = within(row1).getByRole("button", { name: "本文を折りたたむ" });
    fireEvent.click(collapseBtn);
    expect(bodyEl.className).toContain("line-clamp-3");

    // Retry entry: attempt count, reason, nextAttemptAt
    const row2 = screen.getByTestId("outbox-row-m-retry-info");
    expect(row2).toHaveTextContent("試行 3回");
    expect(screen.getByTestId("outbox-row-reason-m-retry-info")).toHaveTextContent(
      "理由：タイムアウト",
    );
    const nextEl = screen.getByTestId("outbox-row-next-attempt-m-retry-info");
    expect(nextEl).toHaveTextContent("次回試行可能");
    expect(nextEl.querySelector("time")?.getAttribute("datetime")).toBe(
      new Date(nextAttemptAt).toISOString(),
    );
  });

  // =========================================================================
  // 往復2 回帰テスト（I-1〜I-8・N-1・N-2・補足の対照）
  // =========================================================================

  describe("I-1: re-validates mutation eligibility through final confirmation and prevents concurrent cancel/replace", () => {
    it("I-1a: blocks cancel (0 engine calls) when snapshot becomes version_outdated, unreadable, or entry changes to sending while cancel dialog is open", async () => {
      mockOutboxApis();
      const untried = makeEntry({
        message_id: "m-i1-cancel",
        state: "queued",
        attempt_count: 0,
        acceptance_unknown: false,
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [untried] }));
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-i1-cancel");

      // (1) Reactive change to version_outdated while dialog is open
      fireEvent.click(within(row).getByRole("button", { name: "取り消し" }));
      expect(screen.getByTestId("outbox-cancel-dialog-m-i1-cancel")).toBeTruthy();

      act(() => {
        stub.emitSnapshot(
          makeSnapshot({
            entries: [untried],
            storageStatus: "version_outdated",
            snapshotSeq: 2,
          }),
        );
      });
      const maybeConfirm1 = screen.queryByRole("button", { name: "取り消す" });
      if (maybeConfirm1) {
        fireEvent.click(maybeConfirm1);
      }
      expect(stub.cancel).toHaveBeenCalledTimes(0);
      expect(screen.queryByTestId("outbox-cancel-dialog-m-i1-cancel")).toBeNull();

      // Recover to ready, open dialog again, then mutate snapshot synchronously before click (read_error / sending)
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ entries: [untried], storageStatus: "ready", snapshotSeq: 3 }),
        );
      });
      fireEvent.click(within(row).getByRole("button", { name: "取り消し" }));
      const dialog2 = screen.getByTestId("outbox-cancel-dialog-m-i1-cancel");
      stub.setSnapshotSilently(
        makeSnapshot({
          entries: [{ ...untried, state: "sending", attempt_count: 1 }],
          snapshotSeq: 4,
        }),
      );
      fireEvent.click(within(dialog2).getByRole("button", { name: "取り消す" }));

      await waitFor(() => {
        expect(screen.queryByTestId("outbox-cancel-dialog-m-i1-cancel")).toBeNull();
      });
      expect(stub.cancel).toHaveBeenCalledTimes(0);
      expect(screen.getByTestId("outbox-row-feedback-m-i1-cancel")).toBeTruthy();

      // (3) Reactive transition to sending while dialog is open
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ entries: [untried], storageStatus: "ready", snapshotSeq: 5 }),
        );
      });
      fireEvent.click(within(row).getByRole("button", { name: "取り消し" }));
      expect(screen.getByTestId("outbox-cancel-dialog-m-i1-cancel")).toBeTruthy();
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({
            entries: [{ ...untried, state: "sending", attempt_count: 1 }],
            snapshotSeq: 6,
          }),
        );
      });
      const maybeConfirm3 = screen.queryByRole("button", { name: "取り消す" });
      if (maybeConfirm3) {
        fireEvent.click(maybeConfirm3);
      }
      expect(stub.cancel).toHaveBeenCalledTimes(0);
      expect(screen.queryByTestId("outbox-cancel-dialog-m-i1-cancel")).toBeNull();
    });

    it("I-1b: blocks replaceFailed (0 engine calls) when snapshot becomes non-mutable or entry state changes while replace confirmation dialog is open", async () => {
      mockOutboxApis();
      const failedUnknown = makeEntry({
        message_id: "m-i1-replace",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 2,
        acceptance_unknown: true,
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [failedUnknown] }));
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-i1-replace");
      fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
      const form = screen.getByTestId("outbox-edit-form-m-i1-replace");
      await waitFor(() => {
        const submitBtn = within(form).getByRole("button", {
          name: "修正して再送を確定",
        }) as HTMLButtonElement;
        expect(submitBtn.disabled).toBe(false);
      });

      // (1) Open confirm dialog, then snapshot becomes readOnly
      fireEvent.click(within(form).getByRole("button", { name: "修正して再送を確定" }));
      expect(await screen.findByTestId("outbox-replace-confirm-dialog-m-i1-replace")).toBeTruthy();

      act(() => {
        stub.emitSnapshot(
          makeSnapshot({
            entries: [failedUnknown],
            readOnly: true,
            snapshotSeq: 2,
          }),
        );
      });
      const maybeContinue1 = screen.queryByRole("button", { name: "続ける" });
      if (maybeContinue1) {
        fireEvent.click(maybeContinue1);
      }
      expect(stub.replaceFailed).toHaveBeenCalledTimes(0);
      expect(screen.queryByTestId("outbox-replace-confirm-dialog-m-i1-replace")).toBeNull();

      // (2) Recover to writable, open confirm dialog, then entry state changes to queued before click
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ entries: [failedUnknown], readOnly: false, snapshotSeq: 3 }),
        );
      });
      fireEvent.click(within(form).getByRole("button", { name: "修正して再送を確定" }));
      const confirm2 = await screen.findByTestId("outbox-replace-confirm-dialog-m-i1-replace");
      stub.setSnapshotSilently(
        makeSnapshot({
          entries: [{ ...failedUnknown, state: "queued" }],
          snapshotSeq: 4,
        }),
      );
      fireEvent.click(within(confirm2).getByRole("button", { name: "続ける" }));

      await waitFor(() => {
        expect(screen.queryByTestId("outbox-replace-confirm-dialog-m-i1-replace")).toBeNull();
      });
      expect(stub.replaceFailed).toHaveBeenCalledTimes(0);
    });

    it("I-1c: disables cancel while replace is in flight and disables replace while cancel is in flight on the same row", async () => {
      mockOutboxApis();
      const failed = makeEntry({
        message_id: "m-i1-mutex",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        acceptance_unknown: false,
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [failed] }));

      let resolveReplace: ((res: ReplaceResult) => void) | null = null;
      stub.replaceFailed.mockImplementationOnce(
        () =>
          new Promise<ReplaceResult>((resolve) => {
            resolveReplace = resolve;
          }),
      );

      let resolveCancel: ((res: CancelResult) => void) | null = null;
      stub.cancel.mockImplementationOnce(
        () =>
          new Promise<CancelResult>((resolve) => {
            resolveCancel = resolve;
          }),
      );

      renderOutboxScreen(stub);
      const row = await screen.findByTestId("outbox-row-m-i1-mutex");

      // Start replace -> cancel button on same row must be disabled
      fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
      const form = screen.getByTestId("outbox-edit-form-m-i1-mutex");
      await waitFor(() => {
        expect(
          (within(form).getByRole("button", { name: "修正して再送を確定" }) as HTMLButtonElement)
            .disabled,
        ).toBe(false);
      });
      fireEvent.click(within(form).getByRole("button", { name: "修正して再送を確定" }));

      await waitFor(() => {
        expect(stub.replaceFailed).toHaveBeenCalledTimes(1);
        expect(
          (within(row).getByRole("button", { name: "取り消し" }) as HTMLButtonElement).disabled,
        ).toBe(true);
      });

      await act(async () => {
        resolveReplace?.({ ok: false, error: "write_error", message: "retry later" });
      });

      // Start cancel -> replace entry button and form submit must be disabled
      await waitFor(() => {
        expect(
          (within(row).getByRole("button", { name: "取り消し" }) as HTMLButtonElement).disabled,
        ).toBe(false);
      });
      fireEvent.click(within(row).getByRole("button", { name: "取り消し" }));
      const cancelDialog = screen.getByTestId("outbox-cancel-dialog-m-i1-mutex");
      fireEvent.click(within(cancelDialog).getByRole("button", { name: "取り消す" }));

      await waitFor(() => {
        expect(stub.cancel).toHaveBeenCalledTimes(1);
        expect(
          (within(row).getByRole("button", { name: "修正して再送" }) as HTMLButtonElement).disabled,
        ).toBe(true);
      });

      await act(async () => {
        resolveCancel?.({ ok: true, message_id: "m-i1-mutex" });
      });
    });

    it("I-1d: still allows canceling an untried queued entry when only global pauses (429 / auth / prolonged) are active", async () => {
      mockOutboxApis();
      const untried = makeEntry({
        message_id: "m-i1-paused-cancel",
        state: "queued",
        attempt_count: 0,
        acceptance_unknown: false,
      });
      const stub = new StubOutboxEngine(
        makeSnapshot(
          { entries: [untried] },
          {
            auth_paused: true,
            rate_limit_until: Date.now() + 60_000,
            prolonged_failure_paused: true,
          },
        ),
      );
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-i1-paused-cancel");
      const cancelBtn = within(row).getByRole("button", { name: "取り消し" }) as HTMLButtonElement;
      expect(cancelBtn.disabled).toBe(false);

      fireEvent.click(cancelBtn);
      const dialog = screen.getByTestId("outbox-cancel-dialog-m-i1-paused-cancel");
      fireEvent.click(within(dialog).getByRole("button", { name: "取り消す" }));

      await waitFor(() => {
        expect(stub.cancel).toHaveBeenCalledWith("m-i1-paused-cancel");
      });
    });

    it("I-1e (従来動作の固定): preserves dedicated feedback message when cancel returns already_started", async () => {
      mockOutboxApis();
      const untried = makeEntry({
        message_id: "m-i1-started",
        state: "queued",
        attempt_count: 0,
        acceptance_unknown: false,
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [untried] }));
      stub.cancel.mockResolvedValueOnce({
        ok: false,
        error: "already_started",
        message: "already started",
      });
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-i1-started");
      fireEvent.click(within(row).getByRole("button", { name: "取り消し" }));
      fireEvent.click(
        within(screen.getByTestId("outbox-cancel-dialog-m-i1-started")).getByRole("button", {
          name: "取り消す",
        }),
      );

      await waitFor(() => {
        expect(screen.getByTestId("outbox-row-feedback-m-i1-started")).toHaveTextContent(
          "送信が開始されたため取り消せませんでした",
        );
      });
    });
  });

  describe("I-2: recipient eligibility requires verified non-archived member list independent from conversations", () => {
    it("I-2a: blocks replaceFailed (0 calls) while members are loading, errored (with refetch), missing target, or archived, while keeping draft content", async () => {
      let resolveInitialMembers: ((res: Response) => void) | null = null;
      let membersCallCount = 0;
      mockOutboxApis({
        membersHandler: () => {
          membersCallCount += 1;
          if (membersCallCount === 1) {
            return new Promise<Response>((resolve) => {
              resolveInitialMembers = resolve;
            });
          }
          if (membersCallCount === 2) {
            // Refetch returns list where original mem-missing does not exist and mem-archived is archived
            return jsonResponse({
              members: [
                { id: "mem-2", name: "設計 AI", is_archived: false },
                { id: "mem-archived", name: "旧メンバー", is_archived: true },
              ],
            });
          }
          return jsonResponse({
            members: [
              { id: "mem-2", name: "設計 AI", is_archived: false },
              { id: "mem-archived", name: "旧メンバー", is_archived: true },
            ],
          });
        },
      });

      const missingEntry = makeEntry({
        message_id: "m-i2-missing",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        enqueue_seq: 1,
        request: {
          message_id: "m-i2-missing",
          content_md: "元の本文A",
          recipients: [{ member_id: "mem-missing" }],
        },
      });
      const archivedEntry = makeEntry({
        message_id: "m-i2-archived",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        enqueue_seq: 2,
        request: {
          message_id: "m-i2-archived",
          content_md: "元の本文B",
          recipients: [{ member_id: "mem-archived" }],
        },
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [missingEntry, archivedEntry] }));
      renderOutboxScreen(stub);

      // (1) Loading state: cannot submit, draft content can be typed and is kept
      const row1 = await screen.findByTestId("outbox-row-m-i2-missing");
      fireEvent.click(within(row1).getByRole("button", { name: "修正して再送" }));
      const form1 = screen.getByTestId("outbox-edit-form-m-i2-missing");
      expect(screen.getByTestId("outbox-recipient-loading-m-i2-missing")).toBeTruthy();

      fireEvent.change(within(form1).getByLabelText("本文"), {
        target: { value: "未確認中に書いた下書き" },
      });
      const submitBtn1 = within(form1).getByRole("button", {
        name: "修正して再送を確定",
      }) as HTMLButtonElement;
      expect(submitBtn1.disabled).toBe(true);
      fireEvent.submit(form1);
      expect(stub.replaceFailed).toHaveBeenCalledTimes(0);

      // (2) Error state: shows error alert + refetch button, keeps draft, submit still 0 calls
      await act(async () => {
        resolveInitialMembers?.(new Response("server error", { status: 500 }));
      });
      await waitFor(() => {
        expect(screen.getByTestId("outbox-recipient-error-m-i2-missing")).toBeTruthy();
      });
      expect((within(form1).getByLabelText("本文") as HTMLTextAreaElement).value).toBe(
        "未確認中に書いた下書き",
      );
      expect(
        (within(form1).getByRole("button", { name: "修正して再送を確定" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      fireEvent.submit(form1);
      expect(stub.replaceFailed).toHaveBeenCalledTimes(0);

      // Click refetch -> resolves with mem-2 active, mem-archived archived, mem-missing absent
      fireEvent.click(screen.getByTestId("outbox-recipient-refetch-m-i2-missing"));

      // (3) Target missing from loaded members -> blocked (0 calls), draft preserved
      await waitFor(() => {
        expect(screen.getByTestId("outbox-recipient-not-found-m-i2-missing")).toBeTruthy();
      });
      expect((within(form1).getByLabelText("本文") as HTMLTextAreaElement).value).toBe(
        "未確認中に書いた下書き",
      );
      expect(
        (within(form1).getByRole("button", { name: "修正して再送を確定" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      fireEvent.submit(form1);
      expect(stub.replaceFailed).toHaveBeenCalledTimes(0);

      // (4) Archived original recipient -> blocked (0 calls)
      const row2 = screen.getByTestId("outbox-row-m-i2-archived");
      fireEvent.click(within(row2).getByRole("button", { name: "修正して再送" }));
      const form2 = screen.getByTestId("outbox-edit-form-m-i2-archived");
      expect(form2).toHaveTextContent("アーカイブ済みのため選択できません");
      expect(
        (within(form2).getByRole("button", { name: "修正して再送を確定" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      fireEvent.submit(form2);
      expect(stub.replaceFailed).toHaveBeenCalledTimes(0);
    });

    it("I-2b: blocks replaceFailed when late-arriving members mark original recipient archived (even via confirm), then succeeds once after selecting another active member", async () => {
      let resolveMembers: ((res: Response) => void) | null = null;
      mockOutboxApis({
        membersHandler: () =>
          new Promise<Response>((resolve) => {
            resolveMembers = resolve;
          }),
      });

      const entry = makeEntry({
        message_id: "m-i2-late",
        conversation_id: "conv-main",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 2,
        acceptance_unknown: true,
        request: {
          message_id: "m-i2-late",
          content_md: "元の本文",
          recipients: [{ member_id: "mem-1" }],
        },
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-i2-late");
      fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
      const form = screen.getByTestId("outbox-edit-form-m-i2-late");
      fireEvent.change(within(form).getByLabelText("本文"), {
        target: { value: "遅着検証の下書き" },
      });

      // Attempt submit before members arrive (on pre-fix code this opens confirm dialog with fallback recipient)
      fireEvent.submit(form);

      // Members arrive late revealing mem-1 is archived
      await act(async () => {
        resolveMembers?.(
          jsonResponse({
            members: [
              { id: "mem-1", name: "司会 AI", is_archived: true },
              { id: "mem-2", name: "設計 AI", is_archived: false },
            ],
          }),
        );
      });

      // If confirm dialog had opened (pre-fix behavior), clicking "続ける" must still not call replaceFailed
      const maybeConfirm = screen.queryByTestId("outbox-replace-confirm-dialog-m-i2-late");
      if (maybeConfirm) {
        fireEvent.click(within(maybeConfirm).getByRole("button", { name: "続ける" }));
      }
      expect(stub.replaceFailed).toHaveBeenCalledTimes(0);

      // Wait for archived notice and verify draft is still preserved
      await waitFor(() => {
        expect(form).toHaveTextContent("アーカイブ済みのため選択できません");
      });
      expect((within(form).getByLabelText("本文") as HTMLTextAreaElement).value).toBe(
        "遅着検証の下書き",
      );

      // Select another active member (mem-2) -> confirm -> replaceFailed called exactly once for same row
      fireEvent.change(within(form).getByLabelText("指名先メンバー"), {
        target: { value: "mem-2" },
      });
      fireEvent.click(within(form).getByRole("button", { name: "修正して再送を確定" }));
      const confirmDialog = await screen.findByTestId("outbox-replace-confirm-dialog-m-i2-late");
      fireEvent.click(within(confirmDialog).getByRole("button", { name: "続ける" }));

      await waitFor(() => {
        expect(stub.replaceFailed).toHaveBeenCalledTimes(1);
        expect(stub.replaceFailed).toHaveBeenCalledWith("m-i2-late", {
          content_md: "遅着検証の下書き",
          recipients: [{ member_id: "mem-2" }],
        });
      });
    });

    it("I-2c: allows selecting a loaded active member and submitting as soon as members arrive even while conversations lookup is still pending", async () => {
      mockOutboxApis({
        conversationsHandler: () => new Promise<Response>(() => {}),
        members: [
          { id: "mem-1", name: "司会 AI", is_archived: false },
          { id: "mem-2", name: "設計 AI", is_archived: false },
        ],
      });

      const entry = makeEntry({
        message_id: "m-i2-fast-members",
        conversation_id: "conv-main",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        acceptance_unknown: false,
        request: {
          message_id: "m-i2-fast-members",
          content_md: "修正前",
          recipients: [{ member_id: "mem-1" }],
        },
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-i2-fast-members");
      fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
      const form = screen.getByTestId("outbox-edit-form-m-i2-fast-members");

      // Wait for mem-2 from /api/v1/members even though /api/v1/conversations never resolves
      await waitFor(() => {
        const select = within(form).getByLabelText("指名先メンバー") as HTMLSelectElement;
        expect(Array.from(select.options).some((opt) => opt.value === "mem-2")).toBe(true);
      });
      fireEvent.change(within(form).getByLabelText("指名先メンバー"), {
        target: { value: "mem-2" },
      });
      fireEvent.change(within(form).getByLabelText("本文"), {
        target: { value: "会話未完了でも送信可能" },
      });
      fireEvent.click(within(form).getByRole("button", { name: "修正して再送を確定" }));

      await waitFor(() => {
        expect(stub.replaceFailed).toHaveBeenCalledTimes(1);
        expect(stub.replaceFailed).toHaveBeenCalledWith("m-i2-fast-members", {
          content_md: "会話未完了でも送信可能",
          recipients: [{ member_id: "mem-2" }],
        });
      });
    });
  });

  describe("I-3: 409 check states and conversation link recovery across 409 / acked / 403", () => {
    it("I-3a: distinguishes sync_failed (false and rejection), not_confirmed (no row / other ID / non-confirmed same ID), and found", async () => {
      mockOutboxApis();
      const entry = makeEntry({
        message_id: "m-i3-409",
        conversation_id: "conv-main",
        state: "failed_permanent",
        last_error_class: "http_409",
        attempt_count: 1,
        request: {
          message_id: "m-i3-409",
          content_md: "同じ本文",
          recipients: [{ member_id: "mem-1" }],
        },
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-i3-409");
      const checkBtn = within(row).getByRole("button", { name: "既存の受付メッセージを確認する" });

      // (1) syncConversation returns false -> sync_failed
      stub.syncConversation.mockResolvedValueOnce(false);
      fireEvent.click(checkBtn);
      await waitFor(() => {
        const box = screen.getByTestId("outbox-row-conflict-check-m-i3-409");
        expect(box).toHaveTextContent("確定一覧の同期に失敗しました");
        expect(within(box).getByRole("button", { name: "再取得" })).toBeTruthy();
      });

      // (2) syncConversation rejects -> sync_failed (does not stay stuck in 確認中)
      stub.syncConversation.mockRejectedValueOnce(new Error("sync exploded"));
      fireEvent.click(checkBtn);
      await waitFor(() => {
        const box = screen.getByTestId("outbox-row-conflict-check-m-i3-409");
        expect(box).toHaveTextContent("確定一覧の同期に失敗しました");
        expect(box.textContent).not.toContain("確認中");
        expect(within(box).getByRole("button", { name: "再取得" })).toBeTruthy();
      });

      // (3) sync succeeds, confirmed row exists with same content but DIFFERENT message_id -> not_confirmed
      stub.setConversationDisplay("conv-main", {
        conversation_id: "conv-main",
        cursor_seq: 1,
        last_sync_error: null,
        rows: [
          {
            kind: "confirmed",
            message_id: "m-other-id",
            server_seq: 1,
            display_category: "normal",
            has_body: true,
            local_outbox: null,
            message: {
              id: "m-other-id",
              conversation_id: "conv-main",
              project_id: null,
              server_seq: 1,
              turn_seq: 1,
              sender_type: "user",
              sender_member_id: null,
              content_md: "同じ本文",
              delivery_status: "accepted",
              job_id: "job-other",
              created_at: "2026-12-14T00:00:00Z",
              updated_at: "2026-12-14T00:00:00Z",
            },
          },
        ],
      });
      stub.syncConversation.mockResolvedValueOnce(true);
      fireEvent.click(checkBtn);
      await waitFor(() => {
        const box = screen.getByTestId("outbox-row-conflict-check-m-i3-409");
        expect(box).toHaveTextContent("同じメッセージ ID の受付済み行は確認できませんでした");
        expect(within(box).getByRole("button", { name: "再取得" })).toBeTruthy();
      });

      // (4) sync succeeds, SAME message_id exists but kind is NOT confirmed (local) -> not_confirmed
      stub.setConversationDisplay("conv-main", {
        conversation_id: "conv-main",
        cursor_seq: 1,
        last_sync_error: null,
        rows: [
          {
            kind: "local",
            message_id: "m-i3-409",
            enqueue_seq: entry.enqueue_seq,
            entry,
            is_conflict_separate: true,
            syncing_after_remote_delete: false,
          },
        ],
      });
      stub.syncConversation.mockResolvedValueOnce(true);
      fireEvent.click(checkBtn);
      await waitFor(() => {
        expect(screen.getByTestId("outbox-row-conflict-check-m-i3-409")).toHaveTextContent(
          "同じメッセージ ID の受付済み行は確認できませんでした",
        );
      });

      // (5) sync succeeds, SAME message_id with kind="confirmed" -> found
      stub.setConversationDisplay("conv-main", {
        conversation_id: "conv-main",
        cursor_seq: 2,
        last_sync_error: null,
        rows: [
          {
            kind: "confirmed",
            message_id: "m-i3-409",
            server_seq: 2,
            display_category: "normal",
            has_body: true,
            local_outbox: null,
            message: {
              id: "m-i3-409",
              conversation_id: "conv-main",
              project_id: null,
              server_seq: 2,
              turn_seq: 2,
              sender_type: "user",
              sender_member_id: null,
              content_md: "サーバー側本文",
              delivery_status: "accepted",
              job_id: "job-confirmed",
              created_at: "2026-12-14T00:00:00Z",
              updated_at: "2026-12-14T00:00:00Z",
            },
          },
        ],
      });
      stub.syncConversation.mockResolvedValueOnce(true);
      fireEvent.click(checkBtn);
      await waitFor(() => {
        const box = screen.getByTestId("outbox-row-conflict-check-m-i3-409");
        expect(box).toHaveTextContent("サーバーで受付済みのメッセージがあります");
        expect(within(box).getByRole("link", { name: "対象会話を開く" }).getAttribute("href")).toBe(
          "/",
        );
      });
    });

    it("I-3b: recovers 409 conversation link after initial conversations fetch fails and user refetches conversations", async () => {
      let shouldSucceedConversations = false;
      mockOutboxApis({
        conversationsHandler: () => {
          if (!shouldSucceedConversations) {
            return new Response("down", { status: 503 });
          }
          return jsonResponse({
            conversations: [
              {
                id: "conv-proj-1",
                scope_type: "project_stream",
                project_id: "proj-1",
                parent_conversation_id: null,
                title: "仕様議論",
              },
            ],
          });
        },
      });

      const entry = makeEntry({
        message_id: "m-i3-link",
        conversation_id: "conv-proj-1",
        state: "failed_permanent",
        last_error_class: "http_409",
        attempt_count: 1,
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
      stub.setConversationDisplay("conv-proj-1", {
        conversation_id: "conv-proj-1",
        cursor_seq: 5,
        last_sync_error: null,
        rows: [
          {
            kind: "confirmed",
            message_id: "m-i3-link",
            server_seq: 5,
            display_category: "normal",
            has_body: true,
            local_outbox: null,
            message: {
              id: "m-i3-link",
              conversation_id: "conv-proj-1",
              project_id: "proj-1",
              server_seq: 5,
              turn_seq: 1,
              sender_type: "user",
              sender_member_id: null,
              content_md: "確定済み",
              delivery_status: "accepted",
              job_id: "job-5",
              created_at: "2026-12-14T00:00:00Z",
              updated_at: "2026-12-14T00:00:00Z",
            },
          },
        ],
      });

      renderOutboxScreen(stub);
      const row = await screen.findByTestId("outbox-row-m-i3-link");

      fireEvent.click(within(row).getByRole("button", { name: "既存の受付メッセージを確認する" }));
      await waitFor(() => {
        const box = screen.getByTestId("outbox-row-conflict-check-m-i3-link");
        expect(box).toHaveTextContent("サーバーで受付済みのメッセージがあります");
        expect(box).toHaveTextContent("対象会話を解決できないためリンクを表示できません");
        expect(within(box).queryByRole("link", { name: "対象会話を開く" })).toBeNull();
        expect(screen.getByTestId("outbox-row-conflict-refetch-conv-m-i3-link")).toBeTruthy();
      });

      // Refetch conversations -> link recovers on the same screen without losing "found" state
      shouldSucceedConversations = true;
      fireEvent.click(screen.getByTestId("outbox-row-conflict-refetch-conv-m-i3-link"));

      await waitFor(() => {
        const box = screen.getByTestId("outbox-row-conflict-check-m-i3-link");
        expect(box).toHaveTextContent("サーバーで受付済みのメッセージがあります");
        const link = within(box).getByRole("link", { name: "対象会話を開く" });
        expect(link.getAttribute("href")).toBe("/projects/proj-1");
      });
    });

    it("I-3c: recovers conversation links on acked reconcile_failed row and 403 row via 会話情報を再取得", async () => {
      let shouldSucceedConversations = false;
      mockOutboxApis({
        conversationsHandler: () => {
          if (!shouldSucceedConversations) {
            return new Response("down", { status: 503 });
          }
          return jsonResponse({
            conversations: [
              {
                id: "conv-proj-1",
                scope_type: "project_stream",
                project_id: "proj-1",
                parent_conversation_id: null,
                title: "仕様議論",
              },
            ],
          });
        },
      });

      const forbiddenEntry = makeEntry({
        message_id: "m-i3-403",
        conversation_id: "conv-proj-1",
        state: "failed_permanent",
        last_error_class: "http_403",
        attempt_count: 1,
        enqueue_seq: 1,
      });
      const ackedFailed = makeEntry({
        message_id: "m-i3-acked",
        conversation_id: "conv-proj-1",
        state: "acked",
        reconcile_failed: true,
        attempt_count: 1,
        enqueue_seq: 2,
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [forbiddenEntry, ackedFailed] }));
      renderOutboxScreen(stub);

      // Both rows show unresolved refetch button instead of dead end
      const refetch403 = await screen.findByTestId("outbox-403-refetch-conv-m-i3-403");
      const refetchAcked = await screen.findByTestId("outbox-acked-refetch-conv-m-i3-acked");
      expect(refetch403).toHaveTextContent("会話情報を再取得");
      expect(refetchAcked).toHaveTextContent("会話情報を再取得");

      // Refetch conversations -> both rows recover links to /projects/proj-1
      shouldSucceedConversations = true;
      fireEvent.click(refetch403);

      await waitFor(() => {
        const row403 = screen.getByTestId("outbox-row-m-i3-403");
        expect(
          within(row403)
            .getByRole("link", { name: "原因を確認（対象会話へ）" })
            .getAttribute("href"),
        ).toBe("/projects/proj-1");

        const rowAcked = screen.getByTestId("outbox-acked-row-m-i3-acked");
        expect(
          within(rowAcked).getByRole("link", { name: "対象会話を開く" }).getAttribute("href"),
        ).toBe("/projects/proj-1");
      });
    });
  });

  describe("I-4: storage_evicted resync requires storage recovery + conversations fetch + all-conversation sync", () => {
    it("I-4a: reports server_unconfirmed (not succeeded) when storage becomes ready but conversations fetch fails, sync returns false, partial sync fails, or sync throws", async () => {
      let conversationsFail = true;
      mockOutboxApis({
        conversationsHandler: () => {
          if (conversationsFail) {
            return new Response("error", { status: 503 });
          }
          return jsonResponse({
            conversations: [
              {
                id: "conv-main",
                scope_type: "main",
                project_id: null,
                parent_conversation_id: null,
                title: null,
              },
              {
                id: "conv-proj-1",
                scope_type: "project_stream",
                project_id: "proj-1",
                parent_conversation_id: null,
                title: "仕様議論",
              },
            ],
          });
        },
      });

      const stub = new StubOutboxEngine(
        makeSnapshot({ storageStatus: "storage_evicted" }, { storage_evicted: true }),
      );
      stub.retryStorageAndSync.mockImplementation(async () => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "ready", snapshotSeq: 2 }, { storage_evicted: false }),
        );
      });
      renderOutboxScreen(stub);

      // (1) Conversations fetch fails -> server_unconfirmed
      const evictedBanner = await screen.findByTestId("outbox-banner-storage-evicted");
      fireEvent.click(within(evictedBanner).getByRole("button", { name: "再取得" }));
      await waitFor(() => {
        expect(screen.getByTestId("outbox-evicted-resync-result")).toHaveTextContent(
          "端末の保存状態は復旧しましたが、サーバーの確定一覧は未確認です",
        );
      });

      // (2) Conversations fetch succeeds, but syncConversation returns false -> server_unconfirmed
      conversationsFail = false;
      stub.syncConversation.mockResolvedValueOnce(false);
      fireEvent.click(
        within(screen.getByTestId("outbox-evicted-resync-result")).getByRole("button", {
          name: "再取得",
        }),
      );
      await waitFor(() => {
        expect(stub.syncConversation).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId("outbox-evicted-resync-result")).toHaveTextContent(
          "端末の保存状態は復旧しましたが、サーバーの確定一覧は未確認です",
        );
      });

      // (3) Partial failure: 1st conversation succeeds, 2nd fails -> server_unconfirmed
      stub.syncConversation.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      fireEvent.click(
        within(screen.getByTestId("outbox-evicted-resync-result")).getByRole("button", {
          name: "再取得",
        }),
      );
      await waitFor(() => {
        expect(stub.syncConversation).toHaveBeenCalledTimes(3);
        expect(screen.getByTestId("outbox-evicted-resync-result")).toHaveTextContent(
          "端末の保存状態は復旧しましたが、サーバーの確定一覧は未確認です",
        );
      });

      // (4) syncConversation throws -> server_unconfirmed
      stub.syncConversation.mockRejectedValueOnce(new Error("sync network error"));
      fireEvent.click(
        within(screen.getByTestId("outbox-evicted-resync-result")).getByRole("button", {
          name: "再取得",
        }),
      );
      await waitFor(() => {
        expect(stub.syncConversation).toHaveBeenCalledTimes(4);
        expect(screen.getByTestId("outbox-evicted-resync-result")).toHaveTextContent(
          "端末の保存状態は復旧しましたが、サーバーの確定一覧は未確認です",
        );
      });
    });

    it("I-4b/c: shows succeeded only when all conversations sync, and invalidates success display upon a new storage_evicted snapshot", async () => {
      mockOutboxApis();
      const stub = new StubOutboxEngine(
        makeSnapshot({ storageStatus: "storage_evicted" }, { storage_evicted: true }),
      );
      stub.retryStorageAndSync.mockImplementationOnce(async () => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "ready", snapshotSeq: 2 }, { storage_evicted: false }),
        );
      });
      stub.syncConversation.mockResolvedValue(true);

      renderOutboxScreen(stub);
      const evictedBanner = await screen.findByTestId("outbox-banner-storage-evicted");
      fireEvent.click(within(evictedBanner).getByRole("button", { name: "再取得" }));

      await waitFor(() => {
        expect(screen.getByTestId("outbox-evicted-resync-result")).toHaveTextContent(
          "サーバーの確定一覧を再取得しました",
        );
        expect(stub.syncConversation).toHaveBeenCalledWith("conv-main");
        expect(stub.syncConversation).toHaveBeenCalledWith("conv-proj-1");
      });

      // A new eviction arrives -> old success result must be invalidated (removed)
      act(() => {
        stub.emitSnapshot(
          makeSnapshot(
            { storageStatus: "storage_evicted", snapshotSeq: 3 },
            { storage_evicted: true },
          ),
        );
      });
      await waitFor(() => {
        expect(screen.getByTestId("outbox-banner-storage-evicted")).toBeTruthy();
        expect(screen.queryByTestId("outbox-evicted-resync-result")).toBeNull();
      });
    });
  });

  describe("I-5: count availability, independent pendingAckCommit notice, unavailable retry, and no empty state on eviction", () => {
    it("I-5a: does not show 滞留 0件 when 429 coexists with read_error", async () => {
      mockOutboxApis();
      const stub = new StubOutboxEngine(
        makeSnapshot(
          { storageStatus: "read_error", entries: [] },
          { rate_limit_until: Date.now() + 90_000 },
        ),
      );
      renderOutboxScreen(stub);

      const rateBanner = await screen.findByTestId("outbox-banner-rate-limit");
      expect(screen.getByTestId("outbox-summary")).toHaveTextContent("取得不可");
      expect(rateBanner).toHaveTextContent("件数利用不可");
      expect(rateBanner.textContent).not.toContain("滞留 0件");
    });

    it("I-5b: keeps pendingAckCommitCount notice during read_error and disables 記録の再試行 with reason whenever non-mutable (read_error & version_outdated)", async () => {
      mockOutboxApis();
      const stub = new StubOutboxEngine(
        makeSnapshot({
          storageStatus: "read_error",
          pendingAckCommitCount: 2,
          entries: [],
        }),
      );
      renderOutboxScreen(stub);

      const commitNotice = await screen.findByTestId("outbox-pending-ack-commit-notice");
      expect(commitNotice).toHaveTextContent("2件");
      const retryBtn = within(commitNotice).getByRole("button", {
        name: "記録の再試行",
      }) as HTMLButtonElement;
      expect(retryBtn.disabled).toBe(true);
      expect(screen.getByTestId("outbox-pending-ack-commit-blocked-reason")).toHaveTextContent(
        "読み取れない",
      );

      // Readable but non-mutable (version_outdated): 記録の再試行 must stay disabled with reason
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({
            storageStatus: "version_outdated",
            pendingAckCommitCount: 2,
            entries: [],
            snapshotSeq: 2,
          }),
        );
      });
      await waitFor(() => {
        const notice2 = screen.getByTestId("outbox-pending-ack-commit-notice");
        const btn2 = within(notice2).getByRole("button", {
          name: "記録の再試行",
        }) as HTMLButtonElement;
        expect(btn2.disabled).toBe(true);
        expect(screen.getByTestId("outbox-pending-ack-commit-blocked-reason")).toHaveTextContent(
          "再読み込み",
        );
      });
      fireEvent.click(
        within(screen.getByTestId("outbox-pending-ack-commit-notice")).getByRole("button", {
          name: "記録の再試行",
        }),
      );
      expect(stub.retryStorageAndSync).toHaveBeenCalledTimes(0);
    });

    it("I-5c: provides 再試行 button on unavailable alert and invokes retryStorageAndSync", async () => {
      mockOutboxApis();
      const stub = new StubOutboxEngine(makeSnapshot({ storageStatus: "unavailable" }));
      renderOutboxScreen(stub);

      const alertBox = await screen.findByTestId("outbox-storage-unreadable");
      const retryBtn = within(alertBox).getByRole("button", { name: "再試行" });
      fireEvent.click(retryBtn);

      await waitFor(() => {
        expect(stub.retryStorageAndSync).toHaveBeenCalledTimes(1);
      });
    });

    it("I-5d: suppresses normal empty state when storage_evicted is active with 0 entries", async () => {
      mockOutboxApis();
      const stub = new StubOutboxEngine(
        makeSnapshot({ storageStatus: "storage_evicted", entries: [] }, { storage_evicted: true }),
      );
      renderOutboxScreen(stub);

      expect(await screen.findByTestId("outbox-banner-storage-evicted")).toBeTruthy();
      expect(screen.getByTestId("outbox-summary")).toHaveTextContent("取得不可");
      expect(screen.queryByTestId("outbox-empty-state")).toBeNull();
    });
  });

  describe("I-6: conditional composite pause wording, other-conversation continuation guard, and expired 429 row state", () => {
    it("I-6a: does not claim auto-resume on 429+prolonged or 429+auth pause, and clarifies prolonged resume scope", async () => {
      mockOutboxApis();
      const entry = makeEntry({
        message_id: "m-i6-combo",
        state: "queued",
        attempt_count: 3,
        last_error_class: "http_5xx",
      });
      const stub = new StubOutboxEngine(
        makeSnapshot(
          { entries: [entry] },
          {
            rate_limit_until: Date.now() + 90_000,
            prolonged_failure_paused: true,
          },
        ),
      );
      renderOutboxScreen(stub);

      const rateBanner = await screen.findByTestId("outbox-banner-rate-limit");
      expect(rateBanner).toHaveTextContent("送信制限の解除時刻");
      expect(rateBanner).toHaveTextContent("送信制限の解除だけでは再開されません");
      expect(rateBanner.textContent).not.toContain("期限到達後に自動で再開します");
      expect(rateBanner.textContent).not.toContain("解除時刻の到達後に自動で再開します");

      const prolongedBanner = screen.getByTestId("outbox-banner-prolonged-failure");
      expect(prolongedBanner).toHaveTextContent("この操作で解除できるのは長期停止のみです");
      expect(prolongedBanner).toHaveTextContent("送信制限の解除");

      // Switch to 429 + auth_paused (without prolonged)
      act(() => {
        stub.emitSnapshot(
          makeSnapshot(
            { entries: [entry], snapshotSeq: 2 },
            {
              rate_limit_until: Date.now() + 90_000,
              auth_paused: true,
              prolonged_failure_paused: false,
            },
          ),
        );
      });
      await waitFor(() => {
        const updatedRate = screen.getByTestId("outbox-banner-rate-limit");
        expect(updatedRate).toHaveTextContent("送信制限の解除だけでは再開されません");
        expect(updatedRate).toHaveTextContent("再ログイン");
        expect(screen.getByTestId("outbox-guarantee-notice")).toHaveTextContent(
          "再ログインと送信制限の解除の両方が完了するまで送信は停止しています",
        );
      });
    });

    it("I-6b: omits 他の会話の送信は継続されます when Web Locks unavailable or version_outdated", async () => {
      mockOutboxApis();
      const entries = [
        makeEntry({
          message_id: "m-i6-head",
          conversation_id: "conv-main",
          state: "failed_permanent",
          last_error_class: "http_400",
          attempt_count: 1,
          enqueue_seq: 1,
        }),
        makeEntry({
          message_id: "m-i6-tail",
          conversation_id: "conv-main",
          state: "queued",
          attempt_count: 0,
          enqueue_seq: 2,
        }),
      ];
      const stub = new StubOutboxEngine(makeSnapshot({ entries, lockStatus: "unavailable" }));
      renderOutboxScreen(stub);

      const blocked1 = await screen.findByTestId("outbox-group-blocked-conv-main");
      expect(blocked1.textContent).not.toContain("他の会話の送信は継続されます");

      act(() => {
        stub.emitSnapshot(
          makeSnapshot({
            entries,
            lockStatus: "available",
            storageStatus: "version_outdated",
            snapshotSeq: 2,
          }),
        );
      });
      await waitFor(() => {
        const blocked2 = screen.getByTestId("outbox-group-blocked-conv-main");
        expect(blocked2.textContent).not.toContain("他の会話の送信は継続されます");
      });
    });

    it("I-6c (従来動作の固定): shows 他の会話の送信は継続されます when leader, healthy, and no global pause", async () => {
      mockOutboxApis();
      const entries = [
        makeEntry({
          message_id: "m-i6-ok-head",
          conversation_id: "conv-main",
          state: "failed_permanent",
          last_error_class: "http_400",
          attempt_count: 1,
          enqueue_seq: 1,
        }),
        makeEntry({
          message_id: "m-i6-ok-tail",
          conversation_id: "conv-main",
          state: "queued",
          attempt_count: 0,
          enqueue_seq: 2,
        }),
      ];
      const stub = new StubOutboxEngine(makeSnapshot({ entries }));
      renderOutboxScreen(stub);

      const blocked = await screen.findByTestId("outbox-group-blocked-conv-main");
      expect(blocked).toHaveTextContent("他の会話の送信は継続されます");
    });

    it("I-6d: displays queued row with last_error_class=http_429 as 再試行待ち with 前回の送信制限 after 429 expires", async () => {
      mockOutboxApis();
      const entry = makeEntry({
        message_id: "m-i6-post429",
        state: "queued",
        attempt_count: 1,
        last_error_class: "http_429",
        next_attempt_at: Date.now() + 20_000,
      });
      const stub = new StubOutboxEngine(
        makeSnapshot({ entries: [entry] }, { rate_limit_until: Date.now() - 5_000 }),
      );
      renderOutboxScreen(stub);

      expect(await screen.findByTestId("outbox-row-state-m-i6-post429")).toHaveTextContent(
        "未確認・再試行待ち",
      );
      expect(screen.getByTestId("outbox-row-reason-m-i6-post429")).toHaveTextContent(
        "理由：前回の送信制限",
      );
      expect(screen.queryByTestId("outbox-banner-rate-limit")).toBeNull();
    });
  });

  describe("I-7: preserves edit draft across temporary unreadable errors without leaking to replaced rows", () => {
    it("I-7a: restores edited draft content and recipient to the same row after temporary read_error -> ready recovery", async () => {
      mockOutboxApis();
      const entry = makeEntry({
        message_id: "m-i7-keep",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        request: {
          message_id: "m-i7-keep",
          content_md: "元の本文",
          recipients: [{ member_id: "mem-1" }],
        },
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-i7-keep");
      fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
      const form = screen.getByTestId("outbox-edit-form-m-i7-keep");
      await waitFor(() => {
        const select = within(form).getByLabelText("指名先メンバー") as HTMLSelectElement;
        expect(select.options.length).toBeGreaterThanOrEqual(2);
      });
      fireEvent.change(within(form).getByLabelText("指名先メンバー"), {
        target: { value: "mem-2" },
      });
      fireEvent.change(within(form).getByLabelText("本文"), {
        target: { value: "退避されるべき編集本文" },
      });

      // Temporary read_error unmounts rows
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "read_error", entries: [], snapshotSeq: 2 }),
        );
      });
      expect(await screen.findByTestId("outbox-storage-unreadable")).toBeTruthy();
      expect(screen.queryByTestId("outbox-edit-form-m-i7-keep")).toBeNull();

      // Recovery with the exact same entry restores edit form with draft content & recipient
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "ready", entries: [entry], snapshotSeq: 3 }),
        );
      });
      const restoredForm = await screen.findByTestId("outbox-edit-form-m-i7-keep");
      expect((within(restoredForm).getByLabelText("本文") as HTMLTextAreaElement).value).toBe(
        "退避されるべき編集本文",
      );
      expect(
        (within(restoredForm).getByLabelText("指名先メンバー") as HTMLSelectElement).value,
      ).toBe("mem-2");
    });

    it("I-7b: does not reuse draft on another row when the original row disappears or is replaced during read_error", async () => {
      mockOutboxApis();
      const origEntry = makeEntry({
        message_id: "m-i7-orig",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        enqueue_seq: 1,
        request: {
          message_id: "m-i7-orig",
          content_md: "元の本文",
          recipients: [{ member_id: "mem-1" }],
        },
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [origEntry] }));
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-i7-orig");
      fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
      const form = screen.getByTestId("outbox-edit-form-m-i7-orig");
      fireEvent.change(within(form).getByLabelText("本文"), {
        target: { value: "元行だけの下書き" },
      });

      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "read_error", entries: [], snapshotSeq: 2 }),
        );
      });

      // Recovers with a DIFFERENT entry (replaced)
      const replacedEntry = makeEntry({
        message_id: "m-i7-new",
        replaces_message_id: "m-i7-orig",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        enqueue_seq: 1,
        request: {
          message_id: "m-i7-new",
          content_md: "別行の原文",
          recipients: [{ member_id: "mem-1" }],
        },
      });
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "ready", entries: [replacedEntry], snapshotSeq: 3 }),
        );
      });

      const newRow = await screen.findByTestId("outbox-row-m-i7-new");
      expect(screen.queryByTestId("outbox-edit-form-m-i7-new")).toBeNull();
      fireEvent.click(within(newRow).getByRole("button", { name: "修正して再送" }));
      const newForm = screen.getByTestId("outbox-edit-form-m-i7-new");
      expect((within(newForm).getByLabelText("本文") as HTMLTextAreaElement).value).toBe(
        "別行の原文",
      );
    });

    it("I-7c: re-clicking 修正して再送 while editing does not reset draft content or recipient", async () => {
      mockOutboxApis();
      const entry = makeEntry({
        message_id: "m-i7-reclick",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        request: {
          message_id: "m-i7-reclick",
          content_md: "初期本文",
          recipients: [{ member_id: "mem-1" }],
        },
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-i7-reclick");
      const openBtn = within(row).getByRole("button", { name: "修正して再送" });
      fireEvent.click(openBtn);
      const form = screen.getByTestId("outbox-edit-form-m-i7-reclick");
      await waitFor(() => {
        const select = within(form).getByLabelText("指名先メンバー") as HTMLSelectElement;
        expect(select.options.length).toBeGreaterThanOrEqual(2);
      });
      fireEvent.change(within(form).getByLabelText("指名先メンバー"), {
        target: { value: "mem-2" },
      });
      fireEvent.change(within(form).getByLabelText("本文"), {
        target: { value: "編集途中の本文" },
      });

      // Re-click the entry button while form is already open
      fireEvent.click(openBtn);

      expect((within(form).getByLabelText("本文") as HTMLTextAreaElement).value).toBe(
        "編集途中の本文",
      );
      expect((within(form).getByLabelText("指名先メンバー") as HTMLSelectElement).value).toBe(
        "mem-2",
      );
    });

    it("I-7d (従来動作の固定) & 補足の対照: explicit 閉じる discards draft and never invokes replaceFailed", async () => {
      mockOutboxApis();
      const entry = makeEntry({
        message_id: "m-i7-close",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        request: {
          message_id: "m-i7-close",
          content_md: "元の本文",
          recipients: [{ member_id: "mem-1" }],
        },
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-i7-close");
      fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
      const form = screen.getByTestId("outbox-edit-form-m-i7-close");
      await waitFor(() => {
        const submitBtn = within(form).getByRole("button", {
          name: "修正して再送を確定",
        }) as HTMLButtonElement;
        expect(submitBtn.disabled).toBe(false);
      });
      fireEvent.change(within(form).getByLabelText("本文"), {
        target: { value: "破棄される下書き" },
      });

      // Clicking 閉じる must close form without submitting replaceFailed
      fireEvent.click(within(form).getByRole("button", { name: "閉じる" }));
      expect(screen.queryByTestId("outbox-edit-form-m-i7-close")).toBeNull();
      expect(stub.replaceFailed).toHaveBeenCalledTimes(0);

      // Re-opening starts fresh with original content
      fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
      const reopened = screen.getByTestId("outbox-edit-form-m-i7-close");
      expect((within(reopened).getByLabelText("本文") as HTMLTextAreaElement).value).toBe(
        "元の本文",
      );
    });
  });

  describe("I-8 (画面層): migration_failed, upgrade_blocked, and standalone write_error banner", () => {
    it("I-8a: renders migration_failed and upgrade_blocked with guidance, retry, reload, and 0-count/empty suppression", async () => {
      mockOutboxApis();
      const stub = new StubOutboxEngine(makeSnapshot({ storageStatus: "migration_failed" }));
      renderOutboxScreen(stub);

      const alert1 = await screen.findByTestId("outbox-storage-unreadable");
      expect(alert1).toHaveTextContent("スキーマ移行に失敗しました");
      expect(screen.getByTestId("outbox-summary")).toHaveTextContent("取得不可");
      expect(screen.getByTestId("outbox-summary").textContent).not.toContain("0件");
      expect(screen.queryByTestId("outbox-empty-state")).toBeNull();
      expect(within(alert1).getByRole("button", { name: "再読み込み" })).toBeTruthy();

      fireEvent.click(within(alert1).getByRole("button", { name: "再試行" }));
      await waitFor(() => {
        expect(stub.retryStorageAndSync).toHaveBeenCalledTimes(1);
      });

      // Transition to upgrade_blocked
      act(() => {
        stub.emitSnapshot(makeSnapshot({ storageStatus: "upgrade_blocked", snapshotSeq: 2 }));
      });
      await waitFor(() => {
        const alert2 = screen.getByTestId("outbox-storage-unreadable");
        expect(alert2).toHaveTextContent("他のタブで古い接続が開いているため");
        expect(within(alert2).getByRole("button", { name: "再読み込み" })).toBeTruthy();
      });
      expect(screen.getByTestId("outbox-summary")).toHaveTextContent("取得不可");
      expect(screen.queryByTestId("outbox-empty-state")).toBeNull();

      fireEvent.click(
        within(screen.getByTestId("outbox-storage-unreadable")).getByRole("button", {
          name: "再試行",
        }),
      );
      await waitFor(() => {
        expect(stub.retryStorageAndSync).toHaveBeenCalledTimes(2);
      });
    });

    it("I-8b: renders standalone write_error banner with guidance and retry action", async () => {
      mockOutboxApis();
      const stub = new StubOutboxEngine(makeSnapshot({ storageStatus: "write_error" }));
      renderOutboxScreen(stub);

      const banner = await screen.findByTestId("outbox-banner-write-error");
      expect(banner).toHaveTextContent("送信箱の更新に失敗しました");
      expect(banner).toHaveTextContent("端末の保存領域への書き込みに失敗しました");

      fireEvent.click(within(banner).getByRole("button", { name: "再試行" }));
      await waitFor(() => {
        expect(stub.retryStorageAndSync).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe("N-1 & N-2: attempt count consistency and clock refresh after idle empty state", () => {
    it("N-1: renders 試行回数未記録 (not 未試行) when attempt_count=0 and acceptance_unknown=true", async () => {
      mockOutboxApis();
      const entry = makeEntry({
        message_id: "m-n1-unknown",
        state: "queued",
        attempt_count: 0,
        acceptance_unknown: true,
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-n1-unknown");
      expect(row).toHaveTextContent("試行回数未記録");
      expect(row.textContent).not.toContain("未試行");
    });

    it("N-2: refreshes clock basis on new snapshot after empty idle so already-expired rate_limit_until does not show 429 banner", async () => {
      let fakeNow = 1_700_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
      mockOutboxApis();

      const stub = new StubOutboxEngine(makeSnapshot({ entries: [] }));
      renderOutboxScreen(stub);

      expect(await screen.findByTestId("outbox-empty-state")).toBeTruthy();

      // Clock timer is stopped while empty; advance real time by 120s
      fakeNow = 1_700_000_120_000;

      // Meta arrives with rate_limit_until=t0+60s (after initial t0, but already expired at t0+120s)
      act(() => {
        stub.emitSnapshot(
          makeSnapshot(
            { entries: [], snapshotSeq: 2, updatedAt: fakeNow },
            { rate_limit_until: 1_700_000_060_000 },
          ),
        );
      });

      expect(screen.queryByTestId("outbox-banner-rate-limit")).toBeNull();

      // Also verify empty -> new entry uses refreshed clock basis (elapsed = 5秒)
      const freshEntry = makeEntry({
        message_id: "m-n2-fresh",
        state: "queued",
        attempt_count: 0,
        enqueued_at: fakeNow - 5_000,
      });
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ entries: [freshEntry], snapshotSeq: 3, updatedAt: fakeNow }),
        );
      });

      const freshRow = await screen.findByTestId("outbox-row-m-n2-fresh");
      expect(freshRow).toHaveTextContent("5秒");
    });
  });
});
