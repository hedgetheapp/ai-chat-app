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
      return jsonResponse({ conversations });
    }
    if (url.includes("/api/v1/members")) {
      return jsonResponse({ members });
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

  // 6. failed_permanent（409）
  it("6. renders 3 ordered actions for 409, checks existing accepted message (checking -> found / not_found), and preserves acceptance_unknown", async () => {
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

    // Now test not_found when syncConversation returns false
    stub.syncConversation.mockResolvedValueOnce(false);
    fireEvent.click(within(row).getByRole("button", { name: "既存の受付メッセージを確認する" }));
    await waitFor(() => {
      const checkBox = screen.getByTestId("outbox-row-conflict-check-m-409");
      expect(checkBox).toHaveTextContent("既存の受付を確認できませんでした");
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

    // 1st attempt: still storage_evicted -> failure row with 再取得
    stub.retryStorageAndSync.mockImplementationOnce(async () => {});
    fireEvent.click(within(evictedBanner).getByRole("button", { name: "再取得" }));
    await waitFor(() => {
      const resultRow = screen.getByTestId("outbox-evicted-resync-result");
      expect(resultRow).toHaveTextContent("サーバーの確定一覧を再取得できませんでした");
      expect(within(resultRow).getByRole("button", { name: "再取得" })).toBeTruthy();
    });

    // 2nd attempt: recovers to ready & storage_evicted=false -> banner disappears, success row persists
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
});
