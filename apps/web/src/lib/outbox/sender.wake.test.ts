// @vitest-environment node
import { IDBFactory } from "fake-indexeddb";
import { expect, it, vi } from "vitest";
import { idbRequestToPromise, OutboxDb } from "./db";
import { InMemoryLockManager } from "./locks";
import { OutboxSender } from "./sender";
import { OUTBOX_STORE_ENTRIES, OUTBOX_STORE_META, type OutboxEntry } from "./types";

function gate() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

it("starts the newly committed message without a poll when wake precedes the stale snapshot return", async () => {
  const db = new OutboxDb({ indexedDB: new IDBFactory(), dbName: "outbox-lost-wake" });
  const stores = [OUTBOX_STORE_ENTRIES, OUTBOX_STORE_META];
  const messageId = "01900000-0000-7000-8000-000000000001";
  const injected = gate();
  const reply = gate();
  const leaderDone = gate();
  const starts: string[] = [];
  const sender = new OutboxSender({
    db,
    lockManager: new InMemoryLockManager(),
    pollIntervalMs: 60_000,
    onLeaderChange: (leader) => {
      if (!leader) leaderDone.resolve();
    },
    transport: {
      async sendMessage(_conversationId, payload) {
        starts.push(payload.message_id);
        await reply.promise; // Observe the start, not the eventual ACK.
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
  });

  // Freeze polling, not the Node task queue (fake-indexeddb uses setImmediate).
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const readAll = db.readAll.bind(db);
  const spy = vi.spyOn(db, "readAll").mockImplementationOnce(async () => {
    try {
      const stale = await readAll();
      expect(stale.entries).toHaveLength(0);
      const seq = stale.meta.next_enqueue_seq;
      const entry: OutboxEntry = {
        message_id: messageId,
        conversation_id: "c1",
        request: {
          message_id: messageId,
          content_md: "lost wake",
          recipients: [{ member_id: "m1" }],
        },
        enqueue_seq: seq,
        enqueued_at: Date.now(),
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
      };
      // runTransaction resolves on tx.complete, not merely request.onsuccess.
      await db.runTransaction(stores, "readwrite", async ({ outbox, meta }) => {
        if (!outbox || !meta) throw new Error("Missing outbox stores");
        await idbRequestToPromise(outbox.add(entry));
        await idbRequestToPromise(meta.put({ ...stale.meta, next_enqueue_seq: seq + 1 }));
      });
      sender.wake();
      injected.resolve();
      return stale;
    } catch (error) {
      injected.reject(error); // Surface fixture failures even if the sender retries IDB reads.
      throw error;
    }
  });

  try {
    sender.start();
    await injected.promise;
    // Each readwrite barrier waits for earlier transactions on both stores.
    // After the stale read, one turn can precede the sender's re-read, then
    // only the re-read and the attempt-start commit are needed before HTTP.
    // A fourth barrier gives the resulting promise continuations a turn.
    // These empty transactions neither change data nor issue another wake.
    for (let i = 0; i < 4 && starts.length === 0; i++) {
      await db.runTransaction(stores, "readwrite", () => Promise.resolve());
    }
    expect(starts).toEqual([messageId]);
  } finally {
    const wasLeader = sender.getIsLeader();
    sender.stop();
    reply.resolve();
    try {
      if (wasLeader) await leaderDone.promise;
    } finally {
      spy.mockRestore();
      db.close();
      vi.useRealTimers();
    }
  }
});
