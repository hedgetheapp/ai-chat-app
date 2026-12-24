import { expect, type Locator, type Page, test } from "@playwright/test";

type RunnerMockMode = "ok" | "empty" | "fail";

interface MockApiOptions {
  readonly runnerHeartbeatOffsetSec?: number;
  readonly runnerJudgedAtMs?: number;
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
    const now = options.runnerJudgedAtMs ?? Date.now();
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

// PresenceDot receives a label; unlike the legacy runner trigger it is not a button.
// Accept the component's visible/assistive text or its explicit label, scoped to one header.
function presenceLabel(header: Locator, label: string): Locator {
  return header
    .getByText(label, { exact: true })
    .or(header.locator(`[aria-label=${JSON.stringify(label)}], [title=${JSON.stringify(label)}]`))
    .first();
}

function statePane(page: Page): Locator {
  return page.locator('aside[aria-label="稼働状態"]');
}

function detailOf(scope: Locator): Locator {
  return scope
    .locator("details")
    .filter({ has: scope.page().locator("summary", { hasText: "稼働情報の詳細" }) });
}

async function verifyAndroidRunnerDetail(
  page: Page,
  params: { readonly viewportWidth: number; readonly initialMode: "empty" | "fail" },
): Promise<void> {
  const { viewportWidth, initialMode } = params;
  const label = initialMode === "empty" ? "報告未受信" : "未取得";
  const mocks = await installFrameApiMocks(page, { runnerMode: initialMode });
  await page.goto("/");
  const topbar = page.getByTestId("c1-topbar");
  await expect(presenceLabel(topbar, label)).toBeVisible();
  if (initialMode === "fail") {
    await expect(
      page
        .getByTestId("c1-banners")
        .getByRole("status")
        .filter({ hasText: "稼働状態の初回取得に失敗しました" }),
    ).toBeVisible();
  }
  await topbar.getByRole("button", { name: "メニューを開く" }).click();
  const menu = page.getByRole("dialog", { name: "メニュー", exact: true });
  await expect(menu).toBeVisible();
  await expect(presenceLabel(menu.locator("header"), label)).toBeVisible();
  const detail = detailOf(menu);
  await detail.locator("summary").click();
  await expect(detail).toHaveJSProperty("open", true);
  const retry = detail.getByRole("button", { name: "稼働状態を再取得" });
  await expect(retry).toBeVisible();

  for (const element of [detail, retry]) {
    const box = await element.boundingBox();
    if (!box) throw new Error("展開済みの稼働詳細または再取得ボタンの寸法が取れない");
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewportWidth);
  }
  const lastHeartbeat = detail.locator("p").filter({ hasText: /^最終応答/ });
  const lastFetched = detail.locator("p").filter({ hasText: /^最終取得/ });
  await expect(lastHeartbeat).toHaveCount(0);
  if (initialMode === "empty") {
    await expect(lastFetched.locator("time")).toHaveCount(1);
    await expect(lastFetched.locator("time")).toHaveText(
      /^\d{4}年\d{1,2}月\d{1,2}日 \d{2}:\d{2}:\d{2}$/,
    );
  } else {
    await expect(lastFetched).toHaveCount(0);
  }

  const before = mocks.getRunnerRequestCount();
  mocks.setRunnerMode("ok");
  await retry.click();
  await expect.poll(() => mocks.getRunnerRequestCount()).toBeGreaterThan(before);
  await expect(presenceLabel(menu.locator("header"), "オンライン")).toBeVisible();
  await expect(menu.getByText(/実行側 VM.*vm-e2e-01/)).toBeVisible();
  await expect(lastHeartbeat.locator("time")).toBeVisible();
  await expect(lastFetched.locator("time")).toBeVisible();
  await detail.locator("summary").click();
  await expect(detail).toHaveJSProperty("open", false);
  await expect(retry).toBeHidden();
  await menu.getByRole("button", { name: "メニューを閉じる" }).click();
  await expect(menu).toHaveCount(0);
  await expect(presenceLabel(topbar, "オンライン")).toBeVisible();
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

    await expect(page.getByTestId("ui-v2-app-frame")).toBeVisible();
    const sidebar = page.locator('aside[aria-label="サイドバー"][data-testid="c1-sidebar"]');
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
    // v2: 件数の取得完了を常設の詳細リンクで確認してから、一時バッジの不在を検証。
    const state = statePane(page);
    await expect(state.getByRole("link", { name: /(?:^|\D)0\s*件/ })).toHaveAttribute(
      "href",
      "/outbox",
    );
    await expect(pcTopbar.getByTestId("outbox-status-link")).toHaveCount(0);
    const outboxLink = mainNav.getByRole("link", { name: "送信箱", exact: true });
    await expect(outboxLink).toHaveAttribute("href", "/outbox");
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
    // ブラウザ時計とモックの judged_at を一致させ、負荷による実時間の揺れを除く。
    const t0 = new Date("2026-12-23T00:00:10Z");
    await page.clock.install({ time: new Date(t0.getTime() - 10_000) });
    await page.clock.pauseAt(t0);
    const mocks = await installFrameApiMocks(page, {
      runnerJudgedAtMs: t0.getTime(),
      runnerHeartbeatOffsetSec: 148,
      onlineWindowSec: 150,
    });
    await page.goto("/");
    const pane = statePane(page);
    const header = pane.locator("header");
    await expect(presenceLabel(header, "オンライン")).toBeVisible();
    const count = mocks.getRunnerRequestCount();
    expect(count).toBeGreaterThan(0);
    const detail = detailOf(pane);
    await detail.locator("summary").click();
    await expect(pane.getByText(/実行側 VM.*vm-e2e-01/)).toBeVisible();
    await expect(
      detail
        .locator("p")
        .filter({ hasText: /^最終応答/ })
        .locator("time"),
    ).toBeVisible();
    await detail.locator("summary").click();
    await expect(detail).toHaveJSProperty("open", false);
    await page.clock.runFor(1_900); // まだ149.9秒
    await expect(presenceLabel(header, "オンライン")).toBeVisible();
    await page.clock.runFor(1_100); // 150秒を越えた後のタイマー評価。次の30秒照会より前。
    await expect(presenceLabel(header, "オフライン")).toBeVisible();
    await expect(page.getByTestId("c1-banners")).toContainText("実行側VMがオフラインです");
    expect(mocks.getRunnerRequestCount()).toBe(count);
  });

  test("shows P4-2 auth paused banner when outbox meta.auth_paused is true and navigates to /login", async ({
    page,
  }) => {
    await installFrameApiMocks(page);
    await page.goto("/");
    const badge = page.getByTestId("c1-topbar").getByTestId("outbox-status-link");
    const banner = page.getByTestId("c1-banners").getByTestId("auth-paused-banner");
    // 負の期待値だけでIDB初期化を判断しない。
    await expect(statePane(page).getByRole("link", { name: /(?:^|\D)0\s*件/ })).toBeVisible();
    await expect(badge).toHaveCount(0);
    await expect(banner).toHaveCount(0);

    await seedAuthPausedState(page, 0);
    await page.reload();
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(
      "セッションの有効期限が切れました。再ログインすると最新の状態へ復帰します",
    );
    await expect(banner.getByRole("link", { name: "送信箱を開く" })).toHaveCount(0);
    await expect(badge).toHaveText("0");
    await expect(badge).toHaveAttribute("href", "/outbox");
    await expect(badge).toHaveAccessibleName(/(?:^|\D)0\s*件/);

    await seedAuthPausedState(page, 1);
    await page.reload();
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(
      "セッションの有効期限が切れました。送信箱の未達（1件）は保持されています。再ログインすると投入順で自動再開します",
    );
    await expect(banner.getByRole("link", { name: "送信箱を開く" })).toBeVisible();
    await expect(badge).toHaveText("1");
    await expect(badge).toHaveAccessibleName(/(?:^|\D)1\s*件/);

    await banner.getByRole("button", { name: "再ログイン" }).click();
    await expect(page).toHaveURL(/\/login\?redirect=/);
    await expect(page.getByTestId("screen-s1")).toBeVisible();
    await expect(page.getByTestId("ui-v2-app-frame")).toHaveCount(0);
  });
});

test.describe("T-20 Common Frame (Android viewport)", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("renders bottom nav, v2 status, and switches projects via Android sheet", async ({
    page,
  }) => {
    await installFrameApiMocks(page);
    await page.goto("/");

    const bottomNav = page.getByRole("navigation", { name: "下部ナビ", exact: true });
    await expect(bottomNav).toBeVisible();
    await expect(page.getByTestId("c1-sidebar")).toBeHidden();

    const topbar = page.getByTestId("c1-topbar");
    await expect(presenceLabel(topbar, "オンライン")).toBeVisible();
    await expect(bottomNav.getByRole("link", { name: "メイン会話" })).toBeVisible();
    await expect(bottomNav.getByRole("link", { name: "設定" })).toBeVisible();
    await expect(bottomNav.getByRole("link", { name: "送信箱" })).toHaveCount(0);
    await topbar.getByRole("button", { name: "メニューを開く" }).click();
    const menu = page.getByRole("dialog", { name: "メニュー", exact: true });
    await expect(menu.getByRole("link", { name: /(?:^|\D)0\s*件/ })).toHaveAttribute(
      "href",
      "/outbox",
    );
    await menu.getByRole("button", { name: "メニューを閉じる" }).click();
    await expect(menu).toHaveCount(0);
    await expect(topbar.getByTestId("outbox-status-link")).toHaveCount(0);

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
    test(`R2-I-2: runner details in menu stay within 390px viewport and refetches (${mode})`, async ({
      page,
    }) => {
      await verifyAndroidRunnerDetail(page, {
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

    const bottomNav = page.getByRole("navigation", { name: "下部ナビ", exact: true });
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
    test(`R2-I-2: runner details in menu stay within 360px viewport and refetches (${mode})`, async ({
      page,
    }) => {
      await verifyAndroidRunnerDetail(page, {
        viewportWidth: 360,
        initialMode: mode,
      });
    });
  }
});
