/**
 * T-37 両形ウィンドウ機構 Playwright E2E テスト（T-23 会話小窓実導線へ付け替え済み）。
 *
 * S8 実画面化に伴い、旧プレースホルダのデモ導線（`open-demo-job-*`／`open-demo-note-*`）が撤去されたため、
 * 会話ヘッダの「別の会話を小窓で開く」メニュー（`kind: "conversation"`）を実導線として検証する。
 *
 * 旧シナリオとの対応表：
 * | 旧シナリオ（T-37 demo 導線） | 付け替え後（会話小窓実導線） | 備考 |
 * | --- | --- | --- |
 * | opens, closes, and brings existing window to front on re-open without duplication | `conversation:conv-proj-alpha` / `conversation:conv-proj-beta` の開閉・前面化・非複製 | 実導線で同等検証 |
 * | preserves note textarea input across drawer -> floating -> drawer switches | 小窓コンポーザ入力（`composer-input-conv-proj-alpha`）のドロワー⇔フローティング切替保持 | 判断12 に従い閉鎖確認なしで保持 |
 * | moves floating window by titlebar drag and clamps all 4 edges at 12px margin | `conversation:conv-proj-alpha` で同等検証 | 実導線で同等検証 |
 * | resizes via edge and corner handles and never shrinks below 360x280 | `conversation:conv-proj-alpha` で同等検証 | 実導線で同等検証 |
 * | minimizes to bar and restores original geometry on bar click | `conversation:conv-proj-alpha` で同等検証 | 実導線で同等検証 |
 * | E-04: moves minimized bar by dragging from title center, clamps at host edges, and restores on normal click | `conversation:conv-proj-alpha` で同等検証 | 実導線で同等検証 |
 * | maximizes to host minus 12px margins and restores original geometry | `conversation:conv-proj-alpha` で同等検証 | 実導線で同等検証 |
 * | persists floating form and geometry across reload via terminal storage | `conversation:conv-proj-alpha` で同等検証 | 実導線で同等検証 |
 * | shows unsaved close confirmation (cancel / discard / save-and-close) | **代替＋一部 E2E 除外**：会話小窓は判断12により未保存閉鎖確認を出さず、閉じて再オープンしてもセッション内でコンポーザ入力を保持することを本ファイルで検証する | ノート等の未保存閉鎖確認ダイアログ（`window-close-confirm-dialog`）の実画面導線は S18（T-27）実装時に復活予定。基盤側の閉鎖確認ロジック自体は Vitest（`apps/web/src/windows/windows-provider.test.tsx`）で継続担保済み |
 * | Android: opens as full-screen sheet, allows only one sheet at a time, and confirms dirty switch | Android 全画面シート・同時 1 件制限・戻る閉鎖を会話小窓で検証（dirty switch 確認は上記と同じ理由で E2E 除外・Vitest 担保） | 2 件目はシート内ヘッダの小窓メニューから実操作で切替 |
 */

import { expect, type Locator, type Page, test } from "@playwright/test";

const MOCK_PROJECTS = [
  { id: "proj-alpha", name: "プロジェクトAlpha", status: "active", sort_order: 1 },
  { id: "proj-beta", name: "プロジェクトBeta", status: "active", sort_order: 2 },
] as const;

const MOCK_MEMBERS = [
  {
    id: "mem-1",
    name: "アリス",
    role_title: "設計担当",
    icon_preset_id: "preset-01",
    is_archived: 0,
  },
] as const;

const ALPHA_WINDOW_KEY = "conversation:conv-proj-alpha";
const BETA_WINDOW_KEY = "conversation:conv-proj-beta";

async function installFrameAndConversationMocks(page: Page): Promise<void> {
  await page.route("**/api/v1/runner/status", async (route) => {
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

  await page.route("**/api/v1/projects/*/members", async (route) => {
    const url = new URL(route.request().url());
    const match = url.pathname.match(/\/api\/v1\/projects\/([^/]+)\/members/);
    const projectId = decodeURIComponent(match?.[1] ?? "proj-alpha");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        assignments: [
          {
            id: `assign-${projectId}-1`,
            project_id: projectId,
            member_id: "mem-1",
            is_active: 1,
            member: MOCK_MEMBERS[0],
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

  await page.route("**/api/v1/providers*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        providers: [{ id: "prov-1", name: "Provider 1", is_enabled: 1 }],
      }),
    });
  });

  await page.route("**/api/v1/members*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ members: MOCK_MEMBERS }),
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
            project_is_archived: false,
          },
        ]
      : [];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ conversations: list }),
    });
  });
}

async function openMiniWindowFrom(
  page: Page,
  sourceConversationId: string,
  targetLabel: string,
): Promise<void> {
  const menuBtn = page.getByTestId(`open-mini-window-menu-${sourceConversationId}`);
  await menuBtn.click();
  const menu = page.getByTestId("mini-window-menu").last();
  await expect(menu).toBeVisible();
  const item = menu.getByRole("menuitem", { name: targetLabel });
  // 重要11でメニューがレイアウト内（全幅行）になったため、行の中央はドラッグ済み
  // フローティングウィンドウに覆われ得る。旧オーバーレイと同じ右端側をクリックする。
  const itemBox = await item.boundingBox();
  await item.click({ position: { x: (itemBox?.width ?? 48) - 24, y: 12 } });
}

async function getBoundingBoxOrThrow(locator: Locator) {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  if (!box) {
    throw new Error("Expected element to have a bounding box");
  }
  return box;
}

async function dragFromPoint(
  page: Page,
  startX: number,
  startY: number,
  deltaX: number,
  deltaY: number,
): Promise<void> {
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + deltaX, startY + deltaY, { steps: 10 });
  await page.mouse.up();
}

async function dragTitlebar(
  page: Page,
  windowKey: string,
  deltaX: number,
  deltaY: number,
): Promise<void> {
  const titlebar = page.getByTestId(`window-titlebar-${windowKey}`);
  const box = await getBoundingBoxOrThrow(titlebar);
  // 左側のタイトル見出し上を掴み、右側の操作ボタンを避ける
  await dragFromPoint(page, box.x + 36, box.y + box.height / 2, deltaX, deltaY);
}

async function dragResizeHandle(
  page: Page,
  windowKey: string,
  direction: "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw",
  deltaX: number,
  deltaY: number,
): Promise<void> {
  const handle = page.getByTestId(`window-resize-${direction}-${windowKey}`);
  const box = await getBoundingBoxOrThrow(handle);
  await dragFromPoint(page, box.x + box.width / 2, box.y + box.height / 2, deltaX, deltaY);
}

async function getZIndex(locator: Locator): Promise<number> {
  return locator.evaluate((el) => Number(window.getComputedStyle(el).zIndex));
}

test.describe("T-37 Dual-Form Windows via Conversation Mini-Window (PC viewport 1280x800)", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test.beforeEach(async ({ page }) => {
    await installFrameAndConversationMocks(page);
    await page.goto("/");
    await expect(page.getByTestId("screen-s8-main-conversation")).toBeVisible();
    await expect(page.getByTestId("open-mini-window-menu-conv-main")).toBeVisible();
  });

  test("opens, closes, and brings existing window to front on re-open without duplication", async ({
    page,
  }) => {
    // 開く → 閉じるボタンで閉じる
    await openMiniWindowFrom(page, "conv-main", "プロジェクトAlpha");
    const panel1 = page.getByTestId(`window-panel-${ALPHA_WINDOW_KEY}`);
    await expect(panel1).toBeVisible();
    await page.getByTestId(`window-close-${ALPHA_WINDOW_KEY}`).click();
    await expect(panel1).toHaveCount(0);

    // 2つの会話小窓をフローティングで開き、再 open で重なり順が入れ替わることを確認
    await openMiniWindowFrom(page, "conv-main", "プロジェクトAlpha");
    await page.getByTestId(`window-switch-floating-${ALPHA_WINDOW_KEY}`).click();
    // 1つ目の小窓を少し左へ移動し、メイン面のヘッダ導線を操作しやすくする
    await dragResizeHandle(page, ALPHA_WINDOW_KEY, "s", 0, -240);
    await dragTitlebar(page, ALPHA_WINDOW_KEY, -320, 120);

    await openMiniWindowFrom(page, "conv-main", "プロジェクトBeta");
    await page.getByTestId(`window-switch-floating-${BETA_WINDOW_KEY}`).click();
    await dragResizeHandle(page, BETA_WINDOW_KEY, "s", 0, -240);
    await dragTitlebar(page, BETA_WINDOW_KEY, -20, 160);

    const panel2 = page.getByTestId(`window-panel-${BETA_WINDOW_KEY}`);
    await expect(panel1).toBeVisible();
    await expect(panel2).toBeVisible();

    const z1Before = await getZIndex(panel1);
    const z2Before = await getZIndex(panel2);
    expect(z2Before).toBeGreaterThan(z1Before);

    // 既に開いている Alpha を再 open -> 複製されず最前面へ
    await openMiniWindowFrom(page, "conv-main", "プロジェクトAlpha");
    await expect(page.locator(`[data-window-key="${ALPHA_WINDOW_KEY}"]`)).toHaveCount(1);
    await expect(page.locator(`[data-window-key="${BETA_WINDOW_KEY}"]`)).toHaveCount(1);

    const z1After = await getZIndex(panel1);
    const z2After = await getZIndex(panel2);
    expect(z1After).toBeGreaterThan(z2After);
  });

  test("preserves mini-window composer input across drawer -> floating -> drawer switches and close/reopen without close confirmation", async ({
    page,
  }) => {
    await openMiniWindowFrom(page, "conv-main", "プロジェクトAlpha");
    const wrapper = page.locator(`[data-window-key="${ALPHA_WINDOW_KEY}"]`);
    const panel = page.getByTestId(`window-panel-${ALPHA_WINDOW_KEY}`);
    await expect(wrapper).toHaveAttribute("data-window-form", "drawer");

    const textarea = page.getByTestId("composer-input-conv-proj-alpha");
    await expect(textarea).toBeVisible();
    await textarea.fill("ドロワーとフローティング切替テスト本文");

    // ドロワー → フローティング（確認ダイアログなしで入力保持）
    await page.getByTestId(`window-switch-floating-${ALPHA_WINDOW_KEY}`).click();
    await expect(page.getByTestId("window-close-confirm-dialog")).toHaveCount(0);
    await expect(wrapper).toHaveAttribute("data-window-form", "floating");
    await expect(textarea).toHaveValue("ドロワーとフローティング切替テスト本文");

    // フローティング → ドロワー（確認ダイアログなしで入力保持）
    await page.getByTestId(`window-switch-drawer-${ALPHA_WINDOW_KEY}`).click();
    await expect(page.getByTestId("window-close-confirm-dialog")).toHaveCount(0);
    await expect(wrapper).toHaveAttribute("data-window-form", "drawer");
    await expect(textarea).toHaveValue("ドロワーとフローティング切替テスト本文");

    // 判断12：会話小窓は閉鎖確認を出さず閉じ、同一セッション内で再オープンしてもコンポーザ入力を保持する
    await page.getByTestId(`window-close-${ALPHA_WINDOW_KEY}`).click();
    await expect(page.getByTestId("window-close-confirm-dialog")).toHaveCount(0);
    await expect(panel).toHaveCount(0);

    await openMiniWindowFrom(page, "conv-main", "プロジェクトAlpha");
    await expect(page.getByTestId("composer-input-conv-proj-alpha")).toHaveValue(
      "ドロワーとフローティング切替テスト本文",
    );
  });

  test("moves floating window by titlebar drag and clamps all 4 edges at 12px margin", async ({
    page,
  }) => {
    await openMiniWindowFrom(page, "conv-main", "プロジェクトAlpha");
    await page.getByTestId(`window-switch-floating-${ALPHA_WINDOW_KEY}`).click();

    const host = page.getByTestId("window-host");
    const panel = page.getByTestId(`window-panel-${ALPHA_WINDOW_KEY}`);
    const hostBox = await getBoundingBoxOrThrow(host);

    // 上下の移動も検証できるよう高さを縮める
    await dragResizeHandle(page, ALPHA_WINDOW_KEY, "s", 0, -320);

    const beforeMove = await getBoundingBoxOrThrow(panel);
    await dragTitlebar(page, ALPHA_WINDOW_KEY, -140, 90);
    const afterMove = await getBoundingBoxOrThrow(panel);

    expect(Math.abs(afterMove.x - (beforeMove.x - 140))).toBeLessThanOrEqual(2);
    expect(Math.abs(afterMove.y - (beforeMove.y + 90))).toBeLessThanOrEqual(2);

    // 左上端へ大きくドラッグ → 左・上ともに 12px 余白で停止
    await dragTitlebar(page, ALPHA_WINDOW_KEY, -1500, -1500);
    const topLeftClamped = await getBoundingBoxOrThrow(panel);
    expect(Math.round(topLeftClamped.x - hostBox.x)).toBe(12);
    expect(Math.round(topLeftClamped.y - hostBox.y)).toBe(12);

    // 右下端へ大きくドラッグ → 右・下ともに 12px 余白で停止
    await dragTitlebar(page, ALPHA_WINDOW_KEY, 1500, 1500);
    const bottomRightClamped = await getBoundingBoxOrThrow(panel);
    expect(
      Math.round(hostBox.x + hostBox.width - (bottomRightClamped.x + bottomRightClamped.width)),
    ).toBe(12);
    expect(
      Math.round(hostBox.y + hostBox.height - (bottomRightClamped.y + bottomRightClamped.height)),
    ).toBe(12);
  });

  test("resizes via edge and corner handles and never shrinks below 360x280", async ({ page }) => {
    await openMiniWindowFrom(page, "conv-main", "プロジェクトAlpha");
    await page.getByTestId(`window-switch-floating-${ALPHA_WINDOW_KEY}`).click();

    const panel = page.getByTestId(`window-panel-${ALPHA_WINDOW_KEY}`);

    // 左辺ハンドル（w）で拡大
    const initial = await getBoundingBoxOrThrow(panel);
    await dragResizeHandle(page, ALPHA_WINDOW_KEY, "w", -100, 0);
    const expanded = await getBoundingBoxOrThrow(panel);
    expect(Math.round(expanded.width)).toBe(Math.round(initial.width + 100));

    // 左下角ハンドル（sw）で大きく縮小 → 最小寸法 360×280 で停止
    await dragResizeHandle(page, ALPHA_WINDOW_KEY, "sw", 500, -700);
    const minBox = await getBoundingBoxOrThrow(panel);
    expect(Math.round(minBox.width)).toBe(360);
    expect(Math.round(minBox.height)).toBe(280);

    // 右辺・下辺からさらに縮小しても 360×280 を下回らない
    await dragResizeHandle(page, ALPHA_WINDOW_KEY, "se", -200, -200);
    const stillMinBox = await getBoundingBoxOrThrow(panel);
    expect(Math.round(stillMinBox.width)).toBe(360);
    expect(Math.round(stillMinBox.height)).toBe(280);
  });

  test("minimizes to bar and restores original geometry on bar click", async ({ page }) => {
    await openMiniWindowFrom(page, "conv-main", "プロジェクトAlpha");
    await page.getByTestId(`window-switch-floating-${ALPHA_WINDOW_KEY}`).click();

    const panel = page.getByTestId(`window-panel-${ALPHA_WINDOW_KEY}`);
    await dragResizeHandle(page, ALPHA_WINDOW_KEY, "s", 0, -260);
    await dragTitlebar(page, ALPHA_WINDOW_KEY, -180, 100);
    const beforeMin = await getBoundingBoxOrThrow(panel);

    await page.getByTestId(`window-minimize-${ALPHA_WINDOW_KEY}`).click();
    const minBar = page.getByTestId(`window-minimized-bar-${ALPHA_WINDOW_KEY}`);
    await expect(minBar).toBeVisible();
    await expect(page.getByTestId(`window-content-${ALPHA_WINDOW_KEY}`)).toBeHidden();

    const minBox = await getBoundingBoxOrThrow(panel);
    expect(Math.round(minBox.width)).toBe(320);
    expect(Math.round(minBox.height)).toBe(46);

    // バーのクリックで復元し、元の形状とコンテンツが戻る
    await page.getByTestId(`window-restore-${ALPHA_WINDOW_KEY}`).click();
    await expect(page.getByTestId(`window-content-${ALPHA_WINDOW_KEY}`)).toBeVisible();
    const restored = await getBoundingBoxOrThrow(panel);
    expect(Math.round(restored.x)).toBe(Math.round(beforeMin.x));
    expect(Math.round(restored.y)).toBe(Math.round(beforeMin.y));
    expect(Math.round(restored.width)).toBe(Math.round(beforeMin.width));
    expect(Math.round(restored.height)).toBe(Math.round(beforeMin.height));
  });

  test("E-04: moves minimized bar by dragging from title center, clamps at host edges, and restores on normal click", async ({
    page,
  }) => {
    await openMiniWindowFrom(page, "conv-main", "プロジェクトAlpha");
    await page.getByTestId(`window-switch-floating-${ALPHA_WINDOW_KEY}`).click();
    await page.getByTestId(`window-minimize-${ALPHA_WINDOW_KEY}`).click();

    const host = page.getByTestId("window-host");
    const panel = page.getByTestId(`window-panel-${ALPHA_WINDOW_KEY}`);
    const minBar = page.getByTestId(`window-minimized-bar-${ALPHA_WINDOW_KEY}`);
    const titleButton = page.getByTestId(`window-restore-${ALPHA_WINDOW_KEY}`);
    const content = page.getByTestId(`window-content-${ALPHA_WINDOW_KEY}`);

    await expect(minBar).toBeVisible();
    await expect(content).toBeHidden();

    const hostBox = await getBoundingBoxOrThrow(host);
    const beforeDrag = await getBoundingBoxOrThrow(panel);
    const titleBox = await getBoundingBoxOrThrow(titleButton);

    // 最小化バーのタイトル中央から 4px を超えるドラッグ（+80, +40）→ 位置が変わり、最小化のまま
    await dragFromPoint(
      page,
      titleBox.x + titleBox.width / 2,
      titleBox.y + titleBox.height / 2,
      80,
      40,
    );
    await expect(minBar).toBeVisible();
    await expect(content).toBeHidden();

    const afterDrag = await getBoundingBoxOrThrow(panel);
    expect(Math.abs(afterDrag.x - (beforeDrag.x + 80))).toBeLessThanOrEqual(2);
    expect(Math.abs(afterDrag.y - (beforeDrag.y + 40))).toBeLessThanOrEqual(2);

    // 左上端方向へ大きくドラッグしてもホスト内（12px 余白）に収まる
    const titleBoxForTopLeft = await getBoundingBoxOrThrow(titleButton);
    await dragFromPoint(
      page,
      titleBoxForTopLeft.x + titleBoxForTopLeft.width / 2,
      titleBoxForTopLeft.y + titleBoxForTopLeft.height / 2,
      -2000,
      -2000,
    );
    await expect(minBar).toBeVisible();
    await expect(content).toBeHidden();
    const topLeftClamped = await getBoundingBoxOrThrow(panel);
    expect(Math.round(topLeftClamped.x - hostBox.x)).toBe(12);
    expect(Math.round(topLeftClamped.y - hostBox.y)).toBe(12);

    // 右下端方向へ大きくドラッグしてもホスト内（12px 余白）に収まる
    const titleBoxForBottomRight = await getBoundingBoxOrThrow(titleButton);
    await dragFromPoint(
      page,
      titleBoxForBottomRight.x + titleBoxForBottomRight.width / 2,
      titleBoxForBottomRight.y + titleBoxForBottomRight.height / 2,
      2000,
      2000,
    );
    await expect(minBar).toBeVisible();
    await expect(content).toBeHidden();
    const bottomRightClamped = await getBoundingBoxOrThrow(panel);
    expect(
      Math.round(hostBox.x + hostBox.width - (bottomRightClamped.x + bottomRightClamped.width)),
    ).toBe(12);
    expect(
      Math.round(hostBox.y + hostBox.height - (bottomRightClamped.y + bottomRightClamped.height)),
    ).toBe(12);

    // 通常のタイトルクリックでは復元される
    await titleButton.click();
    await expect(content).toBeVisible();
    await expect(minBar).toHaveCount(0);
  });

  test("maximizes to host minus 12px margins and restores original geometry", async ({ page }) => {
    await openMiniWindowFrom(page, "conv-main", "プロジェクトAlpha");
    await page.getByTestId(`window-switch-floating-${ALPHA_WINDOW_KEY}`).click();

    const host = page.getByTestId("window-host");
    const panel = page.getByTestId(`window-panel-${ALPHA_WINDOW_KEY}`);
    const hostBox = await getBoundingBoxOrThrow(host);

    await dragResizeHandle(page, ALPHA_WINDOW_KEY, "s", 0, -240);
    await dragTitlebar(page, ALPHA_WINDOW_KEY, -160, 80);
    const beforeMax = await getBoundingBoxOrThrow(panel);

    const maxBtn = page.getByTestId(`window-maximize-${ALPHA_WINDOW_KEY}`);
    await maxBtn.click();

    const maxBox = await getBoundingBoxOrThrow(panel);
    expect(Math.round(maxBox.x - hostBox.x)).toBe(12);
    expect(Math.round(maxBox.y - hostBox.y)).toBe(12);
    expect(Math.round(maxBox.width)).toBe(Math.round(hostBox.width - 24));
    expect(Math.round(maxBox.height)).toBe(Math.round(hostBox.height - 24));

    // 再度の操作で元の形状に戻る
    await maxBtn.click();
    const restored = await getBoundingBoxOrThrow(panel);
    expect(Math.round(restored.x)).toBe(Math.round(beforeMax.x));
    expect(Math.round(restored.y)).toBe(Math.round(beforeMax.y));
    expect(Math.round(restored.width)).toBe(Math.round(beforeMax.width));
    expect(Math.round(restored.height)).toBe(Math.round(beforeMax.height));
  });

  test("persists floating form and geometry across reload via terminal storage", async ({
    page,
  }) => {
    await openMiniWindowFrom(page, "conv-main", "プロジェクトAlpha");
    await page.getByTestId(`window-switch-floating-${ALPHA_WINDOW_KEY}`).click();

    const panel = page.getByTestId(`window-panel-${ALPHA_WINDOW_KEY}`);
    await dragResizeHandle(page, ALPHA_WINDOW_KEY, "sw", 80, -260);
    await dragTitlebar(page, ALPHA_WINDOW_KEY, -150, 90);
    const savedBox = await getBoundingBoxOrThrow(panel);

    // 再読み込み後は閉じた状態から開始し、再 open で同じ表示形・形状で開く
    await page.reload();
    await expect(page.getByTestId("screen-s8-main-conversation")).toBeVisible();
    await expect(panel).toHaveCount(0);

    await openMiniWindowFrom(page, "conv-main", "プロジェクトAlpha");
    const wrapper = page.locator(`[data-window-key="${ALPHA_WINDOW_KEY}"]`);
    await expect(wrapper).toHaveAttribute("data-window-form", "floating");

    const reopenedBox = await getBoundingBoxOrThrow(panel);
    expect(Math.round(reopenedBox.x)).toBe(Math.round(savedBox.x));
    expect(Math.round(reopenedBox.y)).toBe(Math.round(savedBox.y));
    expect(Math.round(reopenedBox.width)).toBe(Math.round(savedBox.width));
    expect(Math.round(reopenedBox.height)).toBe(Math.round(savedBox.height));
  });
});

for (const viewport of [
  { name: "360x640", width: 360, height: 640 },
  { name: "390x844", width: 390, height: 844 },
] as const) {
  test.describe(`T-37 Dual-Form Windows via Conversation Mini-Window (Android viewport ${viewport.name})`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test("opens as full-screen sheet, allows only one sheet at a time, and preserves composer draft within session", async ({
      page,
    }) => {
      await installFrameAndConversationMocks(page);
      await page.goto("/");
      await expect(page.getByTestId("screen-s8-main-conversation")).toBeVisible();

      // 1つ目を開くと全画面シートで開く（表示形切替ボタンは出ない）
      await openMiniWindowFrom(page, "conv-main", "プロジェクトAlpha");
      const wrapper1 = page.locator(`[data-window-key="${ALPHA_WINDOW_KEY}"]`);
      const panel1 = page.getByTestId(`window-panel-${ALPHA_WINDOW_KEY}`);
      await expect(wrapper1).toHaveAttribute("data-window-form", "sheet");
      await expect(page.getByTestId(`window-sheet-header-${ALPHA_WINDOW_KEY}`)).toBeVisible();
      await expect(page.getByTestId(`window-switch-floating-${ALPHA_WINDOW_KEY}`)).toHaveCount(0);

      const sheetBox = await getBoundingBoxOrThrow(panel1);
      expect(Math.round(sheetBox.x)).toBe(0);
      expect(Math.round(sheetBox.y)).toBe(0);
      expect(Math.round(sheetBox.width)).toBe(viewport.width);
      expect(Math.round(sheetBox.height)).toBe(viewport.height);

      // コンポーザ入力後、シート内ヘッダの小窓メニューから 2 つ目を開くと 1 つ目が閉じて同時 1 件になる
      await page.getByTestId("composer-input-conv-proj-alpha").fill("Android 下書き保持確認");
      await openMiniWindowFrom(page, "conv-proj-alpha", "プロジェクトBeta");

      await expect(panel1).toHaveCount(0);
      const wrapper2 = page.locator(`[data-window-key="${BETA_WINDOW_KEY}"]`);
      const panel2 = page.getByTestId(`window-panel-${BETA_WINDOW_KEY}`);
      await expect(wrapper2).toHaveAttribute("data-window-form", "sheet");
      await expect(panel2).toBeVisible();
      await expect(page.locator("[data-window-key]")).toHaveCount(1);

      // 戻るボタンでシートを閉じ、再度 Alpha を開くとセッション内の下書きが残っている
      await page.getByTestId(`window-sheet-back-${BETA_WINDOW_KEY}`).click();
      await expect(panel2).toHaveCount(0);

      await openMiniWindowFrom(page, "conv-main", "プロジェクトAlpha");
      await expect(page.getByTestId("composer-input-conv-proj-alpha")).toHaveValue(
        "Android 下書き保持確認",
      );
    });
  });
}
