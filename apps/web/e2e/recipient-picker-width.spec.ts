/**
 * U-23 R3 必須10: 長い宛先名を複数選んでも、宛先ピッカー (.cv-picker) 自体が
 * flex アイテムとして縮小し、+N と矢印が会話領域の外へ出ないことを、
 * 実ブラウザの表示幅 (getBoundingClientRect) で検証する。
 *
 * DOM/CSS の記述検査ではなく、実レイアウトの測定で担保する。
 * API は context.route のモックで、実バックエンドは使わない。
 */
import { type BrowserContext, expect, test } from "@playwright/test";

// 全角12文字の名前を持つメンバー8人
const NAME_SUFFIXES = ["一", "二", "三", "四", "五", "六", "七", "八"] as const;
const MOCK_MEMBERS = NAME_SUFFIXES.map((suffix, i) => ({
  id: `mem-long-${i}`,
  name: `あいうえおかきくけこさ${suffix}`,
  role_title: "担当",
  icon_preset_id: `preset-0${i + 1}`,
  is_archived: 0,
}));

const MAIN_DETAIL = {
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
};

async function installMockApi(context: BrowserContext): Promise<void> {
  await context.route("**/api/v1/runner/status", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        judged_at: new Date().toISOString(),
        online_window_sec: 150,
        runners: [],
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
            id: "prov-1",
            provider_key: "claude-code",
            display_name: "Claude Code",
            adapter_type: "claude_code_cli",
            is_enabled: 1,
          },
        ],
      }),
    });
  });
  await context.route("**/api/v1/projects", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ projects: [] }),
    });
  });
  await context.route("**/api/v1/members*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ members: MOCK_MEMBERS }),
    });
  });
  await context.route(
    ({ pathname }: URL) => /^\/api\/v1\/conversations(?:\/|$)/.test(pathname),
    async (route) => {
      const url = new URL(route.request().url());
      const pathname = url.pathname;
      const method = route.request().method();
      const json = async (status: number, body: unknown) => {
        await route.fulfill({
          status,
          contentType: "application/json",
          body: JSON.stringify(body),
        });
      };
      if (pathname === "/api/v1/conversations/main") {
        await json(200, MAIN_DETAIL);
        return;
      }
      if (pathname === "/api/v1/conversations") {
        await json(200, { conversations: [MAIN_DETAIL] });
        return;
      }
      const syncMatch = pathname.match(/^\/api\/v1\/conversations\/([^/]+)\/sync$/);
      if (syncMatch) {
        await json(200, {
          conversation_id: decodeURIComponent(syncMatch[1] ?? "conv-main"),
          boundary_seq: 0,
          applied_last_seq: null,
          has_more: false,
          reset_required: false,
          messages: [],
          job_snapshot: [],
          summary: { needs_attention: false, auto_progressing: false },
          thread_reply_counts: [],
        });
        return;
      }
      const messagesMatch = pathname.match(/^\/api\/v1\/conversations\/([^/]+)\/messages$/);
      if (messagesMatch && method === "POST") {
        const raw = route.request().postDataJSON() as { message_id: string };
        await json(201, {
          ack: true,
          message_id: raw.message_id,
          job_ids: [],
          server_seq: 1,
          turn_seq: 1,
        });
        return;
      }
      const detailMatch = pathname.match(/^\/api\/v1\/conversations\/([^/]+)$/);
      if (detailMatch) {
        await json(200, MAIN_DETAIL);
        return;
      }
      await json(404, { error: "not_found" });
    },
  );
}

for (const vp of [
  { name: "PC 1280x800", width: 1280, height: 800 },
  { name: "狭幅 480x800", width: 480, height: 800 },
] as const) {
  test.describe(`U-23 R3 必須10 宛先ピッカーの実表示幅 (${vp.name})`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test("全角12文字の宛先を6人選んでも +N と矢印がピッカーと会話領域の内側に収まる", async ({
      context,
      page,
    }) => {
      // 初回は Vite のモジュール変換で読み込みに時間がかかることがある
      test.setTimeout(180_000);
      await installMockApi(context);
      await page.goto("/");

      const composer = page.getByTestId("conversation-composer-conv-main");
      await expect(composer).toBeVisible({ timeout: 60_000 });
      const picker = composer.locator("details.cv-picker");
      await expect(picker).toBeVisible();

      // ピッカーを開いて6人を明示選択する（全員ではなく個別選択でチップ列を作る）
      await picker.locator("summary").click();
      for (const member of MOCK_MEMBERS.slice(0, 6)) {
        await picker
          .locator("fieldset label", { hasText: member.name })
          .locator("input[type='checkbox']")
          .check();
      }
      // 先頭5人のチップ + 集約表示 +1 が出る
      const more = picker.locator(".cv-recipient-more");
      await expect(more).toHaveText("+1");
      const arrow = picker.locator(".cv-recipient-arrow");
      await expect(arrow).toBeVisible();

      const boxes = await page.evaluate(() => {
        const rect = (el: Element | null) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, width: r.width };
        };
        const pickerEl = document.querySelector("details.cv-picker");
        const summaryEl = pickerEl?.querySelector("summary") ?? null;
        const formEl = document.querySelector("[data-cv-composer]");
        return {
          picker: rect(pickerEl),
          more: rect(pickerEl?.querySelector(".cv-recipient-more") ?? null),
          arrow: rect(pickerEl?.querySelector(".cv-recipient-arrow") ?? null),
          form: rect(formEl),
          summaryOverflow:
            summaryEl instanceof HTMLElement ? summaryEl.scrollWidth - summaryEl.clientWidth : null,
        };
      });

      if (!boxes.picker || !boxes.more || !boxes.arrow || !boxes.form) {
        throw new Error("picker geometry unavailable");
      }
      // ピッカー自体がコンポーザ (会話領域) の幅を超えない
      expect(boxes.picker.right).toBeLessThanOrEqual(boxes.form.right + 1);
      // +N と矢印の右端がピッカーの内側に収まる（外へ押し出されない）
      expect(boxes.more.right).toBeLessThanOrEqual(boxes.picker.right + 1);
      expect(boxes.arrow.right).toBeLessThanOrEqual(boxes.picker.right + 1);
      expect(boxes.more.left).toBeGreaterThanOrEqual(boxes.picker.left - 1);
      // summary の内容が横にはみ出していない
      expect(boxes.summaryOverflow).not.toBeNull();
      expect(boxes.summaryOverflow ?? 999).toBeLessThanOrEqual(1);
    });
  });
}
