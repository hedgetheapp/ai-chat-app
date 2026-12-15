/**
 * B12 分担 | Playwright（モック API・実 IDB、PC/Android） | Vitest / 別途実機
 * P-04 | 続き・表示復帰・仮カード→確定 | 重複、世代、バックエンド順序は結合時
 * P-02 UI | 時間、バトン、両セッション | 時計保持は Vitest、実計測は B12
 * C-04 UI | 報告ゼロと欠落、受付と実使用 | アダプタ実測は B12
 * A5 / S13 | 着地、状態変更、失敗から復帰、履歴、コピー、PC 表示切替 | 実機ジェスチャーは別途
 */
import { expect, type Page, test } from "@playwright/test";

const now = "2026-12-16T00:00:00.000Z";
const project = { id: "p", name: "制作", status: "active", sort_order: 1 };
const member = {
  id: "alice",
  name: "アリス",
  role_title: "設計",
  icon_preset_id: null,
  is_archived: 0,
};
const conversation = {
  id: "c",
  scope_type: "project_stream",
  project_id: "p",
  parent_conversation_id: null,
  root_message_id: null,
  title: "設計会議",
  reply_count: 0,
  last_server_seq: 1,
  last_turn_seq: 1,
  last_message_at: now,
  is_archived: 0,
  created_at: now,
  updated_at: now,
  project_status: "active",
  project_is_archived: false,
};
const timing = {
  estimated_sec: 60,
  started_at: now,
  ended_at: now,
  actual_sec: 0,
  elapsed_sec: null,
};
const card = {
  card_type: "job",
  card_key: "j",
  member_id: member.id,
  group: "awaiting_action",
  title: "承認対象",
  status: "waiting_approval",
  canonical_status: "waiting_approval",
  status_label: "承認待ち",
  conversation_id: "c",
  message_id: "m",
  created_at: now,
  updated_at: now,
  baton: { source_type: "user_instruction", hop_count: 0, max_hops: 5 },
  linked_tasks: [],
  related_notes: [],
  error: null,
  ...timing,
  accepted_settings: { effective_model: "design-model", effective_effort: "high" },
  execution_session: {
    id: "session",
    provider_session_id: "provider-record",
    has_session: true,
    session_state_label: "待機中",
    actual_model: "actual-model",
  },
};
const empty = { cards: [], total_count: 0, omitted_count: 0, has_more: false, next_cursor: null };
const column = {
  member_id: member.id,
  name: member.name,
  is_history_column: false,
  is_active_assignment: true,
  is_archived: false,
  effective_settings: { model: "model-x" },
  action_required_count: 3,
  growth: {
    rpg_level: 1,
    rpg_exp: 0,
    rpg_frame_tier: "bronze",
    total_active_sec: 0,
    completed_tasks_count: 0,
    created_docs_count: 0,
  },
  groups: {
    awaiting_action: { ...empty, cards: [card], total_count: 1 },
    failed: empty,
    working: empty,
    waiting: empty,
    completed: {
      ...empty,
      window_days: 7,
      older_count: 3,
      omitted_count: 4,
      total_count: 5,
      has_more: true,
      next_cursor: "opaque#1",
      cards: [
        {
          ...card,
          group: "completed",
          card_key: "finished",
          message_id: "old",
          status: "completed",
          status_label: "完了",
          title: "完了済み",
        },
      ],
    },
  },
};
const board = {
  project,
  generated_at: now,
  action_required_total: 7,
  columns: [column],
  commander: { app_user_id: "u", display_name: "清志", commander_level: 1, commander_exp: 0 },
};
const detail = {
  job: {
    ...card,
    id: "j",
    job_type: "chat",
    project_id: "p",
    target_member_name: member.name,
    status: "completed",
    status_label: "完了",
    timing,
    cancel_requested: false,
    usage: { input_tokens: 0 },
  },
  conversation,
  execution_session: {
    ...card.execution_session,
    session_state_label: "継続可能",
    committed_turn_count: 0,
    app_measured_total_sec: 91,
  },
  arrival_history: [],
  related_notes: [],
  related_tasks: [],
  predecessor_job: { id: "prev", status: "completed" },
  successor_jobs: [],
};

const other = {
  ...column,
  member_id: "bob",
  name: "ボブ",
  action_required_count: 0,
  groups: {
    ...column.groups,
    awaiting_action: empty,
    completed: { ...empty, window_days: 7, older_count: 0 },
  },
};

async function mount(page: Page) {
  let reads = 0;
  let broken = false;
  let running = false;
  let requested = false;
  let posts = 0;
  let pending = "";
  let accepted = "";
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          document.documentElement.dataset.copied = text;
        },
      },
    });
  });
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.slice("/api/v1".length);
    const ok = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (path === "/runner/status")
      return ok({
        judged_at: new Date().toISOString(),
        online_window_sec: 150,
        runners: [
          {
            runner_id: "runner-e2e",
            host_label: "mock",
            last_heartbeat_at: new Date().toISOString(),
            age_sec: 0,
            status: "online",
          },
        ],
      });
    if (path === "/providers")
      return ok({
        providers: [
          {
            id: "prov",
            provider_key: "claude-code",
            display_name: "Claude Code",
            adapter_type: "claude_code_cli",
            is_enabled: 1,
          },
        ],
      });
    if (path === "/projects") return ok({ projects: [project] });
    if (path === "/members") return ok({ members: [member] });
    if (path === "/projects/p/members")
      return ok({
        assignments: [{ id: "a", project_id: "p", member_id: "alice", is_active: 1, member }],
      });
    if (path === "/conversations") return ok({ conversations: [conversation] });
    if (path === "/conversations/c") return ok(conversation);
    if (path === "/conversations/main")
      return ok({
        ...conversation,
        id: "main",
        scope_type: "main",
        project_id: null,
        project_status: null,
      });
    if (path === "/conversations/c/messages" && req.method() === "POST") {
      pending = req.postDataJSON().message_id;
      await gate;
      accepted = pending;
      return ok(
        { ack: true, message_id: accepted, job_ids: ["saved"], server_seq: 2, turn_seq: 2 },
        201,
      );
    }
    if (path === "/conversations/c/sync") {
      const after = Number(url.searchParams.get("after_seq"));
      const msg = {
        id: "m",
        conversation_id: "c",
        project_id: "p",
        server_seq: 1,
        turn_seq: 1,
        sender_type: "user",
        sender_member_id: null,
        content_md: "起点本文",
        delivery_status: "accepted",
        job_id: null,
        structured_actions_json: null,
        created_at: now,
        updated_at: now,
      };
      const all = accepted
        ? [msg, { ...msg, id: accepted, turn_seq: 2, server_seq: 2, content_md: "新しい依頼" }]
        : [msg];
      return ok({
        conversation_id: "c",
        boundary_seq: all.length,
        applied_last_seq: all.length,
        has_more: false,
        reset_required: false,
        messages: all.filter((message) => message.server_seq > after),
        job_snapshot: [
          {
            job_id: "j",
            message_id: "m",
            turn_seq: 1,
            status: "completed",
            cancel_requested: false,
            baton_source_type: "user_instruction",
            baton_source_member_id: null,
            baton_source_job_id: null,
            result_message_id: null,
            error_code: null,
            error_message: null,
            started_at: now,
            ended_at: now,
            updated_at: now,
          },
        ],
        summary: { needs_attention: false, auto_progressing: false },
        thread_reply_counts: [],
      });
    }
    if (path === "/projects/p/board") {
      reads++;
      const waiting = accepted
        ? {
            ...empty,
            total_count: 1,
            cards: [
              {
                ...card,
                title: "新しい依頼",
                card_key: "saved",
                status: "queued",
                status_label: "待機中",
                group: "waiting",
                message_id: accepted,
              },
            ],
          }
        : empty;
      const awaiting = broken ? { ...card, conversation_id: "missing" } : card;
      const working = running
        ? {
            ...empty,
            total_count: 1,
            cards: [
              {
                ...card,
                group: "working",
                title: "進行中",
                card_key: "active",
                status: "running",
                message_id: "run-message",
                status_label: "実行中",
                ended_at: null,
                actual_sec: null,
                elapsed_sec: 45,
              },
            ],
          }
        : empty;
      return ok({
        ...board,
        columns: [
          {
            ...column,
            groups: {
              ...column.groups,
              waiting,
              working,
              awaiting_action: { ...column.groups.awaiting_action, cards: [awaiting] },
            },
          },
          other,
        ],
      });
    }
    if (path === "/projects/p/board/cards") {
      const extra = { ...card, group: "completed", status: "completed", status_label: "完了" };
      if (url.searchParams.get("cursor") === "opaque#1")
        return ok({
          member_id: "alice",
          group: "completed",
          has_more: false,
          next_cursor: null,
          cards: [{ ...extra, card_key: "extra", title: "続きの一件" }],
        });
      return ok({
        member_id: "alice",
        group: "completed",
        has_more: false,
        next_cursor: null,
        cards: [
          {
            ...extra,
            card_key: "old-history",
            updated_at: "2026-11-01T00:00:00Z",
            title: "過去の記録",
          },
        ],
      });
    }
    if (path === "/jobs/active/cancel" && req.method() === "POST") {
      posts++;
      requested = true;
      return ok({ status: "running", cancel_requested: true });
    }
    if (path === "/jobs/active")
      return ok({
        ...detail,
        job: {
          ...detail.job,
          id: "active",
          status: "running",
          status_label: "実行中",
          cancel_requested: requested,
          message_id: "run-message",
          timing: { ...timing, ended_at: null, actual_sec: null, elapsed_sec: 45 },
        },
      });
    if (path === "/jobs/j" || path === "/jobs/prev") {
      const previous = path.endsWith("/prev");
      return ok({
        ...detail,
        job: { ...detail.job, id: previous ? "prev" : "j" },
        predecessor_job: previous ? null : detail.predecessor_job,
        successor_jobs: previous ? [{ id: "j", status: "completed" }] : [],
        arrival_history: Array.from({ length: 40 }, (_, i) => ({
          id: `record-${i}`,
          status: "completed",
          server_seq: i + 1,
          turn_seq: 1,
          created_at: now,
        })),
      });
    }
    return ok({ error: "not_found" }, 404);
  });
  await page.goto("/projects/p");
  await expect(page.getByTestId("composer-input-c")).toBeAttached();
  await page.getByTestId("project-tab-board").click();
  await expect(page.getByTestId("board-card-j")).toBeVisible();
  return {
    reads: () => reads,
    pending: () => pending,
    release,
    breakOrigin: () => {
      broken = true;
    },
    start: () => {
      running = true;
    },
    posts: () => posts,
  };
}

for (const vp of [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
]) {
  test.describe(`T-24 ${vp.width}`, () => {
    test.use({ viewport: vp });

    test("P-04 counts, pages, history and foreground refresh", async ({ page }) => {
      const mock = await mount(page);
      const boardView = page.getByTestId("s14-board");
      await expect(page.getByTestId("board-total")).toHaveText("7");
      await expect(boardView).toContainText("表示 1 件・省略 1 件");
      await boardView.getByRole("button", { name: "続きを取得" }).click();
      await expect(boardView.getByText("続きの一件")).toHaveCount(1);
      await expect(boardView).toContainText("表示 2 件・省略 0 件");
      const before = mock.reads();
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect.poll(mock.reads).toBeGreaterThan(before);
      await expect(boardView.getByText("続きの一件")).toHaveCount(1);
      await boardView.getByRole("button", { name: "完了履歴を開く" }).first().click();
      await expect(boardView.getByText("過去の記録")).toBeVisible();
      await boardView.getByRole("button", { name: "ボードに戻る" }).click();
      if (vp.width < 768) {
        const next = boardView.getByRole("button", { name: "次のメンバー" });
        const prev = boardView.getByRole("button", { name: "前のメンバー" });
        await expect(prev).toBeDisabled();
        await next.click();
        await expect(next).toBeDisabled();
        await expect(boardView).toContainText("2 / 2");
        await expect(boardView.locator("[data-member-column]")).toHaveCount(1);
        await prev.click();
        await expect(prev).toBeDisabled();
      }
    });

    test("P-04 real outbox entry is replaced by its matching message", async ({ page }) => {
      const mock = await mount(page);
      await page.getByTestId("project-tab-conversation").click();
      await page.getByTestId("composer-recipient-c").selectOption("alice");
      await page.getByTestId("composer-input-c").fill("新しい依頼");
      await page.getByTestId("composer-submit-c").click();
      try {
        await expect.poll(mock.pending).not.toBe("");
        await page.getByTestId("project-tab-board").click();
        const local = page.getByTestId(`local-card-${mock.pending()}`);
        await expect(local).toContainText("送信待ち（送信箱）");
        await expect(local.getByText("ジョブ詳細")).toHaveCount(0);
      } finally {
        mock.release();
      }
      await expect(page.getByTestId("board-card-saved")).toBeVisible();
      await expect(page.getByTestId(`local-card-${mock.pending()}`)).toHaveCount(0);
    });

    test("P-02/C-04 scope, elapsed, zero vs omission, copy, forms and links", async ({ page }) => {
      await mount(page);
      const origin = page.getByTestId("board-card-j");
      for (const value of [
        "清志の指示",
        "設計会議",
        "provider-record",
        "見積",
        "開始",
        "終了",
        "実績（経過）",
      ]) {
        await expect(origin).toContainText(value);
      }
      await origin.getByRole("button", { name: "ジョブ詳細" }).click();
      const panel = page.getByTestId("s13-job-j");
      for (const value of [
        "design-model",
        "actual-model",
        "継続可能",
        "アプリ計測",
        "入力 0 トークン",
        "会話名：設計会議",
        "実績（経過）",
        "清志の指示",
      ]) {
        await expect(panel).toContainText(value);
      }
      await expect(panel).not.toContainText("出力 0 トークン");
      await panel.getByRole("button", { name: "IDをコピー" }).click();
      await expect(page.locator("html")).toHaveAttribute("data-copied", "provider-record");
      if (vp.width >= 768) {
        const y = await panel.evaluate((node) => {
          node.scrollTop = 120;
          return node.scrollTop;
        });
        expect(y).toBeGreaterThan(0);
        await page.getByTestId("window-switch-floating-job:j").click();
        await expect.poll(() => panel.evaluate((node) => node.scrollTop)).toBe(y);
        await page.getByTestId("window-switch-drawer-job:j").click();
        await expect.poll(() => panel.evaluate((node) => node.scrollTop)).toBe(y);
      } else {
        await expect(page.getByTestId("window-switch-floating-job:j")).toHaveCount(0);
      }
      await panel.getByRole("button", { name: "前任ジョブを開く" }).click();
      const previous = page.getByTestId("s13-job-prev");
      await previous.getByRole("button", { name: "前のジョブに戻る" }).click();
      await panel.getByRole("button", { name: "前任ジョブを開く" }).click();
      await previous.getByRole("button", { name: /後継ジョブ/ }).click();
      await expect(panel).toBeVisible();
    });

    test("P-02 live clock and shared request guard across S14 and S13", async ({ page }) => {
      const mock = await mount(page);
      mock.start();
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      const active = page.getByTestId("board-card-active");
      await expect(active).toContainText("経過");
      await active.getByRole("button", { name: "停止" }).click();
      await expect(active).toContainText("停止を要求しました");
      await active.getByRole("button", { name: "ジョブ詳細" }).click();
      const body = page.getByTestId("s13-job-active");
      await expect(body).toContainText("停止を要求しました");
      await expect(body).toContainText("経過");
      await expect(body.getByRole("button", { name: "停止" })).toHaveCount(0);
      expect(mock.posts()).toBe(1);
    });

    test("A5 focuses the exact job and announces a concurrent completion", async ({ page }) => {
      await mount(page);
      await page.getByTestId("board-card-j").getByText("会話で承認を確認").click();
      const target = page.getByTestId("job-status-item-j");
      await expect(target).toBeFocused();
      await expect(target).toContainText("状態が更新されました。現在の状態は「完了」です");
      await expect(target.getByTestId("job-reject-j")).toHaveCount(0);
      await target.getByText("ジョブ詳細").click();
      await expect(page.getByTestId("s13-job-j")).toContainText("継続可能");
    });

    test("A5 unresolved thread: retry same target then return without losing board", async ({
      page,
    }) => {
      const mock = await mount(page);
      mock.breakOrigin();
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      const target = page.getByTestId("board-card-j");
      await expect(target).not.toContainText("設計会議");
      await target.getByText("会話で承認を確認").click();
      await page.getByRole("button", { name: "同じ対象で再試行" }).click();
      await page.getByRole("button", { name: /元の表示に戻る/ }).click();
      await expect(target).toBeVisible();
    });
  });
}
