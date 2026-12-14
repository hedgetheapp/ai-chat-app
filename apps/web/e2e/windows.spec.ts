import { expect, type Locator, type Page, test } from "@playwright/test";

const MOCK_PROJECTS = [
  { id: "proj-alpha", name: "プロジェクトAlpha", status: "active", sort_order: 1 },
] as const;

async function installFrameApiMocks(page: Page): Promise<void> {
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

  await page.route("**/api/v1/projects*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ projects: MOCK_PROJECTS }),
    });
  });

  await page.route("**/api/v1/providers", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        providers: [{ id: "prov-1", name: "Provider 1", is_enabled: 1 }],
      }),
    });
  });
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

test.describe("T-37 Dual-Form Windows (PC viewport 1280x800)", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test.beforeEach(async ({ page }) => {
    await installFrameApiMocks(page);
    await page.goto("/");
    await expect(page.getByTestId("placeholder-s8")).toBeVisible();
  });

  test("opens, closes, and brings existing window to front on re-open without duplication", async ({
    page,
  }) => {
    const openJob1 = page.getByTestId("open-demo-job-1");
    const openJob2 = page.getByTestId("open-demo-job-2");

    // 開く → 閉じるボタンで閉じる
    await openJob1.click();
    const panel1 = page.getByTestId("window-panel-job:demo-1");
    await expect(panel1).toBeVisible();
    await page.getByTestId("window-close-job:demo-1").click();
    await expect(panel1).toHaveCount(0);

    // 2つのフローティングウィンドウを開き、再 open で重なり順が入れ替わることを確認
    await openJob1.click();
    await page.getByTestId("window-switch-floating-job:demo-1").click();
    await openJob2.click();
    await page.getByTestId("window-switch-floating-job:demo-2").click();

    const panel2 = page.getByTestId("window-panel-job:demo-2");
    await expect(panel1).toBeVisible();
    await expect(panel2).toBeVisible();

    const z1Before = await getZIndex(panel1);
    const z2Before = await getZIndex(panel2);
    expect(z2Before).toBeGreaterThan(z1Before);

    // 既に開いている job:demo-1 をボタンから再 open -> 複製されず最前面へ
    await openJob1.click();
    await expect(page.locator('[data-window-key="job:demo-1"]')).toHaveCount(1);
    await expect(page.locator('[data-window-key="job:demo-2"]')).toHaveCount(1);

    const z1After = await getZIndex(panel1);
    const z2After = await getZIndex(panel2);
    expect(z1After).toBeGreaterThan(z2After);
  });

  test("preserves note textarea input across drawer -> floating -> drawer switches", async ({
    page,
  }) => {
    await page.getByTestId("open-demo-note-1").click();
    const wrapper = page.locator('[data-window-key="note:demo-1"]');
    await expect(wrapper).toHaveAttribute("data-window-form", "drawer");

    const textarea = page.getByTestId("demo-note-textarea-demo-1");
    await textarea.fill("ドロワーとフローティング切替テスト本文");
    await expect(page.getByTestId("demo-note-status-demo-1")).toHaveText("未保存の変更あり");

    // ドロワー → フローティング（確認ダイアログなしで入力保持）
    await page.getByTestId("window-switch-floating-note:demo-1").click();
    await expect(page.getByTestId("window-close-confirm-dialog")).toHaveCount(0);
    await expect(wrapper).toHaveAttribute("data-window-form", "floating");
    await expect(textarea).toHaveValue("ドロワーとフローティング切替テスト本文");

    // フローティング → ドロワー（確認ダイアログなしで入力保持）
    await page.getByTestId("window-switch-drawer-note:demo-1").click();
    await expect(page.getByTestId("window-close-confirm-dialog")).toHaveCount(0);
    await expect(wrapper).toHaveAttribute("data-window-form", "drawer");
    await expect(textarea).toHaveValue("ドロワーとフローティング切替テスト本文");
  });

  test("moves floating window by titlebar drag and clamps all 4 edges at 12px margin", async ({
    page,
  }) => {
    await page.getByTestId("open-demo-job-1").click();
    await page.getByTestId("window-switch-floating-job:demo-1").click();

    const host = page.getByTestId("window-host");
    const panel = page.getByTestId("window-panel-job:demo-1");
    const hostBox = await getBoundingBoxOrThrow(host);

    // 上下の移動も検証できるよう高さを縮める
    await dragResizeHandle(page, "job:demo-1", "s", 0, -320);

    const beforeMove = await getBoundingBoxOrThrow(panel);
    await dragTitlebar(page, "job:demo-1", -140, 90);
    const afterMove = await getBoundingBoxOrThrow(panel);

    expect(Math.abs(afterMove.x - (beforeMove.x - 140))).toBeLessThanOrEqual(2);
    expect(Math.abs(afterMove.y - (beforeMove.y + 90))).toBeLessThanOrEqual(2);

    // 左上端へ大きくドラッグ → 左・上ともに 12px 余白で停止
    await dragTitlebar(page, "job:demo-1", -1500, -1500);
    const topLeftClamped = await getBoundingBoxOrThrow(panel);
    expect(Math.round(topLeftClamped.x - hostBox.x)).toBe(12);
    expect(Math.round(topLeftClamped.y - hostBox.y)).toBe(12);

    // 右下端へ大きくドラッグ → 右・下ともに 12px 余白で停止
    await dragTitlebar(page, "job:demo-1", 1500, 1500);
    const bottomRightClamped = await getBoundingBoxOrThrow(panel);
    expect(
      Math.round(hostBox.x + hostBox.width - (bottomRightClamped.x + bottomRightClamped.width)),
    ).toBe(12);
    expect(
      Math.round(hostBox.y + hostBox.height - (bottomRightClamped.y + bottomRightClamped.height)),
    ).toBe(12);
  });

  test("resizes via edge and corner handles and never shrinks below 360x280", async ({ page }) => {
    await page.getByTestId("open-demo-job-1").click();
    await page.getByTestId("window-switch-floating-job:demo-1").click();

    const panel = page.getByTestId("window-panel-job:demo-1");

    // 左辺ハンドル（w）で拡大
    const initial = await getBoundingBoxOrThrow(panel);
    await dragResizeHandle(page, "job:demo-1", "w", -100, 0);
    const expanded = await getBoundingBoxOrThrow(panel);
    expect(Math.round(expanded.width)).toBe(Math.round(initial.width + 100));

    // 左下角ハンドル（sw）で大きく縮小 → 最小寸法 360×280 で停止
    await dragResizeHandle(page, "job:demo-1", "sw", 500, -700);
    const minBox = await getBoundingBoxOrThrow(panel);
    expect(Math.round(minBox.width)).toBe(360);
    expect(Math.round(minBox.height)).toBe(280);

    // 右辺・下辺からさらに縮小しても 360×280 を下回らない
    await dragResizeHandle(page, "job:demo-1", "se", -200, -200);
    const stillMinBox = await getBoundingBoxOrThrow(panel);
    expect(Math.round(stillMinBox.width)).toBe(360);
    expect(Math.round(stillMinBox.height)).toBe(280);
  });

  test("minimizes to bar and restores original geometry on bar click", async ({ page }) => {
    await page.getByTestId("open-demo-job-1").click();
    await page.getByTestId("window-switch-floating-job:demo-1").click();

    const panel = page.getByTestId("window-panel-job:demo-1");
    await dragResizeHandle(page, "job:demo-1", "s", 0, -260);
    await dragTitlebar(page, "job:demo-1", -180, 100);
    const beforeMin = await getBoundingBoxOrThrow(panel);

    await page.getByTestId("window-minimize-job:demo-1").click();
    const minBar = page.getByTestId("window-minimized-bar-job:demo-1");
    await expect(minBar).toBeVisible();
    await expect(page.getByTestId("window-content-job:demo-1")).toBeHidden();

    const minBox = await getBoundingBoxOrThrow(panel);
    expect(Math.round(minBox.width)).toBe(320);
    expect(Math.round(minBox.height)).toBe(46);

    // バーのクリックで復元し、元の形状とコンテンツが戻る
    await page.getByTestId("window-restore-job:demo-1").click();
    await expect(page.getByTestId("window-content-job:demo-1")).toBeVisible();
    const restored = await getBoundingBoxOrThrow(panel);
    expect(Math.round(restored.x)).toBe(Math.round(beforeMin.x));
    expect(Math.round(restored.y)).toBe(Math.round(beforeMin.y));
    expect(Math.round(restored.width)).toBe(Math.round(beforeMin.width));
    expect(Math.round(restored.height)).toBe(Math.round(beforeMin.height));
  });

  test("E-04: moves minimized bar by dragging from title center, clamps at host edges, and restores on normal click", async ({
    page,
  }) => {
    await page.getByTestId("open-demo-job-1").click();
    await page.getByTestId("window-switch-floating-job:demo-1").click();
    await page.getByTestId("window-minimize-job:demo-1").click();

    const host = page.getByTestId("window-host");
    const panel = page.getByTestId("window-panel-job:demo-1");
    const minBar = page.getByTestId("window-minimized-bar-job:demo-1");
    const titleButton = page.getByTestId("window-restore-job:demo-1");
    const content = page.getByTestId("window-content-job:demo-1");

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
    await page.getByTestId("open-demo-job-1").click();
    await page.getByTestId("window-switch-floating-job:demo-1").click();

    const host = page.getByTestId("window-host");
    const panel = page.getByTestId("window-panel-job:demo-1");
    const hostBox = await getBoundingBoxOrThrow(host);

    await dragResizeHandle(page, "job:demo-1", "s", 0, -240);
    await dragTitlebar(page, "job:demo-1", -160, 80);
    const beforeMax = await getBoundingBoxOrThrow(panel);

    const maxBtn = page.getByTestId("window-maximize-job:demo-1");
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
    await page.getByTestId("open-demo-job-1").click();
    await page.getByTestId("window-switch-floating-job:demo-1").click();

    const panel = page.getByTestId("window-panel-job:demo-1");
    await dragResizeHandle(page, "job:demo-1", "sw", 80, -260);
    await dragTitlebar(page, "job:demo-1", -150, 90);
    const savedBox = await getBoundingBoxOrThrow(panel);

    // 再読み込み後は閉じた状態から開始し、再 open で同じ表示形・形状で開く
    await page.reload();
    await expect(page.getByTestId("placeholder-s8")).toBeVisible();
    await expect(panel).toHaveCount(0);

    await page.getByTestId("open-demo-job-1").click();
    const wrapper = page.locator('[data-window-key="job:demo-1"]');
    await expect(wrapper).toHaveAttribute("data-window-form", "floating");

    const reopenedBox = await getBoundingBoxOrThrow(panel);
    expect(Math.round(reopenedBox.x)).toBe(Math.round(savedBox.x));
    expect(Math.round(reopenedBox.y)).toBe(Math.round(savedBox.y));
    expect(Math.round(reopenedBox.width)).toBe(Math.round(savedBox.width));
    expect(Math.round(reopenedBox.height)).toBe(Math.round(savedBox.height));
  });

  test("shows unsaved close confirmation (cancel keeps open, discard closes, save-and-close closes)", async ({
    page,
  }) => {
    const openNote = page.getByTestId("open-demo-note-1");
    const panel = page.getByTestId("window-panel-note:demo-1");
    const textarea = page.getByTestId("demo-note-textarea-demo-1");
    const dialog = page.getByTestId("window-close-confirm-dialog");

    await openNote.click();
    await textarea.fill("未保存ノート内容");
    await page.getByTestId("window-close-note:demo-1").click();

    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("window-close-confirm-cancel")).toBeVisible();
    await expect(page.getByTestId("window-close-confirm-discard")).toBeVisible();
    await expect(page.getByTestId("window-close-confirm-save")).toBeVisible();

    // キャンセル → ダイアログが消え、ノートは内容保持のまま開いている
    await page.getByTestId("window-close-confirm-cancel").click();
    await expect(dialog).toHaveCount(0);
    await expect(panel).toBeVisible();
    await expect(textarea).toHaveValue("未保存ノート内容");

    // 破棄して閉じる → ノートが閉じる
    await page.getByTestId("window-close-note:demo-1").click();
    await expect(dialog).toBeVisible();
    await page.getByTestId("window-close-confirm-discard").click();
    await expect(dialog).toHaveCount(0);
    await expect(panel).toHaveCount(0);

    // 再度開いて入力 → 保存して閉じるでも閉じる
    await openNote.click();
    await textarea.fill("保存して閉じるテスト");
    await page.getByTestId("window-close-note:demo-1").click();
    await expect(dialog).toBeVisible();
    await page.getByTestId("window-close-confirm-save").click();
    await expect(dialog).toHaveCount(0);
    await expect(panel).toHaveCount(0);
  });
});

for (const viewport of [
  { name: "360x640", width: 360, height: 640 },
  { name: "390x844", width: 390, height: 844 },
] as const) {
  test.describe(`T-37 Dual-Form Windows (Android viewport ${viewport.name})`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test("opens as full-screen sheet, allows only one sheet at a time, and confirms dirty switch", async ({
      page,
    }) => {
      await installFrameApiMocks(page);
      await page.goto("/");
      await expect(page.getByTestId("placeholder-s8")).toBeVisible();

      // 1つ目を開くと全画面シートで開く（表示形切替ボタンは出ない）
      await page.getByTestId("open-demo-job-1").click();
      const wrapper1 = page.locator('[data-window-key="job:demo-1"]');
      const panel1 = page.getByTestId("window-panel-job:demo-1");
      await expect(wrapper1).toHaveAttribute("data-window-form", "sheet");
      await expect(page.getByTestId("window-sheet-header-job:demo-1")).toBeVisible();
      await expect(page.getByTestId("window-switch-floating-job:demo-1")).toHaveCount(0);

      const sheetBox = await getBoundingBoxOrThrow(panel1);
      expect(Math.round(sheetBox.x)).toBe(0);
      expect(Math.round(sheetBox.y)).toBe(0);
      expect(Math.round(sheetBox.width)).toBe(viewport.width);
      expect(Math.round(sheetBox.height)).toBe(viewport.height);

      // 2つ目を開くと1つ目が閉じて、同時に1つだけになる
      await page.getByTestId("open-demo-job-2").dispatchEvent("click");
      await expect(panel1).toHaveCount(0);
      const wrapper2 = page.locator('[data-window-key="job:demo-2"]');
      const panel2 = page.getByTestId("window-panel-job:demo-2");
      await expect(wrapper2).toHaveAttribute("data-window-form", "sheet");
      await expect(panel2).toBeVisible();
      await expect(page.locator("[data-window-key]")).toHaveCount(1);

      // 戻るボタンでシートを閉じる
      await page.getByTestId("window-sheet-back-job:demo-2").click();
      await expect(panel2).toHaveCount(0);

      // 未保存ノートシート中に別対象を開くと閉鎖確認が出て、破棄で切り替わる
      await page.getByTestId("open-demo-note-1").click();
      const notePanel = page.getByTestId("window-panel-note:demo-1");
      await expect(notePanel).toBeVisible();
      await page.getByTestId("demo-note-textarea-demo-1").fill("Android未保存");

      await page.getByTestId("open-demo-job-1").dispatchEvent("click");
      const confirmDialog = page.getByTestId("window-close-confirm-dialog");
      await expect(confirmDialog).toBeVisible();
      await page.getByTestId("window-close-confirm-cancel").click();
      await expect(confirmDialog).toHaveCount(0);
      await expect(notePanel).toBeVisible();
      await expect(panel1).toHaveCount(0);

      await page.getByTestId("open-demo-job-1").dispatchEvent("click");
      await expect(confirmDialog).toBeVisible();
      await page.getByTestId("window-close-confirm-discard").click();
      await expect(notePanel).toHaveCount(0);
      await expect(panel1).toBeVisible();
      await expect(page.locator("[data-window-key]")).toHaveCount(1);
    });
  });
}
