/**
 * T-22 S21 送信箱専用画面 Playwright E2E テスト（B12 O-01〜O-08 の S21 UI 操作・表示）。
 *
 * 範囲の分担：
 * - エンジン本体の順序保証・複数タブ Web Locks 排他・ブラウザ再起動収束は T-19 の `e2e/outbox.spec.ts` が担保済み。
 * - 本ファイルは S21 画面（`/outbox`）の UI 表示・操作および実 IDB / BroadcastChannel / Web Locks 連携を検証する。
 * - O-04（IDB 異常表示）のうち、実ブラウザで再現可能な `versionchange`（旧タブ停止帯＋操作無効化）を本 e2e で検証する。
 *   実 Chromium で決定的に起こしにくい IDB 障害（`read_error`、`unavailable`、`quota_exceeded`、`storage_evicted`、
 *   `pendingAckCommitCount`、`migration_failed`、`upgrade_blocked`）および Web Locks 利用不可は
 *   Vitest 側（`apps/web/src/outbox/outbox-screen.test.tsx`・`model.test.ts`）で担保する。
 */

import { type BrowserContext, expect, type Page, test } from "@playwright/test";

interface MockConfirmedMessage {
  readonly id: string;
  readonly conversation_id: string;
  readonly project_id: string | null;
  readonly server_seq: number;
  readonly turn_seq: number;
  readonly sender_type: "user";
  readonly sender_member_id: null;
  readonly content_md: string;
  readonly delivery_status: "accepted";
  readonly job_id: string;
  readonly created_at: string;
  readonly updated_at: string;
}

type PostBehavior =
  | { readonly kind: "ok" }
  | {
      readonly kind: "status";
      readonly status: number;
      readonly body?: unknown;
      readonly headers?: Record<string, string>;
    };

type SyncBehavior =
  | { readonly kind: "ok" }
  | { readonly kind: "status"; readonly status: number }
  | { readonly kind: "hold"; readonly gate: Promise<void> };

interface OutboxMockApi {
  install(context: BrowserContext): Promise<void>;
  setPostBehavior(conversationId: string, behavior: PostBehavior): void;
  setDefaultPostBehavior(behavior: PostBehavior): void;
  setSyncBehavior(conversationId: string, behavior: SyncBehavior): void;
  setDefaultSyncBehavior(behavior: SyncBehavior): void;
  seedConfirmedMessage(
    conversationId: string,
    message: { readonly id: string; readonly content_md: string },
  ): void;
  getMessages(conversationId: string): readonly MockConfirmedMessage[];
}

function createOutboxScreenMockApi(): OutboxMockApi {
  let defaultPost: PostBehavior = { kind: "ok" };
  let defaultSync: SyncBehavior = { kind: "ok" };
  const postByConv = new Map<string, PostBehavior>();
  const syncByConv = new Map<string, SyncBehavior>();
  const seqByConv = new Map<string, number>();
  const messagesByConv = new Map<string, MockConfirmedMessage[]>();
  const acceptedByOp = new Map<
    string,
    { ack: true; message_id: string; job_ids: string[]; server_seq: number; turn_seq: number }
  >();

  async function install(context: BrowserContext) {
    await context.route("**/api/v1/runner/status", async (route) => {
      const now = Date.now();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          judged_at: new Date(now).toISOString(),
          online_window_sec: 150,
          runners: [
            {
              runner_id: "runner-e2e-1",
              host_label: "vm-e2e-01",
              last_heartbeat_at: new Date(now - 5_000).toISOString(),
              age_sec: 5,
              status: "online",
            },
          ],
        }),
      });
    });

    await context.route("**/api/v1/providers*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          providers: [
            {
              id: "prov-claude",
              provider_key: "claude-code",
              display_name: "Claude Code",
              adapter_type: "claude_code_cli",
              is_enabled: 1,
            },
          ],
        }),
      });
    });

    await context.route("**/api/v1/projects*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          projects: [
            {
              id: "proj-alpha",
              name: "Alpha プロジェクト",
              status: "active",
              sort_order: 1,
            },
          ],
        }),
      });
    });

    await context.route("**/api/v1/conversations", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          conversations: [
            {
              id: "conv-main",
              scope_type: "main",
              project_id: null,
              parent_conversation_id: null,
              title: null,
            },
            {
              id: "conv-proj-1",
              scope_type: "project_stream",
              project_id: "proj-alpha",
              parent_conversation_id: null,
              title: "開発ストリーム",
            },
          ],
        }),
      });
    });

    await context.route("**/api/v1/members*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          members: [
            { id: "mem-1", name: "司会 AI", is_archived: 0 },
            { id: "mem-2", name: "設計 AI", is_archived: 0 },
          ],
        }),
      });
    });

    await context.route("**/api/v1/auth/me", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ authenticated: true }),
      });
    });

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

      const behavior = postByConv.get(conversationId) ?? defaultPost;
      if (behavior.kind === "status") {
        await route.fulfill({
          status: behavior.status,
          contentType: "application/json",
          headers: behavior.headers,
          body: JSON.stringify(behavior.body ?? { error: `http_${behavior.status}` }),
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
        job_ids: [`job-${conversationId}-${seq}`],
        server_seq: seq,
        turn_seq: seq,
      };
      acceptedByOp.set(body.message_id, ack);

      const list = messagesByConv.get(conversationId) ?? [];
      list.push({
        id: body.message_id,
        conversation_id: conversationId,
        project_id: conversationId === "conv-proj-1" ? "proj-alpha" : null,
        server_seq: seq,
        turn_seq: seq,
        sender_type: "user",
        sender_member_id: null,
        content_md: body.content_md,
        delivery_status: "accepted",
        job_id: `job-${conversationId}-${seq}`,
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
      const behavior = syncByConv.get(conversationId) ?? defaultSync;

      if (behavior.kind === "status") {
        await route.fulfill({
          status: behavior.status,
          contentType: "application/json",
          body: JSON.stringify({ error: `sync_${behavior.status}` }),
        });
        return;
      }

      if (behavior.kind === "hold") {
        await behavior.gate;
      }

      const afterSeq = Number(url.searchParams.get("after_seq") ?? "0");
      const all = messagesByConv.get(conversationId) ?? [];
      const lastMessage = all[all.length - 1];
      const boundarySeq = lastMessage ? lastMessage.server_seq : 0;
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
    setPostBehavior(conversationId, behavior) {
      postByConv.set(conversationId, behavior);
    },
    setDefaultPostBehavior(behavior) {
      defaultPost = behavior;
    },
    setSyncBehavior(conversationId, behavior) {
      syncByConv.set(conversationId, behavior);
    },
    setDefaultSyncBehavior(behavior) {
      defaultSync = behavior;
    },
    seedConfirmedMessage(conversationId, message) {
      const seq = (seqByConv.get(conversationId) ?? 0) + 1;
      seqByConv.set(conversationId, seq);
      const list = messagesByConv.get(conversationId) ?? [];
      list.push({
        id: message.id,
        conversation_id: conversationId,
        project_id: conversationId === "conv-proj-1" ? "proj-alpha" : null,
        server_seq: seq,
        turn_seq: seq,
        sender_type: "user",
        sender_member_id: null,
        content_md: message.content_md,
        delivery_status: "accepted",
        job_id: `job-seeded-${conversationId}-${seq}`,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      messagesByConv.set(conversationId, list);
    },
    getMessages(conversationId) {
      return messagesByConv.get(conversationId) ?? [];
    },
  };
}

/**
 * アプリ側の React / OutboxProvider をマウントせず、同一オリジン上で既定 DB・ロック・チャンネル名の
 * OutboxEngine だけを動かしてテスト状態を作るヘルパーページを開く。
 */
async function openHeadlessEnginePage(context: BrowserContext): Promise<Page> {
  const helperPage = await context.newPage();
  await helperPage.route("**/src/main.tsx*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: "export {};",
    });
  });
  await helperPage.goto("/");
  return helperPage;
}

async function startDefaultSeedEngine(helperPage: Page): Promise<void> {
  await helperPage.evaluate(async () => {
    const mod = await import("/src/lib/outbox/index.ts");
    const engine = new mod.OutboxEngine({
      transport: mod.createFetchOutboxTransport(),
      syncClient: mod.createFetchOutboxSyncClient(),
      pollIntervalMs: 80,
      backoffBaseMs: 80,
    });
    await engine.start();
    (window as unknown as Record<string, unknown>).__seedEngine = engine;
  });
}

async function stopDefaultSeedEngine(helperPage: Page): Promise<void> {
  await helperPage.evaluate(() => {
    const eng = (window as unknown as Record<string, { stop?: () => void }>).__seedEngine;
    eng?.stop?.();
  });
}

async function enqueueOnSeedEngine(
  helperPage: Page,
  draft: { conversation_id: string; content_md: string; member_id: string },
): Promise<string> {
  const messageId = await helperPage.evaluate(async (input) => {
    const eng = (
      window as unknown as Record<
        string,
        {
          enqueue: (d: unknown) => Promise<{ ok: boolean; entry?: { message_id: string } }>;
        }
      >
    ).__seedEngine;
    if (!eng) {
      throw new Error("seed engine not initialized");
    }
    const res = await eng.enqueue({
      conversation_id: input.conversation_id,
      content_md: input.content_md,
      recipients: [{ member_id: input.member_id }],
    });
    if (!res.ok || !res.entry) {
      throw new Error("enqueue failed");
    }
    return res.entry.message_id;
  }, draft);
  return messageId;
}

const UUID_V7_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function readSeedSnapshot(helperPage: Page) {
  return helperPage.evaluate(() => {
    const eng = (
      window as unknown as Record<
        string,
        {
          getSnapshot: () => {
            meta: {
              auth_paused: boolean;
              rate_limit_until: number | null;
              prolonged_failure_paused: boolean;
            } | null;
            entries: Array<{
              message_id: string;
              conversation_id: string;
              enqueue_seq: number;
              replaces_message_id: string | null;
              state: string;
              attempt_count: number;
              last_error_class: string | null;
              acceptance_unknown: boolean;
              request: { content_md: string };
            }>;
          };
        }
      >
    ).__seedEngine;
    if (!eng) {
      throw new Error("seed engine not initialized");
    }
    return eng.getSnapshot();
  });
}

async function patchOutboxIdbMeta(page: Page, patch: Record<string, unknown>): Promise<void> {
  await page.evaluate(async (metaPatch) => {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open("ai_chat_app_outbox", 1);
      req.onerror = () => reject(req.error ?? new Error("open idb failed"));
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction("meta", "readwrite");
        const store = tx.objectStore("meta");
        const getReq = store.get("state");
        getReq.onerror = () => reject(getReq.error ?? new Error("get meta failed"));
        getReq.onsuccess = () => {
          const current = (getReq.result ?? { key: "state" }) as Record<string, unknown>;
          store.put({ ...current, ...metaPatch, key: "state" });
        };
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error ?? new Error("tx meta failed"));
        };
      };
    });
  }, patch);
}

async function readOutboxIdbMeta(
  page: Page,
): Promise<{ prolonged_failure_paused?: boolean } | null> {
  return page.evaluate(async () => {
    return new Promise<{ prolonged_failure_paused?: boolean } | null>((resolve, reject) => {
      const req = indexedDB.open("ai_chat_app_outbox", 1);
      req.onerror = () => reject(req.error ?? new Error("open idb failed"));
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction("meta", "readonly");
        const getReq = tx.objectStore("meta").get("state");
        getReq.onerror = () => {
          db.close();
          reject(getReq.error ?? new Error("get meta failed"));
        };
        getReq.onsuccess = () => {
          const val = (getReq.result ?? null) as { prolonged_failure_paused?: boolean } | null;
          db.close();
          resolve(val);
        };
      };
    });
  });
}

interface OutboxIdbEntryRecord {
  readonly message_id: string;
  readonly conversation_id: string;
  readonly enqueue_seq: number;
  readonly replaces_message_id: string | null;
  readonly state: string;
  readonly attempt_count: number;
  readonly last_error_class: string | null;
  readonly acceptance_unknown: boolean;
  readonly request: {
    readonly message_id: string;
    readonly content_md: string;
    readonly recipients: ReadonlyArray<{ readonly member_id: string }>;
  };
}

async function readOutboxIdbEntries(page: Page): Promise<readonly OutboxIdbEntryRecord[]> {
  return page.evaluate(async () => {
    return new Promise<OutboxIdbEntryRecord[]>((resolve, reject) => {
      const req = indexedDB.open("ai_chat_app_outbox", 1);
      req.onerror = () => reject(req.error ?? new Error("open idb failed"));
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction("outbox", "readonly");
        const getAllReq = tx.objectStore("outbox").getAll();
        getAllReq.onerror = () => {
          db.close();
          reject(getAllReq.error ?? new Error("getAll outbox failed"));
        };
        getAllReq.onsuccess = () => {
          const rows = (getAllReq.result ?? []) as OutboxIdbEntryRecord[];
          db.close();
          resolve(rows);
        };
      };
    });
  });
}

function defineOutboxScreenSuite(label: string) {
  // O-01 (UI): 複数会話のグループ順（要対応優先）、会話内投入順、先頭恒久失敗の後続停止案内、取消・修正再送操作
  test(`[${label}] O-01: displays groups in priority/enqueue_seq order with blocked notice and supports cancel/replace actions`, async ({
    context,
    page,
  }) => {
    const api = createOutboxScreenMockApi();
    await api.install(context);
    api.setPostBehavior("conv-main", { kind: "status", status: 503 });
    api.setPostBehavior("conv-proj-1", {
      kind: "status",
      status: 400,
      body: { error: { code: "invalid_request", message: "本文の形式が不正です" } },
    });

    const seedPage = await openHeadlessEnginePage(context);
    await startDefaultSeedEngine(seedPage);

    // seq 1: conv-main (503 -> retry waiting)
    const mainMsgId = await enqueueOnSeedEngine(seedPage, {
      conversation_id: "conv-main",
      content_md: "メイン会話の再試行待ちメッセージ",
      member_id: "mem-1",
    });
    // seq 2: conv-proj-1 (400 -> failed_permanent)
    const projFailedId = await enqueueOnSeedEngine(seedPage, {
      conversation_id: "conv-proj-1",
      content_md: "要対応メッセージ（400）",
      member_id: "mem-1",
    });
    // seq 3: conv-proj-1 (untried queued, canceled in S21)
    const projCancelId = await enqueueOnSeedEngine(seedPage, {
      conversation_id: "conv-proj-1",
      content_md: "取り消す後続メッセージ",
      member_id: "mem-1",
    });
    // seq 4: conv-proj-1 (untried queued, kept to verify replaced row preserves order ahead of it)
    const projKeptTrailingId = await enqueueOnSeedEngine(seedPage, {
      conversation_id: "conv-proj-1",
      content_md: "後続の保持メッセージ",
      member_id: "mem-1",
    });

    await expect
      .poll(async () => {
        const snap = await readSeedSnapshot(seedPage);
        const mainEntry = snap.entries.find((e) => e.message_id === mainMsgId);
        const failedEntry = snap.entries.find((e) => e.message_id === projFailedId);
        return (
          mainEntry?.state === "queued" &&
          mainEntry.attempt_count >= 1 &&
          failedEntry?.state === "failed_permanent"
        );
      })
      .toBe(true);

    // 置換前に元行の message_id / enqueue_seq / conversation_id を観測（I-8）
    const preReplaceSnap = await readSeedSnapshot(seedPage);
    const originalFailedEntry = preReplaceSnap.entries.find((e) => e.message_id === projFailedId);
    const originalKeptEntry = preReplaceSnap.entries.find(
      (e) => e.message_id === projKeptTrailingId,
    );
    if (!originalFailedEntry || !originalKeptEntry) {
      throw new Error("expected original entries before replace");
    }
    const originalConversationId = originalFailedEntry.conversation_id;
    const originalEnqueueSeq = originalFailedEntry.enqueue_seq;
    expect(originalConversationId).toBe("conv-proj-1");
    expect(originalKeptEntry.enqueue_seq).toBeGreaterThan(originalEnqueueSeq);

    await stopDefaultSeedEngine(seedPage);
    await seedPage.close();

    // S21 へ遷移して表示を検証
    await page.goto("/outbox");
    await expect(page.getByTestId("outbox-screen")).toBeVisible();
    await expect(page.getByTestId("outbox-group-conv-proj-1")).toContainText(
      "Alpha プロジェクト／開発ストリーム",
    );

    // グループ順：要対応を含む conv-proj-1 が、投入順が早い conv-main より先
    const groupTestIds = await page
      .locator('[data-testid="outbox-conversation-groups"] > section')
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
    expect(groupTestIds).toEqual(["outbox-group-conv-proj-1", "outbox-group-conv-main"]);

    // 同一会話内：enqueue_seq 昇順（seq 2 -> seq 3 -> seq 4）
    const projRowIds = await page
      .locator('[data-testid="outbox-group-conv-proj-1"] > ul > li')
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
    expect(projRowIds).toEqual([
      `outbox-row-${projFailedId}`,
      `outbox-row-${projCancelId}`,
      `outbox-row-${projKeptTrailingId}`,
    ]);

    // 先頭恒久失敗による後続停止案内（「他の会話の送信は継続されます」付き）
    await expect(page.getByTestId("outbox-group-blocked-conv-proj-1")).toHaveText(
      "先頭の未確認行が要対応のため、この会話の後続 2件は順序を保って停止中です。他の会話の送信は継続されます。",
    );

    // 後続の未試行行の1件を取り消し
    const cancelRow = page.getByTestId(`outbox-row-${projCancelId}`);
    await cancelRow.getByRole("button", { name: "取り消し" }).click();
    const cancelDialog = page.getByTestId(`outbox-cancel-dialog-${projCancelId}`);
    await expect(cancelDialog).toBeVisible();
    await cancelDialog.getByRole("button", { name: "取り消す" }).click();
    await expect(page.getByTestId(`outbox-row-${projCancelId}`)).toHaveCount(0);
    await expect(page.getByTestId("outbox-group-blocked-conv-proj-1")).toHaveText(
      "先頭の未確認行が要対応のため、この会話の後続 1件は順序を保って停止中です。他の会話の送信は継続されます。",
    );

    // 400 行を「修正して再送」→ 送信を 503 で止めた状態で IDB 上の新行契約を直接検証（I-8）
    // acceptance_unknown=false の 400 恒久失敗では警告確認ダイアログが出ずに直接実行される（重要3① 警告要否の対照）
    api.setPostBehavior("conv-proj-1", { kind: "status", status: 503 });
    const failedRow = page.getByTestId(`outbox-row-${projFailedId}`);
    await failedRow.getByRole("button", { name: "修正して再送" }).click();
    const editForm = page.getByTestId(`outbox-edit-form-${projFailedId}`);
    await expect(editForm).toBeVisible();
    await editForm.getByLabel("本文").fill("修正後の送信メッセージ");
    await editForm.getByRole("button", { name: "修正して再送を確定" }).click();

    await expect(page.getByTestId(`outbox-replace-confirm-dialog-${projFailedId}`)).toHaveCount(0);
    await expect(page.getByTestId(`outbox-row-${projFailedId}`)).toHaveCount(0);
    await expect(page.locator('[data-testid="outbox-group-conv-proj-1"] > ul > li')).toHaveCount(2);

    // 別ページから OutboxEngine を起動して IDB スナップショットを読み直し、置換後行を検証
    const inspectPage = await openHeadlessEnginePage(context);
    await startDefaultSeedEngine(inspectPage);
    let replacedEntryId = "";
    await expect
      .poll(async () => {
        const snap = await readSeedSnapshot(inspectPage);
        const found = snap.entries.find((e) => e.replaces_message_id === projFailedId);
        if (found) {
          replacedEntryId = found.message_id;
        }
        return Boolean(found);
      })
      .toBe(true);

    const postReplaceSnap = await readSeedSnapshot(inspectPage);
    const replacedEntry = postReplaceSnap.entries.find(
      (e) => e.replaces_message_id === projFailedId,
    );
    const keptTrailingEntry = postReplaceSnap.entries.find(
      (e) => e.message_id === projKeptTrailingId,
    );
    if (!replacedEntry || !keptTrailingEntry) {
      throw new Error("expected replaced and kept trailing entries after replace");
    }
    expect(replacedEntry.message_id).not.toBe(projFailedId);
    expect(replacedEntry.message_id).toMatch(UUID_V7_REGEX);
    expect(replacedEntry.replaces_message_id).toBe(projFailedId);
    expect(replacedEntry.conversation_id).toBe(originalConversationId);
    expect(replacedEntry.enqueue_seq).toBe(originalEnqueueSeq);
    expect(replacedEntry.enqueue_seq).toBeLessThan(keptTrailingEntry.enqueue_seq);
    expect(replacedEntry.request.content_md).toBe("修正後の送信メッセージ");

    await stopDefaultSeedEngine(inspectPage);
    await inspectPage.close();

    // S21 画面上でも置換後行が残った後続行より前に並んでいることを確認
    const afterReplaceRowIds = await page
      .locator('[data-testid="outbox-group-conv-proj-1"] > ul > li')
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-testid")));
    expect(afterReplaceRowIds).toEqual([
      `outbox-row-${replacedEntryId}`,
      `outbox-row-${projKeptTrailingId}`,
    ]);

    // サーバーを 200 に切り替えて、置換行→後続保持行の順に送信完了することを確認
    api.setPostBehavior("conv-proj-1", { kind: "ok" });
    await expect(page.getByTestId("outbox-group-conv-proj-1")).toHaveCount(0);
    await expect
      .poll(() => api.getMessages("conv-proj-1").map((m) => m.content_md))
      .toEqual(["修正後の送信メッセージ", "後続の保持メッセージ"]);
  });

  // O-02 (UI): 401 -> paused_auth 行表示＋再ログイン導線＋C1 帯のみ（S21 内に複製しない）
  test(`[${label}] O-02: displays paused_auth row with relogin action and shows auth banner only in C1`, async ({
    context,
    page,
  }) => {
    const api = createOutboxScreenMockApi();
    await api.install(context);
    api.setDefaultPostBehavior({ kind: "status", status: 401 });

    const seedPage = await openHeadlessEnginePage(context);
    await startDefaultSeedEngine(seedPage);
    const msgId = await enqueueOnSeedEngine(seedPage, {
      conversation_id: "conv-main",
      content_md: "セッション切れ時のメッセージ",
      member_id: "mem-1",
    });

    await expect
      .poll(async () => {
        const snap = await readSeedSnapshot(seedPage);
        const entry = snap.entries.find((e) => e.message_id === msgId);
        return snap.meta?.auth_paused === true && entry?.state === "paused_auth";
      })
      .toBe(true);

    await stopDefaultSeedEngine(seedPage);
    await seedPage.close();

    await page.goto("/outbox");
    await expect(page.getByTestId("outbox-screen")).toBeVisible();
    await expect(page.getByTestId(`outbox-row-state-${msgId}`)).toHaveText(
      "未確認・再ログインが必要",
    );

    // C1 認証停止帯は表示されるが、S21 内の outbox-banners に認証停止帯は複製されない
    await expect(page.getByTestId("auth-paused-banner")).toBeVisible();
    await expect(page.getByTestId("outbox-banners")).toHaveCount(0);

    // 行の「再ログイン」ボタンで /login?redirect=/outbox へ遷移
    await page
      .getByTestId(`outbox-row-${msgId}`)
      .getByRole("button", { name: "再ログイン" })
      .click();
    await expect(page).toHaveURL(/\/login\?redirect=%2Foutbox|\/login\?redirect=\/outbox/);
  });

  // O-03 (UI): 別タブで enqueue した未達が開いている S21 に再読み込みなしで反映される
  test(`[${label}] O-03: reflects cross-tab enqueue live in open S21 without reload`, async ({
    context,
    page,
  }) => {
    const api = createOutboxScreenMockApi();
    await api.install(context);
    api.setDefaultPostBehavior({ kind: "status", status: 503 });

    await page.goto("/outbox");
    await expect(page.getByTestId("outbox-empty-state")).toBeVisible();

    // 別タブから同じ既定 DB/ロック/チャンネルでエンジンを起動して enqueue
    const otherTab = await openHeadlessEnginePage(context);
    await startDefaultSeedEngine(otherTab);
    const crossTabMsgId = await enqueueOnSeedEngine(otherTab, {
      conversation_id: "conv-main",
      content_md: "別タブからの投入メッセージ",
      member_id: "mem-1",
    });

    // 再読み込みなしで S21 に即時反映される
    await expect(page.getByTestId(`outbox-row-${crossTabMsgId}`)).toBeVisible();
    await expect(page.getByTestId(`outbox-row-body-${crossTabMsgId}`)).toHaveText(
      "別タブからの投入メッセージ",
    );
    await expect(page.getByTestId("outbox-summary")).toContainText("未達 1件");

    await stopDefaultSeedEngine(otherTab);
    await otherTab.close();
  });

  // O-04 (UI): 別接続からの DB バージョンアップによる versionchange -> version_outdated 帯＋操作無効化
  test(`[${label}] O-04: shows version_outdated banner and disables row mutations on IDB versionchange`, async ({
    context,
    page,
  }) => {
    const api = createOutboxScreenMockApi();
    await api.install(context);
    api.setDefaultPostBehavior({
      kind: "status",
      status: 400,
      body: { error: { code: "bad_request", message: "不正な入力" } },
    });

    const seedPage = await openHeadlessEnginePage(context);
    await startDefaultSeedEngine(seedPage);
    const failedId = await enqueueOnSeedEngine(seedPage, {
      conversation_id: "conv-main",
      content_md: "versionchange 検証用メッセージ",
      member_id: "mem-1",
    });

    await expect
      .poll(async () => {
        const snap = await readSeedSnapshot(seedPage);
        return snap.entries.find((e) => e.message_id === failedId)?.state === "failed_permanent";
      })
      .toBe(true);

    await stopDefaultSeedEngine(seedPage);
    await seedPage.close();

    await page.goto("/outbox");
    const row = page.getByTestId(`outbox-row-${failedId}`);
    await expect(row).toBeVisible();
    await expect(row.getByRole("button", { name: "修正して再送" })).toBeEnabled();
    await expect(row.getByRole("button", { name: "取り消し" })).toBeEnabled();

    // 別ページから ai_chat_app_outbox のスキーマバージョンを 2 に上げて versionchange を発生させる
    const upgradePage = await openHeadlessEnginePage(context);
    await upgradePage.evaluate(async () => {
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("ai_chat_app_outbox", 2);
        req.onupgradeneeded = () => {
          // バージョン 2 へのアップグレードで旧タブへ versionchange が飛ぶ
        };
        req.onsuccess = () => {
          req.result.close();
          resolve();
        };
        req.onerror = () => reject(req.error ?? new Error("upgrade open failed"));
      });
    });
    await upgradePage.close();

    // 旧タブ停止帯と再読み込みボタンが表示され、行の書込系ボタンが無効化される
    const banner = page.getByTestId("outbox-banner-version-outdated");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("このタブでの送信を停止しました");
    await expect(banner.getByRole("button", { name: "再読み込み" })).toBeVisible();
    await expect(row.getByRole("button", { name: "修正して再送" })).toBeDisabled();
    await expect(row.getByRole("button", { name: "取り消し" })).toBeDisabled();
  });

  // O-05 (UI): 429 応答で送信制限帯（送信制限の解除時刻）と「未確認・送信制限待ち」が表示される（I-6）
  test(`[${label}] O-05: shows rate-limit banner with release time wording and rate-limited row state on 429`, async ({
    context,
    page,
  }) => {
    const api = createOutboxScreenMockApi();
    await api.install(context);
    api.setDefaultPostBehavior({
      kind: "status",
      status: 429,
      headers: { "Retry-After": "120" },
      body: { error: "rate_limited" },
    });

    const seedPage = await openHeadlessEnginePage(context);
    await startDefaultSeedEngine(seedPage);
    const msgId = await enqueueOnSeedEngine(seedPage, {
      conversation_id: "conv-main",
      content_md: "送信制限検証メッセージ",
      member_id: "mem-1",
    });

    await expect
      .poll(async () => {
        const snap = await readSeedSnapshot(seedPage);
        const entry = snap.entries.find((e) => e.message_id === msgId);
        return (
          entry?.state === "queued" &&
          entry.last_error_class === "http_429" &&
          snap.meta?.rate_limit_until !== null &&
          snap.meta.rate_limit_until > Date.now()
        );
      })
      .toBe(true);

    await stopDefaultSeedEngine(seedPage);
    await seedPage.close();

    await page.goto("/outbox");
    const banner = page.getByTestId("outbox-banner-rate-limit");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("送信制限中");
    await expect(banner).toContainText("送信制限の解除時刻");
    await expect(banner).toContainText("滞留 1件");
    await expect(banner.locator("time")).toHaveCount(1);

    await expect(page.getByTestId(`outbox-row-state-${msgId}`)).toHaveText("未確認・送信制限待ち");
  });

  // O-06 (UI): acked 行が「受付済み・同期確認中」に出て未達件数に含まれず、確定一覧同期で消える
  test(`[${label}] O-06: displays acked row in separate section excluded from pending count, then clears after reconciliation sync`, async ({
    context,
    page,
  }) => {
    const api = createOutboxScreenMockApi();
    await api.install(context);
    api.setDefaultPostBehavior({ kind: "ok" });
    // シード中は sync を 503 にして acked 状態（reconcile_failed=false）で止める
    api.setDefaultSyncBehavior({ kind: "status", status: 503 });

    const seedPage = await openHeadlessEnginePage(context);
    await startDefaultSeedEngine(seedPage);
    const ackedMsgId = await enqueueOnSeedEngine(seedPage, {
      conversation_id: "conv-main",
      content_md: "受付済み・同期確認中メッセージ",
      member_id: "mem-1",
    });

    await expect
      .poll(async () => {
        const snap = await readSeedSnapshot(seedPage);
        return snap.entries.find((e) => e.message_id === ackedMsgId)?.state === "acked";
      })
      .toBe(true);

    await stopDefaultSeedEngine(seedPage);
    await seedPage.close();

    // S21 閲覧中は sync 応答をゲートで保留して acked 表示を確認
    let releaseSync: (() => void) | null = null;
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    api.setDefaultSyncBehavior({ kind: "hold", gate: syncGate });

    await page.goto("/outbox");
    await expect(page.getByTestId("outbox-screen")).toBeVisible();
    await expect(page.getByTestId("outbox-summary")).toHaveText("未達 0件");
    await expect(page.getByTestId("outbox-empty-state")).toHaveCount(0);

    const ackedSection = page.getByTestId("outbox-acked-section");
    await expect(ackedSection).toBeVisible();
    await expect(ackedSection).toContainText("受付済み・同期確認中");
    const ackedRow = page.getByTestId(`outbox-acked-row-${ackedMsgId}`);
    await expect(ackedRow).toContainText("サーバー受付済み（同期中）");
    await expect(ackedRow).toContainText("受付済み・同期確認中メッセージ");

    // 確定一覧の同期を解放 → 照合完了でセクションが消え、空状態になる
    api.setDefaultSyncBehavior({ kind: "ok" });
    releaseSync?.();

    await expect(page.getByTestId("outbox-acked-section")).toHaveCount(0);
    await expect(page.getByTestId("outbox-empty-state")).toBeVisible();
    await expect(page.getByTestId("outbox-empty-state")).toContainText(
      "未達のメッセージはありません",
    );
  });

  // O-07 (UI): 409 競合行で「既存の受付メッセージを確認する」→ confirmed 一致＋対象会話リンク表示（I-8）
  test(`[${label}] O-07: verifies 409 conflict check finds seeded confirmed message and shows target conversation link`, async ({
    context,
    page,
  }) => {
    const api = createOutboxScreenMockApi();
    await api.install(context);
    api.setPostBehavior("conv-proj-1", {
      kind: "status",
      status: 409,
      body: { error: { code: "conflict", message: "duplicate message_id" } },
    });

    const seedPage = await openHeadlessEnginePage(context);
    await startDefaultSeedEngine(seedPage);
    const conflictMsgId = await enqueueOnSeedEngine(seedPage, {
      conversation_id: "conv-proj-1",
      content_md: "ローカルで競合した送信本文",
      member_id: "mem-1",
    });

    await expect
      .poll(async () => {
        const snap = await readSeedSnapshot(seedPage);
        const entry = snap.entries.find((e) => e.message_id === conflictMsgId);
        return entry?.state === "failed_permanent" && entry.last_error_class === "http_409";
      })
      .toBe(true);

    await stopDefaultSeedEngine(seedPage);
    await seedPage.close();

    // 同じ message_id で別内容の confirmed メッセージをサーバー側へ直接 seed
    api.seedConfirmedMessage("conv-proj-1", {
      id: conflictMsgId,
      content_md: "サーバー側で先に受付済みの別内容",
    });

    await page.goto("/outbox");
    const row = page.getByTestId(`outbox-row-${conflictMsgId}`);
    await expect(row).toBeVisible();
    await expect(page.getByTestId(`outbox-row-state-${conflictMsgId}`)).toHaveText(
      "未確認・要対応",
    );

    await row.getByRole("button", { name: "既存の受付メッセージを確認する" }).click();

    const checkBox = page.getByTestId(`outbox-row-conflict-check-${conflictMsgId}`);
    await expect(checkBox).toBeVisible();
    await expect(checkBox).toContainText("サーバーで受付済みのメッセージがあります");
    const convLink = checkBox.getByRole("link", { name: "対象会話を開く" });
    await expect(convLink).toBeVisible();
    await expect(convLink).toHaveAttribute(
      "href",
      `/projects/proj-alpha?message=${conflictMsgId}#outbox:409:conv-proj-1`,
    );
  });

  // O-07b (UI・重要3①): 409 行のローカル取消（戻る=0回／確定=削除）と別送信（acceptance_unknown 警告確認の戻る=0回／確定=置換）
  // ※ acceptance_unknown=false の 400 行で警告確認が出ずに直接実行される対照は O-01 で確認済み
  test(`[${label}] O-07b: supports 409 local cancel and 409 separate resend with acceptance_unknown warning confirmation`, async ({
    context,
    page,
  }) => {
    const api = createOutboxScreenMockApi();
    await api.install(context);
    // conv-main: 409 行（ローカル取消対象）
    api.setPostBehavior("conv-main", {
      kind: "status",
      status: 409,
      body: { error: { code: "conflict", message: "duplicate message_id" } },
    });
    // conv-proj-1: 1回目 503（acceptance_unknown=true）→ 2回目 409（failed_permanent + acceptance_unknown=true）
    api.setPostBehavior("conv-proj-1", { kind: "status", status: 503 });

    const seedPage = await openHeadlessEnginePage(context);
    await startDefaultSeedEngine(seedPage);
    const conflictCancelId = await enqueueOnSeedEngine(seedPage, {
      conversation_id: "conv-main",
      content_md: "409でローカル取消する本文",
      member_id: "mem-1",
    });
    const conflictReplaceId = await enqueueOnSeedEngine(seedPage, {
      conversation_id: "conv-proj-1",
      content_md: "409で別送信する元の本文",
      member_id: "mem-1",
    });

    await expect
      .poll(async () => {
        const snap = await readSeedSnapshot(seedPage);
        const cancelEntry = snap.entries.find((e) => e.message_id === conflictCancelId);
        const replaceEntry = snap.entries.find((e) => e.message_id === conflictReplaceId);
        return (
          cancelEntry?.state === "failed_permanent" &&
          cancelEntry.last_error_class === "http_409" &&
          replaceEntry?.state === "queued" &&
          (replaceEntry?.attempt_count ?? 0) >= 1 &&
          replaceEntry?.acceptance_unknown === true
        );
      })
      .toBe(true);

    // conv-proj-1 を 409 に切り替え、acceptance_unknown=true のまま 409 failed_permanent へ遷移させる
    api.setPostBehavior("conv-proj-1", {
      kind: "status",
      status: 409,
      body: { error: { code: "conflict", message: "duplicate message_id" } },
    });
    await expect
      .poll(async () => {
        const snap = await readSeedSnapshot(seedPage);
        const replaceEntry = snap.entries.find((e) => e.message_id === conflictReplaceId);
        return (
          replaceEntry?.state === "failed_permanent" &&
          replaceEntry.last_error_class === "http_409" &&
          replaceEntry.acceptance_unknown === true
        );
      })
      .toBe(true);

    await stopDefaultSeedEngine(seedPage);
    await seedPage.close();

    // 置換後の新エントリを IDB / S21 で確実に観測できるよう、再送先は 503 で保留する
    api.setPostBehavior("conv-proj-1", { kind: "status", status: 503 });

    await page.goto("/outbox");
    const cancelRow = page.getByTestId(`outbox-row-${conflictCancelId}`);
    const replaceRow = page.getByTestId(`outbox-row-${conflictReplaceId}`);
    await expect(cancelRow).toBeVisible();
    await expect(replaceRow).toBeVisible();

    // (1) 409 行のローカル取消：戻る→呼出し0（S21 と IDB に残る）、確定→削除（S21 と IDB から消える）
    await cancelRow.getByRole("button", { name: "このローカル行を取り消す" }).click();
    const cancelDialog = page.getByTestId(`outbox-cancel-dialog-${conflictCancelId}`);
    await expect(cancelDialog).toBeVisible();
    await cancelDialog.getByRole("button", { name: "キャンセル" }).click();
    await expect(cancelDialog).toHaveCount(0);
    await expect(cancelRow).toBeVisible();
    const entriesAfterCancelBack = await readOutboxIdbEntries(page);
    expect(entriesAfterCancelBack.some((e) => e.message_id === conflictCancelId)).toBe(true);

    await cancelRow.getByRole("button", { name: "このローカル行を取り消す" }).click();
    await expect(cancelDialog).toBeVisible();
    await cancelDialog.getByRole("button", { name: "取り消す" }).click();
    await expect(page.getByTestId(`outbox-row-${conflictCancelId}`)).toHaveCount(0);
    await expect
      .poll(async () => {
        const rows = await readOutboxIdbEntries(page);
        return rows.some((e) => e.message_id === conflictCancelId);
      })
      .toBe(false);

    // (2) 409 行の別送信（acceptance_unknown=true）：警告確認が出る→戻るで呼出し0・元行不変、確定で新エントリ1件作成＋S21更新
    await replaceRow.getByRole("button", { name: "新しいメッセージとして別に送信する" }).click();
    const editForm = page.getByTestId(`outbox-edit-form-${conflictReplaceId}`);
    await expect(editForm).toBeVisible();

    const recipientSelect = editForm.getByLabel("指名先メンバー");
    await expect(recipientSelect).toBeEnabled();
    await recipientSelect.selectOption("mem-2");
    await editForm.getByLabel("本文").fill("409後に宛先と本文を変えて別送信する本文");
    await editForm.getByRole("button", { name: "新しいメッセージとして送信" }).click();

    // acceptance_unknown の警告確認ダイアログが出ることを観測する
    const replaceConfirm = page.getByTestId(`outbox-replace-confirm-dialog-${conflictReplaceId}`);
    await expect(replaceConfirm).toBeVisible();
    await expect(replaceConfirm).toContainText(
      "過去の試行がすでにサーバーで受付済みである可能性があります",
    );

    // 戻る→呼出し0（新エントリなし・元行不変）
    await replaceConfirm.getByRole("button", { name: "キャンセル" }).click();
    await expect(replaceConfirm).toHaveCount(0);
    await expect(replaceRow).toBeVisible();
    const entriesAfterReplaceBack = await readOutboxIdbEntries(page);
    expect(
      entriesAfterReplaceBack.filter((e) => e.replaces_message_id === conflictReplaceId),
    ).toHaveLength(0);
    const untouchedOriginal = entriesAfterReplaceBack.find(
      (e) => e.message_id === conflictReplaceId,
    );
    expect(untouchedOriginal?.state).toBe("failed_permanent");
    expect(untouchedOriginal?.request.content_md).toBe("409で別送信する元の本文");
    expect(untouchedOriginal?.request.recipients).toEqual([{ member_id: "mem-1" }]);

    // 再度送信して警告確認を確定→1回だけ置換され新エントリ作成・S21 が処理後表示になる
    await editForm.getByRole("button", { name: "新しいメッセージとして送信" }).click();
    await expect(replaceConfirm).toBeVisible();
    await replaceConfirm.getByRole("button", { name: "続ける" }).click();

    await expect(page.getByTestId(`outbox-row-${conflictReplaceId}`)).toHaveCount(0);

    let replacedId = "";
    await expect
      .poll(async () => {
        const rows = await readOutboxIdbEntries(page);
        const origExists = rows.some((e) => e.message_id === conflictReplaceId);
        const created = rows.filter((e) => e.replaces_message_id === conflictReplaceId);
        if (!origExists && created.length === 1 && created[0]) {
          replacedId = created[0].message_id;
          return true;
        }
        return false;
      })
      .toBe(true);

    const postReplaceEntries = await readOutboxIdbEntries(page);
    const createdEntries = postReplaceEntries.filter(
      (e) => e.replaces_message_id === conflictReplaceId,
    );
    expect(createdEntries).toHaveLength(1);
    const createdEntry = createdEntries[0];
    if (!createdEntry) {
      throw new Error("expected replaced entry in IDB");
    }
    expect(createdEntry.message_id).not.toBe(conflictReplaceId);
    expect(createdEntry.message_id).toMatch(UUID_V7_REGEX);
    expect(createdEntry.replaces_message_id).toBe(conflictReplaceId);
    expect(createdEntry.conversation_id).toBe("conv-proj-1");
    expect(createdEntry.request.content_md).toBe("409後に宛先と本文を変えて別送信する本文");
    expect(createdEntry.request.recipients).toEqual([{ member_id: "mem-2" }]);

    // S21 の表示が処理後（元行が消え新行が入力した本文・新宛先で表示）になること
    const newRow = page.getByTestId(`outbox-row-${replacedId}`);
    await expect(newRow).toBeVisible();
    await expect(newRow).toContainText("409後に宛先と本文を変えて別送信する本文");
    await expect(newRow).toContainText("設計 AI");
  });

  // O-08 (UI): 長期停止帯の「送信を再開する」で帯が消え、IDB meta.prolonged_failure_paused が false に戻る（I-8）
  test(`[${label}] O-08: resumes prolonged failure pause from banner and clears prolonged_failure_paused in IDB meta`, async ({
    context,
    page,
  }) => {
    const api = createOutboxScreenMockApi();
    await api.install(context);
    api.setPostBehavior("conv-main", { kind: "status", status: 503 });

    const seedPage = await openHeadlessEnginePage(context);
    await startDefaultSeedEngine(seedPage);
    const msgId = await enqueueOnSeedEngine(seedPage, {
      conversation_id: "conv-main",
      content_md: "長期停止再開の検証メッセージ",
      member_id: "mem-1",
    });

    await expect
      .poll(async () => {
        const snap = await readSeedSnapshot(seedPage);
        const entry = snap.entries.find((e) => e.message_id === msgId);
        return entry?.state === "queued" && entry.attempt_count >= 1;
      })
      .toBe(true);

    await stopDefaultSeedEngine(seedPage);
    await patchOutboxIdbMeta(seedPage, {
      prolonged_failure_paused: true,
      prolonged_failure_paused_at: Date.now(),
    });
    await seedPage.close();

    await page.goto("/outbox");
    const banner = page.getByTestId("outbox-banner-prolonged-failure");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("この操作で解除できるのは長期停止のみです");
    await expect(page.getByTestId(`outbox-row-state-${msgId}`)).toHaveText(
      "未確認・自動再送を一時停止中",
    );

    await banner.getByRole("button", { name: "送信を再開する" }).click();

    await expect(page.getByTestId("outbox-banner-prolonged-failure")).toHaveCount(0);
    await expect
      .poll(async () => {
        const meta = await readOutboxIdbMeta(page);
        return meta?.prolonged_failure_paused;
      })
      .toBe(false);
  });
}

test.describe("T-22 Outbox S21 UI (PC viewport)", () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  defineOutboxScreenSuite("pc");
});

test.describe("T-22 Outbox S21 UI (Android 360x740 viewport)", () => {
  test.use({ viewport: { width: 360, height: 740 } });
  defineOutboxScreenSuite("android");
});
