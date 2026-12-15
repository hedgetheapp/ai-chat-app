/**
 * T-23 会話同期セッション（`useConversationSyncSession`）の単体・結合テスト（Vitest）。
 *
 * 分担：
 * - 会話単位の直列化、適応型ポーリング（自動進行中のみ 5 秒間隔・判断待ち停止・非表示停止＋復帰即時同期）、
 *   `reset_required` 全件再取得とスナップショット置換、通信失敗時のカーソル保持、完了遷移の 1 回だけ通知
 *   （初回復元での非通知・スナップショット更新と本文到着の非二重通知）を fake timers とモック fetch で決定的に担保する。
 * - 実ブラウザ上のリロード復元・ページ境界・画面復帰（F-02 / O-06 / J-06）は `apps/web/e2e/conversation.spec.ts` で担保する。
 */

import "fake-indexeddb/auto";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OutboxProvider } from "../frame";
import {
  type ConfirmedMessage,
  InMemoryBroadcastBus,
  InMemoryLockManager,
  OutboxEngine,
} from "../lib/outbox";
import { ACTIVE_SYNC_POLL_INTERVAL_MS, useConversationSyncSession } from "./sync-session";
import type { ConversationSyncResponse, SyncJobSnapshot } from "./types";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeMessage(overrides: Partial<ConfirmedMessage> = {}): ConfirmedMessage {
  return {
    id: "msg-1",
    conversation_id: "conv-1",
    project_id: null,
    server_seq: 1,
    turn_seq: 1,
    sender_type: "user",
    sender_member_id: null,
    content_md: "こんにちは",
    delivery_status: "accepted",
    job_id: null,
    structured_actions_json: null,
    created_at: "2026-12-15T00:00:00.000Z",
    updated_at: "2026-12-15T00:00:00.000Z",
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
    started_at: "2026-12-15T00:00:00.000Z",
    ended_at: null,
    updated_at: "2026-12-15T00:00:05.000Z",
    ...overrides,
  };
}

function makeSyncResponse(
  overrides: Partial<ConversationSyncResponse> = {},
): ConversationSyncResponse {
  return {
    conversation_id: "conv-1",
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

function createTestEngine(suffix: string): OutboxEngine {
  const bus = new InMemoryBroadcastBus();
  return new OutboxEngine({
    dbName: `t23_sync_${suffix}_${Math.random().toString(36).slice(2)}`,
    lockManager: new InMemoryLockManager(),
    broadcastChannel: bus.createChannel(),
    transport: {
      sendMessage: async () => ({ status: 503, body: { error: "unavailable" } }),
    },
    pollIntervalMs: 600_000,
  });
}

function setDocumentVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function OutboxTestWrapper({
  engine,
  children,
}: {
  readonly engine: OutboxEngine;
  readonly children: ReactNode;
}) {
  return <OutboxProvider engine={engine}>{children}</OutboxProvider>;
}

describe("useConversationSyncSession (判断2・4)", () => {
  const enginesToStop: OutboxEngine[] = [];

  afterEach(() => {
    cleanup();
    for (const engine of enginesToStop.splice(0)) {
      engine.stop();
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  function renderSyncHook(
    engine: OutboxEngine,
    conversationId: string | null,
    options?: { readonly enabled?: boolean; readonly visibleTurnSeqs?: readonly number[] },
  ) {
    enginesToStop.push(engine);
    return renderHook(() => useConversationSyncSession(conversationId, options), {
      wrapper: ({ children }) => <OutboxTestWrapper engine={engine}>{children}</OutboxTestWrapper>,
    });
  }

  it("serializes concurrent sync triggers per conversation and runs at most one follow-up sync", async () => {
    const engine = createTestEngine("serial");
    let resolveFirst!: (res: Response) => void;
    let callCount = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/v1/conversations/conv-1/sync")) {
        return Promise.resolve(jsonResponse({}, 404));
      }
      callCount += 1;
      if (callCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(
        jsonResponse(
          makeSyncResponse({
            boundary_seq: 2,
            applied_last_seq: 2,
            messages: [makeMessage({ id: "msg-2", server_seq: 2, turn_seq: 2 })],
          }),
        ),
      );
    });

    const { result } = renderSyncHook(engine, "conv-1");

    await act(async () => {
      await flushMicrotasks();
    });
    expect(callCount).toBe(1);
    expect(result.current.isSyncing).toBe(true);

    // 並行して複数回 syncNow を呼んでも、進行中は二重に fetch が走らない
    await act(async () => {
      const p1 = result.current.syncNow();
      const p2 = result.current.syncNow();
      const p3 = result.current.syncNow();
      expect(callCount).toBe(1);

      resolveFirst(
        jsonResponse(
          makeSyncResponse({
            boundary_seq: 1,
            applied_last_seq: 1,
            messages: [makeMessage({ id: "msg-1", server_seq: 1, turn_seq: 1 })],
          }),
        ),
      );
      await Promise.all([p1, p2, p3]);
      await flushMicrotasks();
    });

    // 保留されていた追同期が 1 回だけ直列実行され、合計 2 回に収束する
    expect(callCount).toBe(2);
    expect(result.current.displayState.cursor_seq).toBe(2);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(["msg-1", "msg-2"]);
  });

  it("polls at 5s only while auto_progressing & visible, stops when blocked/hidden, and syncs immediately on visibility/online return", async () => {
    vi.useFakeTimers();
    const engine = createTestEngine("adaptive-poll");
    let syncCalls = 0;
    let autoProgressing = true;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/v1/conversations/conv-1/sync")) {
        return jsonResponse({}, 404);
      }
      syncCalls += 1;
      return jsonResponse(
        makeSyncResponse({
          summary: { needs_attention: !autoProgressing, auto_progressing: autoProgressing },
        }),
      );
    });

    renderSyncHook(engine, "conv-1");

    await act(async () => {
      await flushMicrotasks();
    });
    expect(syncCalls).toBe(1);

    // 自動進行中かつ可視中 → 5 秒ごとにポール
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_INTERVAL_MS);
    });
    expect(syncCalls).toBe(2);

    // タブ非表示中はポール停止
    await act(async () => {
      setDocumentVisibility("hidden");
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_INTERVAL_MS * 3);
    });
    expect(syncCalls).toBe(2);

    // 可視復帰で即時同期
    await act(async () => {
      setDocumentVisibility("visible");
      await flushMicrotasks();
    });
    expect(syncCalls).toBe(3);

    // オンライン復帰で即時同期
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    expect(syncCalls).toBe(4);

    // 判断待ちで全て塞がれた（auto_progressing: false）状態に遷移 → ポール停止
    autoProgressing = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_INTERVAL_MS);
    });
    expect(syncCalls).toBe(5);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_INTERVAL_MS * 4);
    });
    expect(syncCalls).toBe(5);
  });

  it("re-fetches from after_seq=0 and replaces job_snapshot on reset_required", async () => {
    const engine = createTestEngine("reset-required");
    // 事前にカーソルと古い確定行・ジョブ状態を積んでおく
    engine.applyConfirmedMessages(
      "conv-1",
      [makeMessage({ id: "msg-1", server_seq: 10, turn_seq: 1 })],
      10,
    );

    const requestedAfterSeqs: number[] = [];
    let callIndex = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/v1/conversations/conv-1/sync")) {
        return jsonResponse({}, 404);
      }
      const parsed = new URL(url, "http://127.0.0.1");
      requestedAfterSeqs.push(Number(parsed.searchParams.get("after_seq")));
      callIndex += 1;

      if (callIndex === 1) {
        // 初回正常同期：古いジョブスナップショットを保持
        return jsonResponse(
          makeSyncResponse({
            boundary_seq: 10,
            applied_last_seq: 10,
            job_snapshot: [makeJob({ job_id: "job-old", status: "running" })],
          }),
        );
      }
      if (callIndex === 2) {
        // 2 回目で reset_required が返る（空ページ）→ after_seq=0 で即座に全件再取得
        return jsonResponse(
          makeSyncResponse({
            boundary_seq: 12,
            applied_last_seq: null,
            has_more: false,
            reset_required: true,
            messages: [],
            job_snapshot: [makeJob({ job_id: "job-stale", status: "queued" })],
          }),
        );
      }
      // 3 回目：after_seq=0 からの全件再取得＋新しいスナップショットで完全置換
      return jsonResponse(
        makeSyncResponse({
          boundary_seq: 12,
          applied_last_seq: 12,
          has_more: false,
          reset_required: false,
          messages: [
            makeMessage({ id: "msg-1", server_seq: 10, turn_seq: 1 }),
            makeMessage({
              id: "msg-2",
              server_seq: 12,
              turn_seq: 1,
              sender_type: "ai_member",
              sender_member_id: "mem-1",
              content_md: "再取得後の返答",
              delivery_status: "completed",
              job_id: "job-new",
            }),
          ],
          job_snapshot: [
            makeJob({ job_id: "job-new", status: "completed", result_message_id: "msg-2" }),
          ],
        }),
      );
    });

    const { result } = renderSyncHook(engine, "conv-1");

    await act(async () => {
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots.map((j) => j.job_id)).toEqual(["job-old"]);

    await act(async () => {
      await result.current.syncNow();
    });

    expect(requestedAfterSeqs).toEqual([10, 10, 0]);
    expect(result.current.jobSnapshots.map((j) => j.job_id)).toEqual(["job-new"]);
    expect(result.current.displayState.cursor_seq).toBe(12);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(["msg-1", "msg-2"]);
  });

  it("preserves applied cursor and previous snapshot when sync fails", async () => {
    const engine = createTestEngine("preserve-cursor");
    let shouldFail = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/v1/conversations/conv-1/sync")) {
        return jsonResponse({}, 404);
      }
      if (shouldFail) {
        return jsonResponse({ error: "upstream_error", message: "一時障害" }, 503);
      }
      return jsonResponse(
        makeSyncResponse({
          boundary_seq: 5,
          applied_last_seq: 5,
          messages: [makeMessage({ id: "msg-5", server_seq: 5, turn_seq: 2 })],
          job_snapshot: [makeJob({ job_id: "job-5", message_id: "msg-5", status: "running" })],
        }),
      );
    });

    const { result } = renderSyncHook(engine, "conv-1");

    await act(async () => {
      await flushMicrotasks();
    });
    expect(result.current.displayState.cursor_seq).toBe(5);
    expect(result.current.jobSnapshots).toHaveLength(1);
    expect(result.current.syncError).toBeNull();

    // 通信失敗時はカーソル・既存行・スナップショットを保持し syncError を記録
    shouldFail = true;
    await act(async () => {
      const ok = await result.current.syncNow();
      expect(ok).toBe(false);
    });

    expect(result.current.displayState.cursor_seq).toBe(5);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(["msg-5"]);
    expect(result.current.jobSnapshots.map((j) => j.job_id)).toEqual(["job-5"]);
    expect(result.current.syncError).toBe("一時障害");
  });

  it("emits completion notice once per job only after observing it working (no notice on initial restore, no duplicate on body arrival)", async () => {
    const engine = createTestEngine("completion-notice");
    let phase = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/v1/conversations/conv-1/sync")) {
        return jsonResponse({}, 404);
      }
      phase += 1;
      if (phase === 1) {
        // 初回復元：job-already-done は既に完了、job-active は作業中
        return jsonResponse(
          makeSyncResponse({
            boundary_seq: 2,
            applied_last_seq: 2,
            messages: [
              makeMessage({ id: "msg-old", server_seq: 1, turn_seq: 1 }),
              makeMessage({ id: "msg-active", server_seq: 2, turn_seq: 2 }),
            ],
            job_snapshot: [
              makeJob({
                job_id: "job-already-done",
                message_id: "msg-old",
                turn_seq: 1,
                status: "completed",
                result_message_id: "msg-old-reply",
              }),
              makeJob({
                job_id: "job-active",
                message_id: "msg-active",
                turn_seq: 2,
                status: "running",
                result_message_id: null,
              }),
            ],
            summary: { needs_attention: false, auto_progressing: false },
          }),
        );
      }
      if (phase === 2) {
        // スナップショットのみ完了へ遷移（本文はまだ未着）
        return jsonResponse(
          makeSyncResponse({
            boundary_seq: 2,
            applied_last_seq: 2,
            messages: [],
            job_snapshot: [
              makeJob({
                job_id: "job-already-done",
                message_id: "msg-old",
                turn_seq: 1,
                status: "completed",
                result_message_id: "msg-old-reply",
              }),
              makeJob({
                job_id: "job-active",
                message_id: "msg-active",
                turn_seq: 2,
                status: "completed",
                result_message_id: "msg-active-reply",
              }),
            ],
          }),
        );
      }
      // 3 回目：本文が到着。完了通知は 1 回だけで重複しない
      return jsonResponse(
        makeSyncResponse({
          boundary_seq: 3,
          applied_last_seq: 3,
          messages: [
            makeMessage({
              id: "msg-active-reply",
              server_seq: 3,
              turn_seq: 2,
              sender_type: "ai_member",
              sender_member_id: "mem-1",
              content_md: "完了本文",
              delivery_status: "completed",
              job_id: "job-active",
            }),
          ],
          job_snapshot: [
            makeJob({
              job_id: "job-already-done",
              message_id: "msg-old",
              turn_seq: 1,
              status: "completed",
              result_message_id: "msg-old-reply",
            }),
            makeJob({
              job_id: "job-active",
              message_id: "msg-active",
              turn_seq: 2,
              status: "completed",
              result_message_id: "msg-active-reply",
            }),
          ],
        }),
      );
    });

    const { result } = renderSyncHook(engine, "conv-1");

    await act(async () => {
      await flushMicrotasks();
    });
    // 初回復元で既に完了していた job-already-done は通知しない
    expect(result.current.completedNotices).toHaveLength(0);

    // 作業中 → 完了遷移で 1 回だけ通知
    await act(async () => {
      await result.current.syncNow();
    });
    expect(result.current.completedNotices).toHaveLength(1);
    expect(result.current.completedNotices[0]?.jobId).toBe("job-active");
    expect(result.current.completedNotices[0]?.resultMessageId).toBe("msg-active-reply");

    // 後続の本文到着同期で二重通知しない
    await act(async () => {
      await result.current.syncNow();
    });
    expect(result.current.completedNotices).toHaveLength(1);

    // 通知を閉じても再同期で再通知されない
    act(() => {
      result.current.dismissCompletedNotice("job-active");
    });
    expect(result.current.completedNotices).toHaveLength(0);

    await act(async () => {
      await result.current.syncNow();
    });
    expect(result.current.completedNotices).toHaveLength(0);
  });

  it("catches up across has_more pages in a single sync cycle and forwards visible_turn_seqs", async () => {
    const engine = createTestEngine("catchup");
    const requestedUrls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/v1/conversations/conv-1/sync")) {
        return jsonResponse({}, 404);
      }
      requestedUrls.push(url);
      const afterSeq = Number(new URL(url, "http://127.0.0.1").searchParams.get("after_seq"));
      if (afterSeq === 0) {
        return jsonResponse(
          makeSyncResponse({
            boundary_seq: 2,
            applied_last_seq: 1,
            has_more: true,
            messages: [makeMessage({ id: "msg-1", server_seq: 1, turn_seq: 1 })],
          }),
        );
      }
      return jsonResponse(
        makeSyncResponse({
          boundary_seq: 2,
          applied_last_seq: 2,
          has_more: false,
          messages: [makeMessage({ id: "msg-2", server_seq: 2, turn_seq: 2 })],
        }),
      );
    });

    const { result } = renderSyncHook(engine, "conv-1", { visibleTurnSeqs: [1, 2] });

    await act(async () => {
      await flushMicrotasks();
    });

    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[0]).toContain("after_seq=0");
    expect(requestedUrls[0]).toContain("visible_turn_seqs=1%2C2");
    expect(requestedUrls[1]).toContain("after_seq=1");
    expect(result.current.hasCaughtUpToBoundary).toBe(true);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(["msg-1", "msg-2"]);
  });
});
