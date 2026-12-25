import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import {
  type ConfirmedMessage,
  createFetchOutboxSyncClient,
  createUnavailableLockManager,
  InMemoryBroadcastBus,
  InMemoryLockManager,
  idbRequestToPromise,
  OUTBOX_META_KEY,
  OUTBOX_STORE_ENTRIES,
  OUTBOX_STORE_META,
  OutboxDbError,
  OutboxEngine,
  type OutboxEntry,
  type OutboxMetaRecord,
  type OutboxSyncClient,
  type OutboxTransport,
  parseRetryAfter,
  type VisibilitySource,
} from "./index";

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createControllableVisibility(initial: DocumentVisibilityState = "visible"): {
  source: VisibilitySource;
  setState: (next: DocumentVisibilityState) => void;
} {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    source: {
      get visibilityState() {
        return state;
      },
      addVisibilityListener(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    },
    setState(next) {
      state = next;
      for (const cb of listeners) cb();
    },
  };
}

function makeConfirmed(
  id: string,
  conversationId: string,
  serverSeq: number,
  contentMd = "confirmed",
): ConfirmedMessage {
  return {
    id,
    conversation_id: conversationId,
    project_id: null,
    server_seq: serverSeq,
    turn_seq: serverSeq,
    sender_type: "user",
    sender_member_id: null,
    content_md: contentMd,
    delivery_status: "accepted",
    job_id: `job-${serverSeq}`,
    created_at: "2026-04-01T00:00:00Z",
    updated_at: "2026-04-01T00:00:00Z",
  };
}

describe("T-19 Review Round 1 Regressions", () => {
  // ---------------------------------------------------------------------------
  // B-01: 未記録応答の試行照合
  // ---------------------------------------------------------------------------
  describe("B-01: stale pendingCommit must not overwrite newer attempt or shared pause", () => {
    it("B-01 #1: keeps acked state without extra POST when tab A regains leadership with stale 503 pendingCommit", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const bus = new InMemoryBroadcastBus();
      const visA = createControllableVisibility("visible");
      const visB = createControllableVisibility("hidden");
      let nowMs = 1_700_000_000_000;
      const postLog: string[] = [];

      const transportA: OutboxTransport = {
        async sendMessage(_conv, payload) {
          postLog.push(`A:${payload.message_id}`);
          return { status: 503, body: { error: "unavailable" } };
        },
      };
      const transportB: OutboxTransport = {
        async sendMessage(_conv, payload) {
          postLog.push(`B:${payload.message_id}`);
          return {
            status: 200,
            body: {
              ack: true,
              message_id: payload.message_id,
              job_ids: ["j-b"],
              server_seq: 1,
              turn_seq: 1,
            },
          };
        },
      };

      // 照合は失敗させ、B の ACK 確定後も acked 行を IDB に残す
      const failingSync: OutboxSyncClient = {
        async fetchMessagesAfter() {
          throw new Error("sync unavailable");
        },
      };

      const tabA = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-b01-503-stale",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport: transportA,
        syncClient: failingSync,
        visibilitySource: visA.source,
        now: () => nowMs,
        pollIntervalMs: 30,
        backoffBaseMs: 10,
      });
      const tabB = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-b01-503-stale",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport: transportB,
        syncClient: failingSync,
        visibilitySource: visB.source,
        now: () => nowMs,
        pollIntervalMs: 30,
        backoffBaseMs: 10,
      });

      await tabA.start();
      await waitFor(() => tabA.getSnapshot().isLeader);
      await tabB.start();

      // A の post-send 503 記録（3回目の readwrite 以降、A がロックを手放すまで）を失敗させ続ける
      const origRunTxA = tabA.db.runTransaction.bind(tabA.db);
      let writeCountA = 0;
      let blockPostSendA = true;
      tabA.db.runTransaction = async (stores, mode, fn) => {
        if (mode === "readwrite") {
          writeCountA += 1;
          if (writeCountA >= 3 && blockPostSendA) {
            throw new OutboxDbError("write_error", "Simulated A post-send 503 write failure");
          }
        }
        return origRunTxA(stores, mode, fn);
      };

      const enq = await tabA.enqueue({
        conversation_id: "conv-b01-1",
        content_md: "B01-1",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);

      // A が 503 を受け取り pendingCommit に保持するまで待つ
      await waitFor(() => tabA.getSnapshot().pendingAckCommitCount === 1);
      expect(postLog).toHaveLength(1);

      // A を非表示にしてロック解放 → B を可視にしてリーダー取得・回復・再送・ACK 確定
      visA.setState("hidden");
      await waitFor(() => !tabA.getSnapshot().isLeader);
      blockPostSendA = false;

      nowMs += 1_000;
      visB.setState("visible");
      await waitFor(() => tabB.getSnapshot().isLeader);
      await waitFor(() => tabB.getSnapshot().entries[0]?.state === "acked");
      expect(postLog).toHaveLength(2);

      // B を非表示にしてロック解放 → A を可視にしてリーダー再取得
      visB.setState("hidden");
      await waitFor(() => !tabB.getSnapshot().isLeader);

      visA.setState("visible");
      await waitFor(() => tabA.getSnapshot().isLeader);
      // A の古い pendingCommit が破棄され、acked が維持され、追加 POST が飛ばないこと
      await waitFor(() => tabA.getSnapshot().pendingAckCommitCount === 0);
      await new Promise((r) => setTimeout(r, 80));

      const { entries } = await tabA.db.readAll();
      expect(entries).toHaveLength(1);
      expect(entries[0]?.state).toBe("acked");
      expect(entries[0]?.save_ack?.server_seq).toBe(1);
      expect(postLog).toHaveLength(2);

      tabA.stop();
      tabB.stop();
    });

    it("B-01 #2: commits valid pending ACK before dangling sending recovery when tab A regains leadership alone", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const bus = new InMemoryBroadcastBus();
      const visA = createControllableVisibility("visible");
      let httpCalls = 0;

      const transportA: OutboxTransport = {
        async sendMessage(_conv, payload) {
          httpCalls += 1;
          return {
            status: 200,
            body: {
              ack: true,
              message_id: payload.message_id,
              job_ids: ["j-ack"],
              server_seq: 1,
              turn_seq: 1,
            },
          };
        },
      };

      const tabA = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-b01-valid-ack",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport: transportA,
        visibilitySource: visA.source,
        pollIntervalMs: 30,
        backoffBaseMs: 10,
      });

      await tabA.start();
      await waitFor(() => tabA.getSnapshot().isLeader);

      const origRunTxA = tabA.db.runTransaction.bind(tabA.db);
      let writeCount = 0;
      let blockAckWrite = true;
      tabA.db.runTransaction = async (stores, mode, fn) => {
        if (mode === "readwrite") {
          writeCount += 1;
          if (writeCount >= 3 && blockAckWrite) {
            throw new OutboxDbError("write_error", "Simulated ACK write failure");
          }
        }
        return origRunTxA(stores, mode, fn);
      };

      const enq = await tabA.enqueue({
        conversation_id: "conv-b01-2",
        content_md: "B01-2",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);

      // ACK 記録失敗で pendingCommit が保持された直後に非表示にしてロックを手放す
      await waitFor(() => tabA.getSnapshot().pendingAckCommitCount === 1);
      visA.setState("hidden");
      await waitFor(() => !tabA.getSnapshot().isLeader);
      blockAckWrite = false;
      expect(httpCalls).toBe(1);

      // 他リーダーなしで再取得 → 残存 sending の回復より先に有効な未記録 ACK をコミットし、再 POST しない
      visA.setState("visible");
      await waitFor(() => tabA.getSnapshot().isLeader);
      await waitFor(() => tabA.getSnapshot().entries[0]?.state === "acked");
      await new Promise((r) => setTimeout(r, 80));

      expect(httpCalls).toBe(1);
      expect(tabA.getSnapshot().pendingAckCommitCount).toBe(0);
      expect(tabA.getSnapshot().entries[0]?.save_ack?.server_seq).toBe(1);

      tabA.stop();
    });

    it("B-01 #3: discards stale 401/429 pendingCommit without setting auth_paused or rate_limit_until after another attempt acked", async () => {
      for (const status of [401, 429] as const) {
        const idb = new IDBFactory();
        const lockManager = new InMemoryLockManager();
        const bus = new InMemoryBroadcastBus();
        const visA = createControllableVisibility("visible");
        const visB = createControllableVisibility("hidden");
        let nowMs = 1_700_000_000_000;

        const transportA: OutboxTransport = {
          async sendMessage() {
            return status === 401
              ? { status: 401, body: { error: "unauthorized" } }
              : { status: 429, headers: { "Retry-After": "120" } };
          },
        };
        const transportB: OutboxTransport = {
          async sendMessage(_conv, payload) {
            return {
              status: 200,
              body: {
                ack: true,
                message_id: payload.message_id,
                job_ids: ["j-ok"],
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        };
        const failingSync: OutboxSyncClient = {
          async fetchMessagesAfter() {
            throw new Error("sync unavailable");
          },
        };

        const tabA = new OutboxEngine({
          indexedDB: idb,
          dbName: `test-b01-stale-${status}`,
          lockManager,
          broadcastChannel: bus.createChannel(),
          transport: transportA,
          syncClient: failingSync,
          visibilitySource: visA.source,
          now: () => nowMs,
          pollIntervalMs: 30,
          backoffBaseMs: 10,
        });
        const tabB = new OutboxEngine({
          indexedDB: idb,
          dbName: `test-b01-stale-${status}`,
          lockManager,
          broadcastChannel: bus.createChannel(),
          transport: transportB,
          syncClient: failingSync,
          visibilitySource: visB.source,
          now: () => nowMs,
          pollIntervalMs: 30,
          backoffBaseMs: 10,
        });

        await tabA.start();
        await waitFor(() => tabA.getSnapshot().isLeader);
        await tabB.start();

        const origRunTxA = tabA.db.runTransaction.bind(tabA.db);
        let writeCountA = 0;
        let blockPostSend = true;
        tabA.db.runTransaction = async (stores, mode, fn) => {
          if (mode === "readwrite") {
            writeCountA += 1;
            if (writeCountA >= 3 && blockPostSend) {
              throw new OutboxDbError("write_error", `Simulated ${status} write failure`);
            }
          }
          return origRunTxA(stores, mode, fn);
        };

        await tabA.enqueue({
          conversation_id: "conv-b01-3",
          content_md: `stale-${status}`,
          recipients: [{ member_id: "m-1" }],
        });
        await waitFor(() => tabA.getSnapshot().pendingAckCommitCount === 1);

        visA.setState("hidden");
        await waitFor(() => !tabA.getSnapshot().isLeader);
        blockPostSend = false;

        nowMs += 1_000;
        visB.setState("visible");
        await waitFor(() => tabB.getSnapshot().entries[0]?.state === "acked");

        visB.setState("hidden");
        await waitFor(() => !tabB.getSnapshot().isLeader);

        visA.setState("visible");
        await waitFor(() => tabA.getSnapshot().isLeader);
        await waitFor(() => tabA.getSnapshot().pendingAckCommitCount === 0);

        const { entries, meta } = await tabA.db.readAll();
        expect(entries[0]?.state).toBe("acked");
        expect(meta.auth_paused).toBe(false);
        expect(meta.rate_limit_until).toBeNull();

        tabA.stop();
        tabB.stop();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // B-02: 引き継ぎ回復の再試行
  // ---------------------------------------------------------------------------
  describe("B-02: retries dangling sending recovery without leader handover", () => {
    it("recovers dangling sending and resumes sending after initial recovery transaction fails", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const bus = new InMemoryBroadcastBus();
      let nowMs = 1_700_000_000_000;
      const sendStarted = createDeferred<void>();
      const sendBlocked = createDeferred<void>();
      const sentIds: string[] = [];

      const transportA: OutboxTransport = {
        async sendMessage(_conv, payload) {
          sentIds.push(`A:${payload.message_id}`);
          sendStarted.resolve();
          await sendBlocked.promise;
          return { status: 500 };
        },
      };
      const transportB: OutboxTransport = {
        async sendMessage(_conv, payload) {
          sentIds.push(`B:${payload.message_id}`);
          return {
            status: 200,
            body: {
              ack: true,
              message_id: payload.message_id,
              job_ids: ["j-b"],
              server_seq: 1,
              turn_seq: 1,
            },
          };
        },
      };

      const tabA = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-b02-recovery-retry",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport: transportA,
        now: () => nowMs,
        pollIntervalMs: 30,
        backoffBaseMs: 10,
      });

      await tabA.start();
      await waitFor(() => tabA.getSnapshot().isLeader);
      const enq = await tabA.enqueue({
        conversation_id: "conv-b02",
        content_md: "B02",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);
      await sendStarted.promise;

      // A が sending のまま離脱
      tabA.stop();
      sendBlocked.resolve();

      // B を起動し、最初の回復トランザクションだけ失敗させる
      const tabB = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-b02-recovery-retry",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport: transportB,
        now: () => nowMs,
        pollIntervalMs: 30,
        backoffBaseMs: 10,
      });
      const origRunTxB = tabB.db.runTransaction.bind(tabB.db);
      let failFirstWrite = true;
      tabB.db.runTransaction = async (stores, mode, fn) => {
        if (mode === "readwrite" && failFirstWrite) {
          failFirstWrite = false;
          throw new OutboxDbError("write_error", "Simulated recovery failure");
        }
        return origRunTxB(stores, mode, fn);
      };

      await tabB.start();
      await waitFor(() => tabB.getSnapshot().isLeader);

      // バックオフ経過後、リーダー交代なしで自動回復・再送・acked になること
      nowMs += 1_000;
      await waitFor(() => tabB.getSnapshot().entries[0]?.state === "acked", 3000);
      expect(tabB.getSnapshot().isLeader).toBe(true);
      expect(sentIds.filter((s) => s.startsWith("B:"))).toHaveLength(1);

      tabB.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // I-01: ACK 照合の分離
  // ---------------------------------------------------------------------------
  describe("I-01: ACK reconciliation does not block other conversations or lock release", () => {
    it("I-01 #1: sends another conversation while ACK reconciliation GET is pending", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const bus = new InMemoryBroadcastBus();
      const getStarted = createDeferred<void>();
      const releaseGet = createDeferred<void>();
      const sentConvs: string[] = [];

      const transport: OutboxTransport = {
        async sendMessage(conv, payload) {
          sentConvs.push(conv);
          return {
            status: 200,
            body: {
              ack: true,
              message_id: payload.message_id,
              job_ids: ["j1"],
              server_seq: sentConvs.length,
              turn_seq: sentConvs.length,
            },
          };
        },
      };

      const syncClient: OutboxSyncClient = {
        async fetchMessagesAfter(convId) {
          if (convId === "conv-1") {
            getStarted.resolve();
            await releaseGet.promise;
          }
          return {
            conversation_id: convId,
            boundary_seq: 0,
            applied_last_seq: 0,
            has_more: false,
            reset_required: false,
            messages: [],
          };
        },
      };

      const engine = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i01-other-conv",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        syncClient,
        pollIntervalMs: 30,
      });
      await engine.start();

      await engine.enqueue({
        conversation_id: "conv-1",
        content_md: "conv1 msg",
        recipients: [{ member_id: "m-1" }],
      });
      // conv-1 の ACK 照合 GET が開始して保留中になるまで待つ
      await getStarted.promise;

      // 照合 GET を保留したまま別会話 conv-2 を投入 → conv-2 が送信完了すること
      await engine.enqueue({
        conversation_id: "conv-2",
        content_md: "conv2 msg",
        recipients: [{ member_id: "m-1" }],
      });
      await waitFor(() => sentConvs.includes("conv-2"), 1500);

      releaseGet.resolve();
      engine.stop();
    });

    it("I-01 #2: releases lock to visible tab when hidden during pending ACK reconciliation GET and aborts GET signal", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const bus = new InMemoryBroadcastBus();
      const visA = createControllableVisibility("visible");
      const visB = createControllableVisibility("visible");
      const getStarted = createDeferred<void>();
      let capturedSignal: AbortSignal | undefined;

      const transport: OutboxTransport = {
        async sendMessage(_conv, payload) {
          return {
            status: 200,
            body: {
              ack: true,
              message_id: payload.message_id,
              job_ids: ["j1"],
              server_seq: 1,
              turn_seq: 1,
            },
          };
        },
      };

      const syncClientA: OutboxSyncClient = {
        async fetchMessagesAfter(_convId, _afterSeq, options?: { signal?: AbortSignal }) {
          capturedSignal = options?.signal;
          getStarted.resolve();
          await new Promise<void>((_, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
          throw new Error("unreachable");
        },
      };

      const tabA = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i01-lock-handover",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        syncClient: syncClientA,
        visibilitySource: visA.source,
        pollIntervalMs: 30,
      });
      const tabB = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i01-lock-handover",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        visibilitySource: visB.source,
        pollIntervalMs: 30,
      });

      await tabA.start();
      await waitFor(() => tabA.getSnapshot().isLeader);
      await tabB.start();

      await tabA.enqueue({
        conversation_id: "conv-1",
        content_md: "ack hang",
        recipients: [{ member_id: "m-1" }],
      });
      await getStarted.promise;

      // 照合 GET 待機中に A を非表示 → B へロックを引き継ぎ、GET の signal が abort されること
      visA.setState("hidden");
      await waitFor(() => !tabA.getSnapshot().isLeader && tabB.getSnapshot().isLeader, 1500);
      expect(capturedSignal?.aborted).toBe(true);

      // 照合未完了の acked 行は IDB に保持されたまま
      const { entries } = await tabB.db.readAll();
      expect(entries).toHaveLength(1);
      expect(entries[0]?.state).toBe("acked");

      tabA.stop();
      tabB.stop();
    });

    it("I-01 #3: createFetchOutboxSyncClient passes AbortSignal and enforces GET timeout", async () => {
      let receivedSignal: AbortSignal | undefined;
      const client = createFetchOutboxSyncClient({
        fetchFn: ((_url: unknown, init?: RequestInit) => {
          receivedSignal = init?.signal ?? undefined;
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }) as typeof fetch,
      });

      const controller = new AbortController();
      const promise = (
        client.fetchMessagesAfter as (
          c: string,
          s: number,
          o?: { signal?: AbortSignal },
        ) => Promise<unknown>
      )("conv-1", 0, { signal: controller.signal });
      controller.abort();
      await expect(promise).rejects.toThrow();
      expect(receivedSignal?.aborted).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // I-02: 送信開始直前の再確認
  // ---------------------------------------------------------------------------
  describe("I-02: re-checks hidden/stopped before starting HTTP POST", () => {
    it("does not start POST when hidden during pre-send IDB commit and restores entry to queued cleanly", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const bus = new InMemoryBroadcastBus();
      const vis = createControllableVisibility("visible");
      let httpCalls = 0;

      const transport: OutboxTransport = {
        async sendMessage() {
          httpCalls += 1;
          return { status: 200, body: {} };
        },
      };

      const engine = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i02-pre-send-hidden",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        visibilitySource: vis.source,
        pollIntervalMs: 30,
      });
      await engine.start();
      await waitFor(() => engine.getSnapshot().isLeader);

      // 試行開始トランザクション (2回目の readwrite: 1=enqueue, 2=sending) の完了直前に非表示にする
      const origRunTx = engine.db.runTransaction.bind(engine.db);
      let writeCount = 0;
      engine.db.runTransaction = async (stores, mode, fn) => {
        if (mode === "readwrite") {
          writeCount += 1;
          if (writeCount === 2) {
            const res = await origRunTx(stores, mode, fn);
            vis.setState("hidden");
            return res;
          }
        }
        return origRunTx(stores, mode, fn);
      };

      const enq = await engine.enqueue({
        conversation_id: "conv-i02",
        content_md: "should not post while hidden",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);

      // ロックが解放されるまで待つ
      await waitFor(() => !engine.getSnapshot().isLeader, 1500);
      await new Promise((r) => setTimeout(r, 60));

      // HTTP POST は開始されず、行は sending 残留ではなく queued に戻っていること
      expect(httpCalls).toBe(0);
      const { entries } = await engine.db.readAll();
      expect(entries).toHaveLength(1);
      expect(entries[0]?.state).toBe("queued");
      expect(entries[0]?.acceptance_unknown).toBe(false);
      expect(entries[0]?.consecutive_temp_failures).toBe(0);
      expect(entries[0]?.next_attempt_at).toBeNull();

      engine.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // I-03: 取り消しの識別を message_id 単位に
  // ---------------------------------------------------------------------------
  describe("I-03: cancellation tracking is per message_id and only after commit", () => {
    it("I-03 #1: removes only cancelled entry while keeping another reconciled entry as syncing_after_remote_delete", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const bus = new InMemoryBroadcastBus();
      const visA = createControllableVisibility("visible");
      const visB = createControllableVisibility("hidden");

      const confirmedStore: ConfirmedMessage[] = [];
      const transport: OutboxTransport = {
        async sendMessage(conv, payload) {
          const msg = makeConfirmed(payload.message_id, conv, 1, payload.content_md);
          confirmedStore.push(msg);
          return {
            status: 200,
            body: {
              ack: true,
              message_id: payload.message_id,
              job_ids: ["j1"],
              server_seq: 1,
              turn_seq: 1,
            },
          };
        },
      };
      const syncA: OutboxSyncClient = {
        async fetchMessagesAfter(convId) {
          return {
            conversation_id: convId,
            boundary_seq: confirmedStore.length,
            applied_last_seq: confirmedStore.length,
            has_more: false,
            reset_required: false,
            messages: confirmedStore,
          };
        },
      };
      // タブBはまだ確定一覧を取得できない状態にしておく
      const syncB: OutboxSyncClient = {
        async fetchMessagesAfter() {
          throw new Error("tabB offline");
        },
      };

      const tabA = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i03-same-snapshot",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        syncClient: syncA,
        visibilitySource: visA.source,
        pollIntervalMs: 5000,
      });
      const tabB = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i03-same-snapshot",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        syncClient: syncB,
        visibilitySource: visB.source,
        pollIntervalMs: 5000,
      });

      // まず送信を止めた状態で2件投入し、tabB に両方を観測させる
      bus.notifyEnabled = false;
      await tabA.start();
      await waitFor(() => tabA.getSnapshot().isLeader);
      await tabA.notifyLogout();

      const enqY = await tabA.enqueue({
        conversation_id: "conv-y",
        content_md: "message Y (will be acked & reconciled)",
        recipients: [{ member_id: "m-1" }],
      });
      const enqX = await tabA.enqueue({
        conversation_id: "conv-x",
        content_md: "message X (will be cancelled)",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enqY.ok && enqX.ok).toBe(true);
      if (!enqY.ok || !enqX.ok) return;

      await tabB.start();
      await waitFor(() => tabB.getSnapshot().entries.length === 2);

      // tabA で X を取り消し、Y を送信・照合削除する（この間 tabB への通知は止める）
      const cancelRes = await tabA.cancel(enqX.entry.message_id);
      expect(cancelRes.ok).toBe(true);

      await tabA.notifyReloginSuccess();
      await waitFor(() => tabA.getSnapshot().entries.length === 0);

      // tabB が 1 回のスナップショット更新で X・Y 両方の消失を同時に観測する
      // X の取り消し通知だけを再生しても、Y まで巻き込まれて消えてはいけない
      bus.notifyEnabled = true;
      await tabB.refreshSnapshot();

      const dispX = tabB.getConversationDisplay("conv-x");
      const dispY = tabB.getConversationDisplay("conv-y");
      expect(dispX.rows).toHaveLength(0);
      expect(dispY.rows).toHaveLength(1);
      expect(dispY.rows[0]?.kind).toBe("local");
      if (dispY.rows[0]?.kind === "local") {
        expect(dispY.rows[0].syncing_after_remote_delete).toBe(true);
        expect(dispY.rows[0].message_id).toBe(enqY.entry.message_id);
      }

      tabA.stop();
      tabB.stop();
    });

    it("I-03 #2: does not misclassify entry as cancelled after cancel() fails with already_started", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const bus = new InMemoryBroadcastBus();
      const sendStarted = createDeferred<void>();
      const releaseSend = createDeferred<void>();
      const confirmedStore: ConfirmedMessage[] = [];

      const transport: OutboxTransport = {
        async sendMessage(conv, payload) {
          sendStarted.resolve();
          await releaseSend.promise;
          const msg = makeConfirmed(payload.message_id, conv, 1, payload.content_md);
          confirmedStore.push(msg);
          return {
            status: 200,
            body: {
              ack: true,
              message_id: payload.message_id,
              job_ids: ["j1"],
              server_seq: 1,
              turn_seq: 1,
            },
          };
        },
      };

      const syncA: OutboxSyncClient = {
        async fetchMessagesAfter(convId) {
          return {
            conversation_id: convId,
            boundary_seq: confirmedStore.length,
            applied_last_seq: confirmedStore.length,
            has_more: false,
            reset_required: false,
            messages: confirmedStore,
          };
        },
      };
      const syncB: OutboxSyncClient = {
        async fetchMessagesAfter() {
          throw new Error("tabB sync error");
        },
      };

      const tabA = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i03-failed-cancel",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        syncClient: syncA,
        pollIntervalMs: 30,
      });
      const tabB = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i03-failed-cancel",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        syncClient: syncB,
        pollIntervalMs: 30,
      });

      await tabA.start();
      await waitFor(() => tabA.getSnapshot().isLeader);
      await tabB.start();

      const enq = await tabB.enqueue({
        conversation_id: "conv-i03-2",
        content_md: "already started",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);
      if (!enq.ok) return;

      await sendStarted.promise;
      await waitFor(() => tabB.getSnapshot().entries[0]?.state === "sending");

      // tabB で取り消しを試みる → already_started で失敗する
      const cancelRes = await tabB.cancel(enq.entry.message_id);
      expect(cancelRes.ok).toBe(false);
      if (!cancelRes.ok) expect(cancelRes.error).toBe("already_started");

      // tabA の送信が完了し、ACK 照合で IDB から削除される
      releaseSend.resolve();
      await waitFor(() => tabA.getSnapshot().entries.length === 0);
      await waitFor(() => tabB.getSnapshot().entries.length === 0);

      // tabB は取り消し失敗した行を取り消し済みと誤認せず「同期中」として保持すること
      // （ack 済み行は専用表示行 provisional として保持され、syncing_after_remote_delete が引き継がれる）
      const dispB = tabB.getConversationDisplay("conv-i03-2");
      expect(dispB.rows).toHaveLength(1);
      expect(dispB.rows[0]?.kind).toBe("provisional");
      if (dispB.rows[0]?.kind === "provisional") {
        expect(dispB.rows[0].syncing_after_remote_delete).toBe(true);
      }

      tabA.stop();
      tabB.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // I-04: 同期中行の収束
  // ---------------------------------------------------------------------------
  describe("I-04: syncing_after_remote_delete converges on lost cancel notification or initial sync failure", () => {
    it("I-04 #1: converges cancelled entry on tab B even when BroadcastChannel notification is lost", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const bus = new InMemoryBroadcastBus();
      const transport: OutboxTransport = {
        async sendMessage() {
          return { status: 500 };
        },
      };

      const tabA = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i04-lost-cancel",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        pollIntervalMs: 30,
      });
      const tabB = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i04-lost-cancel",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        pollIntervalMs: 30,
      });

      await tabA.start();
      await tabA.notifyLogout();
      await tabB.start();

      const enq = await tabA.enqueue({
        conversation_id: "conv-i04-1",
        content_md: "will cancel silently",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);
      if (!enq.ok) return;

      await waitFor(() => tabB.getConversationDisplay("conv-i04-1").rows.length === 1);

      // BroadcastChannel 通知を喪失させた状態で tabA が取り消す
      bus.notifyEnabled = false;
      const cancelRes = await tabA.cancel(enq.entry.message_id);
      expect(cancelRes.ok).toBe(true);

      // tabB の定期読み直しで tombstone を参照し、「同期中」に残らず表示から消えること
      await waitFor(() => tabB.getConversationDisplay("conv-i04-1").rows.length === 0, 1500);

      tabA.stop();
      tabB.stop();
    });

    it("I-04 #2: retries sync for syncing_after_remote_delete after initial sync failure without new enqueue", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const bus = new InMemoryBroadcastBus();
      const confirmedStore: ConfirmedMessage[] = [];
      let failTabBSync = true;

      const transport: OutboxTransport = {
        async sendMessage(conv, payload) {
          const msg = makeConfirmed(payload.message_id, conv, 1, payload.content_md);
          confirmedStore.push(msg);
          return {
            status: 200,
            body: {
              ack: true,
              message_id: payload.message_id,
              job_ids: ["j1"],
              server_seq: 1,
              turn_seq: 1,
            },
          };
        },
      };
      const syncA: OutboxSyncClient = {
        async fetchMessagesAfter(convId) {
          return {
            conversation_id: convId,
            boundary_seq: confirmedStore.length,
            applied_last_seq: confirmedStore.length,
            has_more: false,
            reset_required: false,
            messages: confirmedStore,
          };
        },
      };
      const syncB: OutboxSyncClient = {
        async fetchMessagesAfter(convId) {
          if (failTabBSync) {
            throw new Error("temporary network error");
          }
          return {
            conversation_id: convId,
            boundary_seq: confirmedStore.length,
            applied_last_seq: confirmedStore.length,
            has_more: false,
            reset_required: false,
            messages: confirmedStore,
          };
        },
      };

      const tabA = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i04-sync-retry",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        syncClient: syncA,
        pollIntervalMs: 30,
      });
      const tabB = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i04-sync-retry",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        syncClient: syncB,
        pollIntervalMs: 30,
      });

      await tabA.start();
      await tabA.notifyLogout();
      await tabB.start();

      const enq = await tabA.enqueue({
        conversation_id: "conv-i04-2",
        content_md: "converge after retry",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);
      if (!enq.ok) return;

      await waitFor(() => tabB.getConversationDisplay("conv-i04-2").rows.length === 1);

      // tabA で送信・照合削除 → tabB は初回同期に失敗して「同期中」に入る
      await tabA.notifyReloginSuccess();
      await waitFor(() => {
        const row = tabB.getConversationDisplay("conv-i04-2").rows[0];
        return row?.kind === "provisional" && row.syncing_after_remote_delete === true;
      });

      // 通信復旧後、追加 enqueue なしで定期読み直しにより確定表示へ収束すること
      failTabBSync = false;
      await waitFor(() => {
        const row = tabB.getConversationDisplay("conv-i04-2").rows[0];
        return row?.kind === "confirmed" && row.message_id === enq.entry.message_id;
      }, 1500);

      tabA.stop();
      tabB.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // I-05: カーソル前進の分離
  // ---------------------------------------------------------------------------
  describe("I-05: separates confirmed row addition from cursor advancement and detects page limit", () => {
    it("I-05 #1: fetchMessageById at seq 110 does not advance cursor beyond 100 so 101..109 remain fetchable", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const requestedAfterSeqs: number[] = [];

      const transport: OutboxTransport = {
        async sendMessage(_conv, payload) {
          return {
            status: 200,
            body: {
              ack: true,
              message_id: payload.message_id,
              job_ids: ["j110"],
              server_seq: 110,
              turn_seq: 110,
            },
          };
        },
      };

      let fetchByIdCalled = false;
      let diffPhase = 0;
      const syncClient: OutboxSyncClient = {
        async fetchMessagesAfter(convId, afterSeq) {
          requestedAfterSeqs.push(afterSeq);
          if (diffPhase === 0) {
            // 初回同期は 100 まで返す（110 はまだ返らない想定）
            return {
              conversation_id: convId,
              boundary_seq: 100,
              applied_last_seq: afterSeq < 100 ? 100 : afterSeq,
              has_more: false,
              reset_required: false,
              messages: [],
            };
          }
          // 後続差分同期では 101..109 を返す
          return {
            conversation_id: convId,
            boundary_seq: 110,
            applied_last_seq: 109,
            has_more: false,
            reset_required: false,
            messages: [makeConfirmed("msg-101", convId, 101, "gap 101")],
          };
        },
        async fetchMessageById(convId, messageId) {
          fetchByIdCalled = true;
          return makeConfirmed(messageId, convId, 110, "fetched by id");
        },
      };

      const engine = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i05-cursor-gap",
        lockManager,
        broadcastChannel: null,
        transport,
        syncClient,
        pollIntervalMs: 30,
      });
      await engine.start();
      // カーソルを 100 にしておく
      engine.applyConfirmedMessages("conv-i05", [makeConfirmed("msg-100", "conv-i05", 100)], 100);
      expect(engine.display.getCursorSeq("conv-i05")).toBe(100);

      const enq = await engine.enqueue({
        conversation_id: "conv-i05",
        content_md: "seq 110",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);
      if (!enq.ok) return;

      // fetchMessageById で 110 が照合・削除されるまで待つ
      await waitFor(() => fetchByIdCalled && engine.getSnapshot().entries.length === 0);

      // 個別取得 110 によってカーソルが 110 へ進んでいないこと（100 のまま）
      expect(engine.display.getCursorSeq("conv-i05")).toBe(100);

      // 次の差分同期は afterSeq = 100 で 101..109 を取りこぼさず取得できる
      requestedAfterSeqs.length = 0;
      diffPhase = 1;
      const ok = await engine.syncConversation("conv-i05");
      expect(ok).toBe(true);
      expect(requestedAfterSeqs[0]).toBe(100);
      expect(engine.display.hasConfirmedMatch("conv-i05", "msg-101", 101)).toBe(true);

      engine.stop();
    });

    it("I-05 #2: returns false (incomplete) when diff sync hits 100-page safety cap with has_more=true", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      let seq = 0;

      const syncClient: OutboxSyncClient = {
        async fetchMessagesAfter(convId) {
          seq += 1;
          return {
            conversation_id: convId,
            boundary_seq: 999,
            applied_last_seq: seq,
            has_more: true,
            reset_required: false,
            messages: [makeConfirmed(`m-${seq}`, convId, seq, `page ${seq}`)],
          };
        },
      };

      const engine = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i05-page-cap",
        lockManager,
        broadcastChannel: null,
        transport: {
          async sendMessage() {
            return { status: 500 };
          },
        },
        syncClient,
      });
      await engine.start();

      const ok = await engine.syncConversation("conv-cap");
      expect(ok).toBe(false);
      // 適用済みの連続範囲（100）まではカーソルが進む
      expect(engine.display.getCursorSeq("conv-cap")).toBe(100);
      expect(engine.getConversationDisplay("conv-cap").last_sync_error).not.toBeNull();

      engine.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // I-06: スナップショット順序番号の混同解消
  // ---------------------------------------------------------------------------
  describe("I-06: status notification during readAll does not discard freshly read snapshot", () => {
    it("publishes latest snapshot on first successful read after read_error", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const engine = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i06-read-recovery",
        lockManager,
        broadcastChannel: null,
        transport: {
          async sendMessage() {
            return { status: 500 };
          },
        },
        pollIntervalMs: 60_000,
      });

      await engine.start();
      await engine.notifyLogout();

      const enq = await engine.enqueue({
        conversation_id: "conv-i06",
        content_md: "persisted before read_error",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);

      // 1回だけ read_error を発生させ、db.status を read_error・スナップショットをエラー状態にする
      const origRunTx = engine.db.runTransaction.bind(engine.db);
      let failNextRead = true;
      engine.db.runTransaction = async (stores, mode, fn) => {
        if (mode === "readonly" && failNextRead) {
          failNextRead = false;
          return origRunTx(stores, mode, async () => {
            throw new Error("Simulated transient read error");
          });
        }
        return origRunTx(stores, mode, fn);
      };

      await engine.refreshSnapshot();
      expect(engine.getSnapshot().storageStatus).toBe("read_error");
      expect(engine.getSnapshot().entries).toHaveLength(0);

      // 復旧後の最初の retryStorageAndSync（refreshSnapshot）で即座に最新エントリが公開されること
      await engine.retryStorageAndSync();
      expect(engine.getSnapshot().storageStatus).toBe("ready");
      expect(engine.getSnapshot().entries).toHaveLength(1);
      expect(engine.getPendingCount()).toEqual({ available: true, count: 1 });

      engine.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // I-07: 閲覧専用の共通ガード
  // ---------------------------------------------------------------------------
  describe("I-07: read-only guard blocks all mutating engine APIs when Web Locks is unavailable", () => {
    it("blocks notifyReloginSuccess, notifyLogout, resumeProlongedFailure, and reconcileAckedEntries", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const confirmedStore: ConfirmedMessage[] = [];

      // まず通常タブで DB を初期化し、paused_auth・prolonged_failure・acked を用意する
      const normal = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i07-readonly-guard",
        lockManager,
        broadcastChannel: null,
        transport: {
          async sendMessage() {
            return { status: 500 };
          },
        },
        pollIntervalMs: 60_000,
      });
      await normal.start();
      const enq = await normal.enqueue({
        conversation_id: "conv-i07",
        content_md: "acked row",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);
      if (!enq.ok) return;

      // IDB に acked 行と停止 meta を直接セット
      await normal.db.runTransaction(
        [OUTBOX_STORE_ENTRIES, OUTBOX_STORE_META],
        "readwrite",
        async ({ outbox, meta }) => {
          const cur = (await idbRequestToPromise(outbox!.get(enq.entry.message_id))) as OutboxEntry;
          await idbRequestToPromise(
            outbox!.put({
              ...cur,
              state: "acked",
              save_ack: {
                ack: true,
                message_id: cur.message_id,
                job_ids: ["j1"],
                server_seq: 1,
                turn_seq: 1,
              },
            }),
          );
          const curMeta = (await idbRequestToPromise(
            meta!.get(OUTBOX_META_KEY),
          )) as OutboxMetaRecord;
          await idbRequestToPromise(
            meta!.put({
              ...curMeta,
              auth_paused: true,
              prolonged_failure_paused: true,
            }),
          );
        },
      );
      confirmedStore.push(makeConfirmed(enq.entry.message_id, "conv-i07", 1, "acked row"));
      normal.stop();

      // Web Locks 不可（閲覧専用）タブで開く
      const ro = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i07-readonly-guard",
        lockManager: createUnavailableLockManager(),
        broadcastChannel: null,
        transport: {
          async sendMessage() {
            return { status: 500 };
          },
        },
        syncClient: {
          async fetchMessagesAfter(convId) {
            return {
              conversation_id: convId,
              boundary_seq: 1,
              applied_last_seq: 1,
              has_more: false,
              reset_required: false,
              messages: confirmedStore,
            };
          },
        },
      });
      await ro.start();
      expect(ro.isReadOnly()).toBe(true);

      expect(await ro.notifyReloginSuccess()).toBe(false);
      expect(await ro.notifyLogout()).toBe(false);
      expect(await ro.resumeProlongedFailure()).toBe(false);
      await ro.reconcileAckedEntries(ro.getSnapshot().entries);

      // IDB 上の meta も acked 行も一切変更されていないこと
      const { entries, meta } = await ro.db.readAll();
      expect(meta.auth_paused).toBe(true);
      expect(meta.logged_out).toBe(false);
      expect(meta.prolonged_failure_paused).toBe(true);
      expect(meta.auth_generation).toBe(1);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.state).toBe("acked");

      ro.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // L-01: 修正再送の入力検証
  // ---------------------------------------------------------------------------
  describe("L-01: replaceFailed validates input before mutating failed entry", () => {
    it("rejects whitespace-only content or empty recipient and preserves original failed_permanent row", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const engine = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-l01-replace-validation",
        lockManager,
        broadcastChannel: null,
        transport: {
          async sendMessage() {
            return { status: 400, body: { error: "bad_request" } };
          },
        },
        pollIntervalMs: 30,
      });
      await engine.start();

      const enq = await engine.enqueue({
        conversation_id: "conv-l01",
        content_md: "元の本文",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);
      if (!enq.ok) return;

      await waitFor(() => engine.getSnapshot().entries[0]?.state === "failed_permanent");

      const badBlank = await engine.replaceFailed(enq.entry.message_id, {
        content_md: "   \n\t ",
        recipients: [{ member_id: "m-1" }],
      });
      expect(badBlank.ok).toBe(false);
      if (!badBlank.ok) {
        expect(badBlank.error).toBe("invalid_input");
      }

      const badRecipient = await engine.replaceFailed(enq.entry.message_id, {
        content_md: "修正本文",
        recipients: [{ member_id: "   " }],
      });
      expect(badRecipient.ok).toBe(false);
      if (!badRecipient.ok) {
        expect(badRecipient.error).toBe("invalid_input");
      }

      // 元の failed_permanent 行がそのまま保持されていること
      const { entries } = await engine.db.readAll();
      expect(entries).toHaveLength(1);
      expect(entries[0]?.message_id).toBe(enq.entry.message_id);
      expect(entries[0]?.state).toBe("failed_permanent");

      engine.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // L-02: 書き込み障害状態の解除条件
  // ---------------------------------------------------------------------------
  describe("L-02: write_error and quota_exceeded are only cleared after write succeeds", () => {
    it("keeps quota_exceeded across successful reads and clears it on write success", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const engine = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-l02-quota-sticky",
        lockManager,
        broadcastChannel: null,
        transport: {
          async sendMessage() {
            return { status: 500 };
          },
        },
        pollIntervalMs: 60_000,
      });
      await engine.start();
      await engine.notifyLogout();

      // 書き込み時だけ QuotaExceededError を発生させる（トランザクション内でエラーを投げる）
      const origRunTx = engine.db.runTransaction.bind(engine.db);
      let failWrite = true;
      engine.db.runTransaction = async (stores, mode, fn) => {
        if (mode === "readwrite" && failWrite) {
          return origRunTx(stores, mode, async () => {
            throw new DOMException("Quota exceeded", "QuotaExceededError");
          });
        }
        return origRunTx(stores, mode, fn);
      };

      const failRes = await engine.enqueue({
        conversation_id: "conv-l02",
        content_md: "quota fail",
        recipients: [{ member_id: "m-1" }],
      });
      expect(failRes.ok).toBe(false);
      expect(engine.getSnapshot().storageStatus).toBe("quota_exceeded");

      // 読み取りが成功しても quota_exceeded は解除されないこと
      await engine.refreshSnapshot();
      expect(engine.getSnapshot().storageStatus).toBe("quota_exceeded");

      // 書き込みが復旧して成功すると ready に戻ること
      failWrite = false;
      const okRes = await engine.enqueue({
        conversation_id: "conv-l02",
        content_md: "quota recovered",
        recipients: [{ member_id: "m-1" }],
      });
      expect(okRes.ok).toBe(true);
      expect(engine.getSnapshot().storageStatus).toBe("ready");

      engine.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // L-03: Retry-After の HTTP 日付限定
  // ---------------------------------------------------------------------------
  describe("L-03: parseRetryAfter only accepts HTTP-date formats", () => {
    it("rejects non-HTTP-date strings like ISO dates and accepts valid HTTP-date formats", () => {
      const now = Date.UTC(2026, 3, 1, 12, 0, 0);

      // 非 HTTP-date は不正値として null（通常バックオフへフォールバック）
      expect(parseRetryAfter("2099-01-01", now)).toBeNull();
      expect(parseRetryAfter("2099-01-01T00:00:00Z", now)).toBeNull();
      expect(parseRetryAfter("2026/04/01 12:05:00", now)).toBeNull();

      // IMF-fixdate (RFC 9110) は受理
      expect(parseRetryAfter("Wed, 01 Apr 2026 12:01:00 GMT", now)).toBe(now + 60_000);
      // RFC 850 (obsolete) は受理
      expect(parseRetryAfter("Wednesday, 01-Apr-26 12:02:00 GMT", now)).toBe(now + 120_000);
      // asctime() は受理
      expect(parseRetryAfter("Wed Apr  1 12:03:00 2026", now)).toBe(now + 180_000);
    });
  });

  // ---------------------------------------------------------------------------
  // Q-03: 保存領域消失（storage_evicted）の契約
  // ---------------------------------------------------------------------------
  describe("Q-03: storage_evicted marks pending count unavailable while allowing new enqueue/send and persisting evicted flag in meta", () => {
    it("exposes unavailable pending count on storage_evicted, persists flag in meta, and allows new enqueue/send", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const sentIds: string[] = [];

      const engine = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-q03-evicted",
        lockManager,
        broadcastChannel: null,
        transport: {
          async sendMessage(_conv, payload) {
            sentIds.push(payload.message_id);
            return {
              status: 200,
              body: {
                ack: true,
                message_id: payload.message_id,
                job_ids: ["j1"],
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        },
        pollIntervalMs: 30,
      });

      await engine.start();
      await waitFor(() => engine.getSnapshot().isLeader);

      // meta を削除して保存領域消失を模擬
      await engine.db.runTransaction([OUTBOX_STORE_META], "readwrite", async ({ meta }) => {
        await idbRequestToPromise(meta!.delete(OUTBOX_META_KEY));
      });

      await engine.refreshSnapshot();
      expect(engine.getSnapshot().storageStatus).toBe("storage_evicted");
      expect(engine.getPendingCount()).toEqual({ available: false, reason: "storage_evicted" });

      // 消失状態は meta に保持され、以降の読み取りでも公開され続ける
      const afterEvict = await engine.db.readAll();
      expect(
        (afterEvict.meta as OutboxMetaRecord & { storage_evicted?: boolean }).storage_evicted,
      ).toBe(true);

      // 消失検出後の新規記録・送信は許可される
      const enq = await engine.enqueue({
        conversation_id: "conv-q03",
        content_md: "after eviction",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);
      await waitFor(() => sentIds.length === 1);
      expect(engine.getSnapshot().storageStatus).toBe("storage_evicted");
      expect(engine.getPendingCount()).toEqual({ available: false, reason: "storage_evicted" });

      engine.stop();
    });
  });
});
