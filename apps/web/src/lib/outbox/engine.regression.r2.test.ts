import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendDeletionTombstones,
  type ConfirmedMessage,
  createFetchOutboxSyncClient,
  DEFAULT_TOMBSTONE_MAX_ENTRIES,
  DEFAULT_TOMBSTONE_TTL_MS,
  InMemoryBroadcastBus,
  InMemoryLockManager,
  idbRequestToPromise,
  OUTBOX_META_KEY,
  OUTBOX_STORE_ENTRIES,
  OUTBOX_STORE_META,
  OUTBOX_TOMBSTONES_KEY,
  OutboxDb,
  OutboxEngine,
  type OutboxEntry,
  type OutboxMetaRecord,
  type OutboxSyncClient,
  type OutboxTombstonesRecord,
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

function flushIdb(ticks = 25): Promise<void> {
  return (async () => {
    for (let i = 0; i < ticks; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  })();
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

function createControllableOnline(): {
  source: { addOnlineListener(cb: () => void): () => void };
  triggerOnline: () => void;
} {
  const listeners = new Set<() => void>();
  return {
    source: {
      addOnlineListener(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    },
    triggerOnline() {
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

describe("T-19 Review Round 2 Regressions", () => {
  // ---------------------------------------------------------------------------
  // I-01 残存: GET タイムアウト・外部 Abort を本文受信まで有効にする
  // ---------------------------------------------------------------------------
  describe("I-01: GET timeout and external abort must cover response body reading", () => {
    it("I-01 #1: times out fetchMessagesAfter and fetchMessageById when headers arrive immediately but body stalls", async () => {
      const fetchFn = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
        const signal = init?.signal;
        const bodyPromise = new Promise<unknown>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Body aborted", "AbortError")),
            { once: true },
          );
        });
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => bodyPromise,
        } as unknown as Response);
      });

      const client = createFetchOutboxSyncClient({
        fetchFn: fetchFn as unknown as typeof fetch,
        httpTimeoutMs: 50,
      });

      await expect(client.fetchMessagesAfter("conv-i01", 0)).rejects.toThrow();
      await expect(client.fetchMessageById?.("conv-i01", "msg-1")).rejects.toThrow();
    });

    it("I-01 #2: aborts stalled GET body on external AbortSignal and allows subsequent ACK reconciliation to start", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const vis = createControllableVisibility("visible");
      let getCount = 0;

      const fetchFn = vi.fn((url: string | URL | Request, init?: RequestInit) => {
        getCount += 1;
        const signal = init?.signal;
        if (getCount === 1) {
          // 1回目: ヘッダー即時返却、本文がハング（Abort で中断されるべき）
          const stalledBody = new Promise<unknown>((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted during body", "AbortError")),
              { once: true },
            );
          });
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => stalledBody,
          } as unknown as Response);
        }
        // 2回目以降: 確定行を正常返却
        const urlStr = String(url);
        const match = /conversations\/([^/]+)\/sync/.exec(urlStr);
        const convId = match?.[1] ? decodeURIComponent(match[1]) : "conv-i01-2";
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            conversation_id: convId,
            boundary_seq: 1,
            applied_last_seq: 1,
            has_more: false,
            reset_required: false,
            messages: [makeConfirmed(ackedMessageId, convId, 1, "hello i01")],
          }),
        } as unknown as Response);
      });

      let ackedMessageId = "";
      const transport: OutboxTransport = {
        async sendMessage(_conv, payload) {
          ackedMessageId = payload.message_id;
          return {
            status: 200,
            body: {
              ack: true,
              message_id: payload.message_id,
              job_ids: ["j-1"],
              server_seq: 1,
              turn_seq: 1,
            },
          };
        },
      };

      const syncClient = createFetchOutboxSyncClient({
        fetchFn: fetchFn as unknown as typeof fetch,
        httpTimeoutMs: 15_000,
      });

      const engine = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i01-r2-abort-resume",
        lockManager,
        broadcastChannel: null,
        transport,
        syncClient,
        visibilitySource: vis.source,
        pollIntervalMs: 30,
        backoffBaseMs: 20,
      });

      await engine.start();
      const enq = await engine.enqueue({
        conversation_id: "conv-i01-2",
        content_md: "hello i01",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);

      // 1回目の照合 GET が開始されるまで待機
      await waitFor(() => getCount >= 1);
      // 非表示化で外部 AbortSignal を発火 → 本文読み取りを中断させる
      vis.setState("hidden");
      await waitFor(() => !engine.getSnapshot().isLeader);

      // 可視復帰 → 前回の reconcileInFlight がぶら下がっておらず、次の照合が開始・完了すること
      vis.setState("visible");
      await waitFor(() => engine.getSnapshot().entries.length === 0, 3000);
      expect(getCount).toBeGreaterThanOrEqual(2);
      expect(engine.display.hasConfirmedMatch("conv-i01-2", ackedMessageId, 1)).toBe(true);

      engine.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // I-04 残存: tombstone 喪失時の消失行の終端処理
  // ---------------------------------------------------------------------------
  describe("I-04: terminal handling for vanished rows without tombstone", () => {
    it("I-04 #1: retires vanished cancelled row after tombstone TTL expires once a full diff sync completes, but never on incomplete sync", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const bus = new InMemoryBroadcastBus();
      const visA = createControllableVisibility("visible");
      const visB = createControllableVisibility("hidden");
      let nowMs = 1_700_000_000_000;

      // 送信は止めて queued のままにする
      const slowTransport: OutboxTransport = {
        async sendMessage() {
          return { status: 503, body: { error: "down" } };
        },
      };

      let syncMode: "fail" | "page_limit" | "complete_empty" = "fail";
      let syncCalls = 0;
      const syncClient: OutboxSyncClient = {
        async fetchMessagesAfter(conversationId, afterSeq) {
          syncCalls += 1;
          if (syncMode === "fail") {
            throw new Error("sync failed");
          }
          if (syncMode === "page_limit") {
            const seq = afterSeq + 1;
            return {
              conversation_id: conversationId,
              boundary_seq: seq,
              applied_last_seq: seq,
              has_more: true,
              reset_required: false,
              messages: [makeConfirmed(`other-${seq}`, conversationId, seq, `other ${seq}`)],
            };
          }
          return {
            conversation_id: conversationId,
            boundary_seq: afterSeq,
            applied_last_seq: afterSeq,
            has_more: false,
            reset_required: false,
            messages: [],
          };
        },
      };

      const tabA = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i04-r2-ttl",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport: slowTransport,
        syncClient,
        visibilitySource: visA.source,
        now: () => nowMs,
        pollIntervalMs: 60_000,
      });
      const tabB = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i04-r2-ttl",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport: slowTransport,
        syncClient,
        visibilitySource: visB.source,
        now: () => nowMs,
        pollIntervalMs: 60_000,
      });

      // 認証停止を立てて queued 行が送信されないようにする
      await tabA.start();
      await tabB.start();
      await tabA.notifyLogout();

      const enq = await tabA.enqueue({
        conversation_id: "conv-i04-ttl",
        content_md: "to be cancelled",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);
      if (!enq.ok) return;

      await tabA.refreshSnapshot();
      expect(tabA.getConversationDisplay("conv-i04-ttl").rows).toHaveLength(1);

      // 通知喪失状態でタブBが取り消し
      bus.notifyEnabled = false;
      const cancelled = await tabB.cancel(enq.entry.message_id);
      expect(cancelled.ok).toBe(true);

      // 24時間超経過させ tombstone を期限切れにする
      nowMs += DEFAULT_TOMBSTONE_TTL_MS + 10_000;

      // 1) 通信失敗の同期では退行しない
      syncMode = "fail";
      await tabA.refreshSnapshot();
      await waitFor(() => syncCalls >= 1);
      await new Promise((r) => setTimeout(r, 30));
      let display = tabA.getConversationDisplay("conv-i04-ttl");
      expect(
        display.rows.some(
          (r) =>
            r.kind === "local" &&
            r.message_id === enq.entry.message_id &&
            r.syncing_after_remote_delete,
        ),
      ).toBe(true);

      // 2) ページ上限未完了の同期でも絶対に退行しない
      syncMode = "page_limit";
      const pageLimitOk = await tabA.syncConversation("conv-i04-ttl");
      expect(pageLimitOk).toBe(false);
      display = tabA.getConversationDisplay("conv-i04-ttl");
      expect(
        display.rows.some(
          (r) =>
            r.kind === "local" &&
            r.message_id === enq.entry.message_id &&
            r.syncing_after_remote_delete,
        ),
      ).toBe(true);

      // 3) 末尾まで完了（hasMore === false）した同期後は退行する
      syncMode = "complete_empty";
      const completeOk = await tabA.syncConversation("conv-i04-ttl");
      expect(completeOk).toBe(true);
      display = tabA.getConversationDisplay("conv-i04-ttl");
      expect(display.rows.some((r) => r.message_id === enq.entry.message_id)).toBe(false);

      tabA.stop();
      tabB.stop();
    });

    it("I-04 #2: retires vanished cancelled row after tombstone max-entries overflow once full diff sync completes", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const bus = new InMemoryBroadcastBus();
      const visA = createControllableVisibility("visible");
      const visB = createControllableVisibility("hidden");
      let nowMs = 1_700_000_000_000;

      const noopTransport: OutboxTransport = {
        async sendMessage() {
          return { status: 503, body: { error: "down" } };
        },
      };
      const emptySync: OutboxSyncClient = {
        async fetchMessagesAfter(conversationId, afterSeq) {
          return {
            conversation_id: conversationId,
            boundary_seq: afterSeq,
            applied_last_seq: afterSeq,
            has_more: false,
            reset_required: false,
            messages: [],
          };
        },
      };

      const tabA = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i04-r2-max",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport: noopTransport,
        syncClient: emptySync,
        visibilitySource: visA.source,
        now: () => nowMs,
        pollIntervalMs: 60_000,
      });
      const tabB = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i04-r2-max",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport: noopTransport,
        syncClient: emptySync,
        visibilitySource: visB.source,
        now: () => nowMs,
        pollIntervalMs: 60_000,
      });

      await tabA.start();
      await tabB.start();
      await tabA.notifyLogout();

      const enq = await tabA.enqueue({
        conversation_id: "conv-i04-max",
        content_md: "cancelled then evicted from tombstones",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);
      if (!enq.ok) return;

      await tabA.refreshSnapshot();

      // 通知喪失でタブBが取り消し
      bus.notifyEnabled = false;
      const cancelled = await tabB.cancel(enq.entry.message_id);
      expect(cancelled.ok).toBe(true);

      // 200件の上限を超える tombstone を追加して対象行の tombstone を押し出す
      nowMs += 1_000;
      await tabB.db.runTransaction([OUTBOX_STORE_META], "readwrite", async ({ meta }) => {
        if (!meta) return;
        const extras = Array.from({ length: DEFAULT_TOMBSTONE_MAX_ENTRIES + 5 }, (_, i) => ({
          message_id: `overflow-${i}`,
          reason: "acked_reconciled" as const,
          deleted_at: nowMs + i + 1,
        }));
        await appendDeletionTombstones(meta, extras, nowMs + DEFAULT_TOMBSTONE_MAX_ENTRIES + 10);
      });

      await tabA.refreshSnapshot();
      await waitFor(
        () =>
          !tabA
            .getConversationDisplay("conv-i04-max")
            .rows.some((r) => r.message_id === enq.entry.message_id),
      );

      tabA.stop();
      tabB.stop();
    });

    it("I-04 #3: converges acked-reconciled row to confirmed display without dropping it even when tombstone is lost", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const bus = new InMemoryBroadcastBus();
      const visA = createControllableVisibility("visible");
      const visB = createControllableVisibility("hidden");
      let nowMs = 1_700_000_000_000;

      let reconciledId = "";
      const serverMessages: ConfirmedMessage[] = [];

      const transport: OutboxTransport = {
        async sendMessage(_conv, payload) {
          reconciledId = payload.message_id;
          serverMessages.push(
            makeConfirmed(payload.message_id, "conv-i04-ok", 1, payload.content_md),
          );
          return {
            status: 200,
            body: {
              ack: true,
              message_id: payload.message_id,
              job_ids: ["j-1"],
              server_seq: 1,
              turn_seq: 1,
            },
          };
        },
      };

      const syncClient: OutboxSyncClient = {
        async fetchMessagesAfter(conversationId, afterSeq) {
          const msgs = serverMessages.filter(
            (m) => m.conversation_id === conversationId && m.server_seq > afterSeq,
          );
          const lastSeq = msgs[msgs.length - 1]?.server_seq ?? afterSeq;
          return {
            conversation_id: conversationId,
            boundary_seq: lastSeq,
            applied_last_seq: lastSeq,
            has_more: false,
            reset_required: false,
            messages: msgs,
          };
        },
      };

      const tabA = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i04-r2-reconciled",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        syncClient,
        visibilitySource: visA.source,
        now: () => nowMs,
        pollIntervalMs: 60_000,
      });
      const tabB = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i04-r2-reconciled",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        syncClient,
        visibilitySource: visB.source,
        now: () => nowMs,
        pollIntervalMs: 60_000,
      });

      await tabA.start();
      await tabB.start();
      await tabA.notifyLogout();

      const enq = await tabA.enqueue({
        conversation_id: "conv-i04-ok",
        content_md: "delivered and reconciled",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);
      if (!enq.ok) return;
      await tabA.refreshSnapshot();

      // タブAを非表示にし、通知喪失状態でタブBが送信＋照合削除
      bus.notifyEnabled = false;
      visA.setState("hidden");
      visB.setState("visible");
      await tabB.notifyReloginSuccess();
      await waitFor(() => tabB.getSnapshot().entries.length === 0 && reconciledId !== "");

      // 24時間超過させて tombstone を消失させる
      nowMs += DEFAULT_TOMBSTONE_TTL_MS + 10_000;

      // タブAが復帰して再同期 → 確定行として収束し、欠落しないこと
      visB.setState("hidden");
      visA.setState("visible");
      await tabA.refreshSnapshot();
      await waitFor(() =>
        tabA
          .getConversationDisplay("conv-i04-ok")
          .rows.some((r) => r.kind === "confirmed" && r.message_id === enq.entry.message_id),
      );

      tabA.stop();
      tabB.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // I-08: ACK 照合の再試行バックオフ
  // ---------------------------------------------------------------------------
  describe("I-08: ACK reconciliation retry backoff and non-blocking normal POST", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("I-08 #1: bounds reconcile GET attempts by exponential backoff under continuous 503 using fake timers", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      try {
        const idb = new IDBFactory();
        const lockManager = new InMemoryLockManager();
        let nowMs = 1_700_000_000_000;
        let reconcileGets = 0;

        const transport: OutboxTransport = {
          async sendMessage(_conv, payload) {
            return {
              status: 200,
              body: {
                ack: true,
                message_id: payload.message_id,
                job_ids: ["j-1"],
                server_seq: 1,
                turn_seq: 1,
              },
            };
          },
        };

        const failing503Sync: OutboxSyncClient = {
          async fetchMessagesAfter() {
            reconcileGets += 1;
            throw new Error("Sync failed with status 503");
          },
        };

        const engine = new OutboxEngine({
          indexedDB: idb,
          dbName: "test-i08-r2-backoff",
          lockManager,
          broadcastChannel: null,
          transport,
          syncClient: failing503Sync,
          now: () => nowMs,
          pollIntervalMs: 5_000,
          backoffBaseMs: 1_000,
          backoffMaxMs: 30_000,
        });

        await engine.start();
        await flushIdb();
        const enq = await engine.enqueue({
          conversation_id: "conv-i08-1",
          content_md: "acked then 503",
          recipients: [{ member_id: "m-1" }],
        });
        expect(enq.ok).toBe(true);

        // POST 完了＋初回照合起動まで IDB マイクロタスクを進める（経過時間 0ms）
        await flushIdb();
        expect(reconcileGets).toBe(1);

        // 時刻を進めずにさらにティックを回しても即時再試行されないこと
        await flushIdb();
        expect(reconcileGets).toBe(1);

        // 500ms 経過（1s バックオフ未満）→ 再試行されないこと
        nowMs += 500;
        await vi.advanceTimersByTimeAsync(500);
        await flushIdb();
        expect(reconcileGets).toBe(1);

        // 1s 到達（累計 1000ms）→ 2回目が走る（失敗後は 2s バックオフなので次は 3000ms）
        nowMs += 500;
        await vi.advanceTimersByTimeAsync(500);
        await flushIdb();
        expect(reconcileGets).toBe(2);

        // さらに 1500ms（累計 2500ms < 3000ms）→ まだ 2回のまま
        nowMs += 1_500;
        await vi.advanceTimersByTimeAsync(1_500);
        await flushIdb();
        expect(reconcileGets).toBe(2);

        // さらに 500ms（累計 3000ms >= 3000ms）→ 3回目が走る（次は 4s バックオフなので 7000ms）
        nowMs += 500;
        await vi.advanceTimersByTimeAsync(500);
        await flushIdb();
        expect(reconcileGets).toBe(3);

        // 累計 5秒経過しても 3回以下（無制限ループしていない）
        nowMs += 2_000;
        await vi.advanceTimersByTimeAsync(2_000);
        await flushIdb();
        expect(reconcileGets).toBeLessThanOrEqual(3);

        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("I-08 #2: allows normal POST in another conversation during reconcile backoff and expedites on online/new ACK without immediate loop", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      try {
        const idb = new IDBFactory();
        const lockManager = new InMemoryLockManager();
        const online = createControllableOnline();
        let nowMs = 1_700_000_000_000;
        let reconcileGets = 0;
        const sentConvIds: string[] = [];

        const transport: OutboxTransport = {
          async sendMessage(convId, payload) {
            sentConvIds.push(convId);
            return {
              status: 200,
              body: {
                ack: true,
                message_id: payload.message_id,
                job_ids: [`j-${sentConvIds.length}`],
                server_seq: sentConvIds.length,
                turn_seq: sentConvIds.length,
              },
            };
          },
        };

        const failing503Sync: OutboxSyncClient = {
          async fetchMessagesAfter() {
            reconcileGets += 1;
            throw new Error("Sync failed with status 503");
          },
        };

        const engine = new OutboxEngine({
          indexedDB: idb,
          dbName: "test-i08-r2-post-and-online",
          lockManager,
          broadcastChannel: null,
          transport,
          syncClient: failing503Sync,
          onlineSource: online.source,
          now: () => nowMs,
          pollIntervalMs: 5_000,
          backoffBaseMs: 1_000,
          backoffMaxMs: 30_000,
        });

        await engine.start();
        await flushIdb();
        await engine.enqueue({
          conversation_id: "conv-a",
          content_md: "msg a",
          recipients: [{ member_id: "m-1" }],
        });
        await flushIdb();
        expect(sentConvIds).toEqual(["conv-a"]);
        expect(reconcileGets).toBe(1);

        // 照合バックオフ中（+100ms < 1000ms）に別会話へ POST を投入 → 即座に送信されること
        nowMs += 100;
        await engine.enqueue({
          conversation_id: "conv-b",
          content_md: "msg b",
          recipients: [{ member_id: "m-1" }],
        });
        await flushIdb();
        expect(sentConvIds).toEqual(["conv-a", "conv-b"]);

        // 新規 ACK 追加で照合は早まるが、失敗直後の即時再試行ループにはならない
        const countAfterNewAck = reconcileGets;
        expect(countAfterNewAck).toBeGreaterThanOrEqual(2);
        await vi.advanceTimersByTimeAsync(200);
        await flushIdb();
        expect(reconcileGets).toBe(countAfterNewAck);

        // online 復帰でも照合を早められるが、失敗直後の即時再試行ループにはならない
        online.triggerOnline();
        await flushIdb();
        expect(reconcileGets).toBeGreaterThan(countAfterNewAck);
        const countAfterOnline = reconcileGets;
        await vi.advanceTimersByTimeAsync(200);
        await flushIdb();
        expect(reconcileGets).toBe(countAfterOnline);

        engine.stop();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // I-09: 100ページ超の全件再照合を途中から再開する
  // ---------------------------------------------------------------------------
  describe("I-09: resumable full rescan beyond 100 pages", () => {
    it("I-09: resumes full rescan from page 100 cursor without breaking normal diff cursor and reaches fetchMessageById / reconcile_failed", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const afterSeqHistory: number[] = [];
      let fetchByIdCalls = 0;
      const totalPages = 105;

      const transport: OutboxTransport = {
        async sendMessage(_conv, payload) {
          return {
            status: 200,
            body: {
              ack: true,
              message_id: payload.message_id,
              job_ids: ["j-i09"],
              server_seq: 999,
              turn_seq: 999,
            },
          };
        },
      };

      const syncClient: OutboxSyncClient = {
        async fetchMessagesAfter(conversationId, afterSeq) {
          afterSeqHistory.push(afterSeq);
          if (afterSeq >= totalPages) {
            return {
              conversation_id: conversationId,
              boundary_seq: totalPages,
              applied_last_seq: totalPages,
              has_more: false,
              reset_required: false,
              messages: [],
            };
          }
          const nextSeq = afterSeq + 1;
          return {
            conversation_id: conversationId,
            boundary_seq: totalPages,
            applied_last_seq: nextSeq,
            has_more: nextSeq < totalPages,
            reset_required: false,
            messages: [makeConfirmed(`srv-${nextSeq}`, conversationId, nextSeq, `msg ${nextSeq}`)],
          };
        },
        async fetchMessageById() {
          fetchByIdCalls += 1;
          return null;
        },
      };

      const engine = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-i09-r2-rescan",
        lockManager,
        broadcastChannel: null,
        transport,
        syncClient,
        pollIntervalMs: 30,
        backoffBaseMs: 20,
      });

      await engine.start();
      // 事前に通常差分カーソルを 105 まで進めておく（通常差分は完了済み、全件再取得が必要な状態）
      engine.applyConfirmedMessages("conv-i09", [makeConfirmed("srv-105", "conv-i09", 105)], 105);
      expect(engine.display.getCursorSeq("conv-i09")).toBe(105);

      const enq = await engine.enqueue({
        conversation_id: "conv-i09",
        content_md: "missing on server",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);
      if (!enq.ok) return;

      // 最終的に個別取得 API と reconcile_failed = true に到達すること
      await waitFor(() => {
        const entry = engine
          .getSnapshot()
          .entries.find((e) => e.message_id === enq.entry.message_id);
        return entry?.state === "acked" && entry.reconcile_failed === true;
      }, 4000);

      expect(fetchByIdCalls).toBe(1);
      // 1回目の全件再取得は 0 から 99（100ページ）、2回目は 100 から再開して 105 で完了する（0 からやり直さない）
      const zeroStarts = afterSeqHistory.filter((seq) => seq === 0);
      expect(zeroStarts).toHaveLength(1);
      expect(afterSeqHistory).toContain(100);
      // 通常差分カーソルは壊れず 105 を維持
      expect(engine.display.getCursorSeq("conv-i09")).toBe(105);

      engine.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // I-10: 保存領域消失フラグの永続化再試行
  // ---------------------------------------------------------------------------
  describe("I-10: retry persisting storage_evicted flag after initial write failure", () => {
    it("I-10: retries persisting storage_evicted on subsequent readAll and shares it with another instance", async () => {
      const idb = new IDBFactory();
      const dbName = "test-i10-r2-evicted";
      let nowMs = 1_700_000_000_000;

      const dbA = new OutboxDb({ indexedDB: idb, dbName, now: () => nowMs });
      const firstRead = await dbA.readAll();
      expect(firstRead.meta.storage_evicted).toBe(false);
      expect(dbA.getStatus()).toBe("ready");

      // 保存領域消失後に別タブが新しい空 meta（新しい initialized_at、storage_evicted: false）を作った状態を模擬
      nowMs += 5_000;
      await dbA.runTransaction([OUTBOX_STORE_META], "readwrite", async ({ meta }) => {
        if (!meta) return;
        const freshMeta: OutboxMetaRecord = {
          ...firstRead.meta,
          initialized_at: nowMs,
          next_enqueue_seq: 1,
          storage_evicted: false,
        };
        await idbRequestToPromise(meta.put(freshMeta));
      });

      // 初回の storage_evicted 永続化書き込みだけを失敗させる
      const origRunTx = dbA.runTransaction.bind(dbA);
      let failNextWrite = true;
      vi.spyOn(dbA, "runTransaction").mockImplementation(async (stores, mode, fn) => {
        if (mode === "readwrite" && failNextWrite) {
          failNextWrite = false;
          throw new DOMException("Temporary write error", "AbortError");
        }
        return origRunTx(stores, mode, fn);
      });

      // 1回目 readAll: 消失を検出するが永続化に失敗する
      const read1 = await dbA.readAll();
      expect(read1.meta.storage_evicted).toBe(true);
      expect(dbA.getStatus()).toBe("storage_evicted");

      // この時点では IDB 上の meta.storage_evicted はまだ false
      const dbCheckBefore = new OutboxDb({ indexedDB: idb, dbName, now: () => nowMs });
      const beforeRetry = await dbCheckBefore.readAll();
      expect(beforeRetry.meta.storage_evicted).toBe(false);
      dbCheckBefore.close();

      // 2回目 readAll: IDB 書き込み復旧後に自動で永続化を再試行すること
      const read2 = await dbA.readAll();
      expect(read2.meta.storage_evicted).toBe(true);
      expect(dbA.getStatus()).toBe("storage_evicted");

      // 別インスタンス（別タブ）から meta を読むと storage_evicted: true が共有されていること
      const dbB = new OutboxDb({ indexedDB: idb, dbName, now: () => nowMs });
      const readB = await dbB.readAll();
      expect(readB.meta.storage_evicted).toBe(true);
      expect(dbB.getStatus()).toBe("storage_evicted");

      dbA.close();
      dbB.close();
    });
  });

  // ---------------------------------------------------------------------------
  // L-02 残存: 実書き込みなしの readwrite 成功で容量障害を解除しない
  // ---------------------------------------------------------------------------
  describe("L-02: only clear write_error / quota_exceeded on readwrite transaction with actual write", () => {
    it("L-02: keeps quota_exceeded on read-only readwrite tx and clears it only after actual put/delete commits", async () => {
      const idb = new IDBFactory();
      const db = new OutboxDb({ indexedDB: idb, dbName: "test-l02-r2" });
      await db.readAll();

      // QuotaExceededError を発生させて quota_exceeded 状態にする
      await expect(
        db.runTransaction([OUTBOX_STORE_META], "readwrite", async () => {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }),
      ).rejects.toThrow();
      expect(db.getStatus()).toBe("quota_exceeded");

      // 読み取りだけ行う readwrite トランザクション（回復対象なし等）が成功しても quota_exceeded を解除しないこと
      await db.runTransaction([OUTBOX_STORE_ENTRIES], "readwrite", async ({ outbox }) => {
        if (!outbox) return false;
        const entries = (await idbRequestToPromise(outbox.getAll())) as OutboxEntry[];
        return entries.length > 0;
      });
      expect(db.getStatus()).toBe("quota_exceeded");

      // 実書き込み（put）を伴う readwrite トランザクションが正常コミットしたら ready に戻ること
      await db.runTransaction([OUTBOX_STORE_META], "readwrite", async ({ meta }) => {
        if (!meta) return;
        const current = (await idbRequestToPromise(meta.get(OUTBOX_META_KEY))) as OutboxMetaRecord;
        await idbRequestToPromise(meta.put({ ...current }));
      });
      expect(db.getStatus()).toBe("ready");

      db.close();
    });
  });

  // ---------------------------------------------------------------------------
  // L-03 残存: HTTP-date の暦日検証
  // ---------------------------------------------------------------------------
  describe("L-03: reject invalid calendar dates in HTTP-date Retry-After", () => {
    it("L-03: rejects non-existent calendar dates and accepts valid dates including leap day", () => {
      const nowMs = Date.UTC(2035, 0, 1, 0, 0, 0);

      // 不正な暦日（2月31日、4月31日、非閏年の2月29日、不正時刻、RFC850/asctime 形式）は null（通常バックオフへフォールバック）
      expect(parseRetryAfter("Sat, 31 Feb 2035 00:00:00 GMT", nowMs)).toBeNull();
      expect(parseRetryAfter("Sun, 31 Apr 2035 00:00:00 GMT", nowMs)).toBeNull();
      expect(parseRetryAfter("Thu, 29 Feb 2035 00:00:00 GMT", nowMs)).toBeNull();
      expect(parseRetryAfter("Mon, 01 Jan 2035 25:00:00 GMT", nowMs)).toBeNull();
      expect(parseRetryAfter("Saturday, 31-Feb-35 00:00:00 GMT", nowMs)).toBeNull();
      expect(parseRetryAfter("Sat Feb 31 00:00:00 2035", nowMs)).toBeNull();

      // 正当な HTTP-date（通常日付・閏年 2036-02-29）は受理される
      expect(parseRetryAfter("Wed, 21 Oct 2035 07:28:00 GMT", nowMs)).toBe(
        Date.UTC(2035, 9, 21, 7, 28, 0),
      );
      expect(parseRetryAfter("Fri, 29 Feb 2036 12:34:56 GMT", nowMs)).toBe(
        Date.UTC(2036, 1, 29, 12, 34, 56),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Q-04: 修正再送の tombstone（replaced）
  // ---------------------------------------------------------------------------
  describe("Q-04: replaceFailed records replaced tombstone so other tabs retire old row immediately", () => {
    it("Q-04: retires old row without leaving it syncing when tab A never observed failed_permanent before tab B replaced it", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const bus = new InMemoryBroadcastBus();
      const visA = createControllableVisibility("hidden");
      const visB = createControllableVisibility("visible");

      let postAttempt = 0;
      const transport: OutboxTransport = {
        async sendMessage() {
          postAttempt += 1;
          if (postAttempt === 1) {
            return { status: 422, body: { error: "validation_error", message: "too long" } };
          }
          // 置換後の新行はまだ送信完了させない（503 で queued のまま残す）
          return { status: 503, body: { error: "unavailable" } };
        },
      };

      const tabA = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-q04-r2-replaced",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        visibilitySource: visA.source,
        pollIntervalMs: 60_000,
      });
      const tabB = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-q04-r2-replaced",
        lockManager,
        broadcastChannel: bus.createChannel(),
        transport,
        visibilitySource: visB.source,
        pollIntervalMs: 60_000,
      });

      await tabA.start();
      await tabB.start();
      // まず送信を止めた状態でタブAが queued 行 X を観測する
      await tabB.notifyLogout();

      const enq = await tabB.enqueue({
        conversation_id: "conv-q04",
        content_md: "bad content",
        recipients: [{ member_id: "m-1" }],
      });
      expect(enq.ok).toBe(true);
      if (!enq.ok) return;

      await tabA.refreshSnapshot();
      expect(
        tabA
          .getConversationDisplay("conv-q04")
          .rows.some((r) => r.kind === "local" && r.message_id === enq.entry.message_id),
      ).toBe(true);

      // 通知喪失状態にし、タブBで X を failed_permanent → 修正再送（新ID Y へ置換）
      bus.notifyEnabled = false;
      await tabB.notifyReloginSuccess();
      await waitFor(() =>
        tabB
          .getSnapshot()
          .entries.some(
            (e) => e.message_id === enq.entry.message_id && e.state === "failed_permanent",
          ),
      );

      const replaced = await tabB.replaceFailed(enq.entry.message_id, {
        content_md: "fixed content",
        recipients: [{ member_id: "m-1" }],
      });
      expect(replaced.ok).toBe(true);
      if (!replaced.ok) return;

      // IDB の tombstone に reason: "replaced" が記録されていること
      const tombstones = await tabB.db.runTransaction(
        [OUTBOX_STORE_META],
        "readonly",
        async ({ meta }) => {
          if (!meta) return [];
          const rec = (await idbRequestToPromise(meta.get(OUTBOX_TOMBSTONES_KEY))) as
            | OutboxTombstonesRecord
            | undefined;
          return rec?.entries ?? [];
        },
      );
      expect(
        tombstones.some((t) => t.message_id === enq.entry.message_id && t.reason === "replaced"),
      ).toBe(true);

      // タブAは failed_permanent を一度も観測せずに次のスナップショットを取得
      await tabA.refreshSnapshot();
      const rowsA = tabA.getConversationDisplay("conv-q04").rows;
      // 旧行 X は「同期中」として残らず即座に退行し、置換後の新行 Y のみが表示されること
      expect(rowsA.some((r) => r.message_id === enq.entry.message_id)).toBe(false);
      expect(rowsA.some((r) => r.message_id === replaced.entry.message_id)).toBe(true);

      tabA.stop();
      tabB.stop();
    });
  });

  // ---------------------------------------------------------------------------
  // Q-05: 会話単位の同期要求の統合（実行中1件＋保留中再実行1件まで）
  // ---------------------------------------------------------------------------
  describe("Q-05: coalesce per-conversation sync requests to at most 1 active + 1 pending", () => {
    it("Q-05: coalesces burst of syncConversation calls into 1 active + 1 pending rerun", async () => {
      const idb = new IDBFactory();
      const lockManager = new InMemoryLockManager();
      const firstGet = createDeferred<void>();
      let fetchCalls = 0;

      const syncClient: OutboxSyncClient = {
        async fetchMessagesAfter(conversationId, afterSeq) {
          fetchCalls += 1;
          if (fetchCalls === 1) {
            await firstGet.promise;
          }
          const nextSeq = afterSeq + 1;
          return {
            conversation_id: conversationId,
            boundary_seq: nextSeq,
            applied_last_seq: nextSeq,
            has_more: false,
            reset_required: false,
            messages: [
              makeConfirmed(`m-${fetchCalls}`, conversationId, nextSeq, `m ${fetchCalls}`),
            ],
          };
        },
      };

      const engine = new OutboxEngine({
        indexedDB: idb,
        dbName: "test-q05-r2-coalesce",
        lockManager,
        broadcastChannel: null,
        transport: {
          async sendMessage() {
            return { status: 503 };
          },
        },
        syncClient,
        pollIntervalMs: 60_000,
      });

      await engine.start();

      // 1回目の GET が完了する前に、ポーリングや照合などから大量の同期要求を発行
      const p1 = engine.display.syncConversation("conv-q05");
      await waitFor(() => fetchCalls === 1);

      const burst: Promise<boolean>[] = [];
      for (let i = 0; i < 10; i += 1) {
        burst.push(engine.display.syncConversation("conv-q05"));
      }

      // 1回目の GET を解放
      firstGet.resolve();
      const [r1, ...rest] = await Promise.all([p1, ...burst]);
      expect(r1).toBe(true);
      expect(rest.every((ok) => ok === true)).toBe(true);

      // 実行中1件 + 保留中の再実行1件 = 合計2回のみ実行されること（11回ではない）
      expect(fetchCalls).toBe(2);

      engine.stop();
    });
  });
});
