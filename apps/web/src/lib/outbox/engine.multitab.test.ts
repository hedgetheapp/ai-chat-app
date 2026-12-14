import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import {
  buildConversationDisplayRows,
  type ConfirmedMessage,
  InMemoryBroadcastBus,
  InMemoryLockManager,
  OutboxEngine,
  type OutboxEntry,
  type OutboxSyncClient,
  type OutboxTransport,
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

describe("OutboxEngine: multi-tab coordination, handover 3 positions, notification loss (O-03, O-07)", () => {
  it("releases lock when idle leader becomes hidden, lets visible tab take over, and omits body/auth from BroadcastChannel", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const bus = new InMemoryBroadcastBus();
    const vis1 = createControllableVisibility("visible");
    const vis2 = createControllableVisibility("visible");
    const sentByTab: string[] = [];

    const makeTransport = (label: string): OutboxTransport => ({
      async sendMessage(_conv, payload) {
        sentByTab.push(`${label}:${payload.content_md}`);
        return {
          status: 200,
          body: {
            ack: true,
            message_id: payload.message_id,
            job_ids: ["j1"],
            server_seq: sentByTab.length,
            turn_seq: sentByTab.length,
          },
        };
      },
    });

    const tab1 = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-vis-handover",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport: makeTransport("tab1"),
      visibilitySource: vis1.source,
      pollIntervalMs: 30,
    });
    const tab2 = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-vis-handover",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport: makeTransport("tab2"),
      visibilitySource: vis2.source,
      pollIntervalMs: 30,
    });

    await tab1.start();
    await waitFor(() => tab1.getSnapshot().isLeader);
    await tab2.start();
    expect(tab2.getSnapshot().isLeader).toBe(false);

    // 非リーダー(tab2)から投入 → リーダー(tab1)が送信
    await tab2.enqueue({
      conversation_id: "conv-1",
      content_md: "SECRET-BODY-FROM-TAB2",
      recipients: [{ member_id: "m-1" }],
    });
    await waitFor(() => sentByTab.includes("tab1:SECRET-BODY-FROM-TAB2"));

    // BroadcastChannel 通知に本文・認証情報が含まれないことを確認（B3 §4）
    const serialized = JSON.stringify(bus.postedMessages);
    expect(serialized).not.toContain("SECRET-BODY-FROM-TAB2");
    expect(serialized).not.toContain("cookie");
    expect(serialized).not.toContain("token");

    // 送信中でないリーダー(tab1)を非表示にするとロックを手放し、tab2 がリーダーになる（B3 §12）
    vis1.setState("hidden");
    await waitFor(() => !tab1.getSnapshot().isLeader && tab2.getSnapshot().isLeader);

    await tab1.enqueue({
      conversation_id: "conv-1",
      content_md: "FROM-HIDDEN-TAB1",
      recipients: [{ member_id: "m-1" }],
    });
    await waitFor(() => sentByTab.includes("tab2:FROM-HIDDEN-TAB1"));

    tab1.stop();
    tab2.stop();
  });

  it("handles leader crash at all 3 positions (before ACK / before acked commit / before delete) cleanly", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const bus = new InMemoryBroadcastBus();
    const serverMessages: ConfirmedMessage[] = [];
    const postCallsByMsgId = new Map<string, number>();

    const recordServerAccept = (convId: string, msgId: string, content: string) => {
      const existing = serverMessages.find((m) => m.id === msgId);
      if (existing) {
        return {
          ack: true as const,
          message_id: msgId,
          job_ids: [existing.job_id!],
          server_seq: existing.server_seq,
          turn_seq: existing.turn_seq,
        };
      }
      const seq = serverMessages.length + 1;
      serverMessages.push({
        id: msgId,
        conversation_id: convId,
        project_id: null,
        server_seq: seq,
        turn_seq: seq,
        sender_type: "user",
        sender_member_id: null,
        content_md: content,
        delivery_status: "accepted",
        job_id: `job-${seq}`,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      return {
        ack: true as const,
        message_id: msgId,
        job_ids: [`job-${seq}`],
        server_seq: seq,
        turn_seq: seq,
      };
    };

    const syncClient: OutboxSyncClient = {
      async fetchMessagesAfter(conversationId, afterSeq) {
        const list = serverMessages.filter(
          (m) => m.conversation_id === conversationId && m.server_seq > afterSeq,
        );
        const boundarySeq = serverMessages.length;
        return {
          conversation_id: conversationId,
          boundary_seq: boundarySeq,
          applied_last_seq: boundarySeq,
          has_more: false,
          reset_required: false,
          messages: list,
        };
      },
    };

    // Position 1: サーバー受付後・ACK 受信前にリーダー終了
    let hitPos1: (() => void) | null = null;
    const leader1 = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-3pos",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport: {
        async sendMessage(convId, payload, { signal }) {
          postCallsByMsgId.set(
            payload.message_id,
            (postCallsByMsgId.get(payload.message_id) ?? 0) + 1,
          );
          recordServerAccept(convId, payload.message_id, payload.content_md);
          hitPos1?.();
          // ACK が返る前にリーダー終了（fetch と同様に abort で抜ける）
          return new Promise((_resolve, reject) => {
            signal.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          });
        },
      },
      syncClient,
      backoffBaseMs: 10,
      pollIntervalMs: 20,
    });
    const pos1Reached = new Promise<void>((r) => {
      hitPos1 = r;
    });
    await leader1.start();
    const m1 = await leader1.enqueue({
      conversation_id: "conv-1",
      content_md: "POS1",
      recipients: [{ member_id: "m-1" }],
    });
    if (!m1.ok) return;
    await pos1Reached;
    leader1.stop();

    // 後続リーダーが引き継ぎ → 同一 ID で再 POST し、サーバーは 1 件のまま収束・照合削除
    const leader2 = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-3pos",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport: {
        async sendMessage(convId, payload) {
          postCallsByMsgId.set(
            payload.message_id,
            (postCallsByMsgId.get(payload.message_id) ?? 0) + 1,
          );
          return {
            status: 200,
            body: recordServerAccept(convId, payload.message_id, payload.content_md),
          };
        },
      },
      syncClient,
      backoffBaseMs: 10,
      pollIntervalMs: 20,
    });
    await leader2.start();
    await waitFor(
      () =>
        (postCallsByMsgId.get(m1.entry.message_id) ?? 0) === 2 &&
        leader2.getSnapshot().entries.length === 0,
    );
    expect(postCallsByMsgId.get(m1.entry.message_id)).toBe(2);
    expect(serverMessages.filter((m) => m.id === m1.entry.message_id)).toHaveLength(1);
    leader2.stop();

    // Position 2: ACK 受信後・acked コミット前にリーダー終了 → 次リーダーが再 POST して 1 件に収束
    const leader2b = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-3pos",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport: {
        async sendMessage(convId, payload) {
          postCallsByMsgId.set(
            payload.message_id,
            (postCallsByMsgId.get(payload.message_id) ?? 0) + 1,
          );
          const ack = recordServerAccept(convId, payload.message_id, payload.content_md);
          // ACK 受信直後・acked コミット前にタブ終了
          leader2b.stop();
          return { status: 200, body: ack };
        },
      },
      syncClient,
      backoffBaseMs: 10,
      pollIntervalMs: 20,
    });
    await leader2b.start();
    const m2 = await leader2b.enqueue({
      conversation_id: "conv-1",
      content_md: "POS2",
      recipients: [{ member_id: "m-1" }],
    });
    if (!m2.ok) return;
    await waitFor(() => (postCallsByMsgId.get(m2.entry.message_id) ?? 0) === 1);

    const leader2c = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-3pos",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport: {
        async sendMessage(convId, payload) {
          postCallsByMsgId.set(
            payload.message_id,
            (postCallsByMsgId.get(payload.message_id) ?? 0) + 1,
          );
          return {
            status: 200,
            body: recordServerAccept(convId, payload.message_id, payload.content_md),
          };
        },
      },
      syncClient,
      backoffBaseMs: 10,
      pollIntervalMs: 20,
    });
    await leader2c.start();
    await waitFor(
      () =>
        (postCallsByMsgId.get(m2.entry.message_id) ?? 0) === 2 &&
        leader2c.getSnapshot().entries.length === 0,
    );
    expect(serverMessages.filter((m) => m.id === m2.entry.message_id)).toHaveLength(1);
    leader2c.stop();

    // Position 3: acked コミット後・削除前にリーダー終了 → 次リーダーは再 POST せず一覧照合で削除
    const leader3NoSync = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-3pos",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport: {
        async sendMessage(convId, payload) {
          postCallsByMsgId.set(
            payload.message_id,
            (postCallsByMsgId.get(payload.message_id) ?? 0) + 1,
          );
          return {
            status: 200,
            body: recordServerAccept(convId, payload.message_id, payload.content_md),
          };
        },
      },
      // syncClient なしなので acked コミット後に削除されず残る
      pollIntervalMs: 20,
    });
    await leader3NoSync.start();
    const m3 = await leader3NoSync.enqueue({
      conversation_id: "conv-1",
      content_md: "POS3",
      recipients: [{ member_id: "m-1" }],
    });
    if (!m3.ok) return;
    await waitFor(() => leader3NoSync.getSnapshot().entries[0]?.state === "acked");
    expect(postCallsByMsgId.get(m3.entry.message_id)).toBe(1);
    leader3NoSync.stop();

    // 次リーダーは再 POST せず一覧照合だけで削除する
    const leader4 = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-3pos",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport: {
        async sendMessage(_convId, payload) {
          postCallsByMsgId.set(
            payload.message_id,
            (postCallsByMsgId.get(payload.message_id) ?? 0) + 1,
          );
          throw new Error("Should not re-POST acked entry");
        },
      },
      syncClient,
      pollIntervalMs: 20,
    });
    await leader4.start();
    await waitFor(() => leader4.getSnapshot().entries.length === 0);
    expect(postCallsByMsgId.get(m3.entry.message_id)).toBe(1);
    leader4.stop();
  });

  it("converges via periodic IDB poll when BroadcastChannel notifications are lost", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const bus = new InMemoryBroadcastBus();
    bus.notifyEnabled = false; // 通知喪失を模擬

    const serverMessages: ConfirmedMessage[] = [];
    const transport: OutboxTransport = {
      async sendMessage(convId, payload) {
        const seq = serverMessages.length + 1;
        serverMessages.push({
          id: payload.message_id,
          conversation_id: convId,
          project_id: null,
          server_seq: seq,
          turn_seq: seq,
          sender_type: "user",
          sender_member_id: null,
          content_md: payload.content_md,
          delivery_status: "accepted",
          job_id: `j-${seq}`,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
        return {
          status: 200,
          body: {
            ack: true,
            message_id: payload.message_id,
            job_ids: [`j-${seq}`],
            server_seq: seq,
            turn_seq: seq,
          },
        };
      },
    };
    const syncClient: OutboxSyncClient = {
      async fetchMessagesAfter(convId, afterSeq) {
        return {
          conversation_id: convId,
          boundary_seq: serverMessages.length,
          applied_last_seq: serverMessages.length,
          has_more: false,
          reset_required: false,
          messages: serverMessages.filter((m) => m.server_seq > afterSeq),
        };
      },
    };

    const leaderTab = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-no-bc",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport,
      syncClient,
      pollIntervalMs: 30,
    });
    const writerTab = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-no-bc",
      lockManager,
      broadcastChannel: bus.createChannel(),
      transport,
      syncClient,
      pollIntervalMs: 30,
    });

    await leaderTab.start();
    await waitFor(() => leaderTab.getSnapshot().isLeader);
    await writerTab.start();

    // writerTab が IDB コミット直後に通知を送れずに終了する状況を模擬
    const enq = await writerTab.enqueue({
      conversation_id: "conv-1",
      content_md: "LOST-NOTIFY",
      recipients: [{ member_id: "m-1" }],
    });
    expect(enq.ok).toBe(true);
    writerTab.stop();

    // 残存タブ(leaderTab)を一切操作しなくても定期読み直しで検出し、送信・照合・未達0件へ収束
    await waitFor(
      () => leaderTab.getSnapshot().entries.length === 0 && serverMessages.length === 1,
    );
    expect(leaderTab.getPendingCount()).toEqual({ available: true, count: 0 });

    leaderTab.stop();
  });
});

describe("Display integration, partial body, 409 separation, reconcile failure (O-06, B3 §8-§10)", () => {
  it("integrates confirmed rows, partial cancelled AI body, system notice, 409 non-merge, and syncing-after-remote-delete", () => {
    const confirmed: ConfirmedMessage[] = [
      {
        id: "m-user-1",
        conversation_id: "conv-1",
        project_id: null,
        server_seq: 1,
        turn_seq: 1,
        sender_type: "user",
        sender_member_id: null,
        content_md: "質問1",
        delivery_status: "accepted",
        job_id: "j-1",
        created_at: "2026-12-13T00:00:00Z",
        updated_at: "2026-12-13T00:00:00Z",
      },
      {
        id: "m-ai-partial",
        conversation_id: "conv-1",
        project_id: null,
        server_seq: 2,
        turn_seq: 1,
        sender_type: "ai_member",
        sender_member_id: "mem-1",
        content_md: "途中の回答...",
        delivery_status: "cancelled",
        job_id: "j-1",
        created_at: "2026-12-13T00:00:05Z",
        updated_at: "2026-12-13T00:00:05Z",
      },
      {
        id: "m-sys-cancel",
        conversation_id: "conv-1",
        project_id: null,
        server_seq: 3,
        turn_seq: 1,
        sender_type: "system",
        sender_member_id: null,
        content_md: "",
        delivery_status: "cancelled",
        job_id: "j-1",
        created_at: "2026-12-13T00:00:06Z",
        updated_at: "2026-12-13T00:00:06Z",
      },
      {
        id: "m-conflict",
        conversation_id: "conv-1",
        project_id: null,
        server_seq: 4,
        turn_seq: 2,
        sender_type: "user",
        sender_member_id: null,
        content_md: "サーバー側の既存本文",
        delivery_status: "accepted",
        job_id: "j-2",
        created_at: "2026-12-13T00:00:10Z",
        updated_at: "2026-12-13T00:00:10Z",
      },
    ];

    const baseLocal = (overrides: Partial<OutboxEntry>): OutboxEntry => ({
      message_id: "x",
      conversation_id: "conv-1",
      request: { message_id: "x", content_md: "x", recipients: [{ member_id: "mem-1" }] },
      enqueue_seq: 1,
      enqueued_at: 1000,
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
    });

    const localEntries: OutboxEntry[] = [
      // m-user-1 と同一 ID の acked ローカル行 → 確定行へ統合される
      baseLocal({ message_id: "m-user-1", enqueue_seq: 1, state: "acked" }),
      // m-conflict と同一 ID だが 409 failed_permanent → 統合対象外（別項目）
      baseLocal({
        message_id: "m-conflict",
        enqueue_seq: 2,
        state: "failed_permanent",
        last_error_class: "http_409",
        last_error_code: "fingerprint_mismatch",
      }),
      // 未確定ローカル行 → 末尾に enqueue_seq 順
      baseLocal({ message_id: "m-local-pending", enqueue_seq: 4, state: "queued" }),
    ];

    const syncingDeleted: OutboxEntry[] = [
      baseLocal({ message_id: "m-remote-deleted", enqueue_seq: 3, state: "acked" }),
    ];

    const rows = buildConversationDisplayRows(confirmed, localEntries, syncingDeleted);

    // 確定行 4 件が先頭に server_seq 順
    expect(rows.slice(0, 4).map((r) => r.message_id)).toEqual([
      "m-user-1",
      "m-ai-partial",
      "m-sys-cancel",
      "m-conflict",
    ]);

    // m-user-1 にはローカル行が統合されている
    expect(rows[0]?.kind === "confirmed" && rows[0].local_outbox?.message_id).toBe("m-user-1");
    // 途中本文（ai_member + cancelled）は partial_cancelled かつ has_body = true
    expect(rows[1]?.kind === "confirmed" && rows[1].display_category).toBe("partial_cancelled");
    expect(rows[1]?.kind === "confirmed" && rows[1].has_body).toBe(true);
    // system 到達記録は system_status_notice かつ has_body = false
    expect(rows[2]?.kind === "confirmed" && rows[2].display_category).toBe("system_status_notice");
    expect(rows[2]?.kind === "confirmed" && rows[2].has_body).toBe(false);
    // 409 の確定行にはローカル行が統合されていない
    expect(rows[3]?.kind === "confirmed" && rows[3].local_outbox).toBeNull();

    // 末尾に未確定ローカル行（409 別項目・同期中行・通常未確定）が enqueue_seq 順 (2, 3, 4)
    expect(rows.slice(4).map((r) => r.message_id)).toEqual([
      "m-conflict",
      "m-remote-deleted",
      "m-local-pending",
    ]);
    expect(rows[4]?.kind === "local" && rows[4].is_conflict_separate).toBe(true);
    expect(rows[5]?.kind === "local" && rows[5].syncing_after_remote_delete).toBe(true);
    expect(rows[6]?.kind === "local" && rows[6].syncing_after_remote_delete).toBe(false);
  });

  it("keeps acked entry as reconcile_failed if missing from confirmed list, and never deletes un-acked entry by list match", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    const syncClient: OutboxSyncClient = {
      async fetchMessagesAfter(conversationId) {
        // サーバー一覧に該当メッセージが見つからないケース
        return {
          conversation_id: conversationId,
          boundary_seq: 5,
          applied_last_seq: 5,
          has_more: false,
          reset_required: false,
          messages: [],
        };
      },
    };

    const engine = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-reconcile-missing",
      lockManager,
      broadcastChannel: null,
      transport: {
        async sendMessage(_conv, payload) {
          return {
            status: 200,
            body: {
              ack: true,
              message_id: payload.message_id,
              job_ids: ["j1"],
              server_seq: 2,
              turn_seq: 1,
            },
          };
        },
      },
      syncClient,
      pollIntervalMs: 30,
    });
    await engine.start();

    const enq = await engine.enqueue({
      conversation_id: "conv-1",
      content_md: "MISSING-IN-LIST",
      recipients: [{ member_id: "m-1" }],
    });
    if (!enq.ok) return;

    await waitFor(() => engine.getSnapshot().entries[0]?.reconcile_failed === true);
    const entry = engine.getSnapshot().entries[0]!;
    expect(entry.state).toBe("acked");
    expect(entry.reconcile_failed).toBe(true);
    // acked は未達件数に含めない（B3 §10）
    expect(engine.getPendingCount()).toEqual({ available: true, count: 0 });

    engine.stop();
  });

  it("preserves cursor on sync failure and handles paginated diffs without duplicates or gaps", async () => {
    const idb = new IDBFactory();
    const lockManager = new InMemoryLockManager();
    let failSync = false;

    const allMessages: ConfirmedMessage[] = [1, 2, 3].map((seq) => ({
      id: `msg-${seq}`,
      conversation_id: "conv-1",
      project_id: null,
      server_seq: seq,
      turn_seq: seq,
      sender_type: "user",
      sender_member_id: null,
      content_md: `body-${seq}`,
      delivery_status: "accepted",
      job_id: `j-${seq}`,
      created_at: "2026-12-13T00:00:00Z",
      updated_at: "2026-12-13T00:00:00Z",
    }));

    const syncClient: OutboxSyncClient = {
      async fetchMessagesAfter(conversationId, afterSeq) {
        if (failSync) {
          throw new Error("network down");
        }
        // 1件ずつページング返却
        const remaining = allMessages.filter((m) => m.server_seq > afterSeq);
        const page = remaining.slice(0, 1);
        const lastSeq = page.length > 0 ? page[0]!.server_seq : afterSeq;
        return {
          conversation_id: conversationId,
          boundary_seq: 3,
          applied_last_seq: lastSeq,
          has_more: remaining.length > 1,
          reset_required: false,
          messages: page,
        };
      },
    };

    const engine = new OutboxEngine({
      indexedDB: idb,
      dbName: "test-cursor-paging",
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

    // ページ境界を跨いで全3件を重複・欠落なく取得
    const ok = await engine.syncConversation("conv-1");
    expect(ok).toBe(true);
    const d1 = engine.getConversationDisplay("conv-1");
    expect(d1.cursor_seq).toBe(3);
    expect(d1.rows.map((r) => r.message_id)).toEqual(["msg-1", "msg-2", "msg-3"]);

    // 失敗時は前のカーソル(3)を保持
    failSync = true;
    const failed = await engine.syncConversation("conv-1");
    expect(failed).toBe(false);
    expect(engine.getConversationDisplay("conv-1").cursor_seq).toBe(3);
    expect(engine.getConversationDisplay("conv-1").last_sync_error).toContain("network down");

    engine.stop();
  });
});
