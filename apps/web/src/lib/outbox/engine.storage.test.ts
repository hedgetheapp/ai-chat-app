import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import {
  createUnavailableLockManager,
  InMemoryBroadcastBus,
  InMemoryLockManager,
  OutboxDb,
  OutboxDbError,
  OutboxEngine,
  type OutboxTransport,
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

describe("OutboxEngine: IDB failures, schema migration, Web Locks unavailable (O-04)", () => {
  it("rejects enqueue on initial write failure (including QuotaExceededError) without creating optimistic entry or sending HTTP", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const bus = new InMemoryBroadcastBus();
    let httpCalls = 0;

    const transport: OutboxTransport = {
      async sendMessage() {
        httpCalls += 1;
        return { status: 200, body: {} };
      },
    };

    const engine = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-idb-quota",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport,
      pollIntervalMs: 30,
    });
    await engine.start();

    // 初回書き込み時に QuotaExceededError を注入
    const origRunTx = engine.db.runTransaction.bind(engine.db);
    let failNextWrite = true;
    engine.db.runTransaction = async (stores, mode, fn) => {
      if (mode === "readwrite" && failNextWrite) {
        failNextWrite = false;
        throw new OutboxDbError("quota_exceeded", "QuotaExceededError");
      }
      return origRunTx(stores, mode, fn);
    };

    const res = await engine.enqueue({
      conversation_id: "conv-1",
      content_md: "保存失敗する本文",
      recipients: [{ member_id: "m-1" }],
    });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("quota_exceeded");
    expect(engine.getSnapshot().entries).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 60));
    expect(httpCalls).toBe(0);

    engine.stop();
  });

  it("does not send HTTP if pre-send IDB update fails, and prioritizes committing ACK over re-POST if post-send IDB write fails", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const bus = new InMemoryBroadcastBus();
    let httpCalls = 0;

    const transport: OutboxTransport = {
      async sendMessage(_conv, payload) {
        httpCalls += 1;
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

    const engine = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-idb-mid-failure",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport,
      pollIntervalMs: 40,
    });
    await engine.start();

    const origRunTx = engine.db.runTransaction.bind(engine.db);
    let writeCount = 0;
    let failPreSend = true;
    let failPostSend = true;

    engine.db.runTransaction = async (stores, mode, fn) => {
      if (mode === "readwrite") {
        writeCount += 1;
        // writeCount === 1 は enqueue
        // writeCount === 2 は送信前 sending コミット → 失敗させる
        if (writeCount === 2 && failPreSend) {
          failPreSend = false;
          throw new OutboxDbError("write_error", "Simulated pre-send write failure");
        }
        // writeCount === 3 は送信前 sending コミット成功、writeCount === 4 は送信後 ACK コミット → 失敗させる
        if (writeCount === 4 && failPostSend) {
          failPostSend = false;
          throw new OutboxDbError("write_error", "Simulated post-send ACK write failure");
        }
      }
      return origRunTx(stores, mode, fn);
    };

    const res = await engine.enqueue({
      conversation_id: "conv-1",
      content_md: "ACK記録リトライ",
      recipients: [{ member_id: "m-1" }],
    });
    expect(res.ok).toBe(true);

    // 送信前失敗では HTTP が飛ばず、次回リトライで 1 回だけ HTTP 送信 → 送信後 ACK 書き込み失敗 → 再 POST せず記録だけ再試行して acked
    await waitFor(() => engine.getSnapshot().entries[0]?.state === "acked");
    expect(httpCalls).toBe(1);
    expect(engine.getSnapshot().pendingAckCommitCount).toBe(0);

    engine.stop();
  });

  it("exposes unavailable status and non-zero pendingCount when IndexedDB is unavailable", async () => {
    const lockManager = new InMemoryLockManager();
    const transport: OutboxTransport = {
      async sendMessage() {
        throw new Error("should not send");
      },
    };

    const engine = new OutboxEngine({
      indexedDB: null,
      lockManager,
      broadcastChannel: null,
      transport,
    });
    await engine.start();

    expect(engine.getSnapshot().storageStatus).toBe("unavailable");
    expect(engine.getPendingCount()).toEqual({ available: false, reason: "unavailable" });
    const res = await engine.enqueue({
      conversation_id: "conv-1",
      content_md: "不可環境",
      recipients: [{ member_id: "m-1" }],
    });
    expect(res.ok).toBe(false);

    engine.stop();
  });

  it("stops writes and sending in read-only mode when Web Locks is unavailable while keeping IDB readable", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    let httpCalls = 0;
    const transport: OutboxTransport = {
      async sendMessage() {
        httpCalls += 1;
        return { status: 500 };
      },
    };

    // まず通常環境で1件投入して停止
    const normalTab = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-weblocks-unavail",
      lockManager,
      broadcastChannel: null,
      transport,
      backoffBaseMs: 60_000,
    });
    await normalTab.start();
    const enq = await normalTab.enqueue({
      conversation_id: "conv-1",
      content_md: "残存エントリ",
      recipients: [{ member_id: "m-1" }],
    });
    expect(enq.ok).toBe(true);
    normalTab.stop();
    httpCalls = 0;

    // Web Locks 利用不可環境で同じ IDB を開く
    const roTab = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-weblocks-unavail",
      lockManager: createUnavailableLockManager(),
      broadcastChannel: null,
      transport,
    });
    await roTab.start();

    expect(roTab.getSnapshot().lockStatus).toBe("unavailable");
    expect(roTab.getSnapshot().readOnly).toBe(true);
    expect(roTab.getSnapshot().entries).toHaveLength(1);
    expect(roTab.getPendingCount()).toEqual({ available: true, count: 1 });

    // 新規投入は拒否され、送信も走らない
    const roEnq = await roTab.enqueue({
      conversation_id: "conv-1",
      content_md: "新規不可",
      recipients: [{ member_id: "m-1" }],
    });
    expect(roEnq.ok).toBe(false);
    if (!roEnq.ok) expect(roEnq.error).toBe("lock_unavailable");
    await new Promise((r) => setTimeout(r, 60));
    expect(httpCalls).toBe(0);

    roTab.stop();
  });

  it("stops old tab on versionchange, preserves data on migration failure rollback without deleting DB", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const transport: OutboxTransport = {
      async sendMessage() {
        return { status: 500 };
      },
    };

    // v1 で旧タブを開き 1 件投入
    const oldTab = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-migration-db",
      dbVersion: 1,
      lockManager,
      broadcastChannel: null,
      transport,
      backoffBaseMs: 60_000,
    });
    await oldTab.start();
    const enq = await oldTab.enqueue({
      conversation_id: "conv-1",
      content_md: "移行対象の本文",
      recipients: [{ member_id: "m-1" }],
    });
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;

    // v2 への移行で失敗させる → 旧タブは versionchange で停止・クローズ、v2 移行はロールバック
    const failingV2 = new OutboxDb({
      indexedDB: idb,
      dbName: "test-migration-db",
      version: 2,
      onUpgrade() {
        throw new Error("Simulated migration error");
      },
    });

    await expect(failingV2.open()).rejects.toThrow();
    expect(failingV2.getStatus()).toBe("migration_failed");
    expect(oldTab.getSnapshot().storageStatus).toBe("version_outdated");
    expect(oldTab.getSnapshot().readOnly).toBe(true);

    // 旧タブは新規書き込みを拒否する
    const blockedEnq = await oldTab.enqueue({
      conversation_id: "conv-1",
      content_md: "旧タブ書き込み不可",
      recipients: [{ member_id: "m-1" }],
    });
    expect(blockedEnq.ok).toBe(false);
    if (!blockedEnq.ok) expect(blockedEnq.error).toBe("version_outdated");

    // DB は削除・再作成されておらず、v1 の既存データがそのまま残っている
    const verifyV1 = new OutboxDb({
      indexedDB: idb,
      dbName: "test-migration-db",
      version: 1,
    });
    const { entries } = await verifyV1.readAll();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.message_id).toBe(enq.entry.message_id);
    expect(entries[0]?.request.content_md).toBe("移行対象の本文");

    verifyV1.close();
    oldTab.stop();
  });
});
