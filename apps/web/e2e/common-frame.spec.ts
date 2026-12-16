import { expect, type Locator, type Page, test } from "@playwright/test";

type RunnerMockMode = "ok" | "empty" | "fail";

interface MockApiOptions {
  readonly runnerHeartbeatOffsetSec?: number;
  readonly onlineWindowSec?: number;
  readonly enabledProvidersCount?: number;
  readonly runnerMode?: RunnerMockMode;
}

interface FrameApiMockControls {
  setRunnerMode(mode: RunnerMockMode): void;
  getRunnerRequestCount(): number;
}

const MOCK_PROJECTS = [
  { id: "proj-alpha", name: "プロジェクトAlpha", status: "active", sort_order: 1 },
  { id: "proj-beta", name: "プロジェクトBeta", status: "active", sort_order: 2 },
  { id: "proj-archived", name: "旧プロジェクト", status: "archived", sort_order: 3 },
] as const;

async function installFrameApiMocks(
  page: Page,
  options: MockApiOptions = {},
): Promise<FrameApiMockControls> {
  const offsetSec = options.runnerHeartbeatOffsetSec ?? 10;
  const onlineWindowSec = options.onlineWindowSec ?? 150;
  const enabledProvidersCount = options.enabledProvidersCount ?? 1;
  let runnerMode: RunnerMockMode = options.runnerMode ?? "ok";
  let runnerRequestCount = 0;

  await page.route("**/api/v1/runner/status", async (route) => {
    runnerRequestCount += 1;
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

  await page.route("**/api/v1/members*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ members: [] }),
    });
  });

  await page.route("**/api/v1/projects/*/members", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ assignments: [] }),
    });
  });

  await page.route("**/api/v1/conversations/main", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "conv-main",
        scope_type: "main",
        project_id: null,
        parent_conversation_id: null,
        root_message_id: null,
        title: "メイン会話",
        reply_count: 0,
        last_server_seq: 0,
        last_turn_seq: 0,
        last_message_at: null,
        is_archived: 0,
        created_at: "2026-12-15T00:00:00.000Z",
        updated_at: "2026-12-15T00:00:00.000Z",
        project_status: null,
        project_is_archived: false,
      }),
    });
  });

  await page.route("**/api/v1/conversations/*/sync*", async (route) => {
    const url = new URL(route.request().url());
    const match = url.pathname.match(/\/api\/v1\/conversations\/([^/]+)\/sync/);
    const convId = decodeURIComponent(match?.[1] ?? "conv-main");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        conversation_id: convId,
        boundary_seq: 0,
        applied_last_seq: null,
        has_more: false,
        reset_required: false,
        messages: [],
        job_snapshot: [],
        summary: { needs_attention: false, auto_progressing: false },
        thread_reply_counts: [],
      }),
    });
  });

  await page.route("**/api/v1/conversations?*", async (route) => {
    const url = new URL(route.request().url());
    const projectId = url.searchParams.get("project_id");
    const project = MOCK_PROJECTS.find((p) => p.id === projectId);
    const list = project
      ? [
          {
            id: `conv-${project.id}`,
            scope_type: "project_stream",
            project_id: project.id,
            parent_conversation_id: null,
            root_message_id: null,
            title: project.name,
            reply_count: 0,
            last_server_seq: 0,
            last_turn_seq: 0,
            last_message_at: null,
            is_archived: 0,
            created_at: "2026-12-15T00:00:00.000Z",
            updated_at: "2026-12-15T00:00:00.000Z",
            project_status: project.status,
            project_is_archived: project.status === "archived",
          },
        ]
      : [];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ conversations: list }),
    });
  });

  return {
    setRunnerMode(nextMode: RunnerMockMode) {
      runnerMode = nextMode;
    },
    getRunnerRequestCount() {
      return runnerRequestCount;
    },
  };
}

function getDetailRowValue(detail: Locator, label: string): Locator {
  return detail
    .locator("dt")
    .filter({ hasText: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) })
    .locator("xpath=following-sibling::dd[1]");
}

async function verifyAndroidRunnerDetailPopover(
  page: Page,
  params: { readonly viewportWidth: number; readonly initialMode: "empty" | "fail" },
): Promise<void> {
  const { viewportWidth, initialMode } = params;
  const expectedLabel = initialMode === "empty" ? "報告未受信" : "接続状態を取得できません";

  const mocks = await installFrameApiMocks(page, { runnerMode: initialMode });
  await page.goto("/");

  const statusRow = page.getByTestId("android-status-row");
  const trigger = statusRow.getByTestId("runner-status-trigger");
  await expect(trigger).toContainText(expectedLabel);
  await trigger.click();

  const detail = statusRow.getByTestId("runner-status-detail");
  await expect(detail).toBeVisible();

  const box = await detail.boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewportWidth);
  }

  await expect(getDetailRowValue(detail, "状態")).toHaveText(expectedLabel);
  if (initialMode === "empty") {
    await expect(getDetailRowValue(detail, "最終応答")).toHaveText("—");
    const lastFetched = getDetailRowValue(detail, "最終取得");
    await expect(lastFetched.locator("time")).toHaveCount(1);
    await expect(lastFetched).toHaveText(/^\d{4}年\d{1,2}月\d{1,2}日 \d{2}:\d{2}:\d{2}$/);
  } else {
    await expect(getDetailRowValue(detail, "最終応答（履歴）")).toHaveText("—");
    await expect(getDetailRowValue(detail, "最終取得")).toHaveText("—");
  }

  // モックを成功へ切り替えて再取得し、新しい照会と状態変化を確認
  const requestsBeforeRetry = mocks.getRunnerRequestCount();
  mocks.setRunnerMode("ok");
  await detail.getByRole("button", { name: "再取得" }).click();
  await expect.poll(() => mocks.getRunnerRequestCount()).toBeGreaterThan(requestsBeforeRetry);

  await expect(trigger).toContainText("オンライン");
  await expect(getDetailRowValue(detail, "状態")).toHaveText("オンライン");
  await expect(getDetailRowValue(detail, "実行環境")).toHaveText("vm-e2e-01");

  await detail.getByRole("button", { name: "閉じる" }).click();
  await expect(detail).toHaveCount(0);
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
          const msgId = `msg-e2e-${i + 1}`;
          outboxStore.put({
            message_id: msgId,
            conversation_id: "conv-main",
            request: {
              message_id: msgId,
              content_md: `保留メッセージ ${i + 1}`,
              recipients: [{ member_id: "mem-1" }],
            },
            enqueue_seq: i + 1,
            enqueued_at: now - 5_000,
            state: "paused_auth",
            attempt_count: 1,
            last_attempt_at: now - 1_000,
            last_error_class: "http_401",
            last_error_code: "unauthorized",
            last_error_message: "401 Unauthorized",
            acceptance_unknown: false,
            consecutive_temp_failures: 0,
            temp_failure_started_at: null,
            next_attempt_at: null,
            save_ack: null,
            replaces_message_id: null,
            attempt_auth_generation: 0,
            reconcile_failed: false,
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
    await expect(page.getByTestId("screen-s8-main-conversation")).toBeVisible();

    // 主ナビ順：メイン会話 → プロジェクト → タスク → 設定
    const mainNav = sidebar.getByRole("navigation", { name: "主ナビゲーション" });
    await expect(mainNav.getByRole("link", { name: "メイン会話" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    // タスク・設定・送信箱への遷移
    await mainNav.getByRole("link", { name: "タスク" }).click();
    await expect(page).toHaveURL(/\/tasks$/);
    await expect(page.getByRole("region", { name: "日付別タスク" })).toBeVisible();
    await expect(mainNav.getByRole("link", { name: "タスク" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    await mainNav.getByRole("link", { name: "設定" }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.getByTestId("screen-s3")).toBeVisible();

    const pcTopbar = page.getByTestId("c1-topbar");
    const outboxLink = pcTopbar.getByTestId("outbox-status-link").first();
    await expect(outboxLink).toContainText("送信箱 未達 0件");
    await outboxLink.click();
    await expect(page).toHaveURL(/\/outbox$/);
    await expect(page.getByTestId("outbox-screen")).toBeVisible();

    // S12 プロジェクト選択で S9 実画面へ遷移
    await sidebar.getByTestId("project-item-proj-alpha").click();
    await expect(page).toHaveURL(/\/projects\/proj-alpha$/);
    await expect(page.getByTestId("screen-s9-project-workspace")).toBeVisible();
    await expect(
      page
        .getByTestId("screen-s9-project-workspace")
        .getByRole("heading", { name: "プロジェクトAlpha" }),
    ).toBeVisible();
    await expect(pcTopbar.getByRole("heading", { level: 1 })).toHaveText("プロジェクトAlpha");

    // アーカイブ済み区分を展開して選択（閲覧専用併記）
    await sidebar.getByTestId("archived-projects-toggle").click();
    const archivedItem = sidebar.getByTestId("project-item-proj-archived");
    await expect(archivedItem).toContainText("旧プロジェクト");
    await expect(archivedItem).toContainText("閲覧専用");
    await archivedItem.click();
    await expect(page).toHaveURL(/\/projects\/proj-archived$/);
    await expect(page.getByTestId("screen-s9-project-workspace")).toContainText("旧プロジェクト");
    await expect(page.getByTestId("screen-s9-project-workspace")).toContainText("閲覧専用");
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
    await expect(page.getByTestId("screen-s1")).toBeVisible();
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
    await expect(page.getByRole("region", { name: "日付別タスク" })).toBeVisible();

    // 下部ナビ「プロジェクト」から S12 選択シートを開く
    await bottomNav.getByRole("button", { name: "プロジェクト" }).click();
    const sheet = page.getByTestId("android-project-sheet");
    await expect(sheet).toBeVisible();
    await sheet.getByTestId("project-item-proj-alpha").click();

    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(/\/projects\/proj-alpha$/);
    await expect(page.getByTestId("screen-s9-project-workspace")).toContainText(
      "プロジェクトAlpha",
    );

    // 上部バーのプロジェクト名ボタンから再度シートを開きアーカイブ済みを選択
    await page.getByTestId("android-project-title-button").click();
    const reopenedSheet = page.getByTestId("android-project-sheet");
    await expect(reopenedSheet).toBeVisible();
    await reopenedSheet.getByTestId("archived-projects-toggle").click();
    await reopenedSheet.getByTestId("project-item-proj-archived").click();

    await expect(page).toHaveURL(/\/projects\/proj-archived$/);
    await expect(page.getByTestId("screen-s9-project-workspace")).toContainText("旧プロジェクト");
    await expect(page.getByTestId("screen-s9-project-workspace")).toContainText("閲覧専用");
  });

  for (const mode of ["empty", "fail"] as const) {
    test(`R2-I-2: runner detail popover stays within 390px viewport and refetches (${mode})`, async ({
      page,
    }) => {
      await verifyAndroidRunnerDetailPopover(page, {
        viewportWidth: 390,
        initialMode: mode,
      });
    });
  }

  test("R2-Q-1: closes project switcher sheet when resizing to desktop width so Tab navigation stays intact", async ({
    page,
  }) => {
    await installFrameApiMocks(page);
    await page.goto("/");

    const bottomNav = page.getByTestId("c1-bottomnav");
    await expect(bottomNav).toBeVisible();
    await bottomNav.getByRole("button", { name: "プロジェクト" }).click();

    const sheet = page.getByTestId("android-project-sheet");
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole("button", { name: "閉じる" })).toBeFocused();

    await page.setViewportSize({ width: 1280, height: 800 });

    await expect(sheet).toHaveCount(0);

    const sidebar = page.getByTestId("c1-sidebar");
    await expect(sidebar).toBeVisible();
    const mainNav = sidebar.getByRole("navigation", { name: "主ナビゲーション" });
    const mainChatLink = mainNav.getByRole("link", { name: "メイン会話" });
    await mainChatLink.focus();
    await expect(mainChatLink).toBeFocused();

    await page.keyboard.press("Tab");

    const focusInfo = await page.evaluate(() => {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement)) {
        return { insideSheet: false, visible: false, text: "" };
      }
      const rect = active.getBoundingClientRect();
      const style = window.getComputedStyle(active);
      return {
        insideSheet: active.closest('[data-testid="android-project-sheet"]') !== null,
        visible:
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.width > 0 &&
          rect.height > 0,
        text: active.textContent?.trim() ?? "",
      };
    });
    expect(focusInfo.insideSheet).toBe(false);
    expect(focusInfo.visible).toBe(true);
    expect(focusInfo.text).toBe("プロジェクト");
    await expect(mainNav.getByRole("button", { name: "プロジェクト", exact: true })).toBeFocused();
  });
});

test.describe("T-20 Common Frame (Android 360px viewport)", () => {
  test.use({ viewport: { width: 360, height: 800 } });

  for (const mode of ["empty", "fail"] as const) {
    test(`R2-I-2: runner detail popover stays within 360px viewport and refetches (${mode})`, async ({
      page,
    }) => {
      await verifyAndroidRunnerDetailPopover(page, {
        viewportWidth: 360,
        initialMode: mode,
      });
    });
  }
});
