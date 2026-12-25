/**
 * T-23 会話モデル・ラベル・3区分解除・到達通知合成の単体テスト（Vitest）。
 *
 * 分担：
 * - B5 §7 の状態ラベル対応、代表状態の優先順と内訳保持、「返答待ち／本文を同期中」の 3 区分解除、
 *   到達通知（structured_actions_json）の解釈、送信箱ローカル行ラベル、分岐可否判定、S11 抜粋整形を
 *   純粋関数単位で決定的に担保する。
 * - 実ブラウザ上の画面復帰・リロード・ページ境界・スクロール・小窓操作は `apps/web/e2e/conversation.spec.ts` で担保する。
 */

import { FAILURE_REASON_CODES, FAILURE_REASONS, PRE_W2_WORKER_REASONS } from "@ai-chat-app/shared";
import { describe, expect, it } from "vitest";
import type { ConfirmedMessage, ConversationDisplayRow, OutboxEntry } from "../lib/outbox";
import {
  evaluateReplyBodySyncState,
  getJobStatusPresentation,
  getLocalOutboxRowLabel,
  isMessageBranchable,
  parseCrossReferenceProjectId,
  parseSystemStatusNotice,
  publicJobReason,
  summarizeJobsForOrigin,
  toPlainTextExcerpt,
} from "./labels";
import type { SyncJobSnapshot } from "./types";

function makeJob(overrides: Partial<SyncJobSnapshot> = {}): SyncJobSnapshot {
  return {
    job_id: "job-1",
    message_id: "msg-origin-1",
    turn_seq: 1,
    status: "queued",
    cancel_requested: false,
    baton_source_type: "user_instruction",
    baton_source_member_id: null,
    baton_source_job_id: null,
    result_message_id: null,
    error_code: null,
    error_message: null,
    started_at: null,
    ended_at: null,
    updated_at: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

function makeConfirmedRow(
  overrides: Partial<ConfirmedMessage> = {},
  displayCategory: "normal" | "partial_cancelled" | "system_status_notice" = "normal",
): ConversationDisplayRow {
  const message: ConfirmedMessage = {
    id: "msg-1",
    conversation_id: "conv-main",
    project_id: null,
    server_seq: 1,
    turn_seq: 1,
    sender_type: "ai_member",
    sender_member_id: "mem-1",
    content_md: "返答本文",
    delivery_status: "completed",
    job_id: "job-1",
    structured_actions_json: null,
    created_at: "2026-12-15T00:00:01.000Z",
    updated_at: "2026-12-15T00:00:01.000Z",
    ...overrides,
  };
  return {
    kind: "confirmed",
    message_id: message.id,
    server_seq: message.server_seq,
    message,
    display_category: displayCategory,
    has_body: displayCategory !== "system_status_notice",
    local_outbox: null,
  };
}

function makeLocalEntry(overrides: Partial<OutboxEntry> = {}): OutboxEntry {
  const messageId = overrides.message_id ?? "msg-local-1";
  return {
    message_id: messageId,
    conversation_id: "conv-main",
    request: {
      message_id: messageId,
      content_md: "未送信本文",
      recipients: [{ member_id: "mem-1" }],
    },
    enqueue_seq: 1,
    enqueued_at: Date.parse("2026-12-15T00:00:00.000Z"),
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

describe("getJobStatusPresentation (B5 §7 状態ラベル対応)", () => {
  it("maps every B5 §7 job status to its canonical label, badge state, and priority", () => {
    expect(getJobStatusPresentation("queued")).toEqual({
      badgeState: "idle",
      label: "受付済み（待機中）",
      priority: 2,
      isAttention: false,
      isWorking: false,
      isQueued: true,
      isTerminal: false,
    });

    expect(getJobStatusPresentation("running")).toEqual({
      badgeState: "working",
      label: "作業中",
      priority: 1,
      isAttention: false,
      isWorking: true,
      isQueued: false,
      isTerminal: false,
    });

    expect(getJobStatusPresentation("running", { cancelRequested: true })).toEqual({
      badgeState: "working",
      label: "停止要求済み（作業中）",
      priority: 1,
      isAttention: false,
      isWorking: true,
      isQueued: false,
      isTerminal: false,
    });

    expect(getJobStatusPresentation("handoff")).toEqual({
      badgeState: "working",
      label: "AI 間連携中",
      priority: 1,
      isAttention: false,
      isWorking: true,
      isQueued: false,
      isTerminal: false,
    });

    expect(getJobStatusPresentation("waiting_approval")).toEqual({
      badgeState: "awaiting",
      label: "承認待ち",
      priority: 0,
      isAttention: true,
      isWorking: false,
      isQueued: false,
      isTerminal: false,
    });

    expect(getJobStatusPresentation("manual_review")).toEqual({
      badgeState: "awaiting",
      label: "要確認停止",
      priority: 0,
      isAttention: true,
      isWorking: false,
      isQueued: false,
      isTerminal: false,
    });

    expect(getJobStatusPresentation("unresumable")).toEqual({
      badgeState: "awaiting",
      label: "再開不能",
      priority: 0,
      isAttention: true,
      isWorking: false,
      isQueued: false,
      isTerminal: true,
    });

    expect(getJobStatusPresentation("failed")).toEqual({
      badgeState: "failed",
      label: "失敗",
      priority: 0,
      isAttention: true,
      isWorking: false,
      isQueued: false,
      isTerminal: true,
    });

    expect(getJobStatusPresentation("completed")).toEqual({
      badgeState: "complete",
      label: "完了",
      priority: 3,
      isAttention: false,
      isWorking: false,
      isQueued: false,
      isTerminal: true,
    });

    expect(getJobStatusPresentation("cancelled")).toEqual({
      badgeState: "idle",
      label: "中断済み",
      priority: 3,
      isAttention: false,
      isWorking: false,
      isQueued: false,
      isTerminal: true,
    });

    expect(getJobStatusPresentation("cancelled", { hasPartialBody: true })).toEqual({
      badgeState: "idle",
      label: "中断済み（途中まで）",
      priority: 3,
      isAttention: false,
      isWorking: false,
      isQueued: false,
      isTerminal: true,
    });
  });

  it("falls back safely for unknown statuses", () => {
    expect(getJobStatusPresentation("custom_future_state")).toEqual({
      badgeState: "idle",
      label: "custom_future_state",
      priority: 3,
      isAttention: false,
      isWorking: false,
      isQueued: false,
      isTerminal: false,
    });
  });
});

describe("summarizeJobsForOrigin (代表状態の優先順と内訳保持)", () => {
  it("returns null for an empty job list", () => {
    expect(summarizeJobsForOrigin([], new Set())).toBeNull();
  });

  it("selects representative status strictly by priority: 要対応 > 作業中 > 待機中 > 終了済み", () => {
    const attentionOverAll = summarizeJobsForOrigin(
      [
        makeJob({ job_id: "j1", status: "completed" }),
        makeJob({ job_id: "j2", status: "queued" }),
        makeJob({ job_id: "j3", status: "running" }),
        makeJob({ job_id: "j4", status: "waiting_approval" }),
      ],
      new Set(),
    );
    expect(attentionOverAll?.representative.label).toBe("承認待ち");
    expect(attentionOverAll?.attentionJobs.map((j) => j.job_id)).toEqual(["j4"]);
    expect(attentionOverAll?.allTerminal).toBe(false);

    const workingOverQueued = summarizeJobsForOrigin(
      [
        makeJob({ job_id: "j1", status: "completed" }),
        makeJob({ job_id: "j2", status: "queued" }),
        makeJob({ job_id: "j3", status: "handoff" }),
      ],
      new Set(),
    );
    expect(workingOverQueued?.representative.label).toBe("AI 間連携中");
    expect(workingOverQueued?.allTerminal).toBe(false);

    const queuedOverTerminal = summarizeJobsForOrigin(
      [makeJob({ job_id: "j1", status: "completed" }), makeJob({ job_id: "j2", status: "queued" })],
      new Set(),
    );
    expect(queuedOverTerminal?.representative.label).toBe("受付済み（待機中）");
    expect(queuedOverTerminal?.allTerminal).toBe(false);
  });

  it("preserves completed, cancelled, and failed/unresumable breakdown when all jobs are terminal", () => {
    const summary = summarizeJobsForOrigin(
      [
        makeJob({ job_id: "j1", status: "completed" }),
        makeJob({ job_id: "j2", status: "cancelled" }),
        makeJob({ job_id: "j3", status: "completed" }),
      ],
      new Set(["j2"]),
    );
    expect(summary).not.toBeNull();
    expect(summary?.allTerminal).toBe(true);
    expect(summary?.completedCount).toBe(2);
    expect(summary?.cancelledCount).toBe(1);
    expect(summary?.failedCount).toBe(0);
    expect(summary?.representative.label).toBe("完了");

    // failed / unresumable are terminal attention states and counted in failedCount + attentionJobs
    const withFailure = summarizeJobsForOrigin(
      [
        makeJob({ job_id: "j1", status: "completed" }),
        makeJob({ job_id: "j2", status: "cancelled" }),
        makeJob({ job_id: "j3", status: "unresumable" }),
        makeJob({ job_id: "j4", status: "failed" }),
      ],
      new Set(),
    );
    expect(withFailure?.allTerminal).toBe(true);
    expect(withFailure?.representative.label).toBe("再開不能");
    expect(withFailure?.completedCount).toBe(1);
    expect(withFailure?.cancelledCount).toBe(1);
    expect(withFailure?.failedCount).toBe(2);
    expect(withFailure?.attentionJobs.map((j) => j.job_id)).toEqual(["j3", "j4"]);
  });

  it("uses partial body label when the representative job is cancelled with recovered body", () => {
    const summary = summarizeJobsForOrigin(
      [makeJob({ job_id: "j-partial", status: "cancelled" })],
      new Set(["j-partial"]),
    );
    expect(summary?.representative.label).toBe("中断済み（途中まで）");
  });
});

describe("evaluateReplyBodySyncState (返答待ち／本文を同期中の 3 区分解除)", () => {
  it("resolves when the reply body row is applied (by result_message_id or ai_member job_id)", () => {
    const jobById = makeJob({
      job_id: "job-1",
      status: "completed",
      result_message_id: "msg-reply-1",
    });
    expect(
      evaluateReplyBodySyncState({
        job: jobById,
        confirmedRows: [makeConfirmedRow({ id: "msg-reply-1", job_id: "other" })],
        hasCaughtUpToBoundary: false,
        hasSyncError: true,
      }),
    ).toBe("resolved");

    const jobPartial = makeJob({
      job_id: "job-2",
      status: "cancelled",
      result_message_id: null,
    });
    expect(
      evaluateReplyBodySyncState({
        job: jobPartial,
        confirmedRows: [
          makeConfirmedRow(
            {
              id: "msg-partial",
              sender_type: "ai_member",
              job_id: "job-2",
              delivery_status: "cancelled",
            },
            "partial_cancelled",
          ),
        ],
        hasCaughtUpToBoundary: false,
        hasSyncError: false,
      }),
    ).toBe("resolved");
  });

  it("does NOT treat system_status_notice rows as applied reply body", () => {
    const noticeRow = makeConfirmedRow(
      {
        id: "msg-notice-1",
        sender_type: "system",
        sender_member_id: null,
        job_id: "job-1",
      },
      "system_status_notice",
    );
    const job = makeJob({
      job_id: "job-1",
      status: "completed",
      result_message_id: "msg-notice-1",
    });
    expect(
      evaluateReplyBodySyncState({
        job,
        confirmedRows: [noticeRow],
        hasCaughtUpToBoundary: true,
        hasSyncError: false,
      }),
    ).toBe("syncing_body");
  });

  it("transitions to confirmed_no_body ONLY when terminal, caught up to boundary, no sync error, and result_message_id is null", () => {
    const job = makeJob({
      job_id: "job-no-body",
      status: "cancelled",
      result_message_id: null,
      ended_at: "2020-01-01T00:00:00.000Z", // long elapsed time must not bypass boundary check
    });

    expect(
      evaluateReplyBodySyncState({
        job,
        confirmedRows: [],
        hasCaughtUpToBoundary: true,
        hasSyncError: false,
      }),
    ).toBe("confirmed_no_body");
  });

  it("stays syncing_body when boundary is not reached, sync has error, or result_message_id is still missing (never switches by elapsed time)", () => {
    const oldEndedAt = "2020-01-01T00:00:00.000Z";

    // Not caught up to boundary
    expect(
      evaluateReplyBodySyncState({
        job: makeJob({ status: "completed", result_message_id: null, ended_at: oldEndedAt }),
        confirmedRows: [],
        hasCaughtUpToBoundary: false,
        hasSyncError: false,
      }),
    ).toBe("syncing_body");

    // Sync error active
    expect(
      evaluateReplyBodySyncState({
        job: makeJob({ status: "completed", result_message_id: null, ended_at: oldEndedAt }),
        confirmedRows: [],
        hasCaughtUpToBoundary: true,
        hasSyncError: true,
      }),
    ).toBe("syncing_body");

    // result_message_id is set on snapshot, so body is expected but not yet in confirmedRows
    expect(
      evaluateReplyBodySyncState({
        job: makeJob({
          status: "completed",
          result_message_id: "msg-missing",
          ended_at: oldEndedAt,
        }),
        confirmedRows: [],
        hasCaughtUpToBoundary: true,
        hasSyncError: false,
      }),
    ).toBe("syncing_body");
  });

  it("returns waiting_reply for active statuses and none for attention statuses without body", () => {
    for (const status of ["queued", "running", "handoff"] as const) {
      expect(
        evaluateReplyBodySyncState({
          job: makeJob({ status }),
          confirmedRows: [],
          hasCaughtUpToBoundary: true,
          hasSyncError: false,
        }),
      ).toBe("waiting_reply");
    }

    for (const status of ["waiting_approval", "manual_review", "unresumable", "failed"] as const) {
      expect(
        evaluateReplyBodySyncState({
          job: makeJob({ status }),
          confirmedRows: [],
          hasCaughtUpToBoundary: true,
          hasSyncError: false,
        }),
      ).toBe("none");
    }
  });
});

describe("publicJobReason", () => {
  it.each([
    [
      "ATTEMPTS_EXHAUSTED",
      '["CLI_RESPONSE_INVALID"] 実行結果の形式が不正でした。',
      "実行ツールの応答を読み取れませんでした。",
    ],
    ["PROVIDER_AUTH_REQUIRED", "プロバイダーの認証が必要です。", "接続先の認証が必要です。"],
    ["CLI_TIMEOUT", "プロバイダーの認証が必要です。", "プロバイダーの認証が必要です。"],
    ["CLI_TIMEOUT", "実行がタイムアウトしました。 詳細", "実行がタイムアウトしました。 詳細"],
    ["CLI_TIMEOUT", '["UNKNOWN"] 任意文', '["UNKNOWN"] 任意文'],
  ])("projects exact known labels only", (error_code, error_message, expected) => {
    expect(publicJobReason({ error_code, error_message })).toBe(expected);
  });
  it("draws every code from the shared table (W-2)", () => {
    for (const code of FAILURE_REASON_CODES) {
      expect(publicJobReason({ error_code: code, error_message: null })).toBe(
        FAILURE_REASONS[code],
      );
    }
    // 統一前に保存された旧 Worker 文言は、現行の shared 文言へ読み替える
    for (const [code, legacy] of Object.entries(PRE_W2_WORKER_REASONS)) {
      expect(publicJobReason({ error_code: code, error_message: legacy })).toBe(
        FAILURE_REASONS[code as keyof typeof FAILURE_REASONS],
      );
    }
  });
  it("names all eleven shared codes without displaying raw values", () => {
    const codes = [
      "PROVIDER_TEMPORARILY_UNAVAILABLE",
      "CLI_TIMEOUT",
      "CLI_RESPONSE_INVALID",
      "CLI_INCOMPATIBLE",
      "PROVIDER_CONFIG_INVALID",
      "PROVIDER_AUTH_REQUIRED",
      "INPUT_LIMIT_EXCEEDED",
      "ATTEMPTS_EXHAUSTED",
      "EXECUTION_OUTCOME_UNKNOWN",
      "SESSION_UNRESUMABLE",
      "BATON_HOP_LIMIT",
    ];
    const reasons = codes.map((error_code) => publicJobReason({ error_code, error_message: null }));
    expect(new Set(reasons).size).toBe(11);
    for (const reason of reasons) {
      expect(reason).not.toBeNull();
      expect(reason).not.toMatch(/[A-Z_]|詳しい理由を取得できませんでした/);
    }
    expect(publicJobReason({ error_message: "詳しい説明", error_code: "E_TEST" })).toBe(
      "詳しい説明",
    );
    expect(publicJobReason({ error_message: " ", error_code: "E_TEST" })).toBe(
      "詳しい理由を取得できませんでした。",
    );
    expect(publicJobReason({ error_message: null, error_code: null })).toBeNull();
  });
});

describe("parseSystemStatusNotice & parseCrossReferenceProjectId", () => {
  it("parses valid structured_actions_json for system status notice rows", () => {
    const parsed = parseSystemStatusNotice(
      JSON.stringify({
        job_id: "job-42",
        status: "unresumable",
        error_code: "context_limit_exceeded",
        error_message: "コンテキスト上限を超えました",
      }),
    );
    expect(parsed).toEqual({
      type: "job_state",
      job_id: "job-42",
      status: "unresumable",
      error_code: "context_limit_exceeded",
      error_message: "コンテキスト上限を超えました",
    });

    // Optional error fields default to null
    expect(
      parseSystemStatusNotice(JSON.stringify({ job_id: "job-43", status: "cancelled" })),
    ).toEqual({
      type: "job_state",
      job_id: "job-43",
      status: "cancelled",
      error_code: null,
      error_message: null,
    });
  });

  it("returns null on malformed, empty, or incomplete structured_actions_json", () => {
    expect(parseSystemStatusNotice(null)).toBeNull();
    expect(parseSystemStatusNotice("")).toBeNull();
    expect(parseSystemStatusNotice("{invalid")).toBeNull();
    expect(parseSystemStatusNotice("[]")).toBeNull();
    expect(parseSystemStatusNotice(JSON.stringify({ job_id: "", status: "failed" }))).toBeNull();
    expect(parseSystemStatusNotice(JSON.stringify({ job_id: "job-1" }))).toBeNull();
  });

  it("parses cross_reference_project_id safely", () => {
    expect(
      parseCrossReferenceProjectId(JSON.stringify({ cross_reference_project_id: "proj-alpha" })),
    ).toBe("proj-alpha");
    expect(
      parseCrossReferenceProjectId(JSON.stringify({ cross_reference_project_id: "" })),
    ).toBeNull();
    expect(parseCrossReferenceProjectId("not-json")).toBeNull();
    expect(parseCrossReferenceProjectId(null)).toBeNull();
  });
});

describe("getLocalOutboxRowLabel, toPlainTextExcerpt, isMessageBranchable", () => {
  it("distinguishes outbox local row labels from B5 §7 job labels", () => {
    expect(getLocalOutboxRowLabel(makeLocalEntry({ state: "queued" }), false)).toEqual({
      label: "送信待ち",
      tone: "idle",
    });
    expect(getLocalOutboxRowLabel(makeLocalEntry({ state: "sending" }), false)).toEqual({
      label: "送信中",
      tone: "working",
    });
    expect(getLocalOutboxRowLabel(makeLocalEntry({ state: "paused_auth" }), false)).toEqual({
      label: "再ログイン待ち",
      tone: "awaiting",
    });
    expect(getLocalOutboxRowLabel(makeLocalEntry({ state: "failed_permanent" }), false)).toEqual({
      label: "要対応",
      tone: "failed",
    });
    expect(getLocalOutboxRowLabel(makeLocalEntry({ state: "acked" }), false)).toEqual({
      label: "同期中",
      tone: "idle",
    });
    expect(getLocalOutboxRowLabel(makeLocalEntry({ state: "failed_permanent" }), true)).toEqual({
      label: "同期中",
      tone: "idle",
    });
  });

  it("normalizes whitespace and truncates by code points for S11 plain-text excerpts", () => {
    expect(toPlainTextExcerpt("  # 見出し\n\n**強調**  テキスト  ")).toBe(
      "# 見出し **強調** テキスト",
    );
    expect(toPlainTextExcerpt("あいうえお", 3)).toBe("あいう…");
    expect(toPlainTextExcerpt("😀😁😂😃", 2)).toBe("😀😁…");
  });

  it("allows branching only on accepted user posts and completed AI replies (B5 §3)", () => {
    expect(
      isMessageBranchable(
        makeConfirmedRow({ sender_type: "user", delivery_status: "accepted" }, "normal"),
      ),
    ).toBe(true);
    expect(
      isMessageBranchable(
        makeConfirmedRow({ sender_type: "ai_member", delivery_status: "completed" }, "normal"),
      ),
    ).toBe(true);

    // Non-branchable cases: partial cancelled, system notice, failed, local outbox
    expect(
      isMessageBranchable(
        makeConfirmedRow(
          { sender_type: "ai_member", delivery_status: "cancelled" },
          "partial_cancelled",
        ),
      ),
    ).toBe(false);
    expect(
      isMessageBranchable(
        makeConfirmedRow(
          { sender_type: "system", delivery_status: "completed" },
          "system_status_notice",
        ),
      ),
    ).toBe(false);
    expect(
      isMessageBranchable(
        makeConfirmedRow({ sender_type: "ai_member", delivery_status: "failed" }, "normal"),
      ),
    ).toBe(false);
    expect(
      isMessageBranchable({
        kind: "local",
        message_id: "m-local",
        enqueue_seq: 1,
        entry: makeLocalEntry(),
        is_conflict_separate: false,
        syncing_after_remote_delete: false,
      }),
    ).toBe(false);
  });
});
