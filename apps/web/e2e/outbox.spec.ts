import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserContext, chromium, expect, test } from "@playwright/test";

const BASE_URL = "http://127.0.0.1:4173";

interface MockMessage {
  id: string;
  conversation_id: string;
  project_id: null;
  server_seq: number;
  turn_seq: number;
  sender_type: "user";
  sender_member_id: null;
  content_md: string;
  delivery_status: "accepted";
  job_id: string;
  created_at: string;
  updated_at: string;
}

function createMockApiRouter(options?: { failPosts?: boolean }) {
  let failPosts = options?.failPosts ?? false;
  const seqByConv = new Map<string, number>();
  const messagesByConv = new Map<string, MockMessage[]>();
  const acceptedByOp = new Map<
    string,
    { ack: true; message_id: string; job_ids: string[]; server_seq: number; turn_seq: number }
  >();
  const postLog: Array<{ conversationId: string; message_id: string; content_md: string }> = [];

  async function install(context: BrowserContext) {
    await context.route("**/api/v1/conversations/*/messages", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const url = new URL(route.request().url());
      const parts = url.pathname.split("/");
      const conversationId = decodeURIComponent(parts[4] ?? "");
      const body = route.request().postDataJSON() as {
        message_id: string;
        content_md: string;
      };
      postLog.push({
        conversationId,
        message_id: body.message_id,
        content_md: body.content_md,
      });

      if (failPosts) {
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "service_unavailable" }),
        });
        return;
      }

      const existing = acceptedByOp.get(body.message_id);
      if (existing) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(existing),
        });
        return;
      }

      const seq = (seqByConv.get(conversationId) ?? 0) + 1;
      seqByConv.set(conversationId, seq);
      const ack = {
        ack: true as const,
        message_id: body.message_id,
        job_ids: [`job-${seq}`],
        server_seq: seq,
        turn_seq: seq,
      };
      acceptedByOp.set(body.message_id, ack);

      const list = messagesByConv.get(conversationId) ?? [];
      list.push({
        id: body.message_id,
        conversation_id: conversationId,
        project_id: null,
        server_seq: seq,
        turn_seq: seq,
        sender_type: "user",
        sender_member_id: null,
        content_md: body.content_md,
        delivery_status: "accepted",
        job_id: `job-${seq}`,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      messagesByConv.set(conversationId, list);

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(ack),
      });
    });

    await context.route("**/api/v1/conversations/*/sync*", async (route) => {
      const url = new URL(route.request().url());
      const parts = url.pathname.split("/");
      const conversationId = decodeURIComponent(parts[4] ?? "");
      const afterSeq = Number(url.searchParams.get("after_seq") ?? "0");
      const all = messagesByConv.get(conversationId) ?? [];
      const boundarySeq = all.length > 0 ? all[all.length - 1]!.server_seq : 0;
      const filtered = all.filter((m) => m.server_seq > afterSeq);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          conversation_id: conversationId,
          boundary_seq: boundarySeq,
          applied_last_seq: boundarySeq,
          has_more: false,
          reset_required: afterSeq > boundarySeq,
          messages: filtered,
        }),
      });
    });
  }

  return {
    install,
    postLog,
    messagesByConv,
    setFailPosts(next: boolean) {
      failPosts = next;
    },
  };
}

async function startBrowserOutboxEngine(
  page: import("@playwright/test").Page,
  dbName: string,
  lockName: string,
) {
  await page.evaluate(
    async ({ dbName: name, lockName: lock }) => {
      const mod = await import("/src/lib/outbox/index.ts");
      const engine = new mod.OutboxEngine({
        dbName: name,
        lockName: lock,
        channelName: `${name}_ch`,
        transport: mod.createFetchOutboxTransport(),
        syncClient: mod.createFetchOutboxSyncClient(),
        pollIntervalMs: 150,
        backoffBaseMs: 100,
      });
      await engine.start();
      (window as unknown as Record<string, unknown>).__outboxEngine = engine;
    },
    { dbName, lockName },
  );
}

test.describe("OutboxEngine E2E in real Chromium (Web Locks, multi-tab, browser restart)", () => {
  test("enforces real Web Locks exclusivity across two tabs, converges multi-tab enqueues, and hands over on leader tab close (O-03)", async ({
    context,
  }) => {
    const api = createMockApiRouter();
    await api.install(context);

    const dbName = `e2e_multitab_${Date.now()}`;
    const lockName = `e2e_lock_${Date.now()}`;

    const page1 = await context.newPage();
    const page2 = await context.newPage();
    await page1.goto(BASE_URL);
    await page2.goto(BASE_URL);

    await startBrowserOutboxEngine(page1, dbName, lockName);
    await expect
      .poll(async () =>
        page1.evaluate(() => {
          const eng = (
            window as unknown as Record<string, { getSnapshot: () => { isLeader: boolean } }>
          ).__outboxEngine!;
          return eng.getSnapshot().isLeader;
        }),
      )
      .toBe(true);

    await startBrowserOutboxEngine(page2, dbName, lockName);
    // Web Locks により同時リーダーは 1 タブのみ
    const leaders = await Promise.all([
      page1.evaluate(() => {
        const eng = (
          window as unknown as Record<string, { getSnapshot: () => { isLeader: boolean } }>
        ).__outboxEngine!;
        return eng.getSnapshot().isLeader;
      }),
      page2.evaluate(() => {
        const eng = (
          window as unknown as Record<string, { getSnapshot: () => { isLeader: boolean } }>
        ).__outboxEngine!;
        return eng.getSnapshot().isLeader;
      }),
    ]);
    expect(leaders).toEqual([true, false]);

    // 非リーダー(page2)から投入 → リーダー(page1)が送信・照合し両タブが未達0件へ収束
    const enq1 = await page2.evaluate(async () => {
      const eng = (
        window as unknown as Record<
          string,
          { enqueue: (d: unknown) => Promise<{ ok: boolean; entry?: { message_id: string } }> }
        >
      ).__outboxEngine!;
      return eng.enqueue({
        conversation_id: "conv-e2e-1",
        content_md: "非リーダーからの投入",
        recipients: [{ member_id: "m-1" }],
      });
    });
    expect(enq1.ok).toBe(true);

    await expect
      .poll(async () => {
        const [c1, c2] = await Promise.all([
          page1.evaluate(() => {
            const eng = (
              window as unknown as Record<
                string,
                { getPendingCount: () => { available: boolean; count?: number } }
              >
            ).__outboxEngine!;
            return eng.getPendingCount();
          }),
          page2.evaluate(() => {
            const eng = (
              window as unknown as Record<
                string,
                { getPendingCount: () => { available: boolean; count?: number } }
              >
            ).__outboxEngine!;
            return eng.getPendingCount();
          }),
        ]);
        return (
          api.messagesByConv.get("conv-e2e-1")?.length === 1 &&
          c1.available &&
          c1.count === 0 &&
          c2.available &&
          c2.count === 0
        );
      })
      .toBe(true);

    // リーダー(page1)を閉じると、実ブラウザの Web Locks 解放により page2 がリーダーを引き継ぐ
    await page1.close();
    await expect
      .poll(async () =>
        page2.evaluate(() => {
          const eng = (
            window as unknown as Record<string, { getSnapshot: () => { isLeader: boolean } }>
          ).__outboxEngine!;
          return eng.getSnapshot().isLeader;
        }),
      )
      .toBe(true);

    // 新リーダー(page2)が後続メッセージを正常送信・収束する
    const enq2 = await page2.evaluate(async () => {
      const eng = (
        window as unknown as Record<
          string,
          { enqueue: (d: unknown) => Promise<{ ok: boolean; entry?: { message_id: string } }> }
        >
      ).__outboxEngine!;
      return eng.enqueue({
        conversation_id: "conv-e2e-1",
        content_md: "引き継ぎ後の投入",
        recipients: [{ member_id: "m-1" }],
      });
    });
    expect(enq2.ok).toBe(true);

    await expect
      .poll(() => api.messagesByConv.get("conv-e2e-1")?.map((m) => m.content_md))
      .toEqual(["非リーダーからの投入", "引き継ぎ後の投入"]);
  });

  test("persists pending entries across full browser restart and resumes in enqueue_seq order without duplicates (O-01, O-04)", async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), "outbox-e2e-restart-"));
    const dbName = "e2e_restart_db";
    const lockName = "e2e_restart_lock";
    const api = createMockApiRouter({ failPosts: true });

    try {
      // Session 1: 通信障害中に 2 件投入し、ブラウザを完全終了
      const ctx1 = await chromium.launchPersistentContext(userDataDir, { headless: true });
      await api.install(ctx1);
      const page1 = await ctx1.newPage();
      await page1.goto(BASE_URL);
      await startBrowserOutboxEngine(page1, dbName, lockName);

      const ids = await page1.evaluate(async () => {
        const eng = (
          window as unknown as Record<
            string,
            { enqueue: (d: unknown) => Promise<{ ok: boolean; entry?: { message_id: string } }> }
          >
        ).__outboxEngine!;
        const r1 = await eng.enqueue({
          conversation_id: "conv-restart",
          content_md: "再起動前1",
          recipients: [{ member_id: "m-1" }],
        });
        const r2 = await eng.enqueue({
          conversation_id: "conv-restart",
          content_md: "再起動前2",
          recipients: [{ member_id: "m-1" }],
        });
        return [r1.entry?.message_id, r2.entry?.message_id];
      });
      expect(ids[0]).toBeTruthy();
      expect(ids[1]).toBeTruthy();

      await expect
        .poll(async () =>
          page1.evaluate(() => {
            const eng = (
              window as unknown as Record<
                string,
                { getPendingCount: () => { available: boolean; count?: number } }
              >
            ).__outboxEngine!;
            return eng.getPendingCount();
          }),
        )
        .toEqual({ available: true, count: 2 });

      // ブラウザ完全終了
      await ctx1.close();

      // Session 2: サーバー復帰後にブラウザ再起動 → 同じ message_id・順序で再送し重複なく収束
      api.setFailPosts(false);
      const ctx2 = await chromium.launchPersistentContext(userDataDir, { headless: true });
      await api.install(ctx2);
      const page2 = await ctx2.newPage();
      await page2.goto(BASE_URL);
      await startBrowserOutboxEngine(page2, dbName, lockName);

      await expect
        .poll(() => api.messagesByConv.get("conv-restart")?.map((m) => m.id))
        .toEqual(ids);

      await expect
        .poll(async () =>
          page2.evaluate(() => {
            const eng = (
              window as unknown as Record<
                string,
                { getPendingCount: () => { available: boolean; count?: number } }
              >
            ).__outboxEngine!;
            return eng.getPendingCount();
          }),
        )
        .toEqual({ available: true, count: 0 });

      expect(api.messagesByConv.get("conv-restart")?.map((m) => m.content_md)).toEqual([
        "再起動前1",
        "再起動前2",
      ]);

      await ctx2.close();
    } finally {
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test("does not block other conversations or real Web Locks handover while ACK reconciliation GET is pending (I-01, I-02)", async ({
    context,
  }) => {
    const api = createMockApiRouter();
    await api.install(context);

    // conv-slow-sync の sync GET だけを保留するルートを上書き登録
    let releaseSlowSync: (() => void) | null = null;
    let slowSyncStarted = false;
    await context.route("**/api/v1/conversations/conv-slow-sync/sync*", async (route) => {
      slowSyncStarted = true;
      await new Promise<void>((resolve) => {
        releaseSlowSync = resolve;
      });
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          conversation_id: "conv-slow-sync",
          boundary_seq: 1,
          applied_last_seq: 1,
          has_more: false,
          reset_required: false,
          messages: api.messagesByConv.get("conv-slow-sync") ?? [],
        }),
      });
    });

    const dbName = `e2e_i01_handover_${Date.now()}`;
    const lockName = `e2e_i01_lock_${Date.now()}`;

    const page1 = await context.newPage();
    const page2 = await context.newPage();
    await page1.goto(BASE_URL);
    await page2.goto(BASE_URL);

    // page1 はテストから可視状態を切り替えられる visibilitySource を注入して起動
    await page1.evaluate(
      async ({ dbName: name, lockName: lock }) => {
        const mod = await import("/src/lib/outbox/index.ts");
        let visState: DocumentVisibilityState = "visible";
        const listeners = new Set<() => void>();
        const engine = new mod.OutboxEngine({
          dbName: name,
          lockName: lock,
          channelName: `${name}_ch`,
          transport: mod.createFetchOutboxTransport(),
          syncClient: mod.createFetchOutboxSyncClient({ httpTimeoutMs: 15_000 }),
          pollIntervalMs: 100,
          backoffBaseMs: 100,
          visibilitySource: {
            get visibilityState() {
              return visState;
            },
            addVisibilityListener(cb) {
              listeners.add(cb);
              return () => listeners.delete(cb);
            },
          },
        });
        await engine.start();
        (window as unknown as Record<string, unknown>).__outboxEngine = engine;
        (window as unknown as Record<string, unknown>).__setVis = (
          next: DocumentVisibilityState,
        ) => {
          visState = next;
          for (const cb of listeners) cb();
        };
      },
      { dbName, lockName },
    );

    await expect
      .poll(async () =>
        page1.evaluate(() => {
          const eng = (
            window as unknown as Record<string, { getSnapshot: () => { isLeader: boolean } }>
          ).__outboxEngine!;
          return eng.getSnapshot().isLeader;
        }),
      )
      .toBe(true);

    await startBrowserOutboxEngine(page2, dbName, lockName);

    // 1. conv-slow-sync を送信 → POST ACK 後、sync GET が保留中になる
    await page1.evaluate(async () => {
      const eng = (
        window as unknown as Record<string, { enqueue: (d: unknown) => Promise<{ ok: boolean }> }>
      ).__outboxEngine!;
      await eng.enqueue({
        conversation_id: "conv-slow-sync",
        content_md: "slow sync msg",
        recipients: [{ member_id: "m-1" }],
      });
    });
    await expect.poll(() => slowSyncStarted).toBe(true);

    // 2. sync GET 保留中でも別会話 conv-fast が送信完了する（I-01）
    await page1.evaluate(async () => {
      const eng = (
        window as unknown as Record<string, { enqueue: (d: unknown) => Promise<{ ok: boolean }> }>
      ).__outboxEngine!;
      await eng.enqueue({
        conversation_id: "conv-fast",
        content_md: "fast other conv",
        recipients: [{ member_id: "m-1" }],
      });
    });
    await expect
      .poll(() => api.messagesByConv.get("conv-fast")?.map((m) => m.content_md))
      .toEqual(["fast other conv"]);

    // 3. sync GET 保留中のまま page1 を非表示にすると、実 Web Locks を解放して page2 がリーダーになる（I-01・I-02）
    await page1.evaluate(() => {
      const setVis = (window as unknown as Record<string, (s: DocumentVisibilityState) => void>)
        .__setVis!;
      setVis("hidden");
    });

    await expect
      .poll(async () => {
        const [l1, l2] = await Promise.all([
          page1.evaluate(() => {
            const eng = (
              window as unknown as Record<string, { getSnapshot: () => { isLeader: boolean } }>
            ).__outboxEngine!;
            return eng.getSnapshot().isLeader;
          }),
          page2.evaluate(() => {
            const eng = (
              window as unknown as Record<string, { getSnapshot: () => { isLeader: boolean } }>
            ).__outboxEngine!;
            return eng.getSnapshot().isLeader;
          }),
        ]);
        return !l1 && l2;
      })
      .toBe(true);

    if (releaseSlowSync) {
      (releaseSlowSync as () => void)();
    }
    await page1.close();
    await page2.close();
  });
});
