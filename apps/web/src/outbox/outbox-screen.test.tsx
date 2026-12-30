import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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
import type { OutboxMemberSummary } from "./api";
import {
  isStorageUnreadable,
  type OutboxEditDraft,
  type OutboxEntryOperation,
  type OutboxEntryOperationKind,
  type ResolvedMemberInfo,
} from "./model";
import { OutboxEntryRow } from "./outbox-entry-row";
import type { OutboxLookupStatus } from "./use-outbox-lookups";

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
  // U-23 R3 必須15: プロジェクト配属 (GET /api/v1/projects/:id/members) の応答。
  // 未指定時は非アーカイブ全員が proj-1 に配属済みとして返す。
  readonly projectAssignments?: readonly {
    readonly project_id: string;
    readonly member_id: string;
    readonly is_active?: boolean;
  }[];
  // U-23 R4 必須18: プロジェクト別の配属取得を差し替える (片方だけ失敗等)。
  readonly projectMembersHandler?: (projectId: string) => Promise<Response> | Response;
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

    const endpoint = new URL(url, "https://fixture.invalid");
    if (
      endpoint.pathname === "/api/v1/conversations" &&
      endpoint.searchParams.get("view") === "thread-index-v1"
    ) {
      // A distinct GET cannot consume a screen-owned lookup response. On /outbox it must never occur.
      return jsonResponse({ error: "unexpected_index_consumer" }, 500);
    }
    if (endpoint.pathname === "/api/v1/conversations") {
      return options.conversationsHandler
        ? await options.conversationsHandler()
        : jsonResponse({ conversations });
    }
    if (endpoint.pathname === "/api/v1/members") {
      return options.membersHandler ? await options.membersHandler() : jsonResponse({ members });
    }
    const projectMembersMatch = endpoint.pathname.match(/^\/api\/v1\/projects\/([^/]+)\/members$/);
    if (projectMembersMatch) {
      const projectId = decodeURIComponent(projectMembersMatch[1] ?? "");
      if (options.projectMembersHandler) return await options.projectMembersHandler(projectId);
      const assignmentList =
        options.projectAssignments ??
        members
          .filter((m) => !m.is_archived)
          .map((m) => ({ project_id: "proj-1", member_id: m.id, is_active: true }));
      const assignments = assignmentList
        .filter((a) => a.project_id === projectId)
        .map((a) => {
          const member = members.find((m) => m.id === a.member_id);
          return {
            id: `as-${a.member_id}`,
            project_id: a.project_id,
            member_id: a.member_id,
            is_active: a.is_active ?? true,
            member: {
              id: a.member_id,
              name: member?.name ?? a.member_id,
              role_title: "",
              icon_preset_id: null,
              theme_color: null,
              is_archived: member?.is_archived ?? false,
            },
          };
        });
      return jsonResponse({ assignments });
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

interface RowEligibilityHarnessProps {
  readonly entry: OutboxEntry;
  readonly membersStatus: OutboxLookupStatus;
  readonly activeMembers: readonly OutboxMemberSummary[];
  readonly memberInfos: readonly ResolvedMemberInfo[];
  readonly onReplaceEntry: (messageId: string, input: OutboxReplaceInput) => Promise<ReplaceResult>;
}

function RowEligibilityHarness({
  entry,
  membersStatus,
  activeMembers,
  memberInfos,
  onReplaceEntry,
}: RowEligibilityHarnessProps) {
  const [editDraft, setEditDraft] = useState<OutboxEditDraft | null>(null);
  const snapRef = useRef<OutboxSnapshot>(makeSnapshot({ entries: [entry] }));
  snapRef.current = makeSnapshot({ entries: [entry] });

  return (
    <ul>
      <OutboxEntryRow
        entry={entry}
        conversationInfo={{ label: "メイン会話", target: null }}
        memberInfos={memberInfos}
        activeMembers={activeMembers}
        membersStatus={membersStatus}
        conversationsStatus="success"
        globalPause={{
          isRateLimited: false,
          rateLimitUntil: null,
          isAuthPaused: false,
          isProlongedPaused: false,
          hasAnyGlobalPause: false,
        }}
        precedingHint={null}
        canMutate={true}
        nowMs={Date.now()}
        isResumingProlonged={false}
        conflictCheckState="idle"
        editDraft={editDraft}
        operation={null}
        getLatestSnapshot={() => snapRef.current}
        getEntryOperation={() => null}
        onBeginEntryOperation={() => 1}
        onEndEntryOperation={() => {}}
        onOpenEditDraft={(targetEntry, initialRecipientIds) => {
          setEditDraft({
            messageId: targetEntry.message_id,
            conversationId: targetEntry.conversation_id,
            enqueueSeq: targetEntry.enqueue_seq,
            originalContent: targetEntry.request.content_md,
            originalRecipientIds: targetEntry.request.recipients.map((r) => r.member_id),
            draftContent: targetEntry.request.content_md,
            draftRecipientIds: [...initialRecipientIds],
            feedback: null,
            generation: 1,
          });
        }}
        onUpdateEditDraft={(_messageId, patch) => {
          setEditDraft((prev) =>
            prev
              ? {
                  ...prev,
                  draftContent: patch.draftContent ?? prev.draftContent,
                  draftRecipientIds: patch.draftRecipientIds ?? prev.draftRecipientIds,
                  feedback: patch.feedback !== undefined ? patch.feedback : prev.feedback,
                }
              : null,
          );
        }}
        onCloseEditDraft={() => setEditDraft(null)}
        onCancelEntry={async (id) => ({ ok: true, message_id: id })}
        onReplaceEntry={onReplaceEntry}
        onCheckConflict={async () => {}}
        onRefetchConversations={async () => {}}
        onRefetchMembers={async () => {}}
        onRelogin={() => {}}
        onResumeProlongedFailure={() => {}}
      />
    </ul>
  );
}

interface GenerationGuardHarnessProps {
  readonly entry: OutboxEntry;
  readonly activeMembers: readonly OutboxMemberSummary[];
  readonly onReplaceEntry: (messageId: string, input: OutboxReplaceInput) => Promise<ReplaceResult>;
  readonly onExposePromoteDraft: (promote: () => void) => void;
  readonly onRecordClose: (call: {
    readonly messageId: string;
    readonly expectedGeneration: number | undefined;
  }) => void;
  readonly onRecordFeedback: (call: {
    readonly messageId: string;
    readonly feedback: string | null | undefined;
    readonly expectedGeneration: number | undefined;
  }) => void;
}

function GenerationGuardHarness({
  entry,
  activeMembers,
  onReplaceEntry,
  onExposePromoteDraft,
  onRecordClose,
  onRecordFeedback,
}: GenerationGuardHarnessProps) {
  const [draft, setDraft] = useState<OutboxEditDraft | null>({
    messageId: entry.message_id,
    conversationId: entry.conversation_id,
    enqueueSeq: entry.enqueue_seq,
    originalContent: entry.request.content_md,
    originalRecipientIds: entry.request.recipients.map((r) => r.member_id),
    draftContent: "世代1の下書き",
    draftRecipientIds: entry.request.recipients.map((r) => r.member_id),
    feedback: null,
    generation: 1,
  });
  const opRef = useRef<OutboxEntryOperation | null>(null);
  const [operation, setOperation] = useState<OutboxEntryOperation | null>(null);
  const snapRef = useRef<OutboxSnapshot>(makeSnapshot({ entries: [entry] }));

  onExposePromoteDraft(() => {
    setDraft({
      messageId: entry.message_id,
      conversationId: entry.conversation_id,
      enqueueSeq: entry.enqueue_seq,
      originalContent: entry.request.content_md,
      originalRecipientIds: entry.request.recipients.map((r) => r.member_id),
      draftContent: "世代2の新しい下書き",
      draftRecipientIds: entry.request.recipients.map((r) => r.member_id),
      feedback: null,
      generation: 2,
    });
  });

  return (
    <ul>
      <OutboxEntryRow
        entry={entry}
        conversationInfo={{ label: "メイン会話", target: null }}
        memberInfos={[{ label: "司会 AI", isArchived: false, found: true }]}
        activeMembers={activeMembers}
        membersStatus="success"
        conversationsStatus="success"
        globalPause={{
          isRateLimited: false,
          rateLimitUntil: null,
          isAuthPaused: false,
          isProlongedPaused: false,
          hasAnyGlobalPause: false,
        }}
        precedingHint={null}
        canMutate={true}
        nowMs={Date.now()}
        isResumingProlonged={false}
        conflictCheckState="idle"
        editDraft={draft}
        operation={operation}
        getLatestSnapshot={() => snapRef.current}
        getEntryOperation={() => opRef.current}
        onBeginEntryOperation={(
          _id: string,
          kind: OutboxEntryOperationKind,
          draftGeneration: number | null,
        ) => {
          if (opRef.current !== null) return null;
          const op: OutboxEntryOperation = { kind, token: 1, draftGeneration };
          opRef.current = op;
          setOperation(op);
          return 1;
        }}
        onEndEntryOperation={(_id: string, token: number) => {
          if (opRef.current?.token !== token) return;
          opRef.current = null;
          setOperation(null);
        }}
        onOpenEditDraft={() => {}}
        onUpdateEditDraft={(messageId, patch, expectedGeneration) => {
          if (patch.feedback !== undefined) {
            onRecordFeedback({ messageId, feedback: patch.feedback, expectedGeneration });
          }
          setDraft((prev) => {
            if (!prev) return prev;
            if (expectedGeneration !== undefined && prev.generation !== expectedGeneration) {
              return prev;
            }
            return {
              ...prev,
              draftContent: patch.draftContent ?? prev.draftContent,
              draftRecipientIds: patch.draftRecipientIds ?? prev.draftRecipientIds,
              feedback: patch.feedback !== undefined ? patch.feedback : prev.feedback,
            };
          });
        }}
        onCloseEditDraft={(messageId, expectedGeneration) => {
          onRecordClose({ messageId, expectedGeneration });
          setDraft((prev) => {
            if (!prev) return prev;
            if (expectedGeneration !== undefined && prev.generation !== expectedGeneration) {
              return prev;
            }
            return null;
          });
        }}
        onCancelEntry={async (id) => ({ ok: true, message_id: id })}
        onReplaceEntry={onReplaceEntry}
        onCheckConflict={async () => {}}
        onRefetchConversations={async () => {}}
        onRefetchMembers={async () => {}}
        onRelogin={() => {}}
        onResumeProlongedFailure={() => {}}
      />
    </ul>
  );
}

describe("S21 OutboxScreen", () => {
  beforeAll(async () => {
    await import("./outbox-screen");
  });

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
    expect(
      within(screenEl).getByRole("heading", { level: 1, name: "送信箱（未達 3件）" }),
    ).toBeTruthy();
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
      "先頭の未確認行が要対応のため、この会話の後続 2件は順序を保って停止中です。他の会話の送信は継続されます。",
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
        "先頭の未確認行が要対応のため、この会話の後続 2件は順序を保って停止中です",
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
      expect(within(form1).getByRole("checkbox", { name: "設計 AI" })).toBeTruthy();
    });
    fireEvent.click(within(form1).getByRole("checkbox", { name: "司会 AI" }));
    fireEvent.click(within(form1).getByRole("checkbox", { name: "設計 AI" }));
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

  // 4b. U-23: 複数宛先の修正再送では本文だけ直しても全宛先が順序どおり維持される
  it("4b. keeps all ordered recipients when only the body is edited for resend", async () => {
    mockOutboxApis();
    const entry = makeEntry({
      message_id: "m-400-multi",
      conversation_id: "conv-main",
      state: "failed_permanent",
      last_error_class: "http_400",
      attempt_count: 1,
      request: {
        message_id: "m-400-multi",
        content_md: "複数宛先の原文",
        recipients: [{ member_id: "mem-2" }, { member_id: "mem-1" }],
      },
    });
    const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
    renderOutboxScreen(stub);

    const row = await screen.findByTestId("outbox-row-m-400-multi");
    // 行表示でも全宛先が出る（先頭1人だけに切り捨てない）
    expect(row).toHaveTextContent("設計 AI");
    expect(row).toHaveTextContent("司会 AI");

    fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
    const form = screen.getByTestId("outbox-edit-form-m-400-multi");
    await waitFor(() => {
      expect(within(form).getByRole("checkbox", { name: "設計 AI" })).toBeChecked();
      expect(within(form).getByRole("checkbox", { name: "司会 AI" })).toBeChecked();
    });
    fireEvent.change(within(form).getByLabelText("本文"), {
      target: { value: "本文だけ修正" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "修正して再送を確定" }));

    await waitFor(() => {
      expect(stub.replaceFailed).toHaveBeenCalledWith("m-400-multi", {
        content_md: "本文だけ修正",
        recipients: [{ member_id: "mem-2" }, { member_id: "mem-1" }],
      });
    });
  });

  // 4c. U-23 R2: 無効になった宛先は編集開始時に自動削除されず、明示的に外すまで確定できない
  it("4c. keeps an invalidated recipient in the edit draft and blocks confirm until removed", async () => {
    mockOutboxApis();
    const entry = makeEntry({
      message_id: "m-400-invalid",
      conversation_id: "conv-main",
      state: "failed_permanent",
      last_error_class: "http_400",
      attempt_count: 1,
      request: {
        message_id: "m-400-invalid",
        content_md: "無効宛先を含む原文",
        recipients: [{ member_id: "mem-1" }, { member_id: "mem-archived" }],
      },
    });
    const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
    renderOutboxScreen(stub);

    const row = await screen.findByTestId("outbox-row-m-400-invalid");
    fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
    const form = screen.getByTestId("outbox-edit-form-m-400-invalid");
    // 無効な宛先も元の配列に残り、解除用チェックボックスがチェック済みで表示される
    const invalidBox = await within(form).findByRole("checkbox", {
      name: "旧メンバー（現在は選択できません）",
    });
    expect(invalidBox).toBeChecked();
    expect(within(form).getByRole("checkbox", { name: "司会 AI" })).toBeChecked();
    // 警告が出て、本文だけ直しても確定はできない
    expect(form).toHaveTextContent("はアーカイブ済みのため選択できません");
    fireEvent.change(within(form).getByLabelText("本文"), {
      target: { value: "本文だけ修正" },
    });
    expect(within(form).getByRole("button", { name: "修正して再送を確定" })).toBeDisabled();
    expect(stub.replaceFailed).not.toHaveBeenCalled();

    // 本人が明示的に無効な宛先を外すと確定でき、残りの宛先だけで置換される
    fireEvent.click(invalidBox);
    const confirm = within(form).getByRole("button", { name: "修正して再送を確定" });
    expect(confirm).not.toBeDisabled();
    fireEvent.click(confirm);
    await waitFor(() => {
      expect(stub.replaceFailed).toHaveBeenCalledWith("m-400-invalid", {
        content_md: "本文だけ修正",
        recipients: [{ member_id: "mem-1" }],
      });
    });
  });

  // 4d. U-23 R3 必須15: プロジェクト会話では配属解除済み (名鑑には残る) 宛先も
  // 有効とみなさず、本人が外すまで修正再送を確定できない
  it("4d. blocks resend for a project entry while a recipient is unassigned, until removed", async () => {
    mockOutboxApis({
      // mem-2 は名鑑に残っているが proj-1 への配属だけが解除されている
      projectAssignments: [{ project_id: "proj-1", member_id: "mem-1", is_active: true }],
    });
    const entry = makeEntry({
      message_id: "m-400-unassigned",
      conversation_id: "conv-proj-1",
      state: "failed_permanent",
      last_error_class: "http_400",
      attempt_count: 1,
      request: {
        message_id: "m-400-unassigned",
        content_md: "配属解除済み宛先を含む原文",
        recipients: [{ member_id: "mem-1" }, { member_id: "mem-2" }],
      },
    });
    const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
    renderOutboxScreen(stub);

    const row = await screen.findByTestId("outbox-row-m-400-unassigned");
    fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
    const form = screen.getByTestId("outbox-edit-form-m-400-unassigned");
    // 配属解除済みの宛先は元の配列に残り、解除用チェックボックスが表示される
    const unassignedBox = await within(form).findByRole("checkbox", {
      name: "設計 AI（現在は選択できません）",
    });
    expect(unassignedBox).toBeChecked();
    expect(within(form).getByRole("checkbox", { name: "司会 AI" })).toBeChecked();
    // 本文だけ直しても確定できない (従来は有効扱いで 409 になっていた)
    fireEvent.change(within(form).getByLabelText("本文"), {
      target: { value: "本文だけ修正" },
    });
    expect(within(form).getByRole("button", { name: "修正して再送を確定" })).toBeDisabled();
    expect(stub.replaceFailed).not.toHaveBeenCalled();

    // 本人が明示的に外すと、残りの宛先だけで確定できる
    fireEvent.click(unassignedBox);
    const confirm = within(form).getByRole("button", { name: "修正して再送を確定" });
    expect(confirm).not.toBeDisabled();
    fireEvent.click(confirm);
    await waitFor(() => {
      expect(stub.replaceFailed).toHaveBeenCalledWith("m-400-unassigned", {
        content_md: "本文だけ修正",
        recipients: [{ member_id: "mem-1" }],
      });
    });
  });

  // 4e. U-23 R3 必須15: プロジェクトのスレッドでも親プロジェクトの配属で検証する
  it("4e. blocks resend for a project thread entry while a recipient is unassigned", async () => {
    mockOutboxApis({
      conversations: [
        {
          id: "conv-proj-1",
          scope_type: "project_stream" as const,
          project_id: "proj-1",
          parent_conversation_id: null,
          title: "仕様議論",
        },
        {
          id: "conv-thread-1",
          scope_type: "thread" as const,
          project_id: null,
          parent_conversation_id: "conv-proj-1",
          title: "派生スレッド",
        },
      ],
      projectAssignments: [{ project_id: "proj-1", member_id: "mem-1", is_active: true }],
    });
    const entry = makeEntry({
      message_id: "m-400-thread-unassigned",
      conversation_id: "conv-thread-1",
      state: "failed_permanent",
      last_error_class: "http_400",
      attempt_count: 1,
      request: {
        message_id: "m-400-thread-unassigned",
        content_md: "スレッドの原文",
        recipients: [{ member_id: "mem-1" }, { member_id: "mem-2" }],
      },
    });
    const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
    renderOutboxScreen(stub);

    const row = await screen.findByTestId("outbox-row-m-400-thread-unassigned");
    fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
    const form = screen.getByTestId("outbox-edit-form-m-400-thread-unassigned");
    const unassignedBox = await within(form).findByRole("checkbox", {
      name: "設計 AI（現在は選択できません）",
    });
    expect(unassignedBox).toBeChecked();
    expect(within(form).getByRole("button", { name: "修正して再送を確定" })).toBeDisabled();
    expect(stub.replaceFailed).not.toHaveBeenCalled();
  });

  // 4f. U-23 R4 必須15: 会話一覧の取得が失敗している間は、所属未確認の
  // プロジェクト会話をメイン会話とみなして確定できない
  it("4f. blocks resend for a project entry while the conversations list failed to load", async () => {
    mockOutboxApis({
      conversationsHandler: () => jsonResponse({ error: "unavailable" }, 503),
    });
    const entry = makeEntry({
      message_id: "m-400-conv-unknown",
      conversation_id: "conv-proj-1",
      state: "failed_permanent",
      last_error_class: "http_400",
      attempt_count: 1,
      request: {
        message_id: "m-400-conv-unknown",
        content_md: "所属未確認の原文",
        recipients: [{ member_id: "mem-1" }, { member_id: "mem-2" }],
      },
    });
    const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
    renderOutboxScreen(stub);

    const row = await screen.findByTestId("outbox-row-m-400-conv-unknown");
    fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
    const form = screen.getByTestId("outbox-edit-form-m-400-conv-unknown");
    fireEvent.change(within(form).getByLabelText("本文"), {
      target: { value: "本文だけ修正" },
    });
    expect(within(form).getByRole("button", { name: "修正して再送を確定" })).toBeDisabled();
    expect(stub.replaceFailed).not.toHaveBeenCalled();
  });

  // 4g. U-23 R4 必須15: 会話一覧の取得中も同様に確定できない
  it("4g. blocks resend for a project entry while the conversations list is still loading", async () => {
    mockOutboxApis({
      conversationsHandler: () => new Promise<Response>(() => {}),
    });
    const entry = makeEntry({
      message_id: "m-400-conv-loading",
      conversation_id: "conv-proj-1",
      state: "failed_permanent",
      last_error_class: "http_400",
      attempt_count: 1,
      request: {
        message_id: "m-400-conv-loading",
        content_md: "取得中の原文",
        recipients: [{ member_id: "mem-1" }],
      },
    });
    const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
    renderOutboxScreen(stub);

    const row = await screen.findByTestId("outbox-row-m-400-conv-loading");
    fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
    const form = screen.getByTestId("outbox-edit-form-m-400-conv-loading");
    expect(within(form).getByRole("button", { name: "修正して再送を確定" })).toBeDisabled();
    expect(stub.replaceFailed).not.toHaveBeenCalled();
  });

  // 4h. U-23 R4 必須18: 無関係なプロジェクト P2 の配属取得失敗は、
  // 正常なプロジェクト P1 の修正再送を止めない (P2 自身は止まる)
  it("4h. keeps resend available for a healthy project when another project's roster fails", async () => {
    const assignmentResponse = (projectId: string, memberId: string, name: string) =>
      jsonResponse({
        assignments: [
          {
            id: `as-${memberId}`,
            project_id: projectId,
            member_id: memberId,
            is_active: true,
            member: {
              id: memberId,
              name,
              role_title: "",
              icon_preset_id: null,
              theme_color: null,
              is_archived: false,
            },
          },
        ],
      });
    mockOutboxApis({
      conversations: [
        {
          id: "conv-proj-1",
          scope_type: "project_stream" as const,
          project_id: "proj-1",
          parent_conversation_id: null,
          title: "仕様議論",
        },
        {
          id: "conv-proj-2",
          scope_type: "project_stream" as const,
          project_id: "proj-2",
          parent_conversation_id: null,
          title: "別プロジェクト",
        },
      ],
      projects: [
        { id: "proj-1", name: "開発プロジェクト", status: "active" as const, sort_order: 1 },
        { id: "proj-2", name: "別プロジェクト", status: "active" as const, sort_order: 2 },
      ],
      projectMembersHandler: (projectId) =>
        projectId === "proj-2"
          ? jsonResponse({ error: "unavailable" }, 503)
          : assignmentResponse(projectId, "mem-1", "司会 AI"),
    });
    const healthy = makeEntry({
      message_id: "m-400-p1-ok",
      conversation_id: "conv-proj-1",
      state: "failed_permanent",
      last_error_class: "http_400",
      attempt_count: 1,
      enqueue_seq: 1,
      request: {
        message_id: "m-400-p1-ok",
        content_md: "P1の原文",
        recipients: [{ member_id: "mem-1" }],
      },
    });
    const broken = makeEntry({
      message_id: "m-400-p2-ng",
      conversation_id: "conv-proj-2",
      state: "failed_permanent",
      last_error_class: "http_400",
      attempt_count: 1,
      enqueue_seq: 2,
      request: {
        message_id: "m-400-p2-ng",
        content_md: "P2の原文",
        recipients: [{ member_id: "mem-1" }],
      },
    });
    const stub = new StubOutboxEngine(makeSnapshot({ entries: [healthy, broken] }));
    renderOutboxScreen(stub);

    // P2 は配属を検証できないため確定できない
    const rowNg = await screen.findByTestId("outbox-row-m-400-p2-ng");
    fireEvent.click(within(rowNg).getByRole("button", { name: "修正して再送" }));
    const formNg = screen.getByTestId("outbox-edit-form-m-400-p2-ng");
    await waitFor(() => {
      expect(within(formNg).getByRole("button", { name: "修正して再送を確定" })).toBeDisabled();
    });

    // P1 は P2 の失敗に巻き込まれず確定できる
    const rowOk = screen.getByTestId("outbox-row-m-400-p1-ok");
    fireEvent.click(within(rowOk).getByRole("button", { name: "修正して再送" }));
    const formOk = screen.getByTestId("outbox-edit-form-m-400-p1-ok");
    await waitFor(() => {
      expect(within(formOk).getByRole("checkbox", { name: "司会 AI" })).toBeChecked();
    });
    fireEvent.change(within(formOk).getByLabelText("本文"), {
      target: { value: "P1の修正本文" },
    });
    const confirmOk = within(formOk).getByRole("button", { name: "修正して再送を確定" });
    expect(confirmOk).not.toBeDisabled();
    fireEvent.click(confirmOk);
    await waitFor(() => {
      expect(stub.replaceFailed).toHaveBeenCalledWith("m-400-p1-ok", {
        content_md: "P1の修正本文",
        recipients: [{ member_id: "mem-1" }],
      });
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
      expect(checkLink.getAttribute("href")).toBe(
        "/projects/proj-1?message=m-403#outbox:403:conv-proj-1",
      );
    });
    expect(within(row).getByRole("button", { name: "破棄" })).toBeTruthy();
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
      last_error_code: "fingerprint_mismatch",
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
      "このローカル行を破棄する",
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
      expect(openLink.getAttribute("href")).toBe("/?message=m-409#outbox:409:conv-main");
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
    expect(screen.getByTestId("outbox-row-state-m-auth")).toHaveTextContent("認証停止");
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
    expect(within(failedRow).getByRole("button", { name: "破棄" })).toHaveProperty(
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

    // Transition to unavailable (軽微1: 下書き保持の文言を復元可能な範囲に限定)
    act(() => {
      stub.emitSnapshot(makeSnapshot({ storageStatus: "unavailable", snapshotSeq: 2 }));
    });
    await waitFor(() => {
      const updated = screen.getByTestId("outbox-storage-unreadable");
      expect(updated).toHaveTextContent("送信機能を停止しています");
      expect(updated).toHaveTextContent(
        "編集中の内容は、一時的に読み取れなくなっても、同じ送信待ちの行に戻れた場合に復元されます",
      );
      expect(updated.textContent).not.toContain("画面を閉じるまで保持されます");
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
      "未達の投稿はありません。",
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
    expect(okRow).toHaveTextContent("サーバー受付済み（応答記録を確認できません）・同期中");
    expect(within(okRow).queryAllByRole("button")).toHaveLength(0);

    // reconcile_failed row: notice + resync button + conversation link
    const ngRow = screen.getByTestId("outbox-acked-row-ack-ng");
    expect(ngRow).toHaveTextContent(
      "サーバー受付済み（応答記録を確認できません）・確定一覧との照合未完了",
    );
    expect(within(ngRow).getByRole("link", { name: "対象会話を開く" }).getAttribute("href")).toBe(
      "/projects/proj-1?message=ack-ng#outbox:acked:conv-proj-1",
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
          (within(row).getByRole("button", { name: "破棄" }) as HTMLButtonElement).disabled,
        ).toBe(true);
      });

      await act(async () => {
        resolveReplace?.({ ok: false, error: "write_error", message: "retry later" });
      });

      // Start cancel -> replace entry button and form submit must be disabled
      await waitFor(() => {
        expect(
          (within(row).getByRole("button", { name: "破棄" }) as HTMLButtonElement).disabled,
        ).toBe(false);
      });
      fireEvent.click(within(row).getByRole("button", { name: "破棄" }));
      const cancelDialog = screen.getByTestId("outbox-cancel-dialog-m-i1-mutex");
      fireEvent.click(within(cancelDialog).getByRole("button", { name: "破棄する" }));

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
      const fetchSpy = mockOutboxApis({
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

      expect(
        fetchSpy.mock.calls.filter(([url]) => String(url).includes("/api/v1/members")),
      ).toHaveLength(1);
      expect(
        fetchSpy.mock.calls.some(([url]) => String(url).includes("view=thread-index-v1")),
      ).toBe(false);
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

      // Remove the archived mem-1 and select another active member (mem-2) -> confirm -> replaceFailed called exactly once for same row
      fireEvent.click(within(form).getByRole("checkbox", { name: /司会 AI/ }));
      fireEvent.click(within(form).getByRole("checkbox", { name: "設計 AI" }));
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

    it("I-2c: blocks replace while the conversation lookup is still pending (affiliation unconfirmed), then allows selecting a loaded active member and submitting once the main conversation is confirmed", async () => {
      // U-23 R4 必須15 で契約を更新: 会話一覧が未取得の間は、その会話が
      // メイン会話かプロジェクト会話かを区別できないため、所属未確認の
      // 会話は全体名鑑による検証へ進めない (旧 I-2c の「会話未完了でも
      // 送信可能」は、プロジェクト会話の配属検証を迂回できるため廃止)。
      // メンバー到着後でも確定は所属確認まで待ち、会話一覧がメイン会話と
      // 確認できた時点でただちに送信できることを固定する。
      let resolveConversations: ((res: Response) => void) | null = null;
      mockOutboxApis({
        conversationsHandler: () =>
          new Promise<Response>((resolve) => {
            resolveConversations = resolve;
          }),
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

      // メンバーは到着していても、所属未確認の間は宛先を確定できない
      await act(async () => {});
      expect(within(form).queryByRole("checkbox", { name: "設計 AI" })).toBeNull();
      expect(within(form).getByRole("button", { name: "修正して再送を確定" })).toBeDisabled();
      expect(stub.replaceFailed).not.toHaveBeenCalled();

      // 会話一覧が届きメイン会話と確認できたら、全体名鑑で検証して送信できる
      await act(async () => {
        resolveConversations?.(
          jsonResponse({
            conversations: [
              {
                id: "conv-main",
                scope_type: "main",
                project_id: null,
                parent_conversation_id: null,
                title: null,
              },
            ],
          }),
        );
      });
      await waitFor(() => {
        expect(within(form).getByRole("checkbox", { name: "設計 AI" })).toBeTruthy();
      });
      fireEvent.click(within(form).getByRole("checkbox", { name: "司会 AI" }));
      fireEvent.click(within(form).getByRole("checkbox", { name: "設計 AI" }));
      fireEvent.change(within(form).getByLabelText("本文"), {
        target: { value: "所属確認後に送信可能" },
      });
      fireEvent.click(within(form).getByRole("button", { name: "修正して再送を確定" }));

      await waitFor(() => {
        expect(stub.replaceFailed).toHaveBeenCalledTimes(1);
        expect(stub.replaceFailed).toHaveBeenCalledWith("m-i2-fast-members", {
          content_md: "所属確認後に送信可能",
          recipients: [{ member_id: "mem-2" }],
        });
      });
    });

    it("I-2e (U-23 R5 必須19): recovers replace after the conversations lookup fails (503) — the retry action refetches the conversations list, roster verification proceeds, and the edited body/recipients are preserved", async () => {
      // 会話一覧は初回だけ 503 で失敗し、再取得では成功する。
      let conversationsCalls = 0;
      const fetchSpy = mockOutboxApis({
        conversationsHandler: () => {
          conversationsCalls += 1;
          if (conversationsCalls === 1) {
            return jsonResponse({ error: "temporarily_unavailable" }, 503);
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

      const entry = makeEntry({
        message_id: "m-i2-conv-retry",
        conversation_id: "conv-proj-1",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        acceptance_unknown: false,
        request: {
          message_id: "m-i2-conv-retry",
          content_md: "修正前",
          recipients: [{ member_id: "mem-1" }],
        },
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-i2-conv-retry");
      fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
      const form = screen.getByTestId("outbox-edit-form-m-i2-conv-retry");
      fireEvent.change(within(form).getByLabelText("本文"), {
        target: { value: "会話一覧復旧後に送る本文" },
      });

      // 会話一覧の取得失敗がメンバー側のエラーに潰れず、会話一覧の
      // 再取得操作が表示されること (修正前は「メンバー一覧を再取得」
      // しか出ず、会話一覧APIは二度と呼ばれなかった)。
      const refetchConversationsButton = await within(form).findByTestId(
        "outbox-recipient-refetch-conversations-m-i2-conv-retry",
      );
      expect(within(form).queryByTestId("outbox-recipient-refetch-m-i2-conv-retry")).toBeNull();
      expect(within(form).getByRole("button", { name: "修正して再送を確定" })).toBeDisabled();
      expect(conversationsCalls).toBe(1);

      fireEvent.click(refetchConversationsButton);

      // 再取得で会話一覧APIが再び呼ばれ、対象プロジェクト (proj-1) の
      // 配属検証まで進んで宛先チェックボックスが現れること。
      await waitFor(() => {
        expect(conversationsCalls).toBe(2);
        expect(within(form).getByRole("checkbox", { name: "設計 AI" })).toBeTruthy();
      });
      expect(
        fetchSpy.mock.calls.some(([url]) =>
          String(url).includes("/api/v1/projects/proj-1/members"),
        ),
      ).toBe(true);

      // 編集中の本文と元の宛先 (mem-1) が保持されていること。
      expect((within(form).getByLabelText("本文") as HTMLTextAreaElement).value).toBe(
        "会話一覧復旧後に送る本文",
      );
      expect(within(form).getByRole("checkbox", { name: "司会 AI" })).toBeChecked();

      // 宛先を変更して修正再送を確定できること。
      fireEvent.click(within(form).getByRole("checkbox", { name: "司会 AI" }));
      fireEvent.click(within(form).getByRole("checkbox", { name: "設計 AI" }));
      fireEvent.click(within(form).getByRole("button", { name: "修正して再送を確定" }));

      await waitFor(() => {
        expect(stub.replaceFailed).toHaveBeenCalledTimes(1);
        expect(stub.replaceFailed).toHaveBeenCalledWith("m-i2-conv-retry", {
          content_md: "会話一覧復旧後に送る本文",
          recipients: [{ member_id: "mem-2" }],
        });
      });
    });

    it("I-2d (重要3③・props更新による同等対照): closes replace confirmation dialog with 0 calls and preserves draft when original recipient becomes archived or missing after confirm opens", async () => {
      // OutboxScreen では membersStatus === "success" 後に確認ダイアログ表示中のまま /api/v1/members を
      // 再取得する UI 経路がないため、OutboxEntryRow の props（membersStatus / activeMembers / memberInfos）更新で
      // 一覧更新と同等の資格喪失遷移を再現する同等対照として検証する。
      const initialActiveMembers: readonly OutboxMemberSummary[] = [
        { id: "mem-1", name: "司会 AI", is_archived: false },
        { id: "mem-2", name: "設計 AI", is_archived: false },
      ];
      const updatedActiveMembers: readonly OutboxMemberSummary[] = [
        { id: "mem-2", name: "設計 AI", is_archived: false },
      ];

      // (1) 有資格で確認ダイアログ表示後、元宛先がアーカイブになるケース
      const archivedTarget = makeEntry({
        message_id: "m-i2-lost-archived",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 2,
        acceptance_unknown: true,
        request: {
          message_id: "m-i2-lost-archived",
          content_md: "元の本文（アーカイブ対照）",
          recipients: [{ member_id: "mem-1" }],
        },
      });
      const onReplaceArchived = vi.fn(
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

      const { rerender: rerenderArchived, unmount: unmountArchived } = render(
        <RowEligibilityHarness
          entry={archivedTarget}
          membersStatus="success"
          activeMembers={initialActiveMembers}
          memberInfos={[{ label: "司会 AI", isArchived: false, found: true }]}
          onReplaceEntry={onReplaceArchived}
        />,
      );

      const rowArchived = screen.getByTestId("outbox-row-m-i2-lost-archived");
      fireEvent.click(within(rowArchived).getByRole("button", { name: "修正して再送" }));
      const formArchived = screen.getByTestId("outbox-edit-form-m-i2-lost-archived");
      fireEvent.change(within(formArchived).getByLabelText("本文"), {
        target: { value: "確認後にアーカイブ化される下書き" },
      });
      fireEvent.click(within(formArchived).getByRole("button", { name: "修正して再送を確定" }));

      // 置換確認ダイアログが表示されたことを必ず観測する
      expect(screen.getByTestId("outbox-replace-confirm-dialog-m-i2-lost-archived")).toBeTruthy();

      // 一覧更新（props 更新）で mem-1 がアーカイブになる
      rerenderArchived(
        <RowEligibilityHarness
          entry={archivedTarget}
          membersStatus="success"
          activeMembers={updatedActiveMembers}
          memberInfos={[{ label: "司会 AI", isArchived: true, found: true }]}
          onReplaceEntry={onReplaceArchived}
        />,
      );

      await waitFor(() => {
        expect(screen.queryByTestId("outbox-replace-confirm-dialog-m-i2-lost-archived")).toBeNull();
      });
      expect(onReplaceArchived).toHaveBeenCalledTimes(0);
      expect(formArchived).toHaveTextContent("アーカイブ済みのため選択できません");
      expect((within(formArchived).getByLabelText("本文") as HTMLTextAreaElement).value).toBe(
        "確認後にアーカイブ化される下書き",
      );
      unmountArchived();

      // (2) 有資格で確認ダイアログ表示後、元宛先が一覧から不在になるケース
      const missingTarget = makeEntry({
        message_id: "m-i2-lost-missing",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 2,
        acceptance_unknown: true,
        request: {
          message_id: "m-i2-lost-missing",
          content_md: "元の本文（不在対照）",
          recipients: [{ member_id: "mem-1" }],
        },
      });
      const onReplaceMissing = vi.fn(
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

      const { rerender: rerenderMissing } = render(
        <RowEligibilityHarness
          entry={missingTarget}
          membersStatus="success"
          activeMembers={initialActiveMembers}
          memberInfos={[{ label: "司会 AI", isArchived: false, found: true }]}
          onReplaceEntry={onReplaceMissing}
        />,
      );

      const rowMissing = screen.getByTestId("outbox-row-m-i2-lost-missing");
      fireEvent.click(within(rowMissing).getByRole("button", { name: "修正して再送" }));
      const formMissing = screen.getByTestId("outbox-edit-form-m-i2-lost-missing");
      fireEvent.change(within(formMissing).getByLabelText("本文"), {
        target: { value: "確認後に不在になる下書き" },
      });
      fireEvent.click(within(formMissing).getByRole("button", { name: "修正して再送を確定" }));

      // 置換確認ダイアログが表示されたことを必ず観測する
      expect(screen.getByTestId("outbox-replace-confirm-dialog-m-i2-lost-missing")).toBeTruthy();

      // 一覧更新（props 更新）で mem-1 が一覧から不在になる
      rerenderMissing(
        <RowEligibilityHarness
          entry={missingTarget}
          membersStatus="success"
          activeMembers={updatedActiveMembers}
          memberInfos={[{ label: "mem-1", isArchived: false, found: false }]}
          onReplaceEntry={onReplaceMissing}
        />,
      );

      await waitFor(() => {
        expect(screen.queryByTestId("outbox-replace-confirm-dialog-m-i2-lost-missing")).toBeNull();
      });
      expect(onReplaceMissing).toHaveBeenCalledTimes(0);
      expect(screen.getByTestId("outbox-recipient-not-found-m-i2-lost-missing")).toBeTruthy();
      expect((within(formMissing).getByLabelText("本文") as HTMLTextAreaElement).value).toBe(
        "確認後に不在になる下書き",
      );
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
        last_error_code: "fingerprint_mismatch",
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
          "/?message=m-i3-409#outbox:409:conv-main",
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
        last_error_code: "fingerprint_mismatch",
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
        expect(link.getAttribute("href")).toBe(
          "/projects/proj-1?message=m-i3-link#outbox:409:conv-proj-1",
        );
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
        ).toBe("/projects/proj-1?message=m-i3-403#outbox:403:conv-proj-1");

        const rowAcked = screen.getByTestId("outbox-acked-row-m-i3-acked");
        expect(
          within(rowAcked).getByRole("link", { name: "対象会話を開く" }).getAttribute("href"),
        ).toBe("/projects/proj-1?message=m-i3-acked#outbox:acked:conv-proj-1");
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

    it("I-4d (重要2): invalidates server_unconfirmed result display when a new storage_evicted snapshot arrives", async () => {
      mockOutboxApis();
      const stub = new StubOutboxEngine(
        makeSnapshot({ storageStatus: "storage_evicted" }, { storage_evicted: true }),
      );
      stub.retryStorageAndSync.mockImplementationOnce(async () => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "ready", snapshotSeq: 2 }, { storage_evicted: false }),
        );
      });
      stub.syncConversation.mockResolvedValueOnce(false);

      renderOutboxScreen(stub);
      const evictedBanner = await screen.findByTestId("outbox-banner-storage-evicted");
      fireEvent.click(within(evictedBanner).getByRole("button", { name: "再取得" }));

      await waitFor(() => {
        expect(screen.getByTestId("outbox-evicted-resync-result")).toHaveTextContent(
          "端末の保存状態は復旧しましたが、サーバーの確定一覧は未確認です",
        );
      });

      // 新しい消失 snapshot が到来したら、旧世代の server_unconfirmed 表示も失効して消えること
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

    it("I-4e (重要2): ignores stale syncConversation responses across re-eviction and re-recovery, and allows a fresh resync to succeed normally", async () => {
      mockOutboxApis();
      const stub = new StubOutboxEngine(
        makeSnapshot({ storageStatus: "storage_evicted" }, { storage_evicted: true }),
      );

      let resolveStaleSync: ((ok: boolean) => void) | null = null;
      stub.retryStorageAndSync
        .mockImplementationOnce(async () => {
          stub.emitSnapshot(
            makeSnapshot({ storageStatus: "ready", snapshotSeq: 2 }, { storage_evicted: false }),
          );
        })
        .mockImplementationOnce(async () => {
          stub.emitSnapshot(
            makeSnapshot({ storageStatus: "ready", snapshotSeq: 6 }, { storage_evicted: false }),
          );
        });
      stub.syncConversation.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveStaleSync = resolve;
          }),
      );

      renderOutboxScreen(stub);
      const evictedBanner = await screen.findByTestId("outbox-banner-storage-evicted");
      fireEvent.click(within(evictedBanner).getByRole("button", { name: "再取得" }));

      await waitFor(() => {
        expect(stub.syncConversation).toHaveBeenCalledTimes(1);
        expect(stub.syncConversation).toHaveBeenCalledWith("conv-main");
      });

      // 同期保留中に再消失 → 再回復を挟む
      act(() => {
        stub.emitSnapshot(
          makeSnapshot(
            { storageStatus: "storage_evicted", snapshotSeq: 3 },
            { storage_evicted: true },
          ),
        );
      });
      expect(await screen.findByTestId("outbox-banner-storage-evicted")).toBeTruthy();

      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "ready", snapshotSeq: 4 }, { storage_evicted: false }),
        );
      });
      await waitFor(() => {
        expect(screen.queryByTestId("outbox-banner-storage-evicted")).toBeNull();
      });

      // 旧世代の syncConversation 応答（全件 true）が返っても、成功表示も旧結果の未確認表示も出ない
      stub.syncConversation.mockResolvedValue(true);
      await act(async () => {
        resolveStaleSync?.(true);
        await Promise.resolve();
      });

      expect(screen.queryByTestId("outbox-evicted-resync-result")).toBeNull();
      // 旧世代のループは打ち切られており 2 件目の会話へは進んでいない
      expect(stub.syncConversation).toHaveBeenCalledTimes(1);

      // 新しい消失→再取得では通常どおり成功判定できる
      act(() => {
        stub.emitSnapshot(
          makeSnapshot(
            { storageStatus: "storage_evicted", snapshotSeq: 5 },
            { storage_evicted: true },
          ),
        );
      });
      const freshBanner = await screen.findByTestId("outbox-banner-storage-evicted");
      fireEvent.click(within(freshBanner).getByRole("button", { name: "再取得" }));

      await waitFor(() => {
        expect(screen.getByTestId("outbox-evicted-resync-result")).toHaveTextContent(
          "サーバーの確定一覧を再取得しました",
        );
      });
      expect(stub.syncConversation).toHaveBeenCalledWith("conv-proj-1");
    });

    it("I-4f (重要2): syncs only adopted newer conversations when an older conversations refetch resolves late", async () => {
      let conversationsCallCount = 0;
      let resolveStaleListFetch: ((res: Response) => void) | null = null;

      const fetchSpy = mockOutboxApis({
        conversationsHandler: () => {
          conversationsCallCount += 1;
          if (conversationsCallCount === 1) {
            // 初回マウントの一覧取得
            return jsonResponse({
              conversations: [
                {
                  id: "conv-conflict",
                  scope_type: "main",
                  project_id: null,
                  parent_conversation_id: null,
                  title: null,
                },
              ],
            });
          }
          if (conversationsCallCount === 2) {
            // evicted 再取得から呼ばれた古い一覧取得（後着させる）
            return new Promise<Response>((resolve) => {
              resolveStaleListFetch = resolve;
            });
          }
          // 後から開始され先に採用される新しい一覧取得（409 確認経由）
          return jsonResponse({
            conversations: [
              {
                id: "conv-adopted-new",
                scope_type: "project_stream",
                project_id: "proj-1",
                parent_conversation_id: null,
                title: "採用済み新会話",
              },
            ],
          });
        },
      });

      const conflictEntry = makeEntry({
        message_id: "m-i4-race-409",
        conversation_id: "conv-conflict",
        state: "failed_permanent",
        last_error_class: "http_409",
        last_error_code: "fingerprint_mismatch",
        attempt_count: 1,
        acceptance_unknown: true,
      });

      const stub = new StubOutboxEngine(
        makeSnapshot(
          { storageStatus: "storage_evicted", entries: [conflictEntry] },
          { storage_evicted: true },
        ),
      );
      stub.retryStorageAndSync.mockImplementationOnce(async () => {
        stub.emitSnapshot(
          makeSnapshot(
            { storageStatus: "ready", entries: [conflictEntry], snapshotSeq: 2 },
            { storage_evicted: false },
          ),
        );
      });
      stub.syncConversation.mockResolvedValue(true);

      renderOutboxScreen(stub);

      // 初回一覧取得の完了を待ってから evicted 再取得を開始
      await waitFor(() => {
        expect(conversationsCallCount).toBe(1);
      });
      const evictedBanner = await screen.findByTestId("outbox-banner-storage-evicted");
      fireEvent.click(within(evictedBanner).getByRole("button", { name: "再取得" }));

      // evicted 再取得による 2 回目の会話一覧取得が保留中であることを確認
      await waitFor(() => {
        expect(conversationsCallCount).toBe(2);
      });

      // 409 行の「既存の受付メッセージを確認する」で 3 回目の会話一覧取得を起こし、先に採用させる
      const row = screen.getByTestId("outbox-row-m-i4-race-409");
      fireEvent.click(within(row).getByRole("button", { name: "既存の受付メッセージを確認する" }));
      await waitFor(() => {
        expect(conversationsCallCount).toBe(3);
        expect(screen.getByTestId("outbox-row-conflict-check-m-i4-race-409")).toHaveTextContent(
          "同じメッセージ ID の受付済み行は確認できませんでした",
        );
      });

      // 古い一覧取得（conv-stale-only のみ含む）が後着する
      await act(async () => {
        resolveStaleListFetch?.(
          jsonResponse({
            conversations: [
              {
                id: "conv-stale-only",
                scope_type: "project_stream",
                project_id: "proj-1",
                parent_conversation_id: null,
                title: "古い一覧にだけある会話",
              },
            ],
          }),
        );
      });

      await waitFor(() => {
        expect(screen.getByTestId("outbox-evicted-resync-result")).toHaveTextContent(
          "サーバーの確定一覧を再取得しました",
        );
      });

      expect(
        fetchSpy.mock.calls.some(([url]) => String(url).includes("view=thread-index-v1")),
      ).toBe(false);
      // syncConversation の対象は採用済みの新しい一覧の会話だけで、古い一覧にだけある会話へは呼ばれない
      expect(stub.syncConversation).toHaveBeenCalledWith("conv-adopted-new");
      expect(stub.syncConversation).not.toHaveBeenCalledWith("conv-stale-only");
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

    it("I-5e (軽微2): scopes group and blocked-trailing counts to （表示できる範囲） when meta is null, and keeps standard wording when meta is present (固定)", async () => {
      mockOutboxApis();
      const entries: OutboxEntry[] = [
        makeEntry({
          message_id: "m-i5-head",
          conversation_id: "conv-main",
          enqueue_seq: 1,
          state: "failed_permanent",
          last_error_class: "http_400",
          attempt_count: 1,
        }),
        makeEntry({
          message_id: "m-i5-tail",
          conversation_id: "conv-main",
          enqueue_seq: 2,
          state: "queued",
          attempt_count: 0,
        }),
      ];

      const stub = new StubOutboxEngine(
        makeSnapshot({ storageStatus: "ready", meta: null, entries }),
      );
      renderOutboxScreen(stub);

      const group = await screen.findByTestId("outbox-group-conv-main");
      expect(screen.getByTestId("outbox-summary")).toHaveTextContent("取得不可");
      expect(group).toHaveTextContent("未達 2件（表示できる範囲）");
      expect(screen.getByTestId("outbox-group-blocked-conv-main")).toHaveTextContent(
        "後続 1件（表示できる範囲）",
      );

      // meta あり（全体件数が利用可能）では従来表記であること（固定）
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({
            storageStatus: "ready",
            meta: createInitialMetaRecord(Date.now() - 60_000),
            entries,
            snapshotSeq: 2,
          }),
        );
      });

      await waitFor(() => {
        expect(screen.getByTestId("outbox-group-conv-main")).toHaveTextContent("未達 2件");
        expect(screen.getByTestId("outbox-group-conv-main").textContent).not.toContain(
          "表示できる範囲",
        );
        expect(screen.getByTestId("outbox-group-blocked-conv-main")).toHaveTextContent("後続 1件");
        expect(screen.getByTestId("outbox-group-blocked-conv-main").textContent).not.toContain(
          "表示できる範囲",
        );
      });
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
        expect(within(form).getByRole("checkbox", { name: "設計 AI" })).toBeTruthy();
      });
      fireEvent.click(within(form).getByRole("checkbox", { name: "司会 AI" }));
      fireEvent.click(within(form).getByRole("checkbox", { name: "設計 AI" }));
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
      expect(within(restoredForm).getByRole("checkbox", { name: "設計 AI" })).toBeChecked();
      expect(within(restoredForm).getByRole("checkbox", { name: "司会 AI" })).not.toBeChecked();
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
        expect(within(form).getByRole("checkbox", { name: "設計 AI" })).toBeTruthy();
      });
      fireEvent.click(within(form).getByRole("checkbox", { name: "司会 AI" }));
      fireEvent.click(within(form).getByRole("checkbox", { name: "設計 AI" }));
      fireEvent.change(within(form).getByLabelText("本文"), {
        target: { value: "編集途中の本文" },
      });

      // Re-click the entry button while form is already open
      fireEvent.click(openBtn);

      expect((within(form).getByLabelText("本文") as HTMLTextAreaElement).value).toBe(
        "編集途中の本文",
      );
      expect(within(form).getByRole("checkbox", { name: "設計 AI" })).toBeChecked();
      expect(within(form).getByRole("checkbox", { name: "司会 AI" })).not.toBeChecked();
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

  describe("重要1 (I-1/I-7): screen-owned per-entry operation mutex across unmount/remount and draft generation guard", () => {
    it("1a: keeps cancel and replace buttons disabled (0 extra calls) across read_error unmount -> ready remount while cancel is pending, then re-evaluates after settle", async () => {
      mockOutboxApis();
      const entry = makeEntry({
        message_id: "m-r3-cancel-remount",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        acceptance_unknown: false,
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));

      let resolveCancel: ((res: CancelResult) => void) | null = null;
      stub.cancel.mockImplementationOnce(
        () =>
          new Promise<CancelResult>((resolve) => {
            resolveCancel = resolve;
          }),
      );

      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-r3-cancel-remount");
      fireEvent.click(within(row).getByRole("button", { name: "破棄" }));
      const dialog = screen.getByTestId("outbox-cancel-dialog-m-r3-cancel-remount");
      fireEvent.click(within(dialog).getByRole("button", { name: "破棄する" }));

      await waitFor(() => {
        expect(stub.cancel).toHaveBeenCalledTimes(1);
      });

      // 読取不可にして行をアンマウント
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "read_error", entries: [entry], snapshotSeq: 2 }),
        );
      });
      await waitFor(() => {
        expect(screen.queryByTestId("outbox-row-m-r3-cancel-remount")).toBeNull();
      });

      // 同じ行を含む ready snapshot で再表示
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "ready", entries: [entry], snapshotSeq: 3 }),
        );
      });
      const remountedRow = await screen.findByTestId("outbox-row-m-r3-cancel-remount");

      // 旧取消が未決着の間は取消・置換ボタンともに無効で追加呼出し 0
      const cancelBtn = within(remountedRow).getByRole("button", {
        name: "破棄",
      }) as HTMLButtonElement;
      const replaceBtn = within(remountedRow).getByRole("button", {
        name: "修正して再送",
      }) as HTMLButtonElement;
      expect(cancelBtn.disabled).toBe(true);
      expect(replaceBtn.disabled).toBe(true);

      fireEvent.click(cancelBtn);
      fireEvent.click(replaceBtn);
      expect(screen.queryByTestId("outbox-cancel-dialog-m-r3-cancel-remount")).toBeNull();
      expect(screen.queryByTestId("outbox-edit-form-m-r3-cancel-remount")).toBeNull();
      expect(stub.cancel).toHaveBeenCalledTimes(1);
      expect(stub.replaceFailed).toHaveBeenCalledTimes(0);

      // 旧取消を決着させた後にボタンが再評価され操作可能に戻る
      await act(async () => {
        resolveCancel?.({ ok: false, error: "write_error", message: "retry" });
      });

      await waitFor(() => {
        expect(
          (within(remountedRow).getByRole("button", { name: "破棄" }) as HTMLButtonElement)
            .disabled,
        ).toBe(false);
        expect(
          (within(remountedRow).getByRole("button", { name: "修正して再送" }) as HTMLButtonElement)
            .disabled,
        ).toBe(false);
      });

      fireEvent.click(within(remountedRow).getByRole("button", { name: "破棄" }));
      expect(screen.getByTestId("outbox-cancel-dialog-m-r3-cancel-remount")).toBeTruthy();
    });

    it("1b: keeps cancel and replace disabled (0 extra calls) across read_error unmount -> ready remount while replaceFailed is pending, then re-evaluates after settle", async () => {
      mockOutboxApis();
      const entry = makeEntry({
        message_id: "m-r3-replace-remount",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        acceptance_unknown: false,
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));

      let resolveReplace: ((res: ReplaceResult) => void) | null = null;
      stub.replaceFailed.mockImplementationOnce(
        () =>
          new Promise<ReplaceResult>((resolve) => {
            resolveReplace = resolve;
          }),
      );

      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-r3-replace-remount");
      fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
      const form = screen.getByTestId("outbox-edit-form-m-r3-replace-remount");
      await waitFor(() => {
        expect(
          (within(form).getByRole("button", { name: "修正して再送を確定" }) as HTMLButtonElement)
            .disabled,
        ).toBe(false);
      });
      fireEvent.change(within(form).getByLabelText("本文"), {
        target: { value: "置換保留中の下書き" },
      });
      fireEvent.click(within(form).getByRole("button", { name: "修正して再送を確定" }));

      await waitFor(() => {
        expect(stub.replaceFailed).toHaveBeenCalledTimes(1);
      });

      // 読取不可で行をアンマウント → ready で同じ行を再表示
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "read_error", entries: [entry], snapshotSeq: 2 }),
        );
      });
      await waitFor(() => {
        expect(screen.queryByTestId("outbox-row-m-r3-replace-remount")).toBeNull();
      });

      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "ready", entries: [entry], snapshotSeq: 3 }),
        );
      });
      const remountedRow = await screen.findByTestId("outbox-row-m-r3-replace-remount");
      const remountedForm = screen.getByTestId("outbox-edit-form-m-r3-replace-remount");

      // 再表示後の行で取消・置換とも開始できず、追加呼出し 0
      const cancelBtn = within(remountedRow).getByRole("button", {
        name: "破棄",
      }) as HTMLButtonElement;
      const replaceBtn = within(remountedRow).getByRole("button", {
        name: "修正して再送",
      }) as HTMLButtonElement;
      const submitBtn = within(remountedForm).getByRole("button", {
        name: "修正して再送を確定",
      }) as HTMLButtonElement;
      expect(cancelBtn.disabled).toBe(true);
      expect(replaceBtn.disabled).toBe(true);
      expect(submitBtn.disabled).toBe(true);

      fireEvent.click(cancelBtn);
      fireEvent.submit(remountedForm);
      expect(screen.queryByTestId("outbox-cancel-dialog-m-r3-replace-remount")).toBeNull();
      expect(stub.cancel).toHaveBeenCalledTimes(0);
      expect(stub.replaceFailed).toHaveBeenCalledTimes(1);

      // 旧置換の決着後に再評価され操作可能に戻る
      await act(async () => {
        resolveReplace?.({ ok: false, error: "write_error", message: "retry" });
      });

      await waitFor(() => {
        expect(
          (within(remountedRow).getByRole("button", { name: "破棄" }) as HTMLButtonElement)
            .disabled,
        ).toBe(false);
        expect(
          (within(remountedRow).getByRole("button", { name: "修正して再送" }) as HTMLButtonElement)
            .disabled,
        ).toBe(false);
        expect(
          (
            within(remountedForm).getByRole("button", {
              name: "修正して再送を確定",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false);
      });
    });

    it("1c: isolates operation mutex per message_id so row B remains operable while row A has pending cancel or replace across remount", async () => {
      mockOutboxApis();
      const entryA = makeEntry({
        message_id: "m-r3-row-a",
        enqueue_seq: 1,
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        acceptance_unknown: false,
      });
      const entryB = makeEntry({
        message_id: "m-r3-row-b",
        enqueue_seq: 2,
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        acceptance_unknown: false,
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entryA, entryB] }));

      let resolveCancelA: ((res: CancelResult) => void) | null = null;
      stub.cancel.mockImplementationOnce(
        () =>
          new Promise<CancelResult>((resolve) => {
            resolveCancelA = resolve;
          }),
      );

      renderOutboxScreen(stub);
      const rowA = await screen.findByTestId("outbox-row-m-r3-row-a");

      // 行 A の取消を保留し、読取不可→回復を挟む
      fireEvent.click(within(rowA).getByRole("button", { name: "破棄" }));
      fireEvent.click(
        within(screen.getByTestId("outbox-cancel-dialog-m-r3-row-a")).getByRole("button", {
          name: "破棄する",
        }),
      );
      await waitFor(() => {
        expect(stub.cancel).toHaveBeenCalledTimes(1);
      });

      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "read_error", entries: [entryA, entryB], snapshotSeq: 2 }),
        );
      });
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "ready", entries: [entryA, entryB], snapshotSeq: 3 }),
        );
      });

      const remountedA = await screen.findByTestId("outbox-row-m-r3-row-a");
      const remountedB = screen.getByTestId("outbox-row-m-r3-row-b");

      // 行 A は無効だが、行 B は通常どおり操作できる
      expect(
        (within(remountedA).getByRole("button", { name: "破棄" }) as HTMLButtonElement).disabled,
      ).toBe(true);
      expect(
        (within(remountedB).getByRole("button", { name: "修正して再送" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
      expect(
        (within(remountedB).getByRole("button", { name: "破棄" }) as HTMLButtonElement).disabled,
      ).toBe(false);

      // 行 A 保留中に行 B の置換を実行できる
      fireEvent.click(within(remountedB).getByRole("button", { name: "修正して再送" }));
      const formB = screen.getByTestId("outbox-edit-form-m-r3-row-b");
      await waitFor(() => {
        expect(
          (within(formB).getByRole("button", { name: "修正して再送を確定" }) as HTMLButtonElement)
            .disabled,
        ).toBe(false);
      });
      fireEvent.click(within(formB).getByRole("button", { name: "修正して再送を確定" }));
      await waitFor(() => {
        expect(stub.replaceFailed).toHaveBeenCalledTimes(1);
        expect(stub.replaceFailed).toHaveBeenCalledWith(
          "m-r3-row-b",
          expect.objectContaining({ content_md: "テストメッセージ" }),
        );
      });

      // 行 A の取消を決着後、今度は行 A の置換保留中に行 B の取消が通ることも確認
      await act(async () => {
        resolveCancelA?.({ ok: false, error: "write_error", message: "retry" });
      });
      await waitFor(() => {
        expect(
          (within(remountedA).getByRole("button", { name: "修正して再送" }) as HTMLButtonElement)
            .disabled,
        ).toBe(false);
      });

      let resolveReplaceA: ((res: ReplaceResult) => void) | null = null;
      stub.replaceFailed.mockImplementationOnce(
        () =>
          new Promise<ReplaceResult>((resolve) => {
            resolveReplaceA = resolve;
          }),
      );
      fireEvent.click(within(remountedA).getByRole("button", { name: "修正して再送" }));
      const formA = screen.getByTestId("outbox-edit-form-m-r3-row-a");
      fireEvent.click(within(formA).getByRole("button", { name: "修正して再送を確定" }));
      await waitFor(() => {
        expect(stub.replaceFailed).toHaveBeenCalledTimes(2);
      });

      fireEvent.click(within(remountedB).getByRole("button", { name: "破棄" }));
      fireEvent.click(
        within(screen.getByTestId("outbox-cancel-dialog-m-r3-row-b")).getByRole("button", {
          name: "破棄する",
        }),
      );
      await waitFor(() => {
        expect(stub.cancel).toHaveBeenCalledWith("m-r3-row-b");
      });

      await act(async () => {
        resolveReplaceA?.({ ok: true, entry: makeEntry({ message_id: "m-r3-row-a-replaced" }) });
      });
    });

    it("1d: prevents stale replace completion from closing or writing feedback onto a newer draft generation (with screen mutex boundary note + OutboxEntryRow generation-guard contrast)", async () => {
      // 画面操作経路での制約理由：
      // OutboxScreen では message_id 単位の処理中排他（entryOperationsRef）により、旧置換が未決着の間は
      // 読取失敗→元行変化で旧下書きが失効しても「修正して再送」入口が無効化・ガードされるため、
      // 画面操作だけでは旧置換の決着前に同一行へ新世代の下書きを作成できない。
      // そのため本テストでは (1) 画面上で旧置換保留中は旧下書き失効後も新編集を開始できない境界を確認し、
      // (2) OutboxEntryRow に OutboxScreen と同一の世代ガード付きクローズ／feedback 書込みを接続して、
      // 旧世代の成功・失敗結果が新世代下書きへ適用されない対照を検証する。

      // (1) OutboxScreen の境界確認
      mockOutboxApis();
      const entryV1 = makeEntry({
        message_id: "m-r3-gen-screen",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        acceptance_unknown: false,
        request: {
          message_id: "m-r3-gen-screen",
          content_md: "旧原文",
          recipients: [{ member_id: "mem-1" }],
        },
      });
      const entryV2 = makeEntry({
        ...entryV1,
        request: {
          message_id: "m-r3-gen-screen",
          content_md: "差し替え後の原文",
          recipients: [{ member_id: "mem-1" }],
        },
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entryV1] }));
      let resolveScreenReplace: ((res: ReplaceResult) => void) | null = null;
      stub.replaceFailed.mockImplementationOnce(
        () =>
          new Promise<ReplaceResult>((resolve) => {
            resolveScreenReplace = resolve;
          }),
      );

      renderOutboxScreen(stub);
      const screenRow = await screen.findByTestId("outbox-row-m-r3-gen-screen");
      fireEvent.click(within(screenRow).getByRole("button", { name: "修正して再送" }));
      const screenForm = screen.getByTestId("outbox-edit-form-m-r3-gen-screen");
      await waitFor(() => {
        expect(
          (
            within(screenForm).getByRole("button", {
              name: "修正して再送を確定",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false);
      });
      fireEvent.click(within(screenForm).getByRole("button", { name: "修正して再送を確定" }));
      await waitFor(() => {
        expect(stub.replaceFailed).toHaveBeenCalledTimes(1);
      });

      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "read_error", entries: [entryV1], snapshotSeq: 2 }),
        );
      });
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "ready", entries: [entryV2], snapshotSeq: 3 }),
        );
      });

      const remountedScreenRow = await screen.findByTestId("outbox-row-m-r3-gen-screen");
      // 元行変化で旧下書きは失効したが、旧置換が未決着のため「修正して再送」は無効のまま
      expect(screen.queryByTestId("outbox-edit-form-m-r3-gen-screen")).toBeNull();
      expect(
        (
          within(remountedScreenRow).getByRole("button", {
            name: "修正して再送",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);

      await act(async () => {
        resolveScreenReplace?.({ ok: true, entry: makeEntry({ message_id: "m-r3-gen-replaced" }) });
      });
      cleanup();

      // (2) 世代ガードの対照（旧世代の成功クローズ／失敗 feedback が新世代下書きへ適用されないこと）
      const targetEntry = makeEntry({
        message_id: "m-r3-gen-row",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        acceptance_unknown: false,
        request: {
          message_id: "m-r3-gen-row",
          content_md: "元の本文",
          recipients: [{ member_id: "mem-1" }],
        },
      });
      const activeMembers: readonly OutboxMemberSummary[] = [
        { id: "mem-1", name: "司会 AI", is_archived: false },
      ];
      const closedCalls: Array<{ messageId: string; expectedGeneration: number | undefined }> = [];
      const feedbackCalls: Array<{
        messageId: string;
        feedback: string | null | undefined;
        expectedGeneration: number | undefined;
      }> = [];

      // (2a) 旧置換の成功結果が届いても世代2下書きは閉じられず内容が保持される
      let resolveOldSuccess: ((res: ReplaceResult) => void) | null = null;
      let promoteToGen2: (() => void) | null = null;
      const onReplaceSuccess = vi.fn(
        () =>
          new Promise<ReplaceResult>((resolve) => {
            resolveOldSuccess = resolve;
          }),
      );
      const { unmount: unmountSuccess } = render(
        <GenerationGuardHarness
          entry={targetEntry}
          activeMembers={activeMembers}
          onReplaceEntry={onReplaceSuccess}
          onExposePromoteDraft={(fn) => {
            promoteToGen2 = fn;
          }}
          onRecordClose={(call) => {
            closedCalls.push(call);
          }}
          onRecordFeedback={(call) => {
            feedbackCalls.push(call);
          }}
        />,
      );

      const formGen = screen.getByTestId("outbox-edit-form-m-r3-gen-row");
      fireEvent.click(within(formGen).getByRole("button", { name: "修正して再送を確定" }));
      await waitFor(() => {
        expect(onReplaceSuccess).toHaveBeenCalledTimes(1);
      });

      act(() => {
        promoteToGen2?.();
      });
      expect((within(formGen).getByLabelText("本文") as HTMLTextAreaElement).value).toBe(
        "世代2の新しい下書き",
      );

      await act(async () => {
        resolveOldSuccess?.({
          ok: true,
          entry: makeEntry({ message_id: "m-r3-gen-row-replaced" }),
        });
      });

      expect(closedCalls).toEqual([{ messageId: "m-r3-gen-row", expectedGeneration: 1 }]);
      expect(screen.getByTestId("outbox-edit-form-m-r3-gen-row")).toBeTruthy();
      expect(
        (
          within(screen.getByTestId("outbox-edit-form-m-r3-gen-row")).getByLabelText(
            "本文",
          ) as HTMLTextAreaElement
        ).value,
      ).toBe("世代2の新しい下書き");
      unmountSuccess();

      // (2b) 旧置換の失敗結果が届いても世代2下書きへの feedback 書込みと行エラー表示は適用されない
      feedbackCalls.length = 0;
      let resolveOldFailure: ((res: ReplaceResult) => void) | null = null;
      let promoteToGen2Fail: (() => void) | null = null;
      const onReplaceFail = vi.fn(
        () =>
          new Promise<ReplaceResult>((resolve) => {
            resolveOldFailure = resolve;
          }),
      );
      render(
        <GenerationGuardHarness
          entry={targetEntry}
          activeMembers={activeMembers}
          onReplaceEntry={onReplaceFail}
          onExposePromoteDraft={(fn) => {
            promoteToGen2Fail = fn;
          }}
          onRecordClose={(call) => {
            closedCalls.push(call);
          }}
          onRecordFeedback={(call) => {
            feedbackCalls.push(call);
          }}
        />,
      );

      const formGenFail = screen.getByTestId("outbox-edit-form-m-r3-gen-row");
      fireEvent.click(within(formGenFail).getByRole("button", { name: "修正して再送を確定" }));
      await waitFor(() => {
        expect(onReplaceFail).toHaveBeenCalledTimes(1);
      });

      act(() => {
        promoteToGen2Fail?.();
      });
      await act(async () => {
        resolveOldFailure?.({ ok: false, error: "write_error", message: "stale failure" });
      });

      expect(feedbackCalls).toContainEqual({
        messageId: "m-r3-gen-row",
        feedback: "変更は反映されていません",
        expectedGeneration: 1,
      });
      expect(screen.queryByTestId("outbox-row-feedback-m-r3-gen-row")).toBeNull();
      expect((within(formGenFail).getByLabelText("本文") as HTMLTextAreaElement).value).toBe(
        "世代2の新しい下書き",
      );
    });
  });

  describe("重要3②: 確認表示中の読取不能化", () => {
    it("3②-a: clears open cancel confirmation dialog across read_error unmount -> ready recovery with 0 cancel calls", async () => {
      mockOutboxApis();
      const entry = makeEntry({
        message_id: "m-r3-confirm-cancel-unreadable",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 1,
        acceptance_unknown: false,
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-r3-confirm-cancel-unreadable");
      fireEvent.click(within(row).getByRole("button", { name: "破棄" }));

      // 取消確認ダイアログの表示を必ず観測する
      expect(
        screen.getByTestId("outbox-cancel-dialog-m-r3-confirm-cancel-unreadable"),
      ).toBeTruthy();

      // 読取不能化で行を外す
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "read_error", entries: [entry], snapshotSeq: 2 }),
        );
      });
      await waitFor(() => {
        expect(screen.queryByTestId("outbox-row-m-r3-confirm-cancel-unreadable")).toBeNull();
        expect(
          screen.queryByTestId("outbox-cancel-dialog-m-r3-confirm-cancel-unreadable"),
        ).toBeNull();
      });

      // 回復後も旧確認ダイアログが残らず cancel 呼出し 0
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "ready", entries: [entry], snapshotSeq: 3 }),
        );
      });
      expect(await screen.findByTestId("outbox-row-m-r3-confirm-cancel-unreadable")).toBeTruthy();
      expect(
        screen.queryByTestId("outbox-cancel-dialog-m-r3-confirm-cancel-unreadable"),
      ).toBeNull();
      expect(stub.cancel).toHaveBeenCalledTimes(0);
    });

    it("3②-b: clears open acceptance_unknown replace confirmation dialog across read_error unmount -> ready recovery with 0 replaceFailed calls", async () => {
      mockOutboxApis();
      const entry = makeEntry({
        message_id: "m-r3-confirm-replace-unreadable",
        state: "failed_permanent",
        last_error_class: "http_400",
        attempt_count: 2,
        acceptance_unknown: true,
      });
      const stub = new StubOutboxEngine(makeSnapshot({ entries: [entry] }));
      renderOutboxScreen(stub);

      const row = await screen.findByTestId("outbox-row-m-r3-confirm-replace-unreadable");
      fireEvent.click(within(row).getByRole("button", { name: "修正して再送" }));
      const form = screen.getByTestId("outbox-edit-form-m-r3-confirm-replace-unreadable");
      await waitFor(() => {
        expect(
          (within(form).getByRole("button", { name: "修正して再送を確定" }) as HTMLButtonElement)
            .disabled,
        ).toBe(false);
      });
      fireEvent.change(within(form).getByLabelText("本文"), {
        target: { value: "確認ダイアログ表示中の下書き" },
      });
      fireEvent.click(within(form).getByRole("button", { name: "修正して再送を確定" }));

      // 置換確認ダイアログ（acceptance_unknown）の表示を必ず観測する
      expect(
        await screen.findByTestId("outbox-replace-confirm-dialog-m-r3-confirm-replace-unreadable"),
      ).toBeTruthy();

      // 読取不能化で行を外す
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "read_error", entries: [entry], snapshotSeq: 2 }),
        );
      });
      await waitFor(() => {
        expect(screen.queryByTestId("outbox-row-m-r3-confirm-replace-unreadable")).toBeNull();
        expect(
          screen.queryByTestId("outbox-replace-confirm-dialog-m-r3-confirm-replace-unreadable"),
        ).toBeNull();
      });

      // 回復後も旧確認ダイアログが残らず replaceFailed 呼出し 0（編集下書き自体は I-7 で復元される）
      act(() => {
        stub.emitSnapshot(
          makeSnapshot({ storageStatus: "ready", entries: [entry], snapshotSeq: 3 }),
        );
      });
      expect(await screen.findByTestId("outbox-row-m-r3-confirm-replace-unreadable")).toBeTruthy();
      expect(
        screen.queryByTestId("outbox-replace-confirm-dialog-m-r3-confirm-replace-unreadable"),
      ).toBeNull();
      expect(stub.replaceFailed).toHaveBeenCalledTimes(0);
    });
  });
});
