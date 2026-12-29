import { afterEach, describe, expect, it } from "vitest";
import type { ProjectSummary } from "../frame";
import {
  buildConversationDisplayRows,
  createInitialMetaRecord,
  type OutboxEntry,
  type OutboxMetaRecord,
  type OutboxSnapshot,
  type OutboxStorageStatus,
} from "../lib/outbox";
import type { OutboxConversationSummary, OutboxMemberSummary } from "./api";
import { localDiscardAction, outboxHeading, outboxStateChip } from "./g8-presentation";
import {
  canCancelOutboxEntry,
  canMutateOutbox,
  canNavigateBackInApp,
  canOtherConversationsContinue,
  canReplaceOutboxEntry,
  computePendingSummary,
  formatAttemptCountText,
  formatErrorReason,
  formatPendingSummaryText,
  getAckedEntries,
  getEntryStatusDisplay,
  getGlobalPauseState,
  getGuaranteeNoticeText,
  getMutateBlockedReason,
  getNonRateLimitPauseReasons,
  groupPendingEntries,
  isEditDraftMatchingEntry,
  isEntryCancelable,
  isEntryReplaceable,
  isPendingCountAvailable,
  isRetryWaitingQueued,
  isStorageEvicted,
  isStorageUnreadable,
  isUntriedQueued,
  type OutboxEditDraft,
  type OutboxGlobalPauseState,
  resolveConversationInfo,
  resolveMemberInfo,
} from "./model";

function makeEntry(overrides: Partial<OutboxEntry> = {}): OutboxEntry {
  const messageId = overrides.message_id ?? "msg-0001";
  return {
    message_id: messageId,
    conversation_id: "conv-main",
    request: {
      message_id: messageId,
      content_md: "テスト本文",
      recipients: [{ member_id: "mem-0001" }],
    },
    enqueue_seq: 1,
    enqueued_at: 1_700_000_000_000,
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
          ...createInitialMetaRecord(1_700_000_000_000),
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
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

const NO_PAUSE: OutboxGlobalPauseState = {
  isAuthPaused: false,
  isRateLimited: false,
  rateLimitUntil: null,
  isProlongedPaused: false,
  hasAnyGlobalPause: false,
};

describe("outbox/model pure functions", () => {
  afterEach(() => {
    window.history.replaceState(null, "");
  });

  describe("isUntriedQueued / isRetryWaitingQueued", () => {
    it("treats queued with attempt_count=0 and acceptance_unknown=false as untried", () => {
      const entry = makeEntry({ state: "queued", attempt_count: 0, acceptance_unknown: false });
      expect(isUntriedQueued(entry)).toBe(true);
      expect(isRetryWaitingQueued(entry)).toBe(false);
    });

    it("treats queued with attempt_count>0 as retry waiting", () => {
      const entry = makeEntry({ state: "queued", attempt_count: 1, acceptance_unknown: false });
      expect(isUntriedQueued(entry)).toBe(false);
      expect(isRetryWaitingQueued(entry)).toBe(true);
    });

    it("treats queued with attempt_count=0 and acceptance_unknown=true as retry waiting", () => {
      const entry = makeEntry({ state: "queued", attempt_count: 0, acceptance_unknown: true });
      expect(isUntriedQueued(entry)).toBe(false);
      expect(isRetryWaitingQueued(entry)).toBe(true);
    });

    it("treats queued with attempt_count>0 and acceptance_unknown=true as retry waiting", () => {
      const entry = makeEntry({ state: "queued", attempt_count: 3, acceptance_unknown: true });
      expect(isUntriedQueued(entry)).toBe(false);
      expect(isRetryWaitingQueued(entry)).toBe(true);
    });

    it("returns false for both on non-queued states", () => {
      for (const state of ["sending", "paused_auth", "failed_permanent", "acked"] as const) {
        const entry = makeEntry({ state, attempt_count: 0, acceptance_unknown: false });
        expect(isUntriedQueued(entry)).toBe(false);
        expect(isRetryWaitingQueued(entry)).toBe(false);
      }
    });
  });

  describe("computePendingSummary / formatPendingSummaryText", () => {
    it("counts each pending category, omits acked, and matches C1 pending total", () => {
      const entries: OutboxEntry[] = [
        makeEntry({ message_id: "m1", state: "failed_permanent", enqueue_seq: 1 }),
        makeEntry({ message_id: "m2", state: "queued", attempt_count: 2, enqueue_seq: 2 }),
        makeEntry({
          message_id: "m3",
          state: "queued",
          attempt_count: 0,
          acceptance_unknown: true,
          enqueue_seq: 3,
        }),
        makeEntry({ message_id: "m4", state: "paused_auth", attempt_count: 1, enqueue_seq: 4 }),
        makeEntry({ message_id: "m5", state: "sending", attempt_count: 1, enqueue_seq: 5 }),
        makeEntry({ message_id: "m6", state: "queued", attempt_count: 0, enqueue_seq: 6 }),
        makeEntry({ message_id: "m7", state: "acked", attempt_count: 1, enqueue_seq: 7 }),
        makeEntry({
          message_id: "m8",
          state: "acked",
          reconcile_failed: true,
          attempt_count: 1,
          enqueue_seq: 8,
        }),
      ];

      const summary = computePendingSummary(entries);
      expect(summary).toEqual({
        total: 6,
        failedPermanent: 1,
        retryWaiting: 2,
        pausedAuth: 1,
        sending: 1,
        untried: 1,
      });
      expect(formatPendingSummaryText(summary)).toBe(
        "未達 6件（要対応 1件・再試行待ち 2件・再ログイン待ち 1件・送信中 1件・未試行 1件）",
      );
    });

    it("omits categories with 0 count", () => {
      const entries: OutboxEntry[] = [
        makeEntry({ message_id: "m1", state: "failed_permanent", enqueue_seq: 1 }),
        makeEntry({ message_id: "m2", state: "queued", attempt_count: 1, enqueue_seq: 2 }),
        makeEntry({ message_id: "m3", state: "queued", attempt_count: 2, enqueue_seq: 3 }),
      ];

      const summary = computePendingSummary(entries);
      expect(formatPendingSummaryText(summary)).toBe("未達 3件（要対応 1件・再試行待ち 2件）");
    });

    it("formats 0 pending (including when only acked entries exist) as 未達 0件", () => {
      const summary = computePendingSummary([
        makeEntry({ message_id: "m-ack", state: "acked", enqueue_seq: 1 }),
      ]);
      expect(summary.total).toBe(0);
      expect(formatPendingSummaryText(summary)).toBe("未達 0件");
    });
  });

  describe("groupPendingEntries / getAckedEntries", () => {
    it("places conversations with failed_permanent first, sorts within group by enqueue_seq, and sorts between groups by head enqueue_seq", () => {
      const entries: OutboxEntry[] = [
        // conv-normal-early: head seq 1 (no failed_permanent)
        makeEntry({
          message_id: "c1-2",
          conversation_id: "conv-normal-early",
          state: "queued",
          attempt_count: 0,
          enqueue_seq: 5,
        }),
        makeEntry({
          message_id: "c1-1",
          conversation_id: "conv-normal-early",
          state: "queued",
          attempt_count: 2,
          enqueue_seq: 1,
        }),
        // conv-failed-later: head seq 4 (has failed_permanent at head)
        makeEntry({
          message_id: "c2-2",
          conversation_id: "conv-failed-later",
          state: "queued",
          attempt_count: 0,
          enqueue_seq: 6,
        }),
        makeEntry({
          message_id: "c2-1",
          conversation_id: "conv-failed-later",
          state: "failed_permanent",
          attempt_count: 1,
          enqueue_seq: 4,
        }),
        // conv-failed-earliest: head seq 2 (has failed_permanent on 2nd item, not head)
        makeEntry({
          message_id: "c3-2",
          conversation_id: "conv-failed-earliest",
          state: "failed_permanent",
          attempt_count: 1,
          enqueue_seq: 7,
        }),
        makeEntry({
          message_id: "c3-1",
          conversation_id: "conv-failed-earliest",
          state: "queued",
          attempt_count: 0,
          enqueue_seq: 2,
        }),
        // conv-normal-late: head seq 3 (untried head)
        makeEntry({
          message_id: "c4-1",
          conversation_id: "conv-normal-late",
          state: "queued",
          attempt_count: 0,
          enqueue_seq: 3,
        }),
        // acked entry should be ignored by groupPendingEntries
        makeEntry({
          message_id: "ack-1",
          conversation_id: "conv-acked-only",
          state: "acked",
          enqueue_seq: 0,
        }),
      ];

      const groups = groupPendingEntries(entries);
      expect(groups.map((g) => g.conversationId)).toEqual([
        "conv-failed-earliest",
        "conv-failed-later",
        "conv-normal-early",
        "conv-normal-late",
      ]);

      // conv-failed-earliest: head is untried queued, 2nd is failed_permanent
      expect(groups[0]).toMatchObject({
        conversationId: "conv-failed-earliest",
        hasFailedPermanent: true,
        headFailedPermanent: false,
        headBackoffWaiting: false,
        headEnqueueSeq: 2,
      });
      expect(groups[0]?.entries.map((e) => e.message_id)).toEqual(["c3-1", "c3-2"]);

      // conv-failed-later: head is failed_permanent
      expect(groups[1]).toMatchObject({
        conversationId: "conv-failed-later",
        hasFailedPermanent: true,
        headFailedPermanent: true,
        headBackoffWaiting: false,
        headEnqueueSeq: 4,
      });
      expect(groups[1]?.entries.map((e) => e.message_id)).toEqual(["c2-1", "c2-2"]);

      // conv-normal-early: head is retry-waiting queued
      expect(groups[2]).toMatchObject({
        conversationId: "conv-normal-early",
        hasFailedPermanent: false,
        headFailedPermanent: false,
        headBackoffWaiting: true,
        headEnqueueSeq: 1,
      });
      expect(groups[2]?.entries.map((e) => e.message_id)).toEqual(["c1-1", "c1-2"]);

      // conv-normal-late: head is untried queued
      expect(groups[3]).toMatchObject({
        conversationId: "conv-normal-late",
        hasFailedPermanent: false,
        headFailedPermanent: false,
        headBackoffWaiting: false,
        headEnqueueSeq: 3,
      });
    });

    it("extracts acked entries sorted by enqueue_seq ascending", () => {
      const acked = getAckedEntries([
        makeEntry({ message_id: "a2", state: "acked", enqueue_seq: 10 }),
        makeEntry({ message_id: "q1", state: "queued", enqueue_seq: 1 }),
        makeEntry({ message_id: "a1", state: "acked", enqueue_seq: 3 }),
      ]);
      expect(acked.map((e) => e.message_id)).toEqual(["a1", "a2"]);
    });
  });

  describe("getGlobalPauseState", () => {
    const now = 1_700_000_010_000;

    it("returns all false when meta is null or no pause flags are active", () => {
      expect(getGlobalPauseState(makeSnapshot({ meta: null }), now)).toEqual(NO_PAUSE);
      expect(getGlobalPauseState(makeSnapshot(), now)).toEqual(NO_PAUSE);
    });

    it("detects future rate_limit_until and ignores past/equal timestamps", () => {
      const future = getGlobalPauseState(makeSnapshot({}, { rate_limit_until: now + 5_000 }), now);
      expect(future).toEqual({
        isAuthPaused: false,
        isRateLimited: true,
        rateLimitUntil: now + 5_000,
        isProlongedPaused: false,
        hasAnyGlobalPause: true,
      });

      const equal = getGlobalPauseState(makeSnapshot({}, { rate_limit_until: now }), now);
      expect(equal.isRateLimited).toBe(false);
      expect(equal.rateLimitUntil).toBeNull();
      expect(equal.hasAnyGlobalPause).toBe(false);

      const past = getGlobalPauseState(makeSnapshot({}, { rate_limit_until: now - 1 }), now);
      expect(past.isRateLimited).toBe(false);
      expect(past.rateLimitUntil).toBeNull();
      expect(past.hasAnyGlobalPause).toBe(false);
    });

    it("combines auth_paused, future rate_limit_until, and prolonged_failure_paused", () => {
      const combined = getGlobalPauseState(
        makeSnapshot(
          {},
          {
            auth_paused: true,
            rate_limit_until: now + 60_000,
            prolonged_failure_paused: true,
          },
        ),
        now,
      );
      expect(combined).toEqual({
        isAuthPaused: true,
        isRateLimited: true,
        rateLimitUntil: now + 60_000,
        isProlongedPaused: true,
        hasAnyGlobalPause: true,
      });
    });
  });

  describe("canMutateOutbox / isStorageUnreadable (判断9)", () => {
    it("returns false for readOnly, lockStatus unavailable, version_outdated, and unreadable storage statuses", () => {
      expect(canMutateOutbox(makeSnapshot({ readOnly: true }))).toBe(false);
      expect(canMutateOutbox(makeSnapshot({ lockStatus: "unavailable" }))).toBe(false);
      expect(canMutateOutbox(makeSnapshot({ storageStatus: "version_outdated" }))).toBe(false);

      const unreadableStatuses: readonly OutboxStorageStatus[] = [
        "unavailable",
        "read_error",
        "migration_failed",
        "upgrade_blocked",
      ];
      for (const status of unreadableStatuses) {
        expect(isStorageUnreadable(status)).toBe(true);
        expect(canMutateOutbox(makeSnapshot({ storageStatus: status }))).toBe(false);
      }
      expect(isStorageUnreadable("ready")).toBe(false);
      expect(isStorageUnreadable("version_outdated")).toBe(false);
    });

    it("remains true when only global pauses (429 / auth_paused / prolonged_failure_paused) are active", () => {
      const snapshot = makeSnapshot(
        {
          storageStatus: "ready",
          lockStatus: "available",
          readOnly: false,
        },
        {
          auth_paused: true,
          rate_limit_until: Date.now() + 60_000,
          prolonged_failure_paused: true,
        },
      );
      expect(canMutateOutbox(snapshot)).toBe(true);
    });
  });

  describe("getEntryStatusDisplay / formatErrorReason", () => {
    it("formats untried queued", () => {
      const entry = makeEntry({ state: "queued", attempt_count: 0, acceptance_unknown: false });
      expect(getEntryStatusDisplay(entry, NO_PAUSE)).toEqual({
        label: "未確認（送信箱保持）",
        tone: "default",
        reason: null,
        nextAttemptAt: null,
      });
    });

    it("formats retry-waiting queued with reason and nextAttemptAt", () => {
      const nextAt = 1_700_000_050_000;
      const cases: ReadonlyArray<{
        errorClass: OutboxEntry["last_error_class"];
        expectedReason: string;
      }> = [
        { errorClass: "network", expectedReason: "通信エラー" },
        { errorClass: "timeout", expectedReason: "タイムアウト" },
        { errorClass: "http_5xx", expectedReason: "サーバーの一時障害" },
        { errorClass: "invalid_ack", expectedReason: "前回の送信結果を確認中" },
        { errorClass: "leader_takeover", expectedReason: "前回の送信結果を確認中" },
      ];

      for (const { errorClass, expectedReason } of cases) {
        const entry = makeEntry({
          state: "queued",
          attempt_count: 2,
          last_error_class: errorClass,
          next_attempt_at: nextAt,
        });
        expect(getEntryStatusDisplay(entry, NO_PAUSE)).toEqual({
          label: "未確認・再試行待ち",
          tone: "awaiting",
          reason: expectedReason,
          nextAttemptAt: nextAt,
        });
      }
    });

    it("formats 429 rate-limited queued using the later of entry.next_attempt_at and shared rateLimitUntil", () => {
      const entryEarlier = makeEntry({
        state: "queued",
        attempt_count: 1,
        last_error_class: "http_429",
        next_attempt_at: 1_700_000_010_000,
      });
      const sharedLater: OutboxGlobalPauseState = {
        ...NO_PAUSE,
        isRateLimited: true,
        rateLimitUntil: 1_700_000_090_000,
        hasAnyGlobalPause: true,
      };
      expect(getEntryStatusDisplay(entryEarlier, sharedLater)).toEqual({
        label: "未確認・送信制限待ち",
        tone: "awaiting",
        reason: "送信制限により一時停止中",
        nextAttemptAt: 1_700_000_090_000,
      });

      const entryLater = makeEntry({
        state: "queued",
        attempt_count: 1,
        last_error_class: "http_5xx",
        next_attempt_at: 1_700_000_120_000,
      });
      expect(getEntryStatusDisplay(entryLater, sharedLater)).toEqual({
        label: "未確認・送信制限待ち",
        tone: "awaiting",
        reason: "サーバーの一時障害",
        nextAttemptAt: 1_700_000_120_000,
      });

      // fallback reason when last_error_class is null under global rate limit
      const noErrorClass = makeEntry({
        state: "queued",
        attempt_count: 1,
        last_error_class: null,
        next_attempt_at: null,
      });
      expect(getEntryStatusDisplay(noErrorClass, sharedLater)).toEqual({
        label: "未確認・送信制限待ち",
        tone: "awaiting",
        reason: "送信制限により一時停止中",
        nextAttemptAt: 1_700_000_090_000,
      });
    });

    it("formats prolonged-failure paused queued (retry-waiting only)", () => {
      const prolongedPause: OutboxGlobalPauseState = {
        ...NO_PAUSE,
        isProlongedPaused: true,
        hasAnyGlobalPause: true,
      };
      const retryEntry = makeEntry({
        state: "queued",
        attempt_count: 5,
        last_error_class: "http_5xx",
        next_attempt_at: 1_700_000_050_000,
      });
      expect(getEntryStatusDisplay(retryEntry, prolongedPause)).toEqual({
        label: "未確認・自動再送を一時停止中",
        tone: "failed",
        reason: "サーバーの一時障害",
        nextAttemptAt: null,
      });

      // Untried queued remains untried even during prolonged pause
      const untriedEntry = makeEntry({
        state: "queued",
        attempt_count: 0,
        acceptance_unknown: false,
      });
      expect(getEntryStatusDisplay(untriedEntry, prolongedPause).label).toBe(
        "未確認（送信箱保持）",
      );
    });

    it("formats sending and paused_auth", () => {
      expect(getEntryStatusDisplay(makeEntry({ state: "sending" }), NO_PAUSE)).toEqual({
        label: "送信中／未確認",
        tone: "working",
        reason: null,
        nextAttemptAt: null,
      });

      expect(getEntryStatusDisplay(makeEntry({ state: "paused_auth" }), NO_PAUSE)).toEqual({
        label: "未確認・再ログインが必要",
        tone: "awaiting",
        reason: "セッションの有効期限が切れました",
        nextAttemptAt: null,
      });
    });

    it("shows only a fingerprint mismatch as a separate duplicate-conflict row", () => {
      const cases = [
        [
          "fingerprint_mismatch",
          "同じメッセージ ID で別の内容がすでにサーバーで受付済みです",
          true,
        ],
        ["member_not_nominatable", "宛先のメンバーは現在利用できないため、送信できません", false],
        ["conversation_archived", "この会話はアーカイブ済みのため、送信できません", false],
        ["project_archived", "このプロジェクトはアーカイブ済みのため、送信できません", false],
        ["settings_require_adjustment", "送信するには宛先の設定を調整する必要があります", false],
        [
          "acceptance_conditions_changed",
          "受付条件が変わったため、送信を受け付けられませんでした",
          false,
        ],
        ["future_code", "送信を受け付けられませんでした", false],
        [null, "送信を受け付けられませんでした", false],
      ] as const;
      for (const [code, reason, separate] of cases) {
        const entry = makeEntry({
          state: "failed_permanent",
          last_error_class: "http_409",
          last_error_code: code,
        });
        expect(formatErrorReason(entry)).toBe(reason);
        expect(buildConversationDisplayRows([], [entry], [])).toMatchObject([
          { kind: "local", is_conflict_separate: separate },
        ]);
      }
    });

    it("formats failed_permanent reasons for 400/422, 403, 409, and unclassified 4xx", () => {
      expect(
        getEntryStatusDisplay(
          makeEntry({
            state: "failed_permanent",
            last_error_class: "http_400",
            last_error_message: "本文が長すぎます",
          }),
          NO_PAUSE,
        ),
      ).toEqual({
        label: "未確認・要対応",
        tone: "failed",
        reason: "本文が長すぎます",
        nextAttemptAt: null,
      });

      expect(
        getEntryStatusDisplay(
          makeEntry({
            state: "failed_permanent",
            last_error_class: "http_422",
            last_error_message: "   ",
          }),
          NO_PAUSE,
        ).reason,
      ).toBe("送信内容に問題があるため受け付けられませんでした");

      expect(
        getEntryStatusDisplay(
          makeEntry({
            state: "failed_permanent",
            last_error_class: "http_403",
            last_error_message: "Origin 検証エラー",
          }),
          NO_PAUSE,
        ).reason,
      ).toBe("送信が拒否されました（Origin 検証エラー）");

      expect(
        getEntryStatusDisplay(
          makeEntry({
            state: "failed_permanent",
            last_error_class: "http_403",
            last_error_message: null,
          }),
          NO_PAUSE,
        ).reason,
      ).toBe("送信が拒否されました（認可または検証エラー）");

      expect(
        getEntryStatusDisplay(
          makeEntry({
            state: "failed_permanent",
            last_error_class: "http_409",
            last_error_message: "conflict",
          }),
          NO_PAUSE,
        ).reason,
      ).toBe("送信を受け付けられませんでした（conflict）");

      expect(
        getEntryStatusDisplay(
          makeEntry({
            state: "failed_permanent",
            last_error_class: "http_4xx_other",
            last_error_message: "415 Unsupported",
          }),
          NO_PAUSE,
        ).reason,
      ).toBe("送信要求が拒否されました（415 Unsupported）");

      expect(
        getEntryStatusDisplay(
          makeEntry({
            state: "failed_permanent",
            last_error_class: "http_4xx_other",
            last_error_message: null,
          }),
          NO_PAUSE,
        ).reason,
      ).toBe("送信要求が拒否されました");

      expect(
        formatErrorReason(
          makeEntry({
            state: "failed_permanent",
            last_error_class: null,
            last_error_message: "未知のエラー",
          }),
        ),
      ).toBe("未知のエラー");
    });

    it("formats acked for normal and reconcile_failed states", () => {
      expect(
        getEntryStatusDisplay(makeEntry({ state: "acked", reconcile_failed: false }), NO_PAUSE),
      ).toEqual({
        label: "サーバー受付済み（同期中）",
        tone: "default",
        reason: null,
        nextAttemptAt: null,
      });

      expect(
        getEntryStatusDisplay(makeEntry({ state: "acked", reconcile_failed: true }), NO_PAUSE),
      ).toEqual({
        label: "同期異常",
        tone: "failed",
        reason: "サーバーで受付済みですが、確定一覧との照合が完了していません",
        nextAttemptAt: null,
      });
    });
  });

  describe("getGuaranteeNoticeText", () => {
    it("returns null when pendingTotal is 0", () => {
      expect(getGuaranteeNoticeText(0, NO_PAUSE)).toBeNull();
      expect(
        getGuaranteeNoticeText(0, {
          ...NO_PAUSE,
          isProlongedPaused: true,
          hasAnyGlobalPause: true,
        }),
      ).toBeNull();
    });

    it("returns standard notice when no global pause is active", () => {
      expect(getGuaranteeNoticeText(2, NO_PAUSE)).toBe(
        "送信箱に保存済み。アプリを開いたときに再開",
      );
    });

    it("includes manual resume and combined release conditions during prolonged failure pause", () => {
      expect(
        getGuaranteeNoticeText(1, {
          ...NO_PAUSE,
          isProlongedPaused: true,
          hasAnyGlobalPause: true,
        }),
      ).toBe("送信箱に保存済み。自動再送は一時停止中です（再開は手動操作）");

      expect(
        getGuaranteeNoticeText(1, {
          isAuthPaused: true,
          isRateLimited: true,
          rateLimitUntil: 1_700_000_099_000,
          isProlongedPaused: true,
          hasAnyGlobalPause: true,
        }),
      ).toBe(
        "送信箱に保存済み。自動再送は一時停止中です（再開は手動操作および再ログイン・送信制限の解除が必要）",
      );
    });

    it("returns auth / rate limit release conditions without claiming auto-resume when auth and 429 coexist (I-6)", () => {
      expect(
        getGuaranteeNoticeText(1, {
          ...NO_PAUSE,
          isAuthPaused: true,
          hasAnyGlobalPause: true,
        }),
      ).toBe("送信箱に保存済み。再ログイン後に投入順で自動再開します");

      expect(
        getGuaranteeNoticeText(1, {
          ...NO_PAUSE,
          isRateLimited: true,
          rateLimitUntil: 1_700_000_099_000,
          hasAnyGlobalPause: true,
        }),
      ).toBe("送信箱に保存済み。送信制限の解除後に自動再開します");

      expect(
        getGuaranteeNoticeText(1, {
          isAuthPaused: true,
          isRateLimited: true,
          rateLimitUntil: 1_700_000_099_000,
          isProlongedPaused: false,
          hasAnyGlobalPause: true,
        }),
      ).toBe(
        "送信箱に保存済み。再ログインと送信制限の解除の両方が完了するまで送信は停止しています",
      );
    });

    it("conditions guarantee notice when snapshot has tab/storage stop (I-6 / 判断変更5)", () => {
      const expectedStopped =
        "送信箱に保存済み。現在のタブ・保存状態が復旧するまで自動再開されません";
      expect(getGuaranteeNoticeText(1, NO_PAUSE, makeSnapshot({ lockStatus: "unavailable" }))).toBe(
        expectedStopped,
      );
      expect(
        getGuaranteeNoticeText(1, NO_PAUSE, makeSnapshot({ storageStatus: "version_outdated" })),
      ).toBe(expectedStopped);
      expect(getGuaranteeNoticeText(1, NO_PAUSE, makeSnapshot({ readOnly: true }))).toBe(
        expectedStopped,
      );
      expect(
        getGuaranteeNoticeText(1, NO_PAUSE, makeSnapshot({ storageStatus: "write_error" })),
      ).toBe(expectedStopped);
      expect(getGuaranteeNoticeText(1, NO_PAUSE, makeSnapshot({ meta: null }))).toBe(
        expectedStopped,
      );
      expect(getGuaranteeNoticeText(1, NO_PAUSE, makeSnapshot({}, { storage_evicted: true }))).toBe(
        expectedStopped,
      );
      expect(getGuaranteeNoticeText(1, NO_PAUSE, makeSnapshot())).toBe(
        "送信箱に保存済み。アプリを開いたときに再開",
      );
    });
  });

  describe("resolveConversationInfo", () => {
    const projectsById = new Map<string, ProjectSummary>([
      [
        "proj-alpha-1234",
        {
          id: "proj-alpha-1234",
          name: "Alpha プロジェクト",
          status: "active",
          sort_order: 1,
          icon_preset_id: null,
          icon_image_data: null,
        },
      ],
    ]);

    const conversationsById = new Map<string, OutboxConversationSummary>([
      [
        "conv-main",
        {
          id: "conv-main",
          scope_type: "main",
          project_id: null,
          parent_conversation_id: null,
          title: null,
        },
      ],
      [
        "conv-proj-notitle",
        {
          id: "conv-proj-notitle",
          scope_type: "project_stream",
          project_id: "proj-alpha-1234",
          parent_conversation_id: null,
          title: null,
        },
      ],
      [
        "conv-proj-titled",
        {
          id: "conv-proj-titled",
          scope_type: "project_stream",
          project_id: "proj-alpha-1234",
          parent_conversation_id: null,
          title: "設計ストリーム",
        },
      ],
      [
        "conv-thread-main",
        {
          id: "conv-thread-main",
          scope_type: "thread",
          project_id: null,
          parent_conversation_id: "conv-main",
          title: "障害調査",
        },
      ],
      [
        "conv-thread-proj-notitle",
        {
          id: "conv-thread-proj-notitle",
          scope_type: "thread",
          project_id: "proj-alpha-1234",
          parent_conversation_id: "conv-proj-notitle",
          title: "  ",
        },
      ],
      [
        "conv-cycle-a",
        {
          id: "conv-cycle-a",
          scope_type: "thread",
          project_id: null,
          parent_conversation_id: "conv-cycle-b",
          title: "ループA",
        },
      ],
      [
        "conv-cycle-b",
        {
          id: "conv-cycle-b",
          scope_type: "thread",
          project_id: null,
          parent_conversation_id: "conv-cycle-a",
          title: "ループB",
        },
      ],
    ]);

    it("resolves main conversation to メイン会話 and /", () => {
      expect(resolveConversationInfo("conv-main", conversationsById, projectsById)).toEqual({
        label: "メイン会話",
        target: { to: "/" },
      });
    });

    it("resolves project_stream with and without title", () => {
      expect(resolveConversationInfo("conv-proj-notitle", conversationsById, projectsById)).toEqual(
        {
          label: "Alpha プロジェクト",
          target: { to: "/projects/$projectId", params: { projectId: "proj-alpha-1234" } },
        },
      );

      expect(resolveConversationInfo("conv-proj-titled", conversationsById, projectsById)).toEqual({
        label: "Alpha プロジェクト／設計ストリーム",
        target: { to: "/projects/$projectId", params: { projectId: "proj-alpha-1234" } },
      });
    });

    it("resolves thread with parent name and title or fallback スレッド", () => {
      expect(resolveConversationInfo("conv-thread-main", conversationsById, projectsById)).toEqual({
        label: "メイン会話／障害調査",
        target: { to: "/" },
      });

      expect(
        resolveConversationInfo("conv-thread-proj-notitle", conversationsById, projectsById),
      ).toEqual({
        label: "Alpha プロジェクト／スレッド",
        target: { to: "/projects/$projectId", params: { projectId: "proj-alpha-1234" } },
      });
    });

    it("falls back to 会話 <first 8 chars> with null target when unresolved", () => {
      expect(resolveConversationInfo("abcdefgh12345678", conversationsById, projectsById)).toEqual({
        label: "会話 abcdefgh",
        target: null,
      });
    });

    it("does not crash on cyclic parent_conversation_id references", () => {
      const info = resolveConversationInfo("conv-cycle-a", conversationsById, projectsById);
      expect(info.label).toContain("ループA");
      expect(info.label).toContain("ループB");
      expect(info.target).toBeNull();
    });
  });

  describe("resolveMemberInfo", () => {
    const membersById = new Map<string, OutboxMemberSummary>([
      ["mem-active-123", { id: "mem-active-123", name: "司会 AI", is_archived: false }],
      ["mem-archived-456", { id: "mem-archived-456", name: "旧アナリスト", is_archived: true }],
    ]);

    it("resolves active member, archived member, and unresolved fallback", () => {
      expect(resolveMemberInfo("mem-active-123", membersById)).toEqual({
        label: "司会 AI",
        isArchived: false,
        found: true,
      });
      expect(resolveMemberInfo("mem-archived-456", membersById)).toEqual({
        label: "旧アナリスト",
        isArchived: true,
        found: true,
      });
      expect(resolveMemberInfo("member-unknown-9999", membersById)).toEqual({
        label: "member-u",
        isArchived: false,
        found: false,
      });
    });
  });

  describe("canNavigateBackInApp", () => {
    it("returns true only when __TSR_index >= 1", () => {
      window.history.replaceState(null, "");
      expect(canNavigateBackInApp()).toBe(false);

      window.history.replaceState({ __TSR_index: 0 }, "");
      expect(canNavigateBackInApp()).toBe(false);

      window.history.replaceState({ __TSR_index: 1 }, "");
      expect(canNavigateBackInApp()).toBe(true);
    });
  });

  describe("I-1 row mutation eligibility helpers", () => {
    it("isEntryCancelable / canCancelOutboxEntry allows only untried queued and failed_permanent when mutable", () => {
      const untried = makeEntry({ state: "queued", attempt_count: 0, acceptance_unknown: false });
      const retryWaiting = makeEntry({ state: "queued", attempt_count: 1 });
      const unknownUntried = makeEntry({
        state: "queued",
        attempt_count: 0,
        acceptance_unknown: true,
      });
      const sending = makeEntry({ state: "sending", attempt_count: 1 });
      const pausedAuth = makeEntry({ state: "paused_auth", attempt_count: 1 });
      const failed400 = makeEntry({ state: "failed_permanent", last_error_class: "http_400" });
      const failed403 = makeEntry({ state: "failed_permanent", last_error_class: "http_403" });
      const failed409 = makeEntry({ state: "failed_permanent", last_error_class: "http_409" });
      const acked = makeEntry({ state: "acked", attempt_count: 1 });

      for (const entry of [untried, failed400, failed403, failed409]) {
        expect(isEntryCancelable(entry)).toBe(true);
        expect(canCancelOutboxEntry(entry, true)).toBe(true);
        expect(canCancelOutboxEntry(entry, false)).toBe(false);
      }

      for (const entry of [retryWaiting, unknownUntried, sending, pausedAuth, acked]) {
        expect(isEntryCancelable(entry)).toBe(false);
        expect(canCancelOutboxEntry(entry, true)).toBe(false);
        expect(canCancelOutboxEntry(entry, false)).toBe(false);
      }
    });

    it("isEntryReplaceable / canReplaceOutboxEntry allows failed_permanent except 403 when mutable", () => {
      const failed400 = makeEntry({ state: "failed_permanent", last_error_class: "http_400" });
      const failed422 = makeEntry({ state: "failed_permanent", last_error_class: "http_422" });
      const failed409 = makeEntry({ state: "failed_permanent", last_error_class: "http_409" });
      const failedOther = makeEntry({
        state: "failed_permanent",
        last_error_class: "http_4xx_other",
      });
      const failed403 = makeEntry({ state: "failed_permanent", last_error_class: "http_403" });
      const queued = makeEntry({ state: "queued" });
      const sending = makeEntry({ state: "sending" });
      const acked = makeEntry({ state: "acked" });

      for (const entry of [failed400, failed422, failed409, failedOther]) {
        expect(isEntryReplaceable(entry)).toBe(true);
        expect(canReplaceOutboxEntry(entry, true)).toBe(true);
        expect(canReplaceOutboxEntry(entry, false)).toBe(false);
      }

      for (const entry of [failed403, queued, sending, acked]) {
        expect(isEntryReplaceable(entry)).toBe(false);
        expect(canReplaceOutboxEntry(entry, true)).toBe(false);
      }
    });
  });

  describe("I-5 storage evicted / pending count availability / mutate blocked reason", () => {
    it("isStorageEvicted detects both storageStatus and meta.storage_evicted", () => {
      expect(isStorageEvicted(makeSnapshot({ storageStatus: "storage_evicted" }))).toBe(true);
      expect(
        isStorageEvicted(makeSnapshot({ storageStatus: "ready" }, { storage_evicted: true })),
      ).toBe(true);
      expect(
        isStorageEvicted(makeSnapshot({ storageStatus: "ready" }, { storage_evicted: false })),
      ).toBe(false);
      expect(isStorageEvicted(makeSnapshot({ storageStatus: "ready", meta: null }))).toBe(false);
    });

    it("isPendingCountAvailable matches engine conditions (unreadable, evicted, meta=null are unavailable)", () => {
      const unreadableStatuses: readonly OutboxStorageStatus[] = [
        "unavailable",
        "read_error",
        "migration_failed",
        "upgrade_blocked",
      ];
      for (const status of unreadableStatuses) {
        expect(isPendingCountAvailable(makeSnapshot({ storageStatus: status }))).toBe(false);
      }
      expect(isPendingCountAvailable(makeSnapshot({ storageStatus: "storage_evicted" }))).toBe(
        false,
      );
      expect(isPendingCountAvailable(makeSnapshot({}, { storage_evicted: true }))).toBe(false);
      expect(isPendingCountAvailable(makeSnapshot({ meta: null }))).toBe(false);

      expect(isPendingCountAvailable(makeSnapshot({ storageStatus: "ready" }))).toBe(true);
      expect(isPendingCountAvailable(makeSnapshot({ storageStatus: "version_outdated" }))).toBe(
        true,
      );
      expect(isPendingCountAvailable(makeSnapshot({ storageStatus: "write_error" }))).toBe(true);
      expect(isPendingCountAvailable(makeSnapshot({ lockStatus: "unavailable" }))).toBe(true);
    });

    it("getMutateBlockedReason explains why mutation is blocked and returns null when mutable", () => {
      expect(getMutateBlockedReason(makeSnapshot())).toBeNull();
      expect(getMutateBlockedReason(makeSnapshot({ storageStatus: "version_outdated" }))).toContain(
        "再読み込み",
      );
      expect(getMutateBlockedReason(makeSnapshot({ lockStatus: "unavailable" }))).toContain(
        "Web Locks",
      );
      expect(getMutateBlockedReason(makeSnapshot({ storageStatus: "read_error" }))).toContain(
        "読み取れない",
      );
      expect(getMutateBlockedReason(makeSnapshot({ readOnly: true }))).toContain("読み取り専用");
    });
  });

  describe("I-6 canOtherConversationsContinue / getNonRateLimitPauseReasons / post-429 entry display", () => {
    it("canOtherConversationsContinue is true only when leader, Web Locks available, writable, ready, non-evicted, and no global pause", () => {
      expect(canOtherConversationsContinue(makeSnapshot(), NO_PAUSE)).toBe(true);
      expect(canOtherConversationsContinue(makeSnapshot({ isLeader: false }), NO_PAUSE)).toBe(
        false,
      );
      expect(
        canOtherConversationsContinue(makeSnapshot({ lockStatus: "unavailable" }), NO_PAUSE),
      ).toBe(false);
      expect(canOtherConversationsContinue(makeSnapshot({ readOnly: true }), NO_PAUSE)).toBe(false);
      expect(
        canOtherConversationsContinue(
          makeSnapshot({ storageStatus: "version_outdated" }),
          NO_PAUSE,
        ),
      ).toBe(false);
      expect(
        canOtherConversationsContinue(makeSnapshot({ storageStatus: "write_error" }), NO_PAUSE),
      ).toBe(false);
      expect(canOtherConversationsContinue(makeSnapshot({ meta: null }), NO_PAUSE)).toBe(false);
      expect(
        canOtherConversationsContinue(makeSnapshot({}, { storage_evicted: true }), NO_PAUSE),
      ).toBe(false);
      expect(
        canOtherConversationsContinue(makeSnapshot(), {
          ...NO_PAUSE,
          isRateLimited: true,
          rateLimitUntil: 1_700_000_099_000,
          hasAnyGlobalPause: true,
        }),
      ).toBe(false);
    });

    it("getNonRateLimitPauseReasons lists only non-429 coexisting pause conditions", () => {
      const only429: OutboxGlobalPauseState = {
        ...NO_PAUSE,
        isRateLimited: true,
        rateLimitUntil: 1_700_000_099_000,
        hasAnyGlobalPause: true,
      };
      expect(getNonRateLimitPauseReasons(makeSnapshot(), only429)).toEqual([]);

      expect(
        getNonRateLimitPauseReasons(
          makeSnapshot({
            lockStatus: "unavailable",
            storageStatus: "version_outdated",
          }),
          {
            isAuthPaused: true,
            isRateLimited: true,
            rateLimitUntil: 1_700_000_099_000,
            isProlongedPaused: true,
            hasAnyGlobalPause: true,
          },
        ),
      ).toEqual([
        "再ログイン",
        "長期停止の手動再開",
        "Web Locks 利用可能環境での再開",
        "ページの再読み込み",
      ]);

      expect(
        getNonRateLimitPauseReasons(makeSnapshot({ storageStatus: "write_error" }), only429),
      ).toEqual(["保存領域の復旧"]);
      expect(getNonRateLimitPauseReasons(makeSnapshot({ readOnly: true }), only429)).toEqual([
        "読み取り専用状態の解消",
      ]);
    });

    it("treats queued entry with last_error_class=http_429 after 429 expiry as retry-waiting with past reason", () => {
      const nextAt = 1_700_000_050_000;
      const entry = makeEntry({
        state: "queued",
        attempt_count: 1,
        last_error_class: "http_429",
        next_attempt_at: nextAt,
      });

      expect(getEntryStatusDisplay(entry, NO_PAUSE)).toEqual({
        label: "未確認・再試行待ち",
        tone: "awaiting",
        reason: "前回の送信制限",
        nextAttemptAt: nextAt,
      });

      // Even under prolonged pause after 429 expired, reason distinguishes past rate limit
      expect(
        getEntryStatusDisplay(entry, {
          ...NO_PAUSE,
          isProlongedPaused: true,
          hasAnyGlobalPause: true,
        }),
      ).toEqual({
        label: "未確認・自動再送を一時停止中",
        tone: "failed",
        reason: "前回の送信制限",
        nextAttemptAt: null,
      });
    });
  });

  describe("I-7 isEditDraftMatchingEntry", () => {
    const baseEntry = makeEntry({
      message_id: "m-edit-1",
      conversation_id: "conv-main",
      enqueue_seq: 5,
      state: "failed_permanent",
      last_error_class: "http_400",
      request: {
        message_id: "m-edit-1",
        content_md: "元の本文",
        recipients: [{ member_id: "mem-1" }],
      },
    });
    const draft: OutboxEditDraft = {
      messageId: "m-edit-1",
      conversationId: "conv-main",
      enqueueSeq: 5,
      originalContent: "元の本文",
      originalRecipientIds: ["mem-1"],
      draftContent: "編集中の本文",
      draftRecipientIds: ["mem-2"],
      feedback: null,
      generation: 1,
    };

    it("matches only the exact same replaceable entry", () => {
      expect(isEditDraftMatchingEntry(draft, baseEntry)).toBe(true);
      expect(isEditDraftMatchingEntry(draft, { ...baseEntry, message_id: "m-other" })).toBe(false);
      expect(isEditDraftMatchingEntry(draft, { ...baseEntry, conversation_id: "conv-other" })).toBe(
        false,
      );
      expect(isEditDraftMatchingEntry(draft, { ...baseEntry, enqueue_seq: 6 })).toBe(false);
      expect(
        isEditDraftMatchingEntry(draft, {
          ...baseEntry,
          request: { ...baseEntry.request, content_md: "別の原文" },
        }),
      ).toBe(false);
      expect(
        isEditDraftMatchingEntry(draft, {
          ...baseEntry,
          request: { ...baseEntry.request, recipients: [{ member_id: "mem-other" }] },
        }),
      ).toBe(false);
      expect(isEditDraftMatchingEntry(draft, { ...baseEntry, state: "queued" })).toBe(false);
      expect(isEditDraftMatchingEntry(draft, { ...baseEntry, last_error_class: "http_403" })).toBe(
        false,
      );
    });
  });

  describe("N-1 formatAttemptCountText", () => {
    it("distinguishes untried, unrecorded (attempt_count=0 & acceptance_unknown=true), and attempted counts", () => {
      expect(
        formatAttemptCountText(makeEntry({ attempt_count: 0, acceptance_unknown: false })),
      ).toBe("未試行");
      expect(
        formatAttemptCountText(makeEntry({ attempt_count: 0, acceptance_unknown: true })),
      ).toBe("試行回数未記録");
      expect(
        formatAttemptCountText(makeEntry({ attempt_count: 1, acceptance_unknown: false })),
      ).toBe("試行 1回");
      expect(
        formatAttemptCountText(makeEntry({ attempt_count: 3, acceptance_unknown: true })),
      ).toBe("試行 3回");
    });
  });
});

describe("G8 S21 presentation preserves existing operation gates", () => {
  it("keeps unknown count distinct from confirmed zero", () => {
    expect(outboxHeading(true, 0)).toBe("送信箱（未達 0件）");
    expect(outboxHeading(true, 2)).toBe("送信箱（未達 2件）");
    expect(outboxHeading(false, 0)).toBe("送信箱（未達件数：取得不可）");
  });
  it("names authentication stop and permanent failure without granting retry or cancel rights", () => {
    const paused = makeEntry({ state: "paused_auth", attempt_count: 1 });
    expect(outboxStateChip(paused.state, "未確認・再ログインが必要")).toBe("認証停止");
    expect(isEntryCancelable(paused)).toBe(false);
    expect(isEntryReplaceable(paused)).toBe(false);
    expect(canCancelOutboxEntry(paused, true)).toBe(false);
    expect(canReplaceOutboxEntry(paused, true)).toBe(false);
    const failed = makeEntry({ state: "failed_permanent", last_error_class: "http_403" });
    expect(outboxStateChip(failed.state, "未確認・要対応")).toBe("恒久失敗");
    expect(canReplaceOutboxEntry(failed, true)).toBe(false);
    expect(canCancelOutboxEntry(failed, false)).toBe(false);
    expect(localDiscardAction(false)).toBe("破棄する");
    expect(localDiscardAction(true)).toBe("取り消す");
    expect(outboxStateChip("sending", "送信中／未確認")).toBe("送信中／未確認");
  });
});
