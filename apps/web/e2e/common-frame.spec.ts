import { expect, type Page, test } from "@playwright/test";

interface MockApiOptions {
  readonly runnerHeartbeatOffsetSec?: number;
  readonly onlineWindowSec?: number;
  readonly enabledProvidersCount?: number;
  readonly runnerMode?: "ok" | "empty" | "fail";
}

const MOCK_PROJECTS = [
  { id: "proj-alpha", name: "プロジェクトAlpha", status: "active", sort_order: 1 },
  { id: "proj-beta", name: "プロジェクトBeta", status: "active", sort_order: 2 },
  { id: "proj-archived", name: "旧プロジェクト", status: "archived", sort_order: 3 },
] as const;

async function installFrameApiMocks(page: Page, options: MockApiOptions = {}) {
  const offsetSec = options.runnerHeartbeatOffsetSec ?? 10;
  const onlineWindowSec = options.onlineWindowSec ?? 150;
  const enabledProvidersCount = options.enabledProvidersCount ?? 1;
  const runnerMode = options.runnerMode ?? "ok";

  await page.route("**/api/v1/runner/status", async (route) => {
    if (runnerMode === "fail") {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "internal_error" }),
      });
      return;
    }
    const now = Date.now();
    const heartbeatIso = new Date(now - offsetSec * 1000).toISOString();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        judged_at: new Date(now).toISOString(),
        online_window_sec: onlineWindowSec,
        runners:
          runnerMode === "empty"
            ? []
            : [
                {
                  runner_id: "runner-e2e-1",
                  host_label: "vm-e2e-01",
                  last_heartbeat_at: heartbeatIso,
                  age_sec: offsetSec,
                  status: offsetSec < onlineWindowSec ? "online" : "offline",
                },
              ],
      }),
    });
  });

  await page.route("**/api/v1/projects*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ projects: MOCK_PROJECTS }),
    });
  });

  await page.route("**/api/v1/providers", async (route) => {
    const providers = Array.from({ length: enabledProvidersCount }, (_, index) => ({
      id: `prov-${index + 1}`,
      name: `Provider ${index + 1}`,
      is_enabled: 1,
    }));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ providers }),
    });
  });
}

async function seedAuthPausedState(page: Page, pendingEntryCount: number): Promise<void> {
  await page.evaluate(async (entryCount) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("ai_chat_app_outbox", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("Failed to open outbox DB"));
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(["meta", "outbox"], "readwrite");
        const metaStore = tx.objectStore("meta");
        const outboxStore = tx.objectStore("outbox");

        const getReq = metaStore.get("state");
        getReq.onsuccess = () => {
          const current = (getReq.result as Record<string, unknown> | undefined) ?? {
            key: "state",
            schema_version: 1,
            auth_paused: false,
            next_order: 1,
          };
          metaStore.put({ ...current, auth_paused: true });
        };

        outboxStore.clear();
        const now = Date.now();
        for (let i = 0; i < entryCount; i += 1) {
          outboxStore.put({
            message_id: `msg-e2e-${i + 1}`,
            order: i + 1,
            conversation_id: "conv-main",
            project_id: null,
            content_md: `保留メッセージ ${i + 1}`,
            state: "paused_auth",
            attempt_count: 1,
            first_enqueued_at: now - 5_000,
            last_attempt_at: now - 1_000,
            next_retry_at: null,
            last_error_class: "auth",
            last_error_message: "401 Unauthorized",
            acked_server_seq: null,
            acked_turn_seq: null,
            acked_job_ids: null,
          });
        }

        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("Failed to write outbox state"));
      });
    } finally {
      db.close();
    }
  }, pendingEntryCount);
}

test.describe("T-20 Common Frame (PC viewport)", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("renders C1 frame, switches main navigation, and switches projects via S12", async ({
    page,
  }) => {
    await installFrameApiMocks(page);
    await page.goto("/");

    const sidebar = page.getByTestId("c1-sidebar");
    await expect(sidebar).toBeVisible();
    await expect(page.getByTestId("c1-bottomnav")).toBeHidden();
    await expect(page.getByTestId("placeholder-s8")).toBeVisible();

    // 主ナビ順：メイン会話 → プロジェクト → タスク → 設定
    const mainNav = sidebar.getByRole("navigation", { name: "主ナビゲーション" });
    await expect(mainNav.getByRole("link", { name: "メイン会話" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    // タスク・設定・送信箱への遷移
    await mainNav.getByRole("link", { name: "タスク" }).click();
    await expect(page).toHaveURL(/\/tasks$/);
    await expect(page.getByTestId("placeholder-s15")).toBeVisible();
    await expect(mainNav.getByRole("link", { name: "タスク" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    await mainNav.getByRole("link", { name: "設定" }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByTestId("placeholder-settings")).toBeVisible();

    const pcTopbar = page.getByTestId("c1-topbar");
    const outboxLink = pcTopbar.getByTestId("outbox-status-link").first();
    await expect(outboxLink).toContainText("送信箱 未達 0件");
    await outboxLink.click();
    await expect(page).toHaveURL(/\/outbox$/);
    await expect(page.getByTestId("placeholder-s21")).toBeVisible();

    // S12 プロジェクト選択で S9 プレースホルダへ遷移
    await sidebar.getByTestId("project-item-proj-alpha").click();
    await expect(page).toHaveURL(/\/projects\/proj-alpha$/);
    await expect(page.getByTestId("placeholder-s9")).toContainText(
      "選択中のプロジェクト：プロジェクトAlpha",
    );
    await expect(pcTopbar.getByRole("heading", { level: 1 })).toHaveText("プロジェクトAlpha");

    // アーカイブ済み区分を展開して選択（閲覧専用併記）
    await sidebar.getByTestId("archived-projects-toggle").click();
    const archivedItem = sidebar.getByTestId("project-item-proj-archived");
    await expect(archivedItem).toContainText("旧プロジェクト");
    await expect(archivedItem).toContainText("閲覧専用");
    await archivedItem.click();
    await expect(page).toHaveURL(/\/projects\/proj-archived$/);
    await expect(page.getByTestId("placeholder-s9")).toContainText(
      "選択中のプロジェクト：旧プロジェクト（閲覧専用）",
    );
  });

  test("transitions runner indicator from online to offline at the 150s boundary without waiting for next poll", async ({
    page,
  }) => {
    // 148 秒前の心拍を返却 → 約 2 秒後にタイマーで自動切替される
    await installFrameApiMocks(page, { runnerHeartbeatOffsetSec: 148, onlineWindowSec: 150 });
    await page.goto("/");

    const trigger = page.getByTestId("c1-topbar").getByTestId("runner-status-trigger").first();
    await expect(trigger).toContainText("オンライン");

    // 詳細ポップオーバーが開けることも確認
    await trigger.click();
    const detail = page.getByTestId("runner-status-detail").first();
    await expect(detail).toBeVisible();
    await expect(detail).toContainText("vm-e2e-01");
    await detail.getByRole("button", { name: "閉じる" }).click();

    // 次の 30 秒ポーリングを待たず、150 秒境界のタイマー再評価でオフラインに切り替わる
    await expect(trigger).toContainText("オフライン", { timeout: 6_000 });
  });

  test("shows P4-2 auth paused banner when outbox meta.auth_paused is true and navigates to /login", async ({
    page,
  }) => {
    await installFrameApiMocks(page);
    await page.goto("/");

    // OutboxEngine の初回起動完了（送信箱 未達 0件）を確認してから IDB を更新
    const pcOutboxLink = page.getByTestId("c1-topbar").getByTestId("outbox-status-link").first();
    await expect(pcOutboxLink).toContainText("送信箱 未達 0件");
    await expect(page.getByTestId("auth-paused-banner")).toHaveCount(0);

    // 未達 0 件での認証停止帯
    await seedAuthPausedState(page, 0);
    await page.reload();

    const bannerZero = page.getByTestId("auth-paused-banner");
    await expect(bannerZero).toBeVisible();
    await expect(bannerZero).toContainText(
      "セッションの有効期限が切れました。再ログインすると最新の状態へ復帰します",
    );
    await expect(bannerZero.getByRole("link", { name: "送信箱を開く" })).toHaveCount(0);

    // 未達 1 件での認証停止帯（送信箱を開くリンク＋件数表示）
    await seedAuthPausedState(page, 1);
    await page.reload();

    const bannerPending = page.getByTestId("auth-paused-banner");
    await expect(bannerPending).toBeVisible();
    await expect(bannerPending).toContainText(
      "セッションの有効期限が切れました。送信箱の未達（1件）は保持されています。再ログインすると投入順で自動再開します",
    );
    await expect(bannerPending.getByRole("link", { name: "送信箱を開く" })).toBeVisible();
    await expect(pcOutboxLink).toContainText("送信箱 未達 1件");

    // 再ログイン押下で /login へ遷移（C1 外枠なし）
    await bannerPending.getByRole("button", { name: "再ログイン" }).click();
    await expect(page).toHaveURL(/\/login\?redirect=/);
    await expect(page.getByTestId("placeholder-s1")).toBeVisible();
    await expect(page.getByTestId("c1-common-frame")).toHaveCount(0);
  });
});

test.describe("T-20 Common Frame (Android viewport)", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("renders bottom nav, status row, and switches projects via Android sheet", async ({
    page,
  }) => {
    await installFrameApiMocks(page);
    await page.goto("/");

    const bottomNav = page.getByTestId("c1-bottomnav");
    await expect(bottomNav).toBeVisible();
    await expect(page.getByTestId("c1-sidebar")).toBeHidden();

    const statusRow = page.getByTestId("android-status-row");
    await expect(statusRow).toBeVisible();
    await expect(statusRow.getByTestId("runner-status-trigger")).toContainText("オンライン");
    await expect(statusRow.getByTestId("outbox-status-link")).toContainText("送信箱 0件");

    // 下部ナビ切替
    await bottomNav.getByRole("link", { name: "タスク" }).click();
    await expect(page).toHaveURL(/\/tasks$/);
    await expect(page.getByTestId("placeholder-s15")).toBeVisible();

    // 下部ナビ「プロジェクト」から S12 選択シートを開く
    await bottomNav.getByRole("button", { name: "プロジェクト" }).click();
    const sheet = page.getByTestId("android-project-sheet");
    await expect(sheet).toBeVisible();
    await sheet.getByTestId("project-item-proj-alpha").click();

    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/projects\/proj-alpha$/);
    await expect(page.getByTestId("placeholder-s9")).toContainText(
      "選択中のプロジェクト：プロジェクトAlpha",
    );

    // 上部バーのプロジェクト名ボタンから再度シートを開きアーカイブ済みを選択
    await page.getByTestId("android-project-title-button").click();
    const reopenedSheet = page.getByTestId("android-project-sheet");
    await expect(reopenedSheet).toBeVisible();
    await reopenedSheet.getByTestId("archived-projects-toggle").click();
    await reopenedSheet.getByTestId("project-item-proj-archived").click();

    await expect(page).toHaveURL(/\/projects\/proj-archived$/);
    await expect(page.getByTestId("placeholder-s9")).toContainText(
      "選択中のプロジェクト：旧プロジェクト（閲覧専用）",
    );
  });

  test("I-4: runner detail popover stays within 390px viewport for empty and fail labels", async ({
    page,
  }) => {
    await installFrameApiMocks(page, { runnerMode: "empty" });
    await page.goto("/");

    const statusRow = page.getByTestId("android-status-row");
    const trigger = statusRow.getByTestId("runner-status-trigger");
    await expect(trigger).toContainText("報告未受信");
    await trigger.click();

    const detail = statusRow.getByTestId("runner-status-detail");
    await expect(detail).toBeVisible();
    const box = await detail.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    await expect(detail).toContainText("最終応答");
    await expect(detail).toContainText("最終取得");
    await expect(detail.getByRole("button", { name: "再取得" })).toBeVisible();
    await detail.getByRole("button", { name: "閉じる" }).click();
    await expect(detail).toHaveCount(0);
  });
});

test.describe("T-20 Common Frame (Android 360px viewport)", () => {
  test.use({ viewport: { width: 360, height: 800 } });

  test("I-4: runner detail popover stays within 360px viewport for short and long labels", async ({
    page,
  }) => {
    // 短い表示「報告未受信」
    await installFrameApiMocks(page, { runnerMode: "empty" });
    await page.goto("/");

    const statusRow = page.getByTestId("android-status-row");
    const trigger = statusRow.getByTestId("runner-status-trigger");
    await expect(trigger).toContainText("報告未受信");
    await trigger.click();

    const detail = statusRow.getByTestId("runner-status-detail");
    await expect(detail).toBeVisible();
    const emptyBox = await detail.boundingBox();
    expect(emptyBox).not.toBeNull();
    if (emptyBox) {
      expect(emptyBox.x).toBeGreaterThanOrEqual(0);
      expect(emptyBox.x + emptyBox.width).toBeLessThanOrEqual(360);
    }
    await expect(detail).toContainText("最終応答");
    await expect(detail).toContainText("最終取得");
    await expect(detail.getByRole("button", { name: "再取得" })).toBeVisible();
    await detail.getByRole("button", { name: "閉じる" }).click();
    await expect(detail).toHaveCount(0);

    // 長い表示「接続状態を取得できません」
    await page.unrouteAll();
    await installFrameApiMocks(page, { runnerMode: "fail" });
    await page.reload();

    await expect(trigger).toContainText("接続状態を取得できません");
    await trigger.click();
    await expect(detail).toBeVisible();
    const failBox = await detail.boundingBox();
    expect(failBox).not.toBeNull();
    if (failBox) {
      expect(failBox.x).toBeGreaterThanOrEqual(0);
      expect(failBox.x + failBox.width).toBeLessThanOrEqual(360);
    }
    await detail.getByRole("button", { name: "再取得" }).click();
    await detail.getByRole("button", { name: "閉じる" }).click();
    await expect(detail).toHaveCount(0);
  });
});
