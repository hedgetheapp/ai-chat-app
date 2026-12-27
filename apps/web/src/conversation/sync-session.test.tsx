/**
 * T-23 会話同期セッション（`useConversationSyncSession`）の単体・結合テスト（Vitest）。
 *
 * 分担：
 * - 会話単位の直列化、適応型ポーリング（活動直後は速い相・経過後は遅い相・未完ジョブ／自分の投稿直後の
 *   安全弁でも継続・判断待ち停止・非表示停止＋復帰即時同期）、
 *   `reset_required` 全件再取得とスナップショット置換、通信失敗時のカーソル保持、完了遷移の 1 回だけ通知
 *   （初回復元での非通知・スナップショット更新と本文到着の非二重通知）を fake timers とモック fetch で決定的に担保する。
 * - 実ブラウザ上のリロード復元・ページ境界・画面復帰（F-02 / O-06 / J-06）は `apps/web/e2e/conversation.spec.ts` で担保する。
 */

import "fake-indexeddb/auto";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OutboxProvider, useWebSyncClient } from "../frame";
import {
  type ConfirmedMessage,
  InMemoryBroadcastBus,
  InMemoryLockManager,
  OutboxEngine,
} from "../lib/outbox";
import { buildConversationDisplayRows } from "../lib/outbox/display";
import * as conversationApi from "./api";
import { parseConversationSyncResponse } from "./api";
import { LimitNotice, scopedThreadInfo, ThreadEntrance } from "./stage-one";
import { conversationSessionStore } from "./store";
import {
  ACTIVE_SYNC_POLL_FAST_MS,
  ACTIVE_SYNC_POLL_FAST_WINDOW_MS,
  ACTIVE_SYNC_POLL_SLOW_MS,
  conversationSession,
  OWN_POST_POLL_GUARD_MS,
  useConversationSyncSession,
} from "./sync-session";
import type { ConversationSyncResponse, SyncJobSnapshot } from "./types";
import {
  getSharedWebSyncClient,
  type LiveProgressFrame,
  type WebSyncClient,
} from "./web-sync-client";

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
    b9_revision: 0,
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

function R1SessionProbe({
  sink,
  conversationId,
}: {
  sink: { current: WebSyncClient | null };
  conversationId: string;
}) {
  sink.current = useWebSyncClient();
  useConversationSyncSession(conversationId);
  return null;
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

  function localFixture(messageId: string, separate: boolean, seq: number) {
    const id = "conv-1";
    return {
      kind: "local" as const,
      message_id: messageId,
      enqueue_seq: seq,
      is_conflict_separate: separate,
      syncing_after_remote_delete: false,
      entry: {
        message_id: messageId,
        conversation_id: id,
        request: {
          message_id: messageId,
          content_md: "本文",
          recipients: [{ member_id: "mem-ai-1" }] as const,
        },
        enqueue_seq: seq,
        enqueued_at: 0,
        state:
          separate || messageId === "late" ? ("failed_permanent" as const) : ("queued" as const),
        attempt_count: 1,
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
      },
    };
  }

  it.each([true, false])(
    "checks a late local row only after a read; appears %s",
    async (appears) => {
      const engine = createTestEngine("late-local");
      const id = "conv-1";
      const raw = engine.getConversationDisplay.bind(engine);
      let reads = 0;
      const local = localFixture("late", false, 1);
      vi.spyOn(engine, "getConversationDisplay").mockImplementation((key) => {
        const display = raw(key);
        return appears && reads >= 2 ? { ...display, rows: [local] } : display;
      });
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        reads++;
        return reads > 2 ? jsonResponse({}, 503) : jsonResponse(makeSyncResponse());
      });
      renderSyncHook(engine, id);
      await act(async () => {
        await flushMicrotasks();
      });
      const session = conversationSession(engine, id);
      const signal = new AbortController().signal;
      await act(async () => {
        expect(await session.probe("late", "local", signal)).toBe(appears);
        expect(reads).toBe(2);
        expect(await session.probe("late", "confirmed", signal)).toBe(false);
        expect(await session.probe("late", "local", signal)).toBe(appears);
      });
      expect(reads).toBe(appears ? 3 : 4);
    },
  );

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

  it("polls at the fast interval only while auto_progressing & visible, stops when blocked/hidden, and syncs immediately on visibility/online return", async () => {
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

    // 自動進行中かつ可視中（活動直後の速い相）→ 速い間隔ごとにポール
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS);
    });
    expect(syncCalls).toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS);
    });
    expect(syncCalls).toBe(3);

    // タブ非表示中はポール停止（タイマーは進むが同期は増えない）
    await act(async () => {
      setDocumentVisibility("hidden");
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS * 3);
    });
    expect(syncCalls).toBe(3);

    // 可視復帰で即時同期
    await act(async () => {
      setDocumentVisibility("visible");
      await flushMicrotasks();
    });
    expect(syncCalls).toBe(4);

    // オンライン復帰で即時同期
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await flushMicrotasks();
    });
    expect(syncCalls).toBe(5);

    // 判断待ちで全て塞がれた（auto_progressing: false）状態に遷移
    // → 最後の 1 回が false を観測し、以降はポール停止
    autoProgressing = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS);
    });
    expect(syncCalls).toBe(6);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS * 4);
    });
    expect(syncCalls).toBe(6);

    // 遅い相の間隔まで進めても再開しない
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_SLOW_MS * 4);
    });
    expect(syncCalls).toBe(6);
  });

  it("drops the poll cadence to the slow interval once the fast window elapses without new activity", async () => {
    vi.useFakeTimers();
    const engine = createTestEngine("slow-poll");
    let syncCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/v1/conversations/conv-1/sync")) {
        return jsonResponse({}, 404);
      }
      syncCalls += 1;
      // 進行中フラグは立てたまま、内容もジョブも一切変わらない（活動が無い状態）
      return jsonResponse(
        makeSyncResponse({ summary: { needs_attention: false, auto_progressing: true } }),
      );
    });

    renderSyncHook(engine, "conv-1");
    await act(async () => {
      await flushMicrotasks();
    });
    expect(syncCalls).toBe(1);

    // 速い相（活動から 20 秒以内）は速い間隔ごとに 1 回
    const fastSteps = ACTIVE_SYNC_POLL_FAST_WINDOW_MS / ACTIVE_SYNC_POLL_FAST_MS;
    for (let step = 0; step < fastSteps; step += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS);
      });
      expect(syncCalls).toBe(2 + step);
    }

    // 窓を越えたので次の予約は遅い相。速い間隔ぶんだけでは同期は増えない
    const atSlowPhase = syncCalls;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS);
    });
    expect(syncCalls).toBe(atSlowPhase);

    // 遅い間隔 1 回ぶんが経過して、ちょうど 1 回だけ増える
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_SLOW_MS - ACTIVE_SYNC_POLL_FAST_MS);
    });
    expect(syncCalls).toBe(atSlowPhase + 1);

    // 以降も遅い間隔ごとに 1 回のまま
    for (let step = 0; step < 3; step += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_SLOW_MS);
      });
      expect(syncCalls).toBe(atSlowPhase + 2 + step);
    }
  });

  it("keeps polling while a working job remains in the snapshot even when auto_progressing is false", async () => {
    vi.useFakeTimers();
    const engine = createTestEngine("poll-job");
    let syncCalls = 0;
    let jobStatus: SyncJobSnapshot["status"] = "running";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/v1/conversations/conv-1/sync")) {
        return jsonResponse({}, 404);
      }
      syncCalls += 1;
      return jsonResponse(
        makeSyncResponse({
          summary: { needs_attention: false, auto_progressing: false },
          job_snapshot: [makeJob({ job_id: "job-live", message_id: "msg-1", status: jobStatus })],
        }),
      );
    });

    renderSyncHook(engine, "conv-1");
    await act(async () => {
      await flushMicrotasks();
    });
    expect(syncCalls).toBe(1);

    // summary は false だが未完ジョブが手元にある → ポーリングは止まらない
    for (let step = 0; step < 3; step += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS);
      });
      expect(syncCalls).toBe(2 + step);
    }

    // 終端（completed）を観測した時点で、summary false のままなのでポーリング停止
    jobStatus = "completed";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS);
    });
    expect(syncCalls).toBe(5);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS * 5);
    });
    expect(syncCalls).toBe(5);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_SLOW_MS * 5);
    });
    expect(syncCalls).toBe(5);
  });

  it("polls for a while after an own-post receipt even though auto_progressing is false, then stops", async () => {
    vi.useFakeTimers();
    const engine = createTestEngine("own-post-guard");
    const id = "conv-1";
    const local = localFixture("own", false, 1);
    // 自分の投稿の ack 受領を模す（entry.state ではなく save_ack で合図する形）
    const ownPost = {
      ...local,
      entry: {
        ...local.entry,
        save_ack: {
          ack: true as const,
          message_id: "own",
          job_ids: ["job-own"],
          server_seq: 1,
          turn_seq: 1,
        },
      },
    };
    let injected = false;
    const read = engine.getConversationDisplay.bind(engine);
    vi.spyOn(engine, "getConversationDisplay").mockImplementation((key) => {
      const display = read(key);
      return injected ? { ...display, rows: [...display.rows, ownPost] } : display;
    });
    let emit!: () => void;
    vi.spyOn(engine, "subscribeConversation").mockImplementation((conversationId, listener) => {
      emit = () => listener(engine.getConversationDisplay(conversationId));
      return () => {};
    });
    let syncCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/v1/conversations/conv-1/sync")) {
        return jsonResponse({}, 404);
      }
      syncCalls += 1;
      // summary は false、ジョブも無し。ポーリングの理由になるものが何も無い状態
      return jsonResponse(
        makeSyncResponse({ summary: { needs_attention: false, auto_progressing: false } }),
      );
    });

    renderSyncHook(engine, id);
    await act(async () => {
      await flushMicrotasks();
    });
    expect(syncCalls).toBe(1);

    // 進行中フラグも未完ジョブも無いので、時間が経ってもポーリングは起きない
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS * 5);
    });
    expect(syncCalls).toBe(1);

    // 自分の投稿の ack を表示が観測した瞬間に即時同期し、以降もポーリングが続く
    injected = true;
    await act(async () => {
      emit();
      await flushMicrotasks();
    });
    expect(syncCalls).toBe(2);

    for (let step = 0; step < 3; step += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS);
      });
      expect(syncCalls).toBe(3 + step);
    }

    // 安全弁の 30 秒の間は summary が false のままでもポーリングが続く
    // （速い相 1 秒ごと→遅い相 2 秒ごとで、期限の 30 秒に達するまで観測し続ける）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OWN_POST_POLL_GUARD_MS);
    });
    expect(syncCalls).toBe(26);

    // 期限を越え、追加の活動も無いのでポーリングは止まる
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_SLOW_MS * 5);
    });
    expect(syncCalls).toBe(26);
  });

  it("keeps the fast poll cadence when sync responses are slow", async () => {
    vi.useFakeTimers();
    const engine = createTestEngine("slow-response-cadence");
    let syncCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/v1/conversations/conv-1/sync")) {
        return jsonResponse({}, 404);
      }
      syncCalls += 1;
      // サーバ処理が遅く、応答が 400ms 後に返る状況を模す
      await new Promise<void>((resolve) => setTimeout(resolve, 400));
      return jsonResponse(
        makeSyncResponse({ summary: { needs_attention: false, auto_progressing: true } }),
      );
    });

    renderSyncHook(engine, "conv-1");
    await act(async () => {
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(400);
      await flushMicrotasks();
    });
    expect(syncCalls).toBe(1);

    // 応答が 400ms 遅れても 1 秒周期のまま（応答時間ぶん間隔が伸びない）
    for (let step = 0; step < 4; step += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS);
      });
      expect(syncCalls).toBe(2 + step);
    }
  });

  it("keeps polling inside the own-post guard even when display updates keep arriving", async () => {
    vi.useFakeTimers();
    const engine = createTestEngine("own-post-guard-updates");
    const id = "conv-1";
    const local = localFixture("own", false, 1);
    const ownPost = {
      ...local,
      entry: {
        ...local.entry,
        save_ack: {
          ack: true as const,
          message_id: "own",
          job_ids: ["job-own"],
          server_seq: 1,
          turn_seq: 1,
        },
      },
    };
    let injected = false;
    const read = engine.getConversationDisplay.bind(engine);
    vi.spyOn(engine, "getConversationDisplay").mockImplementation((key) => {
      const display = read(key);
      return injected ? { ...display, rows: [...display.rows, ownPost] } : display;
    });
    let emit!: () => void;
    vi.spyOn(engine, "subscribeConversation").mockImplementation((conversationId, listener) => {
      emit = () => listener(engine.getConversationDisplay(conversationId));
      return () => {};
    });
    let syncCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/v1/conversations/conv-1/sync")) {
        return jsonResponse({}, 404);
      }
      syncCalls += 1;
      return jsonResponse(
        makeSyncResponse({ summary: { needs_attention: false, auto_progressing: false } }),
      );
    });

    renderSyncHook(engine, id);
    await act(async () => {
      await flushMicrotasks();
    });
    expect(syncCalls).toBe(1);

    // 自分の投稿の ack を表示が観測した瞬間に即時同期し、以降もポーリングが続く
    injected = true;
    await act(async () => {
      emit();
      await flushMicrotasks();
    });
    expect(syncCalls).toBe(2);
    const afterWake = syncCalls;

    // 1000ms 周期より短い間隔（500ms ごと）で表示更新が届き続けても、
    // ポーリングの発火予定は張り替えで後ろへずれない
    for (let step = 0; step < 10; step += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      await act(async () => {
        emit();
        await flushMicrotasks();
      });
    }

    // 安全弁の内側 5 秒間で、wake 同期とは別に 1 秒周期のポーリングが 3 回以上発火している
    expect(syncCalls - afterWake).toBeGreaterThanOrEqual(3);
  });

  it("pulls the next poll in immediately when activity arrives during the slow phase", async () => {
    vi.useFakeTimers();
    const engine = createTestEngine("slow-phase-activity");
    const id = "conv-1";
    const local = localFixture("own", false, 1);
    // 自分の投稿の ack 受領を模す（entry.state ではなく save_ack で合図する形）
    const ownPost = {
      ...local,
      entry: {
        ...local.entry,
        save_ack: {
          ack: true as const,
          message_id: "own",
          job_ids: ["job-own"],
          server_seq: 1,
          turn_seq: 1,
        },
      },
    };
    let injected = false;
    const read = engine.getConversationDisplay.bind(engine);
    vi.spyOn(engine, "getConversationDisplay").mockImplementation((key) => {
      const display = read(key);
      return injected ? { ...display, rows: [...display.rows, ownPost] } : display;
    });
    let emit!: () => void;
    vi.spyOn(engine, "subscribeConversation").mockImplementation((conversationId, listener) => {
      emit = () => listener(engine.getConversationDisplay(conversationId));
      return () => {};
    });
    let syncCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes("/api/v1/conversations/conv-1/sync")) {
        return jsonResponse({}, 404);
      }
      syncCalls += 1;
      // 進行中フラグは立てたまま、内容もジョブも一切変わらない（活動が無い状態）
      return jsonResponse(
        makeSyncResponse({ summary: { needs_attention: false, auto_progressing: true } }),
      );
    });

    renderSyncHook(engine, id);
    await act(async () => {
      await flushMicrotasks();
    });
    expect(syncCalls).toBe(1);

    // 速い相（活動から 20 秒以内）を抜けるまで速い間隔ごとに 1 回
    let elapsed = 0;
    const fastSteps = ACTIVE_SYNC_POLL_FAST_WINDOW_MS / ACTIVE_SYNC_POLL_FAST_MS;
    for (let step = 0; step < fastSteps; step += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS);
      });
      elapsed += ACTIVE_SYNC_POLL_FAST_MS;
      expect(syncCalls).toBe(2 + step);
    }

    // 窓を越えたので次の予約は遅い相。遅い間隔 1 回ぶんでちょうど 1 回発火する
    const atSlowPhase = syncCalls;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS);
    });
    elapsed += ACTIVE_SYNC_POLL_FAST_MS;
    expect(syncCalls).toBe(atSlowPhase);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_SLOW_MS - ACTIVE_SYNC_POLL_FAST_MS);
    });
    elapsed += ACTIVE_SYNC_POLL_SLOW_MS - ACTIVE_SYNC_POLL_FAST_MS;
    expect(syncCalls).toBe(atSlowPhase + 1);

    // 遅い相の最後の発火から 1.5 秒（次の予定は 2 秒後）まで進める。まだ発火しない
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    elapsed += 1500;
    expect(syncCalls).toBe(atSlowPhase + 1);
    expect(elapsed).toBe(ACTIVE_SYNC_POLL_FAST_WINDOW_MS + ACTIVE_SYNC_POLL_SLOW_MS + 1500);
    const beforeActivity = syncCalls;

    // 活動が届くと速い相へ戻る。最後の発火 + 1 秒は既に過去なので次の発火は即時
    injected = true;
    await act(async () => {
      emit();
      await flushMicrotasks();
    });
    // 追加の update() が連続で届いても即時の発火予定は張り替えで失われない
    for (let step = 0; step < 3; step += 1) {
      await act(async () => {
        emit();
        await flushMicrotasks();
      });
    }

    // わずかな時間で新しい同期が走る（遅い相の 2 秒周期を待たない）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(syncCalls).toBeGreaterThanOrEqual(beforeActivity + 1);
  });

  it("re-fetches from after_seq=0 and replaces job_snapshot on reset_required", async () => {
    const engine = createTestEngine("reset-required");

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
        // 初回全件同期：カーソル 10 と古いジョブスナップショット・基準 revision を確立
        return jsonResponse(
          makeSyncResponse({
            boundary_seq: 10,
            applied_last_seq: 10,
            messages: [makeMessage({ id: "msg-1", server_seq: 10, turn_seq: 1 })],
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

    expect(requestedAfterSeqs).toEqual([0, 10, 0]);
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

  it.each([0, 1])("rebuilds only the new boundary after reset (%i confirmed)", async (size) => {
    const engine = createTestEngine("shrink");
    const after: number[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input), "http://localhost");
      after.push(Number(url.searchParams.get("after_seq")));
      if (after.length === 1)
        return jsonResponse(
          makeSyncResponse({
            messages: [makeMessage({ id: "old", server_seq: 99 })],
            applied_last_seq: 99,
            boundary_seq: 99,
            thread_reply_counts: [
              { conversation_id: "child", root_message_id: "old", reply_count: 1 },
            ],
            job_snapshot: [makeJob({ job_id: "old-job", status: "completed" })],
          }),
        );
      return jsonResponse(
        makeSyncResponse({
          reset_required: after.length === 2,
          messages: size && after.length === 3 ? [makeMessage({ id: "new" })] : [],
          applied_last_seq: after.length === 2 ? null : size || null,
          boundary_seq: size,
        }),
      );
    });
    const { result } = renderSyncHook(engine, "conv-1");
    await act(async () => {
      await flushMicrotasks();
    });
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        expect(await result.current.syncNow()).toBe(true);
      });
      expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(
        size ? ["new"] : [],
      );
      expect(result.current.displayState.cursor_seq).toBe(size);
      expect(result.current.jobSnapshots).toEqual([]);
      expect(result.current.threadReplyCounts).toEqual({});
    }
    expect(after).toEqual([0, 99, 0, size]);
  });

  it("keeps a provisional own post inside the rebuilt sequence, without confirming it", async () => {
    vi.useFakeTimers();
    const engine = createTestEngine("provisional");
    const id = "conv-1";
    const own = {
      ...localFixture("own", false, 1).entry,
      state: "acked" as const,
      save_ack: { ack: true as const, message_id: "own", job_ids: [], server_seq: 2, turn_seq: 27 },
    };
    const first = makeMessage({ id: "first", server_seq: 1, turn_seq: 1 });
    const last = makeMessage({ id: "last", server_seq: 3, turn_seq: 3 });
    const actual = makeMessage({ id: "own", server_seq: 2, turn_seq: 27 });
    let injected = false;
    let confirm = false;
    const read = engine.getConversationDisplay.bind(engine);
    vi.spyOn(engine, "getConversationDisplay").mockImplementation((key) => {
      const raw = read(key);
      const messages = raw.rows.flatMap((row) => (row.kind === "confirmed" ? [row.message] : []));
      return injected ? { ...raw, rows: buildConversationDisplayRows(messages, [own], []) } : raw;
    });
    let emit!: () => void;
    vi.spyOn(engine, "subscribeConversation").mockImplementation((conversationId, listener) => {
      emit = () => listener(engine.getConversationDisplay(conversationId));
      return () => {};
    });
    const urls: URL[] = [];
    let initialResetSent = false;
    let confirmResetSent = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input), "http://localhost");
      urls.push(url);
      if (!initialResetSent) {
        initialResetSent = true;
        return jsonResponse(
          makeSyncResponse({
            boundary_seq: 3,
            applied_last_seq: null,
            reset_required: true,
            messages: [],
          }),
        );
      }
      if (confirm && !confirmResetSent) {
        confirmResetSent = true;
        return jsonResponse(
          makeSyncResponse({
            boundary_seq: 3,
            applied_last_seq: null,
            reset_required: true,
            messages: [],
          }),
        );
      }
      return jsonResponse(
        makeSyncResponse({
          boundary_seq: 3,
          applied_last_seq: 3,
          reset_required: false,
          messages: confirm ? [first, actual, last] : [first, last],
        }),
      );
    });

    const { result } = renderSyncHook(engine, id);
    await act(async () => {
      await flushMicrotasks();
    });
    expect(result.current.displayState.rows.map((row) => row.message_id)).toEqual([
      "first",
      "last",
    ]);
    const before = urls.length;

    // 再構成後の raw にだけ ack が届く。即時 wake と本文待ちを維持する。
    injected = true;
    await act(async () => {
      emit();
      await flushMicrotasks();
    });
    expect(result.current.displayState.rows.map((row) => [row.kind, row.message_id])).toEqual([
      ["confirmed", "first"],
      ["provisional", "own"],
      ["confirmed", "last"],
    ]);
    expect(result.current.pendingBodies).toBe(true);
    expect(result.current.displayState.cursor_seq).toBe(3);
    expect(urls.length).toBe(before + 1);
    expect(urls.at(-1)?.searchParams.get("visible_turn_seqs")?.split(",")).not.toContain("27");

    // 同一表示の再通知は受領記録を更新せず、local 探索だけ成功する。
    const session = conversationSession(engine, id);
    const signal = new AbortController().signal;
    const beforeProbe = urls.length;
    await act(async () => {
      emit();
      expect(await session.probe("own", "local", signal)).toBe(true);
      await flushMicrotasks();
    });
    expect(urls.length).toBe(beforeProbe);
    await act(async () => {
      expect(await session.probe("own", "confirmed", signal)).toBe(false);
      await flushMicrotasks();
    });
    expect(urls.at(-1)?.searchParams.get("visible_turn_seqs")?.split(",")).not.toContain("27");

    // summary が false のままでも、従来の own-post ガードの速い相でポーリング。
    const beforePoll = urls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_SYNC_POLL_FAST_MS);
    });
    expect(urls.length).toBeGreaterThan(beforePoll);

    confirm = true;
    await act(async () => {
      expect(await result.current.syncNow()).toBe(true);
      await flushMicrotasks();
    });
    expect(result.current.displayState.rows.map((row) => [row.kind, row.message_id])).toEqual([
      ["confirmed", "first"],
      ["confirmed", "own"],
      ["confirmed", "last"],
    ]);
    expect(result.current.displayState.rows[1]).toMatchObject({
      kind: "confirmed",
      message: actual,
      local_outbox: own,
    });
    expect(result.current.pendingBodies).toBe(false);
  });

  it.each(["adopt", "remove"] as const)(
    "keeps only the displayed provisional until rebuilt adoption or raw removal (%s)",
    async (finish) => {
      vi.useFakeTimers();
      const engine = createTestEngine(`continuity-${finish}`);
      const id = "conv-1";
      const left = makeMessage({ id: "left", server_seq: 1, turn_seq: 1 });
      const right = makeMessage({ id: "right", server_seq: 5, turn_seq: 2 });
      const own = {
        ...localFixture("own", false, 1).entry,
        state: "acked" as const,
        save_ack: {
          ack: true as const,
          message_id: "own",
          job_ids: [],
          server_seq: 3,
          turn_seq: 27,
        },
      };
      // 実確定由来の turn と、仮行にしかない turn を区別する。
      const actual = makeMessage({ id: "own", server_seq: 3, turn_seq: 71 });
      const unrelated = makeMessage({ id: "other", server_seq: 4, turn_seq: 72 });
      let phase: "empty" | "ack" | "external" | "local" = "empty";
      const original = engine.getConversationDisplay.bind(engine);
      vi.spyOn(engine, "getConversationDisplay").mockImplementation((key) => {
        const raw = original(key);
        const messages = phase === "external" ? [left, actual, unrelated, right] : [left, right];
        const rows = buildConversationDisplayRows(messages, phase === "ack" ? [own] : [], []);
        return {
          ...raw,
          rows: phase === "local" ? [...rows, localFixture("own", false, 1)] : rows,
        };
      });
      let emit!: () => void;
      vi.spyOn(engine, "subscribeConversation").mockImplementation((key, listener) => {
        emit = () => listener(engine.getConversationDisplay(key));
        return () => {};
      });
      const urls: URL[] = [];
      let hold = false;
      let adopt = false;
      let initialResetSent = false;
      let initialBodySent = false;
      let adoptResetSent = false;
      let release!: (response: Response) => void;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        urls.push(new URL(String(input), "http://localhost"));
        if (hold) {
          hold = false;
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        }
        if (!initialResetSent) {
          initialResetSent = true;
          return jsonResponse(
            makeSyncResponse({
              reset_required: true,
              boundary_seq: 5,
              applied_last_seq: null,
              messages: [],
            }),
          );
        }
        if (!initialBodySent) {
          initialBodySent = true;
          return jsonResponse(
            makeSyncResponse({
              reset_required: false,
              boundary_seq: 5,
              applied_last_seq: 5,
              messages: [left, right],
            }),
          );
        }
        if (adopt && !adoptResetSent) {
          adoptResetSent = true;
          return jsonResponse(
            makeSyncResponse({
              reset_required: true,
              boundary_seq: 5,
              applied_last_seq: null,
              messages: [],
            }),
          );
        }
        return jsonResponse(
          makeSyncResponse({
            reset_required: false,
            boundary_seq: 5,
            applied_last_seq: 5,
            messages: adopt ? [left, actual, right] : [],
          }),
        );
      });
      const { result } = renderSyncHook(engine, id);
      await act(async () => {
        await flushMicrotasks();
      });
      const session = conversationSession(engine, id);
      const shape = () => session.snapshot().displayState.rows.map((r) => [r.kind, r.message_id]);
      const retained = [
        ["confirmed", "left"],
        ["provisional", "own"],
        ["confirmed", "right"],
      ];
      phase = "ack";
      await act(async () => {
        emit();
        await flushMicrotasks();
      });
      expect(shape()).toEqual(retained);

      phase = "external";
      hold = true;
      await act(async () => {
        emit();
        await flushMicrotasks();
      });
      // この瞬間は raw に X の実確定があるが、再読は未完了。旧候補では X が消える。
      expect(result.current.isSyncing).toBe(true);
      expect(shape()).toEqual(retained);
      expect(result.current.pendingBodies).toBe(true);
      const signal = new AbortController().signal;
      expect(await session.probe("own", "local", signal)).toBe(true);
      await act(async () => {
        release(jsonResponse({ error: "unavailable" }, 503));
        await flushMicrotasks();
      });
      expect(result.current.syncError).not.toBeNull();
      expect(shape()).toEqual(retained);
      await act(async () => {
        // 次の再読は成功するが X はまだ来ない。失敗のため false になったわけではない。
        expect(await session.probe("own", "confirmed", signal)).toBe(false);
      });
      expect(result.current.syncError).toBeNull();
      expect(result.current.pendingBodies).toBe(true);
      expect(shape()).toEqual(retained);
      expect(
        urls.some((u) => u.searchParams.get("visible_turn_seqs")?.split(",").includes("27")),
      ).toBe(false);
      const calls = urls.length;
      await act(async () => {
        emit();
        await flushMicrotasks();
      });
      expect(urls).toHaveLength(calls);

      if (finish === "adopt") {
        adopt = true;
        await act(async () => {
          expect(await result.current.syncNow()).toBe(true);
        });
        expect(shape()).toEqual([
          ["confirmed", "left"],
          ["confirmed", "own"],
          ["confirmed", "right"],
        ]);
        expect(result.current.displayState.rows[1]).toMatchObject({ message: actual });
        expect(result.current.pendingBodies).toBe(false);
      } else {
        phase = "local";
        await act(async () => {
          emit();
          await flushMicrotasks();
        });
        expect(shape()).toEqual(retained);
        phase = "empty";
        await act(async () => {
          emit();
          await flushMicrotasks();
        });
        expect(shape()).toEqual([
          ["confirmed", "left"],
          ["confirmed", "right"],
        ]);
        expect(result.current.pendingBodies).toBe(false);
        // 取消後に古い実確定だけ再通知されても、一度落とした表示を作り直さない。
        phase = "external";
        await act(async () => {
          emit();
          await flushMicrotasks();
        });
        expect(shape()).toEqual([
          ["confirmed", "left"],
          ["confirmed", "right"],
        ]);
      }
    },
  );

  it.each([null, 0, 1])("rechecks external confirmations once; reset size %s", async (size) => {
    vi.useFakeTimers();
    const engine = createTestEngine("external");
    const id = "conv-1";
    const old = makeMessage({ id: "obsolete", server_seq: 99, turn_seq: 99 });
    const fresh = makeMessage({ id: "fresh", server_seq: (size ?? 99) + 1, turn_seq: 7 });
    const read = engine.getConversationDisplay.bind(engine);
    vi.spyOn(engine, "getConversationDisplay").mockImplementation((key) => {
      const raw = read(key);
      return {
        ...raw,
        rows: [...raw.rows, localFixture("optimistic", false, 1), localFixture("fresh", true, 2)],
      };
    });
    let emit!: () => void;
    vi.spyOn(engine, "subscribeConversation").mockImplementation((conversationId, listener) => {
      emit = () => listener(engine.getConversationDisplay(conversationId));
      return () => {};
    });
    const urls: URL[] = [];
    let changed = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input), "http://localhost");
      urls.push(url);
      const initial = urls.length === 1;
      const boundary = changed ? fresh.server_seq : initial ? 99 : (size ?? 99);
      const asked = url.searchParams.get("visible_turn_seqs")?.split(",").includes("7");
      return jsonResponse(
        makeSyncResponse({
          boundary_seq: boundary,
          applied_last_seq: boundary || null,
          reset_required: size !== null && urls.length === 2,
          messages: initial
            ? [old]
            : changed
              ? size === null
                ? []
                : [fresh]
              : size === 1
                ? [makeMessage()]
                : [],
          job_snapshot:
            changed && asked
              ? [makeJob({ message_id: "fresh", turn_seq: 7, status: "completed" })]
              : [],
          thread_reply_counts: changed
            ? [{ root_message_id: "fresh", conversation_id: "child", reply_count: 4 }]
            : [],
        }),
      );
    });
    const { result } = renderSyncHook(engine, id);
    await act(async () => {
      await flushMicrotasks();
    });
    const saved = { key: "same", offset: -42 };
    conversationSessionStore.setThreadPosition(id, saved);
    if (size !== null) {
      await act(async () => {
        await result.current.syncNow();
      });
      expect(conversationSessionStore.getThreadPosition(id)).toBeUndefined();
    }
    const count = urls.length;
    await act(async () => {
      emit();
      emit();
      await flushMicrotasks();
    });
    expect(urls).toHaveLength(count);
    changed = true;
    await act(async () => {
      engine.applyConfirmedMessages(id, [fresh], fresh.server_seq);
      emit();
      emit();
      await flushMicrotasks();
    });
    const state = result.current;
    expect(urls).toHaveLength(count + 1);
    expect(urls.at(-1)?.searchParams.get("after_seq")).toBe(String(size ?? fresh.server_seq));
    expect(
      state.displayState.rows
        .filter((row) => row.kind === "confirmed")
        .map((row) => row.message_id),
    ).toEqual([...(size === null ? ["obsolete"] : size === 1 ? ["msg-1"] : []), "fresh"]);
    expect(
      state.displayState.rows
        .filter((row) => row.kind === "local")
        .map((row) => [row.message_id, row.kind === "local" && row.is_conflict_separate]),
    ).toEqual([
      ["optimistic", false],
      ["fresh", true],
    ]);
    expect(state.displayState.cursor_seq).toBe(fresh.server_seq);
    expect(state.jobSnapshots[0]?.message_id).toBe("fresh");
    expect(state.threadReplyCounts.fresh?.reply_count).toBe(4);
    if (size === null) expect(conversationSessionStore.getThreadPosition(id)).toEqual(saved);
    conversationSessionStore.clearThreadPosition(id);
    await act(async () => {
      emit();
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(urls).toHaveLength(count + 1);
  });

  it("does not publish a partial page or report success for stalled paging; continues after 50", async () => {
    const engine = createTestEngine("paging");
    let mode = "base";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const after = Number(
        new URL(String(input), "http://localhost").searchParams.get("after_seq"),
      );
      if (mode === "stall")
        return jsonResponse(makeSyncResponse({ has_more: true, applied_last_seq: after }));
      if (mode === "fault" && after === 2) return jsonResponse({}, 503);
      const next = after + 1;
      const end = mode === "base" ? 1 : 52;
      return jsonResponse(
        makeSyncResponse({
          messages: [makeMessage({ id: String(next), server_seq: next })],
          job_snapshot: [makeJob({ job_id: String(next) })],
          applied_last_seq: next,
          boundary_seq: end,
          has_more: next < end,
        }),
      );
    });
    const { result } = renderSyncHook(engine, "conv-1");
    await act(async () => {
      await flushMicrotasks();
    });
    for (mode of ["fault", "stall"]) {
      await act(async () => {
        expect(await result.current.syncNow()).toBe(false);
      });
      expect(result.current.hasCaughtUpToBoundary).toBe(false);
      expect(result.current.displayState.cursor_seq).toBe(1);
      expect(result.current.jobSnapshots[0]?.job_id).toBe("1");
    }
    mode = "ok";
    await act(async () => {
      expect(await result.current.syncNow()).toBe(true);
    });
    expect(result.current.displayState.rows).toHaveLength(52);
    expect(result.current.displayState.cursor_seq).toBe(52);
    expect(result.current.hasCaughtUpToBoundary).toBe(true);
  });

  it("uses a single flight and a single completion owner across simultaneous displays", async () => {
    const engine = createTestEngine("parallel");
    let resolve!: (value: Response) => void;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    const main = renderSyncHook(engine, "conv-1");
    const mini = renderSyncHook(engine, "conv-1");
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolve(jsonResponse(makeSyncResponse({ job_snapshot: [makeJob({ status: "running" })] })));
      await flushMicrotasks();
    });
    await act(async () => {
      const done = mini.result.current.syncNow();
      resolve(jsonResponse(makeSyncResponse({ job_snapshot: [makeJob({ status: "completed" })] })));
      await done;
    });
    expect(main.result.current.completedNotices).toHaveLength(1);
    expect(mini.result.current.completedNotices).toHaveLength(0);
    act(() => main.result.current.dismissCompletedNotice("job-1"));
    main.unmount();
    expect(mini.result.current.completedNotices).toHaveLength(0);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("an aborted owner cannot erase or overlap the next owner after reopening", async () => {
    const engine = createTestEngine("late");
    let release!: (value: Response) => void;
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          }),
      )
      .mockImplementation(async () => jsonResponse(makeSyncResponse()));
    const first = renderSyncHook(engine, "conv-1");
    first.unmount();
    const second = renderSyncHook(engine, "conv-1");
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      release(
        jsonResponse(
          makeSyncResponse({ messages: [makeMessage()], applied_last_seq: 1, boundary_seq: 1 }),
        ),
      );
      await flushMicrotasks(30);
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(second.result.current.displayState.rows).toEqual([]);
    expect(second.result.current.isSyncing).toBe(false);
  });

  it("keeps retrying a delayed body without online, then stops when the body arrives", async () => {
    vi.useFakeTimers();
    const engine = createTestEngine("late-body");
    let reads = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      reads++;
      const arrived = reads === 4;
      return jsonResponse(
        makeSyncResponse({
          boundary_seq: arrived ? 1 : 0,
          applied_last_seq: arrived ? 1 : null,
          messages: arrived
            ? [makeMessage({ id: "body", sender_type: "ai_member", delivery_status: "completed" })]
            : [],
          job_snapshot: [makeJob({ status: "completed", result_message_id: "body" })],
        }),
      );
    });
    const { result } = renderSyncHook(engine, "conv-1");
    await act(async () => {
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(reads).toBe(4);
    expect(result.current.displayState.rows[0]?.message_id).toBe("body");
    expect(result.current.pendingBodies).toBe(false);
  });

  it("does not use reads started before a job mutation, unchanged or absent snapshots as proof", async () => {
    const engine = createTestEngine("mutation");
    let releases!: () => void;
    let phase = 0;
    const before = makeJob({ status: "waiting_approval" });
    const after = makeJob({ status: "cancelled", updated_at: "2026-12-15T23:59:00.000Z" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const capture = ++phase;
      if (capture === 2)
        await new Promise<void>((resolve) => {
          releases = resolve;
        });
      return jsonResponse(
        makeSyncResponse({
          job_snapshot: capture === 3 ? [] : [capture === 2 || capture > 4 ? after : before],
        }),
      );
    });
    const { result } = renderSyncHook(engine, "conv-1");
    await act(async () => {
      await flushMicrotasks();
    });
    const channel = conversationSession(engine, "conv-1");
    await act(async () => {
      const stale = result.current.syncNow();
      const mountedJob = result.current.jobSnapshots[0];
      if (!mountedJob) throw new Error("対象ジョブなし");
      const operation = channel.beginOperation(mountedJob, "reject");
      if (!operation) throw new Error("操作取得失敗");
      operation.finish({ kind: "unknown" });
      const recheck = result.current.syncNow();
      releases();
      await stale;
      expect(channel.snapshot().pendingOperations.has(before.job_id)).toBe(true);
      await recheck;
    });
    expect(result.current.pendingOperations.get(before.job_id)?.outcome).toEqual({
      kind: "unknown",
    });
    expect(result.current.jobSnapshots.find((job) => job.job_id === before.job_id)).toBeDefined();
    await act(async () => {
      await result.current.syncNow();
    });
    expect(channel.beginOperation(before, "reject")).toBeNull();
    await act(async () => {
      await result.current.syncNow();
    });
    expect(result.current.pendingOperations.size).toBe(0);
  });

  it("limits automatic body retries, makes unresolved state visible, and permits manual recovery", async () => {
    vi.useFakeTimers();
    let reads = 0,
      arrived = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      reads++;
      return jsonResponse(
        makeSyncResponse({
          job_snapshot: [makeJob({ status: "completed", result_message_id: "pending" })],
          messages: arrived ? [makeMessage({ id: "pending" })] : [],
          boundary_seq: arrived ? 1 : 0,
          applied_last_seq: arrived ? 1 : null,
        }),
      );
    });
    const { result } = renderSyncHook(createTestEngine("limit"), "conv-1");
    await act(async () => {
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(reads).toBe(7);
    expect(result.current.pendingBodies).toBe(true);
    expect(result.current.bodyReadActive).toBe(false);
    arrived = true;
    await act(async () => {
      await result.current.syncNow();
    });
    expect(result.current.pendingBodies).toBe(false);
  });

  // G4 R2 の閉鎖証跡（再レビュー 08f1 の残存必須1件）：新規 wire の公開4項目
  // （thread_kind／public_status／baton_limit_state／public_stages）が、実物の
  // 同期セッション経路（fetch → parse → session の threadReplyCounts）を通って
  // 保持・更新され、既存 UI の消費口（conversation-view と同じ scopedThreadInfo
  // の引数形）→ ThreadEntrance／LimitNotice まで届くことを通しで確認する。
  // あわせて、続く欠落（欄なしの再送）・一部更新・has_more ページング・
  // reset_required で古い上限／状態が残らないこと、古い親・子 ID では
  // 新メタが画面へ届かないことを同じ試験で比較する。
  it("R2 closure: public thread metadata flows from sync wire through the real session to the existing UI", async () => {
    const PARENT = "conv-1";
    const ROOT = "msg-root-1";
    const THREAD = "thread-1";
    const syncBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      conversation_id: PARENT,
      boundary_seq: 1,
      applied_last_seq: 1,
      has_more: false,
      reset_required: false,
      b9_revision: 0,
      messages: [],
      job_snapshot: [],
      summary: { needs_attention: false, auto_progressing: false },
      thread_reply_counts: [],
      ...overrides,
    });
    const fullWire = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      conversation_id: THREAD,
      root_message_id: ROOT,
      reply_count: 3,
      thread_kind: "orchestration",
      public_status: "running",
      baton_limit_state: "near",
      public_stages: [
        {
          member_id: "mem-ai-1",
          state: "running",
          duration_sec: 5,
          milestone_code: "checks_started",
        },
      ],
      ...overrides,
    });
    const bareWire = (replyCount: number): Record<string, unknown> => ({
      conversation_id: THREAD,
      root_message_id: ROOT,
      reply_count: replyCount,
    });

    let currentBody: Record<string, unknown> = syncBody({ thread_reply_counts: [fullWire()] });
    let queuedBodies: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.includes(`/api/v1/conversations/${PARENT}/sync`)) {
        return jsonResponse({}, 404);
      }
      const next = queuedBodies.shift();
      return jsonResponse(next ?? currentBody);
    });

    const { result } = renderSyncHook(createTestEngine("r2-closure"), PARENT);
    await act(async () => {
      await flushMicrotasks();
    });

    // 初回：4項目が実セッションの正本 threadReplyCounts に保持される。
    const stored1 = result.current.threadReplyCounts[ROOT];
    expect(stored1).toMatchObject({
      conversation_id: THREAD,
      root_message_id: ROOT,
      reply_count: 3,
      thread_kind: "orchestration",
      public_status: "running",
      baton_limit_state: "near",
    });
    expect(stored1?.public_stages).toEqual([
      { member_id: "mem-ai-1", state: "running", duration_sec: 5, fact: "checks_started" },
    ]);

    // 既存 UI の消費口（conversation-view と同じ引数形）を通して画面部品まで届く。
    const fresh = result.current.hasCaughtUpToBoundary && result.current.syncError === null;
    const scoped1 = scopedThreadInfo(stored1, PARENT, ROOT, THREAD, fresh);
    if (!scoped1) throw Error("scoped1");
    const entrance = render(
      <>
        <ThreadEntrance
          info={scoped1}
          selected={false}
          title="設計"
          previews={{ items: [], status: "pending" }}
          toggle={() => {}}
        />
        <LimitNotice state={scoped1.baton_limit_state} />
      </>,
    );
    expect(entrance.container.querySelector(".cv-autonomous")).not.toBeNull();
    expect(screen.getByText("試験を開始")).toBeVisible();
    expect(screen.getByText(/バトン上限に近づいています/)).toBeVisible();
    // 古い親・子 ID では新メタは画面へ届かない（null）。
    expect(scopedThreadInfo(stored1, PARENT, "another-root", THREAD, fresh)).toBeNull();
    expect(scopedThreadInfo(stored1, PARENT, ROOT, "another-child", fresh)).toBeNull();

    // 一部更新：上限 near→reached、状態 running→waiting_approval へ置き換わる。
    currentBody = syncBody({
      boundary_seq: 2,
      applied_last_seq: 2,
      thread_reply_counts: [
        fullWire({
          reply_count: 4,
          public_status: "waiting_approval",
          baton_limit_state: "reached",
          public_stages: [
            {
              member_id: "mem-ai-1",
              state: "waiting_approval",
              duration_sec: 9,
              milestone_code: "checks_started",
            },
          ],
        }),
      ],
    });
    await act(async () => {
      await result.current.syncNow();
    });
    const stored2 = result.current.threadReplyCounts[ROOT];
    expect(stored2).toMatchObject({
      reply_count: 4,
      thread_kind: "orchestration",
      public_status: "waiting_approval",
      baton_limit_state: "reached",
    });
    const scoped2 = scopedThreadInfo(stored2, PARENT, ROOT, THREAD, true);
    entrance.rerender(<LimitNotice state={scoped2?.baton_limit_state} />);
    expect(screen.getByText(/バトン上限に達しました/)).toBeVisible();
    entrance.unmount();

    // 欠落：欄なしのエントリが届くと、古い上限／状態は残らない（件数だけ残る）。
    currentBody = syncBody({
      boundary_seq: 3,
      applied_last_seq: 3,
      thread_reply_counts: [bareWire(5)],
    });
    await act(async () => {
      await result.current.syncNow();
    });
    const stored3 = result.current.threadReplyCounts[ROOT];
    expect(stored3).toMatchObject({
      conversation_id: THREAD,
      root_message_id: ROOT,
      reply_count: 5,
    });
    expect(stored3?.thread_kind).toBeUndefined();
    expect(stored3?.public_status).toBeUndefined();
    expect(stored3?.baton_limit_state).toBeUndefined();
    expect(stored3?.public_stages).toBeUndefined();
    const cleared = render(<LimitNotice state={stored3?.baton_limit_state} />);
    expect(screen.queryByText(/バトン上限/)).toBeNull();
    cleared.unmount();

    // has_more ページング：中間ページの値は確定せず、最終ページの値だけが残る。
    queuedBodies = [
      syncBody({
        boundary_seq: 5,
        applied_last_seq: 4,
        has_more: true,
        thread_reply_counts: [fullWire({ reply_count: 99 })],
      }),
      syncBody({
        boundary_seq: 5,
        applied_last_seq: 5,
        thread_reply_counts: [
          fullWire({ reply_count: 6, public_status: "completed", baton_limit_state: "reached" }),
        ],
      }),
    ];
    await act(async () => {
      await result.current.syncNow();
    });
    expect(queuedBodies).toHaveLength(0);
    expect(result.current.threadReplyCounts[ROOT]).toMatchObject({
      reply_count: 6,
      public_status: "completed",
      baton_limit_state: "reached",
    });

    // reset_required：再構成後の応答に無い root は、正本から消える。
    queuedBodies = [
      syncBody({ boundary_seq: 6, applied_last_seq: null, reset_required: true }),
      syncBody({ boundary_seq: 6, applied_last_seq: 6, thread_reply_counts: [] }),
    ];
    await act(async () => {
      await result.current.syncNow();
    });
    expect(queuedBodies).toHaveLength(0);
    expect(result.current.threadReplyCounts[ROOT]).toBeUndefined();
    expect(result.current.threadReplyCounts).toEqual({});
  });

  // --- B9 表示リビジョン採否規則 ---
  const rawSyncBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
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
  });

  it("B9 (a): uses the minimum b9_revision across all pages of a full read (including lower minimum on rebuild)", async () => {
    const engine = createTestEngine("b9-min");
    const requestedAfterSeqs: number[] = [];
    const queue: Record<string, unknown>[] = [
      // 初回全件読み: [9, 5, 8] -> 最小値 5 を保持（最終ページ 8 ではない）
      rawSyncBody({
        boundary_seq: 3,
        applied_last_seq: 1,
        has_more: true,
        b9_revision: 9,
        messages: [makeMessage({ id: "m1", server_seq: 1, turn_seq: 1 })],
      }),
      rawSyncBody({
        boundary_seq: 3,
        applied_last_seq: 2,
        has_more: true,
        b9_revision: 5,
        messages: [makeMessage({ id: "m2", server_seq: 2, turn_seq: 2 })],
      }),
      rawSyncBody({
        boundary_seq: 3,
        applied_last_seq: 3,
        has_more: false,
        b9_revision: 8,
        messages: [makeMessage({ id: "m3", server_seq: 3, turn_seq: 3 })],
      }),
      // 増分: 最小値 5 と一致 -> 通常採用（再構成なし）
      rawSyncBody({
        boundary_seq: 4,
        applied_last_seq: 4,
        has_more: false,
        b9_revision: 5,
        messages: [makeMessage({ id: "m4", server_seq: 4, turn_seq: 4 })],
      }),
      // 増分: 最終ページ値 8 (> 保持値 5) -> 増分は採用せず再構成を挟む
      rawSyncBody({
        boundary_seq: 5,
        applied_last_seq: 5,
        has_more: false,
        b9_revision: 8,
        messages: [makeMessage({ id: "m5-stale", server_seq: 5, turn_seq: 5 })],
      }),
      // 再構成: [7, 4] -> より小さい完全な最小値 4 で保持値を更新
      rawSyncBody({
        boundary_seq: 4,
        applied_last_seq: 2,
        has_more: true,
        b9_revision: 7,
        messages: [
          makeMessage({ id: "m1", server_seq: 1, turn_seq: 1 }),
          makeMessage({ id: "m2", server_seq: 2, turn_seq: 2 }),
        ],
      }),
      rawSyncBody({
        boundary_seq: 4,
        applied_last_seq: 4,
        has_more: false,
        b9_revision: 4,
        messages: [
          makeMessage({ id: "m3", server_seq: 3, turn_seq: 3 }),
          makeMessage({ id: "m4", server_seq: 4, turn_seq: 4 }),
        ],
      }),
      // 増分: 4 と一致 -> 再構成なし・通常採用
      rawSyncBody({
        boundary_seq: 5,
        applied_last_seq: 5,
        has_more: false,
        b9_revision: 4,
        messages: [makeMessage({ id: "m5-ok", server_seq: 5, turn_seq: 5 })],
      }),
    ];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input), "http://127.0.0.1");
      requestedAfterSeqs.push(Number(url.searchParams.get("after_seq")));
      const next = queue.shift();
      if (!next) throw new Error("unexpected fetch");
      return jsonResponse(next);
    });

    const { result } = renderSyncHook(engine, "conv-1");
    await act(async () => {
      await flushMicrotasks();
    });
    expect(requestedAfterSeqs).toEqual([0, 1, 2]);
    expect(result.current.displayState.cursor_seq).toBe(3);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(["m1", "m2", "m3"]);

    // 5 との増分はそのまま採用
    await act(async () => {
      expect(await result.current.syncNow()).toBe(true);
    });
    expect(requestedAfterSeqs).toEqual([0, 1, 2, 3]);
    expect(result.current.displayState.cursor_seq).toBe(4);

    // 8 (> 5) は再構成を 1 回挟み、m5-stale は採用されず、新しい保持値は 4 になる
    await act(async () => {
      expect(await result.current.syncNow()).toBe(true);
    });
    expect(requestedAfterSeqs).toEqual([0, 1, 2, 3, 4, 0, 2]);
    expect(result.current.displayState.cursor_seq).toBe(4);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual([
      "m1",
      "m2",
      "m3",
      "m4",
    ]);

    // 4 との増分はそのまま採用（保持値が 4 に更新されていることの確認）
    await act(async () => {
      expect(await result.current.syncNow()).toBe(true);
    });
    expect(requestedAfterSeqs).toEqual([0, 1, 2, 3, 4, 0, 2, 4]);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual([
      "m1",
      "m2",
      "m3",
      "m4",
      "m5-ok",
    ]);
  });

  it("B9 (b): treats invalid b9_revision as missing in parser and rejects full/incremental reads with missing or invalid page revision", async () => {
    const badValues: unknown[] = [
      undefined,
      null,
      "",
      "7",
      -1,
      0.1,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      false,
      {},
      [],
    ];
    for (const bad of badValues) {
      const body = rawSyncBody();
      if (bad !== undefined) body.b9_revision = bad;
      const parsed = parseConversationSyncResponse(body);
      expect(parsed).not.toBeNull();
      if (!parsed) throw new Error("expected parsed sync response");
      expect(parsed.b9_revision).toBeUndefined();
      expect(Object.hasOwn(parsed, "b9_revision")).toBe(false);
    }
    expect(parseConversationSyncResponse(rawSyncBody({ b9_revision: 0 }))?.b9_revision).toBe(0);
    expect(
      parseConversationSyncResponse(rawSyncBody({ b9_revision: Number.MAX_SAFE_INTEGER }))
        ?.b9_revision,
    ).toBe(Number.MAX_SAFE_INTEGER);

    // 複数ページのうち 1 ページでも欠落・不正なら候補全体を採用しない
    const engine = createTestEngine("b9-invalid");
    let queue: Record<string, unknown>[] = [
      // 初回全件読み: 2 ページ目が欠落
      rawSyncBody({
        boundary_seq: 2,
        applied_last_seq: 1,
        has_more: true,
        b9_revision: 7,
        messages: [makeMessage({ id: "m1", server_seq: 1, turn_seq: 1 })],
      }),
      rawSyncBody({
        boundary_seq: 2,
        applied_last_seq: 2,
        has_more: false,
        messages: [makeMessage({ id: "m2", server_seq: 2, turn_seq: 2 })],
      }),
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const next = queue.shift();
      if (!next) throw new Error("unexpected fetch");
      return jsonResponse(next);
    });

    const { result } = renderSyncHook(engine, "conv-1");
    await act(async () => {
      await flushMicrotasks();
    });
    expect(result.current.hasLoadedOnce).toBe(false);
    expect(result.current.displayState.cursor_seq).toBe(0);
    expect(result.current.displayState.rows).toEqual([]);
    expect(result.current.hasCaughtUpToBoundary).toBe(false);

    // 正常な初回読み（b9_revision: 7）で確定
    queue = [
      rawSyncBody({
        boundary_seq: 1,
        applied_last_seq: 1,
        has_more: false,
        b9_revision: 7,
        messages: [makeMessage({ id: "m1", server_seq: 1, turn_seq: 1 })],
      }),
    ];
    await act(async () => {
      expect(await result.current.syncNow()).toBe(true);
    });
    expect(result.current.displayState.cursor_seq).toBe(1);

    // 増分読み: 2 ページ目が不正値（-1 / "7"）でも候補を採用せず、保持値 7 を維持
    for (const bad of [-1, "7", 0.5, null]) {
      queue = [
        rawSyncBody({
          boundary_seq: 3,
          applied_last_seq: 2,
          has_more: true,
          b9_revision: 7,
          messages: [makeMessage({ id: "m2-bad", server_seq: 2, turn_seq: 2 })],
        }),
        rawSyncBody({
          boundary_seq: 3,
          applied_last_seq: 3,
          has_more: false,
          b9_revision: bad,
          messages: [makeMessage({ id: "m3-bad", server_seq: 3, turn_seq: 3 })],
        }),
      ];
      await act(async () => {
        expect(await result.current.syncNow()).toBe(false);
      });
      expect(result.current.displayState.cursor_seq).toBe(1);
      expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(["m1"]);
      expect(result.current.hasCaughtUpToBoundary).toBe(false);
    }

    // 保持値 7 が壊れていないので、同じ 7 の増分は引き続き採用される
    queue = [
      rawSyncBody({
        boundary_seq: 2,
        applied_last_seq: 2,
        has_more: false,
        b9_revision: 7,
        messages: [makeMessage({ id: "m2-ok", server_seq: 2, turn_seq: 2 })],
      }),
    ];
    await act(async () => {
      expect(await result.current.syncNow()).toBe(true);
    });
    expect(result.current.displayState.cursor_seq).toBe(2);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(["m1", "m2-ok"]);
  });

  it("B9 (c): triggers exactly one full rebuild when any incremental page revision exceeds held revision", async () => {
    for (const [label, incPages] of [
      ["single higher", [8]],
      ["mixed [7, 8]", [7, 8]],
      ["mixed [8, 7]", [8, 7]],
    ] as const) {
      const engine = createTestEngine(`b9-higher-${label}`);
      const requestedAfterSeqs: number[] = [];
      const queue: Record<string, unknown>[] = [
        rawSyncBody({
          boundary_seq: 1,
          applied_last_seq: 1,
          has_more: false,
          b9_revision: 7,
          messages: [makeMessage({ id: "m1", server_seq: 1, turn_seq: 1 })],
        }),
        ...incPages.map((rev, idx) =>
          rawSyncBody({
            boundary_seq: 1 + incPages.length,
            applied_last_seq: 2 + idx,
            has_more: idx < incPages.length - 1,
            b9_revision: rev,
            messages: [
              makeMessage({
                id: `inc-${idx}`,
                server_seq: 2 + idx,
                turn_seq: 2 + idx,
              }),
            ],
          }),
        ),
        // 再構成応答
        rawSyncBody({
          boundary_seq: 2,
          applied_last_seq: 2,
          has_more: false,
          b9_revision: 8,
          messages: [
            makeMessage({ id: "m1-rebuilt", server_seq: 1, turn_seq: 1 }),
            makeMessage({ id: "m2-rebuilt", server_seq: 2, turn_seq: 2 }),
          ],
        }),
      ];

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = new URL(String(input), "http://127.0.0.1");
        requestedAfterSeqs.push(Number(url.searchParams.get("after_seq")));
        const next = queue.shift();
        if (!next) throw new Error(`unexpected fetch (${label})`);
        return jsonResponse(next);
      });

      const { result } = renderSyncHook(engine, "conv-1");
      await act(async () => {
        await flushMicrotasks();
      });
      await act(async () => {
        expect(await result.current.syncNow()).toBe(true);
      });
      // 初回 0 -> 増分 1.. -> 再構成 0（1 回だけ）
      expect(requestedAfterSeqs.filter((seq) => seq === 0)).toHaveLength(2);
      expect(requestedAfterSeqs[requestedAfterSeqs.length - 1]).toBe(0);
      expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual([
        "m1-rebuilt",
        "m2-rebuilt",
      ]);
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it("B9 (d): rejects incremental reads when any page revision is lower than held revision and defers next sync to rebuild", async () => {
    for (const [label, incPages] of [
      ["single lower", [6]],
      ["mixed [7, 6]", [7, 6]],
      ["mixed [6, 7]", [6, 7]],
    ] as const) {
      const engine = createTestEngine(`b9-lower-${label}`);
      const requestedAfterSeqs: number[] = [];
      const queue: Record<string, unknown>[] = [
        rawSyncBody({
          boundary_seq: 1,
          applied_last_seq: 1,
          has_more: false,
          b9_revision: 7,
          messages: [makeMessage({ id: "m1", server_seq: 1, turn_seq: 1 })],
        }),
        ...incPages.map((rev, idx) =>
          rawSyncBody({
            boundary_seq: 1 + incPages.length,
            applied_last_seq: 2 + idx,
            has_more: idx < incPages.length - 1,
            b9_revision: rev,
            messages: [
              makeMessage({
                id: `low-${idx}`,
                server_seq: 2 + idx,
                turn_seq: 2 + idx,
              }),
            ],
          }),
        ),
        // 次の同期は再構成（after_seq=0）へ寄る
        rawSyncBody({
          boundary_seq: 1,
          applied_last_seq: 1,
          has_more: false,
          b9_revision: 6,
          messages: [makeMessage({ id: "m1-after-rebuild", server_seq: 1, turn_seq: 1 })],
        }),
      ];

      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const url = new URL(String(input), "http://127.0.0.1");
        requestedAfterSeqs.push(Number(url.searchParams.get("after_seq")));
        const next = queue.shift();
        if (!next) throw new Error(`unexpected fetch (${label})`);
        return jsonResponse(next);
      });

      const { result } = renderSyncHook(engine, "conv-1");
      await act(async () => {
        await flushMicrotasks();
      });
      await act(async () => {
        expect(await result.current.syncNow()).toBe(false);
      });
      expect(result.current.hasCaughtUpToBoundary).toBe(false);
      expect(result.current.displayState.cursor_seq).toBe(1);
      expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(["m1"]);

      await act(async () => {
        expect(await result.current.syncNow()).toBe(true);
      });
      expect(requestedAfterSeqs[requestedAfterSeqs.length - 1]).toBe(0);
      expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual([
        "m1-after-rebuild",
      ]);
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it("B9 (e): does not advance display or held revision while a rebuild fails or is incomplete", async () => {
    const engine = createTestEngine("b9-rebuild-fail");
    const requestedAfterSeqs: number[] = [];
    const queue: Array<Response> = [
      // 初回全件読み: b9_revision = 7
      jsonResponse(
        rawSyncBody({
          boundary_seq: 1,
          applied_last_seq: 1,
          has_more: false,
          b9_revision: 7,
          messages: [makeMessage({ id: "m1", server_seq: 1, turn_seq: 1 })],
        }),
      ),
      // 増分: 8 (> 7) -> 再構成へ
      jsonResponse(
        rawSyncBody({
          boundary_seq: 2,
          applied_last_seq: 2,
          has_more: false,
          b9_revision: 8,
          messages: [makeMessage({ id: "m2-unadopted", server_seq: 2, turn_seq: 2 })],
        }),
      ),
      // 再構成失敗 (503)
      jsonResponse({ error: "upstream_error", message: "再構成失敗" }, 503),
      // 次回の再構成も不正 revision で未採用
      jsonResponse(
        rawSyncBody({
          boundary_seq: 2,
          applied_last_seq: 2,
          has_more: false,
          b9_revision: -1,
          messages: [makeMessage({ id: "m2-invalid", server_seq: 2, turn_seq: 2 })],
        }),
      ),
      // ようやく有効な再構成が成功（b9_revision: 8）
      jsonResponse(
        rawSyncBody({
          boundary_seq: 2,
          applied_last_seq: 2,
          has_more: false,
          b9_revision: 8,
          messages: [
            makeMessage({ id: "m1", server_seq: 1, turn_seq: 1 }),
            makeMessage({ id: "m2-ok", server_seq: 2, turn_seq: 2 }),
          ],
        }),
      ),
      // 増分: 7（もし保持値が 7 のままなら採用されてしまうが、成功後は 8 に進んでいる）
      jsonResponse(
        rawSyncBody({
          boundary_seq: 3,
          applied_last_seq: 3,
          has_more: false,
          b9_revision: 7,
          messages: [makeMessage({ id: "m3-stale", server_seq: 3, turn_seq: 3 })],
        }),
      ),
    ];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input), "http://127.0.0.1");
      requestedAfterSeqs.push(Number(url.searchParams.get("after_seq")));
      const next = queue.shift();
      if (!next) throw new Error("unexpected fetch");
      return next;
    });

    const { result } = renderSyncHook(engine, "conv-1");
    await act(async () => {
      await flushMicrotasks();
    });
    expect(result.current.displayState.cursor_seq).toBe(1);

    // 503 で再構成失敗: 表示・カーソル・保持値は進まず、m2-unadopted も採用されない
    await act(async () => {
      expect(await result.current.syncNow()).toBe(false);
    });
    expect(requestedAfterSeqs).toEqual([0, 1, 0]);
    expect(result.current.displayState.cursor_seq).toBe(1);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(["m1"]);
    expect(result.current.hasCaughtUpToBoundary).toBe(false);

    // 不正 revision での再構成も不採用、引き続き after_seq=0 から再構成待ち
    await act(async () => {
      expect(await result.current.syncNow()).toBe(false);
    });
    expect(requestedAfterSeqs).toEqual([0, 1, 0, 0]);
    expect(result.current.displayState.cursor_seq).toBe(1);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(["m1"]);

    // 正常な再構成が成功して初めて表示・保持値が 8 に進む
    await act(async () => {
      expect(await result.current.syncNow()).toBe(true);
    });
    expect(requestedAfterSeqs).toEqual([0, 1, 0, 0, 0]);
    expect(result.current.displayState.cursor_seq).toBe(2);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(["m1", "m2-ok"]);

    // 保持値が 8 へ進んだため、7 の増分は小さい不一致で不採用
    await act(async () => {
      expect(await result.current.syncNow()).toBe(false);
    });
    expect(result.current.displayState.cursor_seq).toBe(2);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(["m1", "m2-ok"]);
  });

  it("B9 (f): does not adopt a non-zero delta as full when a new Session has unknown displayRevision, preserves existing display until reset full read completes", async () => {
    const engine = createTestEngine("b9-non-zero-initial");
    engine.applyConfirmedMessages(
      "conv-1",
      [makeMessage({ id: "m-existing", server_seq: 10, turn_seq: 1 })],
      10,
    );

    const requestedAfterSeqs: number[] = [];
    const queue: Record<string, unknown>[] = [
      // 新しい Session（displayRevision = null）でカーソル 10 からの差分応答だけを受信
      rawSyncBody({
        boundary_seq: 11,
        applied_last_seq: 11,
        has_more: false,
        b9_revision: 5,
        messages: [makeMessage({ id: "m-delta", server_seq: 11, turn_seq: 2 })],
      }),
      // 次の同期は reset により after_seq=0 から全件再読み取り（b9_revision = 5）
      rawSyncBody({
        boundary_seq: 11,
        applied_last_seq: 11,
        has_more: false,
        b9_revision: 5,
        messages: [
          makeMessage({ id: "m-existing", server_seq: 10, turn_seq: 1 }),
          makeMessage({ id: "m-delta", server_seq: 11, turn_seq: 2 }),
        ],
      }),
      // 基準確立後: 保持値 5 と一致する増分は採用
      rawSyncBody({
        boundary_seq: 12,
        applied_last_seq: 12,
        has_more: false,
        b9_revision: 5,
        messages: [makeMessage({ id: "m-inc-ok", server_seq: 12, turn_seq: 3 })],
      }),
      // 基準確立後: 保持値 5 より小さい増分は不採用
      rawSyncBody({
        boundary_seq: 13,
        applied_last_seq: 13,
        has_more: false,
        b9_revision: 4,
        messages: [makeMessage({ id: "m-inc-stale", server_seq: 13, turn_seq: 4 })],
      }),
    ];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input), "http://127.0.0.1");
      requestedAfterSeqs.push(Number(url.searchParams.get("after_seq")));
      const next = queue.shift();
      if (!next) throw new Error("unexpected fetch");
      return jsonResponse(next);
    });

    const { result } = renderSyncHook(engine, "conv-1");
    await act(async () => {
      await flushMicrotasks();
    });

    // 差分だけの観測は full 候補として採用されず、既存表示と未確認状態を保全する
    expect(requestedAfterSeqs).toEqual([10]);
    expect(result.current.hasLoadedOnce).toBe(false);
    expect(result.current.hasCaughtUpToBoundary).toBe(false);
    expect(result.current.lastFetchedAt).toBeNull();
    expect(result.current.lastFetchedAtMs).toBeNull();
    expect(result.current.syncError).not.toBeNull();
    expect(result.current.displayState.cursor_seq).toBe(10);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(["m-existing"]);

    // 次の同期は reset 経路で after_seq=0 から全件取得し、完了して初めて基準が確立する
    await act(async () => {
      expect(await result.current.syncNow()).toBe(true);
    });
    expect(requestedAfterSeqs).toEqual([10, 0]);
    expect(result.current.hasLoadedOnce).toBe(true);
    expect(result.current.hasCaughtUpToBoundary).toBe(true);
    expect(result.current.lastFetchedAt).not.toBeNull();
    expect(result.current.lastFetchedAtMs).not.toBeNull();
    expect(result.current.syncError).toBeNull();
    expect(result.current.displayState.cursor_seq).toBe(11);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual([
      "m-existing",
      "m-delta",
    ]);

    // 基準確立後の増分採否（5 一致は採用、4 不一致は不採用）
    await act(async () => {
      expect(await result.current.syncNow()).toBe(true);
    });
    expect(result.current.displayState.cursor_seq).toBe(12);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual([
      "m-existing",
      "m-delta",
      "m-inc-ok",
    ]);

    await act(async () => {
      expect(await result.current.syncNow()).toBe(false);
    });
    expect(result.current.displayState.cursor_seq).toBe(12);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual([
      "m-existing",
      "m-delta",
      "m-inc-ok",
    ]);
  });

  it("B9 (g): re-fetches from after_seq=0 on reset_required with boundary_seq=0 and adopts the empty full candidate", async () => {
    const engine = createTestEngine("b9-reset-empty-boundary");
    const requestedAfterSeqs: number[] = [];
    const queue: Record<string, unknown>[] = [
      // 初回読み取りで確定行とカーソル 99、基準 b9_revision=5 を確立
      rawSyncBody({
        boundary_seq: 99,
        applied_last_seq: 99,
        has_more: false,
        reset_required: false,
        b9_revision: 5,
        messages: [makeMessage({ id: "old", server_seq: 99, turn_seq: 1 })],
        job_snapshot: [makeJob({ job_id: "old-job", status: "completed" })],
        thread_reply_counts: [{ conversation_id: "child", root_message_id: "old", reply_count: 1 }],
      }),
      // カーソル 99 からの読み取りが会話切り詰め（boundary_seq=0）の reset_required を返す
      rawSyncBody({
        boundary_seq: 0,
        applied_last_seq: null,
        has_more: false,
        reset_required: true,
        b9_revision: 5,
        messages: [],
      }),
      // 同じ syncNow 内の after_seq=0 取り直し応答（空の完全候補）
      rawSyncBody({
        boundary_seq: 0,
        applied_last_seq: null,
        has_more: false,
        reset_required: false,
        b9_revision: 5,
        messages: [],
      }),
    ];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input), "http://127.0.0.1");
      requestedAfterSeqs.push(Number(url.searchParams.get("after_seq")));
      const next = queue.shift();
      if (!next) throw new Error("unexpected fetch");
      return jsonResponse(next);
    });

    const { result } = renderSyncHook(engine, "conv-1");
    await act(async () => {
      await flushMicrotasks();
    });
    expect(requestedAfterSeqs).toEqual([0]);
    expect(result.current.displayState.cursor_seq).toBe(99);
    expect(result.current.displayState.rows.map((r) => r.message_id)).toEqual(["old"]);

    await act(async () => {
      expect(await result.current.syncNow()).toBe(true);
    });
    expect(requestedAfterSeqs).toEqual([0, 99, 0]);
    expect(result.current.displayState.rows).toEqual([]);
    expect(result.current.displayState.cursor_seq).toBe(0);
    expect(result.current.jobSnapshots).toEqual([]);
    expect(result.current.threadReplyCounts).toEqual({});
    expect(result.current.syncError).toBeNull();
  });
});

describe("WebSyncClient single instance between OutboxProvider and Session (R1)", () => {
  beforeEach(() => {
    getSharedWebSyncClient().disconnect();
  });

  afterEach(() => {
    cleanup();
    getSharedWebSyncClient().disconnect();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("disconnecting the OutboxProvider client closes the WebSocket owned by Session", async () => {
    vi.useFakeTimers();
    vi.stubEnv("VITE_WEB_SYNC_MODE", "shadow");

    const sockets: Array<{ closeCalls: number; readyState: number }> = [];
    class FakeWebSocket {
      readyState = 1;
      closeCalls = 0;
      constructor(_url: string) {
        sockets.push(this);
      }
      addEventListener(): void {}
      removeEventListener(): void {}
      send(): void {}
      close(): void {
        this.closeCalls += 1;
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonResponse(makeSyncResponse()));

    const engine = createTestEngine("r1-single-instance");
    const providerClientRef: { current: WebSyncClient | null } = { current: null };

    const { unmount } = render(
      <OutboxProvider engine={engine}>
        <R1SessionProbe sink={providerClientRef} conversationId="conv-r1" />
      </OutboxProvider>,
    );

    await act(async () => {
      await flushMicrotasks();
    });

    expect(providerClientRef.current).not.toBeNull();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.closeCalls).toBe(0);

    providerClientRef.current!.disconnect();
    expect(sockets[0]?.closeCalls).toBe(1);
    expect(sockets[0]?.readyState).toBe(3);

    unmount();
    await act(async () => {
      vi.runAllTimers();
    });
    engine.stop();
  });

  it("tracks shared client generation turnover and shares the new generation with a subsequent Session", async () => {
    vi.useFakeTimers();
    vi.stubEnv("VITE_WEB_SYNC_MODE", "shadow");

    const sockets: Array<{ closeCalls: number; readyState: number }> = [];
    class FakeWebSocket {
      readyState = 1;
      closeCalls = 0;
      constructor(_url: string) {
        sockets.push(this);
      }
      addEventListener(): void {}
      removeEventListener(): void {}
      send(): void {}
      close(): void {
        this.closeCalls += 1;
        this.readyState = 3;
      }
    }
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonResponse(makeSyncResponse()));

    const engine = createTestEngine("r1b-generation-turnover");
    const latestProviderClient: { current: WebSyncClient | null } = { current: null };

    const { rerender, unmount } = render(
      <OutboxProvider engine={engine}>
        <R1SessionProbe sink={latestProviderClient} conversationId="conv-r1b-1" />
      </OutboxProvider>,
    );

    await act(async () => {
      await flushMicrotasks();
    });

    const firstClient = latestProviderClient.current;
    expect(firstClient).not.toBeNull();
    expect(firstClient).toBe(getSharedWebSyncClient());
    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.closeCalls).toBe(0);

    // マウントしたまま disconnect() で世代を交代させる。
    await act(async () => {
      firstClient!.disconnect();
      await flushMicrotasks();
    });

    expect(sockets[0]?.closeCalls).toBe(1);
    expect(sockets[0]?.readyState).toBe(3);

    const secondClient = latestProviderClient.current;
    expect(secondClient).not.toBeNull();
    expect(secondClient).not.toBe(firstClient);
    expect(secondClient).toBe(getSharedWebSyncClient());

    // 交代後の状態で新しく作られた Session の push 実体が context 値と同一であること。
    rerender(
      <OutboxProvider engine={engine}>
        <R1SessionProbe sink={latestProviderClient} conversationId="conv-r1b-2" />
      </OutboxProvider>,
    );

    await act(async () => {
      await flushMicrotasks();
    });

    expect(latestProviderClient.current).toBe(secondClient);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.closeCalls).toBe(0);

    secondClient!.disconnect();
    expect(sockets[1]?.closeCalls).toBe(1);
    expect(sockets[1]?.readyState).toBe(3);

    unmount();
    await act(async () => {
      vi.runAllTimers();
    });
    engine.stop();
  });
});

describe("live_progress overlay and reconciliation (単位C)", () => {
  type LiveAwareJob = SyncJobSnapshot & {
    readonly live_generation?: number | null;
    readonly live_seq?: number | null;
    readonly job_generation?: number | null;
  };
  type FakeSocketHandler = (ev: { data?: string }) => void;

  class LiveFakeWebSocket {
    static instances: LiveFakeWebSocket[] = [];
    readyState = 0;
    sent: string[] = [];
    private handlers = new Map<string, Set<FakeSocketHandler>>();

    constructor(_url: string) {
      LiveFakeWebSocket.instances.push(this);
    }
    addEventListener(type: string, fn: FakeSocketHandler): void {
      if (!this.handlers.has(type)) this.handlers.set(type, new Set());
      this.handlers.get(type)?.add(fn);
    }
    removeEventListener(type: string, fn: FakeSocketHandler): void {
      this.handlers.get(type)?.delete(fn);
    }
    send(data: string): void {
      this.sent.push(data);
    }
    close(): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatch("close", {});
    }
    open(): void {
      this.readyState = 1;
      this.dispatch("open", {});
    }
    serverMessage(data: string): void {
      this.dispatch("message", { data });
    }
    serverClose(): void {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatch("close", {});
    }
    ackSubscribe(conversationId: string): void {
      const req = this.sent
        .filter((s) => s.startsWith("{"))
        .map((s) => JSON.parse(s) as Record<string, unknown>)
        .filter((f) => f.type === "subscribe" && f.conversation_id === conversationId)
        .at(-1);
      if (!req || typeof req.request_id !== "string") {
        throw new Error(`no subscribe frame for ${conversationId}`);
      }
      this.serverMessage(
        JSON.stringify({
          v: 1,
          type: "subscribed",
          request_id: req.request_id,
          conversation_id: conversationId,
          subscription_epoch: 1,
          subscriptions: [conversationId],
        }),
      );
    }
    sendLive(overrides: Partial<LiveProgressFrame> & Record<string, unknown> = {}): void {
      this.serverMessage(
        JSON.stringify({
          v: 1,
          type: "live_progress",
          conversation_id: "conv-live",
          job_id: "job-1",
          attempt_generation: 2,
          seq: 1,
          kind: "public_summary",
          phase: null,
          live_text: "調査中",
          updated_at: "2026-12-27T00:00:00.000Z",
          ...overrides,
        }),
      );
    }
    private dispatch(type: string, ev: { data?: string }): void {
      for (const fn of [...(this.handlers.get(type) ?? [])]) fn(ev);
    }
  }

  function makeLiveJob(overrides: Partial<LiveAwareJob> = {}): LiveAwareJob {
    return {
      ...makeJob({ job_id: "job-1", message_id: "msg-1", status: "running" }),
      job_generation: 2,
      live_generation: 2,
      live_seq: 1,
      live_phase: "確認中",
      live_summary: null,
      ...overrides,
    };
  }

  function makeLiveSyncResponse(
    jobs: readonly LiveAwareJob[],
    conversationId = "conv-live",
  ): ConversationSyncResponse {
    return makeSyncResponse({
      conversation_id: conversationId,
      job_snapshot: jobs as readonly SyncJobSnapshot[],
    });
  }

  const enginesToStop: OutboxEngine[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("VITE_WEB_SYNC_MODE", "primary");
    LiveFakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", LiveFakeWebSocket);
    getSharedWebSyncClient().disconnect();
  });

  afterEach(() => {
    cleanup();
    for (const engine of enginesToStop.splice(0)) {
      engine.stop();
    }
    getSharedWebSyncClient().disconnect();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function mountLiveSession(
    engine: OutboxEngine,
    conversationId = "conv-live",
    options?: { readonly visible?: boolean; readonly enabled?: boolean },
  ) {
    enginesToStop.push(engine);
    return renderHook(
      (props: { visible?: boolean; enabled?: boolean }) =>
        useConversationSyncSession(conversationId, props),
      {
        initialProps: options ?? { visible: true, enabled: true },
        wrapper: ({ children }) => (
          <OutboxTestWrapper engine={engine}>{children}</OutboxTestWrapper>
        ),
      },
    );
  }

  it("適用条件3点を満たす時だけオーバーレイが重なり、kind ごとに置換される（回復行なしでも表示可）", async () => {
    let responseJobs: LiveAwareJob[] = [
      makeLiveJob({
        job_generation: 2,
        live_generation: null,
        live_seq: null,
        live_phase: null,
        live_summary: null,
      }),
    ];
    vi.spyOn(conversationApi, "syncConversationApi").mockImplementation(async () =>
      makeLiveSyncResponse(responseJobs),
    );

    const engine = createTestEngine("live-overlay-apply");
    const { result } = mountLiveSession(engine);

    const ws = LiveFakeWebSocket.instances[0]!;
    ws.open();
    // ack 前に届くフレームは無視される
    ws.sendLive({ seq: 1, kind: "phase", phase: "早着", live_text: null });

    await act(async () => {
      ws.ackSubscribe("conv-live");
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_phase).toBeNull();
    expect(result.current.jobSnapshots[0]?.live_summary).toBeNull();

    // 回復行が無くても job_generation が一致する有効オーバーレイなら表示される
    await act(async () => {
      ws.sendLive({ seq: 1, kind: "phase", phase: "調査開始", live_text: null });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_phase).toBe("調査開始");
    expect(result.current.jobSnapshots[0]?.live_summary).toBeNull();

    // public_summary はスナップショット置換で phase を null に戻して要約を表示する
    await act(async () => {
      ws.sendLive({ seq: 2, kind: "public_summary", phase: null, live_text: "ログを確認中" });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_phase).toBeNull();
    expect(result.current.jobSnapshots[0]?.live_summary).toBe("ログを確認中");

    // 終端がスナップショットに現れたらオーバーレイを捨てて進捗を出さない
    responseJobs = [
      makeLiveJob({
        status: "completed",
        job_generation: 2,
        live_generation: 2,
        live_seq: 5,
        live_phase: "残り工程",
        live_summary: "残り要約",
      }),
    ];
    await act(async () => {
      await result.current.syncNow();
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.status).toBe("completed");
    expect(result.current.jobSnapshots[0]?.live_phase).toBeNull();
    expect(result.current.jobSnapshots[0]?.live_summary).toBeNull();

    // 終端後の遅着フレームでも復活しない
    await act(async () => {
      ws.sendLive({ seq: 6, kind: "public_summary", phase: null, live_text: "遅着要約" });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBeNull();
  });

  it("job_generation 不明または回復行・オーバーレイの世代不一致では進捗を表示しない", async () => {
    let responseJobs: LiveAwareJob[] = [
      makeLiveJob({
        job_generation: undefined,
        live_generation: 2,
        live_seq: 1,
        live_phase: "不明世代工程",
        live_summary: "不明世代要約",
      }),
    ];
    vi.spyOn(conversationApi, "syncConversationApi").mockImplementation(async () =>
      makeLiveSyncResponse(responseJobs),
    );

    const engine = createTestEngine("live-overlay-generation");
    const { result } = mountLiveSession(engine);

    const ws = LiveFakeWebSocket.instances[0]!;
    ws.open();
    await act(async () => {
      ws.ackSubscribe("conv-live");
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_phase).toBeNull();
    expect(result.current.jobSnapshots[0]?.live_summary).toBeNull();

    // 現在世代不明の間はオーバーレイも出さない
    await act(async () => {
      ws.sendLive({ attempt_generation: 2, seq: 1, live_text: "世代不明中" });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBeNull();

    // 現在世代が 3 になり、回復行が旧世代 2 のまま → どちらも表示しない
    responseJobs = [
      makeLiveJob({
        job_generation: 3,
        live_generation: 2,
        live_seq: 9,
        live_phase: "旧世代回復行",
        live_summary: "旧世代回復要約",
      }),
    ];
    await act(async () => {
      await result.current.syncNow();
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_phase).toBeNull();
    expect(result.current.jobSnapshots[0]?.live_summary).toBeNull();

    // 旧世代のオーバーレイは無視される
    await act(async () => {
      ws.sendLive({ attempt_generation: 2, seq: 10, live_text: "旧世代オーバーレイ" });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBeNull();

    // 新世代（3）のオーバーレイは seq 期待値がリセットされ、そのまま表示される
    await act(async () => {
      ws.sendLive({ attempt_generation: 3, seq: 1, live_text: "新世代進捗" });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBe("新世代進捗");
  });

  it("欠番で最新フレームを表示しつつ reconcile を1回発火し、逆行・重複は捨てる", async () => {
    const syncMock = vi.spyOn(conversationApi, "syncConversationApi").mockImplementation(async () =>
      makeLiveSyncResponse([
        makeLiveJob({
          job_generation: 2,
          live_generation: 2,
          live_seq: 1,
          live_phase: "初期工程",
          live_summary: null,
        }),
      ]),
    );

    const engine = createTestEngine("live-overlay-gap");
    const { result } = mountLiveSession(engine);

    const ws = LiveFakeWebSocket.instances[0]!;
    ws.open();
    await act(async () => {
      ws.ackSubscribe("conv-live");
      await flushMicrotasks();
    });
    expect(syncMock).toHaveBeenCalledTimes(1);

    // seq: 1 → 2（連番）：reconcile は発火しない
    await act(async () => {
      ws.sendLive({ seq: 1, kind: "public_summary", phase: null, live_text: "s1" });
      ws.sendLive({ seq: 2, kind: "public_summary", phase: null, live_text: "s2" });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBe("s2");
    expect(syncMock).toHaveBeenCalledTimes(1);

    // 重複・逆行（seq: 2 / seq: 1）は捨てられる
    await act(async () => {
      ws.sendLive({ seq: 2, kind: "public_summary", phase: null, live_text: "dup" });
      ws.sendLive({ seq: 1, kind: "public_summary", phase: null, live_text: "old" });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBe("s2");
    expect(syncMock).toHaveBeenCalledTimes(1);

    // 欠番（seq: 2 → 4）：表示は最新フレーム s4 へ更新しつつ reconcile を1回発火
    await act(async () => {
      ws.sendLive({ seq: 4, kind: "public_summary", phase: null, live_text: "s4" });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBe("s4");
    expect(syncMock).toHaveBeenCalledTimes(2);

    // 次の連番（seq: 5）では追加 reconcile は発火しない
    await act(async () => {
      ws.sendLive({ seq: 5, kind: "public_summary", phase: null, live_text: "s5" });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBe("s5");
    expect(syncMock).toHaveBeenCalledTimes(2);
  });

  it("reconcile で進捗文が逆行せず、失敗時は現状維持し、追いつけば収束する", async () => {
    let mode: "stale" | "error" | "caught_up" = "stale";
    vi.spyOn(conversationApi, "syncConversationApi").mockImplementation(async () => {
      if (mode === "error") {
        throw new conversationApi.ConversationApiError("server error", 500);
      }
      if (mode === "stale") {
        return makeLiveSyncResponse([
          makeLiveJob({
            job_generation: 2,
            live_generation: 2,
            live_seq: 3,
            live_phase: null,
            live_summary: "古い回復行",
          }),
        ]);
      }
      return makeLiveSyncResponse([
        makeLiveJob({
          job_generation: 2,
          live_generation: 2,
          live_seq: 6,
          live_phase: null,
          live_summary: "正本の最新文",
        }),
      ]);
    });

    const engine = createTestEngine("live-overlay-reconcile");
    const { result } = mountLiveSession(engine);

    const ws = LiveFakeWebSocket.instances[0]!;
    ws.open();
    await act(async () => {
      ws.ackSubscribe("conv-live");
      await flushMicrotasks();
    });

    // seq: 5 のオーバーレイを適用
    await act(async () => {
      ws.sendLive({ seq: 5, kind: "public_summary", phase: null, live_text: "新しいライブ文" });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBe("新しいライブ文");

    // reconcile が古い回復行（live_seq: 3）を返しても逆行させない
    await act(async () => {
      await result.current.syncNow();
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBe("新しいライブ文");

    // reconcile が失敗しても表示は現状維持
    mode = "error";
    await act(async () => {
      await result.current.syncNow();
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBe("新しいライブ文");

    // スナップショットの live_seq（6）が追いついたら正本へ収束する
    mode = "caught_up";
    await act(async () => {
      await result.current.syncNow();
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBe("正本の最新文");
  });

  it("購読解除後はオーバーレイを撤去し、遅着フレームでも復活しない", async () => {
    vi.spyOn(conversationApi, "syncConversationApi").mockImplementation(async () =>
      makeLiveSyncResponse([
        makeLiveJob({
          job_generation: 2,
          live_generation: 2,
          live_seq: 1,
          live_phase: "回復工程",
          live_summary: null,
        }),
      ]),
    );

    const engine = createTestEngine("live-overlay-unsubscribe");
    const { result, rerender } = mountLiveSession(engine, "conv-live", {
      visible: true,
      enabled: true,
    });

    const ws = LiveFakeWebSocket.instances[0]!;
    ws.open();
    await act(async () => {
      ws.ackSubscribe("conv-live");
      await flushMicrotasks();
    });

    await act(async () => {
      ws.sendLive({ seq: 2, kind: "public_summary", phase: null, live_text: "購読中の進捗" });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBe("購読中の進捗");

    // 非表示化で購読解除 → オーバーレイ即撤去（回復行に戻る）
    await act(async () => {
      rerender({ visible: false, enabled: true });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBeNull();
    expect(result.current.jobSnapshots[0]?.live_phase).toBe("回復工程");

    // 遅着フレームでも復活しない
    await act(async () => {
      ws.sendLive({ seq: 3, kind: "public_summary", phase: null, live_text: "遅着進捗" });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBeNull();
  });

  it("degraded 中はオーバーレイを外しつつ回復行を表示継続し、再接続後に reconcile する", async () => {
    const syncMock = vi.spyOn(conversationApi, "syncConversationApi").mockImplementation(async () =>
      makeLiveSyncResponse([
        makeLiveJob({
          job_generation: 2,
          live_generation: 2,
          live_seq: 1,
          live_phase: "回復工程",
          live_summary: null,
        }),
      ]),
    );

    const engine = createTestEngine("live-overlay-degraded");
    const { result } = mountLiveSession(engine);

    const ws1 = LiveFakeWebSocket.instances[0]!;
    ws1.open();
    await act(async () => {
      ws1.ackSubscribe("conv-live");
      await flushMicrotasks();
    });
    await act(async () => {
      ws1.sendLive({ seq: 2, kind: "public_summary", phase: null, live_text: "ライブ要約" });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBe("ライブ要約");

    // 一時切断（degraded）：オーバーレイは撤去、回復行は継続
    await act(async () => {
      ws1.serverClose();
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBeNull();
    expect(result.current.jobSnapshots[0]?.live_phase).toBe("回復工程");

    // 再接続＋ack で reconcile が再実行される
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({ ok: true }, 200));
    const callsBeforeReconnect = syncMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
      await flushMicrotasks();
    });
    const ws2 = LiveFakeWebSocket.instances[1]!;
    expect(ws2).toBeTruthy();
    ws2.open();
    await act(async () => {
      ws2.ackSubscribe("conv-live");
      await flushMicrotasks();
    });
    expect(syncMock.mock.calls.length).toBeGreaterThan(callsBeforeReconnect);
  });

  it("セッション失効（disconnect）でオーバーレイも回復行も撤去し、遅着フレームでも復活しない", async () => {
    vi.spyOn(conversationApi, "syncConversationApi").mockImplementation(async () =>
      makeLiveSyncResponse([
        makeLiveJob({
          job_generation: 2,
          live_generation: 2,
          live_seq: 1,
          live_phase: "回復工程",
          live_summary: "回復要約",
        }),
      ]),
    );

    const engine = createTestEngine("live-overlay-invalidated");
    const { result } = mountLiveSession(engine);

    const ws = LiveFakeWebSocket.instances[0]!;
    ws.open();
    await act(async () => {
      ws.ackSubscribe("conv-live");
      await flushMicrotasks();
    });
    await act(async () => {
      ws.sendLive({ seq: 2, kind: "public_summary", phase: null, live_text: "失効前ライブ" });
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_summary).toBe("失効前ライブ");

    await act(async () => {
      getSharedWebSyncClient().disconnect();
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_phase).toBeNull();
    expect(result.current.jobSnapshots[0]?.live_summary).toBeNull();

    // 遅着フレーム・再同期しても同一セッション上では復活しない
    await act(async () => {
      ws.sendLive({ seq: 3, kind: "public_summary", phase: null, live_text: "失効後遅着" });
      await result.current.syncNow();
      await flushMicrotasks();
    });
    expect(result.current.jobSnapshots[0]?.live_phase).toBeNull();
    expect(result.current.jobSnapshots[0]?.live_summary).toBeNull();
  });

  it("失効後のクライアント交代と再投影だけでは失効前の回復値が復活せず、新しい /sync でのみ表示を再開する", async () => {
    let phase: "initial" | "fail" | "recovered" = "initial";
    vi.spyOn(conversationApi, "syncConversationApi").mockImplementation(async () => {
      if (phase === "fail") {
        throw new conversationApi.ConversationApiError("temporary error", 503);
      }
      if (phase === "recovered") {
        return makeLiveSyncResponse([
          makeLiveJob({
            job_id: "job-1",
            message_id: "msg-1",
            job_generation: 2,
            live_generation: 2,
            live_seq: 5,
            live_phase: "再確認工程",
            live_summary: "再確認要約",
          }),
          makeLiveJob({
            job_id: "job-2",
            message_id: "msg-2",
            job_generation: 2,
            live_generation: null,
            live_seq: null,
            live_phase: null,
            live_summary: null,
          }),
        ]);
      }
      return makeLiveSyncResponse([
        makeLiveJob({
          job_id: "job-1",
          message_id: "msg-1",
          job_generation: 2,
          live_generation: 2,
          live_seq: 1,
          live_phase: "回復工程",
          live_summary: "回復要約",
        }),
        makeLiveJob({
          job_id: "job-2",
          message_id: "msg-2",
          job_generation: 2,
          live_generation: null,
          live_seq: null,
          live_phase: null,
          live_summary: null,
        }),
      ]);
    });

    const engine = createTestEngine("live-overlay-client-handover-no-revive");
    const { result, rerender } = mountLiveSession(engine, "conv-live", {
      visible: true,
      enabled: true,
    });

    const firstClient = getSharedWebSyncClient();
    const ws1 = LiveFakeWebSocket.instances[0]!;
    ws1.open();
    await act(async () => {
      ws1.ackSubscribe("conv-live");
      await flushMicrotasks();
    });
    await act(async () => {
      ws1.sendLive({
        job_id: "job-1",
        attempt_generation: 2,
        seq: 2,
        kind: "public_summary",
        phase: null,
        live_text: "失効前ライブ",
      });
      await flushMicrotasks();
    });
    const job1Before = result.current.jobSnapshots.find((j) => j.job_id === "job-1");
    expect(job1Before?.live_phase).toBeNull();
    expect(job1Before?.live_summary).toBe("失効前ライブ");

    // 失効：オーバーレイも回復値も撤去される
    await act(async () => {
      firstClient.disconnect();
      await flushMicrotasks();
    });
    const job1Invalidated = result.current.jobSnapshots.find((j) => j.job_id === "job-1");
    expect(job1Invalidated?.live_phase).toBeNull();
    expect(job1Invalidated?.live_summary).toBeNull();

    // クライアント世代交代・再購読（/sync 再確認はまだ失敗しており正本を取得できていない）
    phase = "fail";
    await act(async () => {
      rerender({ visible: false, enabled: true });
      await flushMicrotasks();
    });
    await act(async () => {
      rerender({ visible: true, enabled: true });
      await flushMicrotasks();
    });
    const secondClient = getSharedWebSyncClient();
    expect(secondClient).not.toBe(firstClient);
    const ws2 = LiveFakeWebSocket.instances[1]!;
    expect(ws2).toBeTruthy();
    ws2.open();
    await act(async () => {
      ws2.ackSubscribe("conv-live");
      await flushMicrotasks();
    });

    // job-2 宛の live フレームで /sync を介さない再投影が走っても、job-1 の失効前回復値は復活しない
    await act(async () => {
      ws2.sendLive({
        job_id: "job-2",
        attempt_generation: 2,
        seq: 1,
        kind: "public_summary",
        phase: null,
        live_text: "ジョブ2進捗",
      });
      await flushMicrotasks();
    });
    const job2After = result.current.jobSnapshots.find((j) => j.job_id === "job-2");
    expect(job2After?.live_summary).toBe("ジョブ2進捗");
    const job1AfterReproject = result.current.jobSnapshots.find((j) => j.job_id === "job-1");
    expect(job1AfterReproject?.live_phase).toBeNull();
    expect(job1AfterReproject?.live_summary).toBeNull();

    // 新しい /sync 応答で job-1 の現在値が確認できたら表示を再開する
    phase = "recovered";
    await act(async () => {
      await result.current.syncNow();
      await flushMicrotasks();
    });
    const job1Recovered = result.current.jobSnapshots.find((j) => j.job_id === "job-1");
    expect(job1Recovered?.live_phase).toBe("再確認工程");
    expect(job1Recovered?.live_summary).toBe("再確認要約");
  });
});
