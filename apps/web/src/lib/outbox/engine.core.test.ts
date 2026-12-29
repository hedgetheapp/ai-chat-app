import { isUuidV7 } from "@ai-chat-app/shared";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import {
  type ConfirmedMessage,
  InMemoryBroadcastBus,
  InMemoryLockManager,
  OutboxEngine,
  type OutboxHttpResponse,
  type OutboxRequestPayload,
  type OutboxSyncClient,
  type OutboxTransport,
} from "./index";

async function waitFor(
  predicate: () => boolean,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 3000;
  const intervalMs = options.intervalMs ?? 10;
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function createFakeServer() {
  const nextSeqByConv = new Map<string, number>();
  const acceptedByOp = new Map<
    string,
    {
      fingerprint: string;
      ack: {
        ack: true;
        message_id: string;
        job_ids: string[];
        server_seq: number;
        turn_seq: number;
      };
    }
  >();
  const messagesByConv = new Map<string, ConfirmedMessage[]>();
  const sentPayloads: Array<{ conversationId: string; payload: OutboxRequestPayload }> = [];

  const transport: OutboxTransport = {
    async sendMessage(conversationId, payload): Promise<OutboxHttpResponse> {
      sentPayloads.push({ conversationId, payload });
      const fingerprint = JSON.stringify({
        conversationId,
        content_md: payload.content_md,
        recipients: payload.recipients,
        job_type: payload.job_type ?? "chat_reply",
      });
      const existing = acceptedByOp.get(payload.message_id);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          return { status: 409, body: { error: "fingerprint_mismatch" } };
        }
        return { status: 200, body: existing.ack };
      }

      const seq = (nextSeqByConv.get(conversationId) ?? 0) + 1;
      nextSeqByConv.set(conversationId, seq);
      const ack = {
        ack: true as const,
        message_id: payload.message_id,
        job_ids: [`job-${seq}`],
        server_seq: seq,
        turn_seq: seq,
      };
      acceptedByOp.set(payload.message_id, { fingerprint, ack });

      const list = messagesByConv.get(conversationId) ?? [];
      list.push({
        id: payload.message_id,
        conversation_id: conversationId,
        project_id: null,
        server_seq: seq,
        turn_seq: seq,
        sender_type: "user",
        sender_member_id: null,
        content_md: payload.content_md,
        delivery_status: "accepted",
        job_id: `job-${seq}`,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      messagesByConv.set(conversationId, list);
      return { status: 200, body: ack };
    },
  };

  const syncClient: OutboxSyncClient = {
    async fetchMessagesAfter(conversationId, afterSeq) {
      const all = messagesByConv.get(conversationId) ?? [];
      const boundarySeq = all.length > 0 ? all[all.length - 1]!.server_seq : 0;
      const filtered = all.filter((m) => m.server_seq > afterSeq);
      return {
        conversation_id: conversationId,
        boundary_seq: boundarySeq,
        applied_last_seq: boundarySeq,
        has_more: false,
        reset_required: afterSeq > boundarySeq,
        messages: filtered,
      };
    },
  };

  return { transport, syncClient, sentPayloads, messagesByConv };
}

describe("OutboxEngine core: state machine, ordering, replace, cancel (O-01)", () => {
  it("enqueues with UUIDv7, fixes payload, calls storage.persist, and reconciles to deletion", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const bus = new InMemoryBroadcastBus();
    const server = createFakeServer();
    const persistMock = vi.fn(async () => true);

    const engine = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-core-1",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport: server.transport,
      syncClient: server.syncClient,
      requestPersistentStorage: persistMock,
      pollIntervalMs: 50,
    });

    await engine.start();

    const draft = {
      conversation_id: "conv-1",
      content_md: "元の本文",
      recipients: [{ member_id: "m-1" }] as const,
    };
    const res = await engine.enqueue(draft);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(isUuidV7(res.entry.message_id)).toBe(true);
    expect(res.entry.enqueue_seq).toBe(1);
    expect(res.entry.state).toBe("queued");
    expect(persistMock).toHaveBeenCalledTimes(1);

    await waitFor(
      () => server.sentPayloads.length === 1 && engine.getSnapshot().entries.length === 0,
    );
    expect(server.sentPayloads).toHaveLength(1);
    expect(server.sentPayloads[0]?.payload.message_id).toBe(res.entry.message_id);
    expect(server.sentPayloads[0]?.payload.content_md).toBe("元の本文");

    // Display model has confirmed row and pending count is 0
    const display = engine.getConversationDisplay("conv-1");
    expect(display.rows).toHaveLength(1);
    expect(display.rows[0]?.kind).toBe("confirmed");
    expect(engine.getPendingCount()).toEqual({ available: true, count: 0 });

    engine.stop();
  });

  it("preserves enqueue_seq order within same conversation while allowing other conversations to proceed", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const bus = new InMemoryBroadcastBus();
    const sentOrder: string[] = [];
    let releaseFirstA: (() => void) | null = null;
    let convAFirstDone = false;

    const transport: OutboxTransport = {
      async sendMessage(conversationId, payload) {
        sentOrder.push(`${conversationId}:${payload.content_md}`);
        if (payload.content_md === "A1") {
          // 1回目失敗(500)でバックオフ待ちにさせる
          if (!convAFirstDone) {
            convAFirstDone = true;
            await new Promise<void>((r) => {
              releaseFirstA = r;
            });
            return { status: 500, body: { error: "temp" } };
          }
        }
        return {
          status: 200,
          body: {
            ack: true,
            message_id: payload.message_id,
            job_ids: [`job-${sentOrder.length}`],
            server_seq: sentOrder.length,
            turn_seq: sentOrder.length,
          },
        };
      },
    };

    const engine = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-order-2",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport,
      backoffBaseMs: 120,
      pollIntervalMs: 30,
    });

    await engine.start();

    await engine.enqueue({
      conversation_id: "conv-A",
      content_md: "A1",
      recipients: [{ member_id: "m-1" }],
    });
    await engine.enqueue({
      conversation_id: "conv-A",
      content_md: "A2",
      recipients: [{ member_id: "m-1" }],
    });
    await engine.enqueue({
      conversation_id: "conv-B",
      content_md: "B1",
      recipients: [{ member_id: "m-1" }],
    });

    await waitFor(() => releaseFirstA !== null);
    // A1 が送信中なので A2 はまだ送られない
    expect(sentOrder).toEqual(["conv-A:A1"]);
    releaseFirstA!();

    // A1 が 500 でバックオフ待ちの間、別会話の B1 は先に送信される。A2 は A1 の ACK まで送られない
    await waitFor(() => sentOrder.includes("conv-B:B1"));
    expect(sentOrder.indexOf("conv-B:B1")).toBeGreaterThan(0);
    expect(sentOrder).not.toContain("conv-A:A2");

    // バックオフ経過後、A1 が ACK されてから A2 が送られる
    await waitFor(() => sentOrder.includes("conv-A:A2"));
    const a1RetryIndex = sentOrder.lastIndexOf("conv-A:A1");
    const a2Index = sentOrder.indexOf("conv-A:A2");
    expect(a1RetryIndex).toBeGreaterThan(0);
    expect(a2Index).toBeGreaterThan(a1RetryIndex);

    engine.stop();
  });

  it("blocks same conversation on failed_permanent, preserves order on replaceFailed, and resumes on cancel", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const bus = new InMemoryBroadcastBus();
    const sentTexts: string[] = [];

    const transport: OutboxTransport = {
      async sendMessage(_conversationId, payload) {
        sentTexts.push(payload.content_md);
        if (payload.content_md === "BAD-1") {
          return { status: 422, body: { error: "invalid_content", message: "文字数超過" } };
        }
        if (payload.content_md === "BAD-2") {
          return { status: 400, body: { error: "bad_request" } };
        }
        return {
          status: 200,
          body: {
            ack: true,
            message_id: payload.message_id,
            job_ids: ["job-1"],
            server_seq: sentTexts.length,
            turn_seq: sentTexts.length,
          },
        };
      },
    };

    const engine = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-replace-cancel",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport,
      pollIntervalMs: 30,
    });

    await engine.start();

    const r1 = await engine.enqueue({
      conversation_id: "conv-1",
      content_md: "BAD-1",
      recipients: [{ member_id: "m-1" }],
    });
    const r2 = await engine.enqueue({
      conversation_id: "conv-1",
      content_md: "AFTER-1",
      recipients: [{ member_id: "m-1" }],
    });
    expect(r1.ok && r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;

    await waitFor(
      () =>
        engine.getSnapshot().entries.find((e) => e.message_id === r1.entry.message_id)?.state ===
        "failed_permanent",
    );

    // 後続の AFTER-1 は送信されない
    expect(sentTexts).toEqual(["BAD-1"]);

    // 修正して再送：新しい UUIDv7、元の enqueue_seq を引き継ぎ、replaces_message_id を記録
    const replaced = await engine.replaceFailed(r1.entry.message_id, {
      content_md: "FIXED-1",
      recipients: [{ member_id: "m-1" }],
    });
    expect(replaced.ok).toBe(true);
    if (!replaced.ok) return;
    expect(replaced.entry.message_id).not.toBe(r1.entry.message_id);
    expect(isUuidV7(replaced.entry.message_id)).toBe(true);
    expect(replaced.entry.enqueue_seq).toBe(r1.entry.enqueue_seq);
    expect(replaced.entry.replaces_message_id).toBe(r1.entry.message_id);

    // FIXED-1 が AFTER-1 より先に送られる
    await waitFor(() => sentTexts.includes("AFTER-1"));
    expect(sentTexts).toEqual(["BAD-1", "FIXED-1", "AFTER-1"]);

    // 次に BAD-2 を投入して failed_permanent → cancel で後続が再開することを確認
    const r3 = await engine.enqueue({
      conversation_id: "conv-1",
      content_md: "BAD-2",
      recipients: [{ member_id: "m-1" }],
    });
    const r4 = await engine.enqueue({
      conversation_id: "conv-1",
      content_md: "AFTER-2",
      recipients: [{ member_id: "m-1" }],
    });
    if (!r3.ok || !r4.ok) return;

    await waitFor(
      () =>
        engine.getSnapshot().entries.find((e) => e.message_id === r3.entry.message_id)?.state ===
        "failed_permanent",
    );
    expect(sentTexts).not.toContain("AFTER-2");

    const cancelRes = await engine.cancel(r3.entry.message_id);
    expect(cancelRes).toEqual({ ok: true, message_id: r3.entry.message_id });

    await waitFor(() => sentTexts.includes("AFTER-2"));
    expect(sentTexts).toEqual(["BAD-1", "FIXED-1", "AFTER-1", "BAD-2", "AFTER-2"]);

    engine.stop();
  });

  it("enforces cancel rules: allows unattempted queued and failed_permanent, rejects sending/attempted/acked", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const bus = new InMemoryBroadcastBus();
    let releaseSend: (() => void) | null = null;

    const transport: OutboxTransport = {
      async sendMessage(_conv, payload) {
        if (payload.content_md === "IN-FLIGHT") {
          await new Promise<void>((r) => {
            releaseSend = r;
          });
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
        }
        return { status: 500, body: {} };
      },
    };

    const engine = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-cancel-rules",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport,
      backoffBaseMs: 5000,
      pollIntervalMs: 30,
    });

    await engine.start();

    const first = await engine.enqueue({
      conversation_id: "conv-1",
      content_md: "IN-FLIGHT",
      recipients: [{ member_id: "m-1" }],
    });
    const second = await engine.enqueue({
      conversation_id: "conv-1",
      content_md: "UNATTEMPTED",
      recipients: [{ member_id: "m-1" }],
    });
    const third = await engine.enqueue({
      conversation_id: "conv-2",
      content_md: "WILL-RETRY",
      recipients: [{ member_id: "m-1" }],
    });
    if (!first.ok || !second.ok || !third.ok) return;

    await waitFor(() => releaseSend !== null);

    // sending 中は取り消し不可（already_started）
    const cancelSending = await engine.cancel(first.entry.message_id);
    expect(cancelSending.ok).toBe(false);
    if (!cancelSending.ok) expect(cancelSending.error).toBe("already_started");

    // 未試行 queued（後続）は取り消し可
    const cancelUnattempted = await engine.cancel(second.entry.message_id);
    expect(cancelUnattempted.ok).toBe(true);

    // first を ACK させる（syncClient なしなので acked のまま IDB に残る）
    releaseSend!();
    await waitFor(
      () =>
        engine.getSnapshot().entries.find((e) => e.message_id === first.entry.message_id)?.state ===
        "acked",
    );

    // acked は手動破棄不可
    const cancelAcked = await engine.cancel(first.entry.message_id);
    expect(cancelAcked.ok).toBe(false);
    if (!cancelAcked.ok) expect(cancelAcked.error).toBe("not_cancellable");

    // conv-2 の third は 500 で attempt_count=1, acceptance_unknown=true の queued になる → 取り消し不可
    await waitFor(() => {
      const e = engine.getSnapshot().entries.find((x) => x.message_id === third.entry.message_id);
      return e?.state === "queued" && e.attempt_count === 1;
    });
    const cancelAttempted = await engine.cancel(third.entry.message_id);
    expect(cancelAttempted.ok).toBe(false);
    if (!cancelAttempted.ok) expect(cancelAttempted.error).toBe("already_started");

    engine.stop();
  });
});

describe("OutboxEngine recipients contract (U-23)", () => {
  function createEngine(idb: IDBFactory, server: ReturnType<typeof createFakeServer>) {
    return new OutboxEngine({
      indexedDB: idb,
      dbName: "test-recipients",
      lockManager: new InMemoryLockManager(),
      broadcastChannel: new InMemoryBroadcastBus().createChannel(),
      transport: server.transport,
      syncClient: server.syncClient,
      requestPersistentStorage: async () => true,
      pollIntervalMs: 50,
    });
  }

  it("dedupes recipients preserving order before saving and sending", async () => {
    const server = createFakeServer();
    const engine = createEngine(new IDBFactory(), server);
    await engine.start();
    const res = await engine.enqueue({
      conversation_id: "conv-dup",
      content_md: "重複宛先",
      recipients: [
        { member_id: "m-2" },
        { member_id: "m-1" },
        { member_id: "m-2" },
        { member_id: "m-1" },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.entry.request.recipients).toEqual([{ member_id: "m-2" }, { member_id: "m-1" }]);
    await waitFor(() => server.sentPayloads.length === 1);
    expect(server.sentPayloads[0]?.payload.recipients).toEqual([
      { member_id: "m-2" },
      { member_id: "m-1" },
    ]);
    engine.stop();
  });

  it("rejects more than 32 deduped recipients before saving anything", async () => {
    const server = createFakeServer();
    const engine = createEngine(new IDBFactory(), server);
    await engine.start();
    const recipients = Array.from({ length: 33 }, (_, i) => ({ member_id: `m-${i}` }));
    const res = await engine.enqueue({
      conversation_id: "conv-too-many",
      content_md: "宛先過多",
      recipients,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("invalid_input");
    expect(engine.getSnapshot().entries).toHaveLength(0);
    expect(server.sentPayloads).toHaveLength(0);
    engine.stop();
  });
});
