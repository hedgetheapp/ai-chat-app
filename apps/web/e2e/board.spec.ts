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
  execution_session: {
    id: "session",
    provider_session_id: "provider-record",
    has_session: true,
    continuity_state: "clean",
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
    target_member_id: member.id,
    accepted_settings: { effective_model: "design-model", effective_effort: "high" },
    status: "completed",
    status_label: "完了",
    timing,
    cancel_requested: false,
    usage: { input_tokens: 0 },
  },
  conversation,
  execution_session: {
    id: "session",
    provider_session_id: "provider-record",
    continuity_state: "clean",
    session_mode: "server_managed_aux",
    session_state: "resumable",
    session_state_reason: null,
    session_state_label: "継続可能",
    actual_model: "actual-model",
    observed_model: "observed-model",
    usage: { output_tokens: 12 },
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

async function mount(
  page: Page,
  mode: "normal" | "records" | "thread" | "tail" | "approval" | "no-id" | "chain" = "normal",
  prepare?: () => Promise<void>,
  entry: "board" | "conversation" = "board",
) {
  const thread = {
    ...conversation,
    id: "thread",
    scope_type: "thread",
    title: "子会議",
    root_message_id: "m",
    parent_conversation_id: "c",
  };
  let rejected = false;
  let failBoard = false;
  let directoryFailure = false;
  let detailReads = 0;
  let holdThread: Promise<void> | undefined;
  let releaseThread: () => void = () => undefined;
  let threadCount = 0;
  let late = false;
  let readsAfterStop = 0;
  let holdDetail: Promise<void> | undefined;
  let releaseDetail: () => void = () => undefined;
  const records = mode === "records";
  const threaded = mode === "thread" || mode === "tail";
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
    if (path === "/conversations") {
      if (directoryFailure) return ok({ error: "offline" }, 503);
      return ok({ conversations: threaded ? [conversation, thread] : [conversation] });
    }
    if (path === "/conversations/thread") {
      threadCount++;
      await holdThread;
      late = true;
      return ok(thread);
    }
    if (path === "/jobs/j/reject" && req.method() === "POST") {
      rejected = true;
      posts++;
      return ok({ status: "cancelled" });
    }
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
    if (path === "/conversations/c/sync" || path === "/conversations/thread/sync") {
      const child = path.includes("/thread/");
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
      const base = {
        ...msg,
        job_id: "j",
        sender_type: "system",
        content_md: "",
        structured_actions_json: JSON.stringify({
          type: "job_state",
          job_id: "j",
          status: "completed",
          error_code: null,
          error_message: null,
        }),
      };
      const transcript = [
        msg,
        ...Array.from({ length: 40 }, (_, i) => ({
          ...base,
          id: `record-${i}`,
          server_seq: i + 2,
        })),
        {
          ...msg,
          sender_type: "ai_member",
          sender_member_id: "alice",
          job_id: "j",
          id: "result-j",
          server_seq: 42,
          content_md: "結果本文",
        },
      ];
      const all = child
        ? [{ ...msg, id: "child", conversation_id: "thread", content_md: "末尾本文" }]
        : records
          ? transcript
          : accepted
            ? [msg, { ...msg, id: accepted, turn_seq: 2, server_seq: 2, content_md: "新しい依頼" }]
            : [msg];
      return ok({
        conversation_id: child ? "thread" : "c",
        boundary_seq: all.length,
        applied_last_seq: all.length,
        has_more: false,
        reset_required: false,
        messages: all.filter((message) => message.server_seq > after),
        job_snapshot:
          threaded && !child
            ? []
            : [
                {
                  job_id: "j",
                  message_id: child ? "child" : "m",
                  turn_seq: 1,
                  status:
                    mode === "approval"
                      ? rejected
                        ? "cancelled"
                        : "waiting_approval"
                      : "completed",
                  cancel_requested: false,
                  baton_source_type: "user_instruction",
                  baton_source_member_id: null,
                  baton_source_job_id: null,
                  result_message_id: records ? "result-j" : null,
                  error_code: null,
                  error_message: null,
                  started_at: now,
                  ended_at: now,
                  updated_at: now,
                },
              ],
        summary: { needs_attention: false, auto_progressing: false },
        thread_reply_counts:
          threaded && !child
            ? [{ conversation_id: "thread", root_message_id: "m", reply_count: 1 }]
            : [],
      });
    }
    if (path === "/projects/p/board") {
      reads++;
      if (failBoard) return ok({ error: "offline" }, 503);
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
      const awaiting = broken
        ? { ...card, conversation_id: "missing" }
        : threaded
          ? { ...card, conversation_id: "thread", message_id: mode === "tail" ? null : "child" }
          : mode === "no-id"
            ? {
                ...card,
                execution_session: { ...card.execution_session, provider_session_id: null },
              }
            : card;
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
        action_required_total: rejected ? 0 : 7,
        columns: [
          {
            ...column,
            groups: {
              ...column.groups,
              waiting,
              working,
              awaiting_action: rejected
                ? empty
                : {
                    ...column.groups.awaiting_action,
                    total_count: mode === "chain" ? 2 : 1,
                    cards:
                      mode === "chain"
                        ? [
                            awaiting,
                            { ...card, card_key: "prev", title: "前任", message_id: "prev-origin" },
                          ]
                        : [awaiting],
                  },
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
          cards: [
            { ...extra, card_key: "extra", title: "続きの一件" },
            ...["x", "y", "z"].map((card_key) => ({
              ...extra,
              card_key,
              updated_at: "2026-11-28T00:00:00Z",
            })),
          ],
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
    if (path === "/jobs/active" && requested && holdDetail) {
      readsAfterStop++;
      await holdDetail;
      return ok({ error: "unavailable" }, 503);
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
    if (path === "/jobs/grand")
      return ok({ ...detail, job: { ...detail.job, id: "grand" }, predecessor_job: null });
    if (path === "/jobs/j" || path === "/jobs/prev") {
      detailReads++;
      const previous = path.endsWith("/prev");
      return ok({
        ...detail,
        job: {
          ...detail.job,
          id: previous ? "prev" : "j",
          status: mode === "approval" ? (rejected ? "cancelled" : "waiting_approval") : "completed",
          status_label: mode === "approval" ? (rejected ? "中断済み" : "承認待ち") : "完了",
          result_message_id: records ? "result-j" : null,
        },
        execution_session:
          mode === "no-id"
            ? { ...detail.execution_session, provider_session_id: null }
            : detail.execution_session,
        predecessor_job: previous
          ? mode === "chain"
            ? { id: "grand", status: "completed" }
            : null
          : detail.predecessor_job,
        successor_jobs: previous ? [{ id: "j", status: "completed" }] : [],
        arrival_history: Array.from({ length: 40 }, (_, i) => ({
          id: `record-${i}`,
          status: "completed",
          server_seq: i + 2,
          turn_seq: 1,
          created_at: now,
        })),
      });
    }
    return ok({ error: "not_found" }, 404);
  });
  await prepare?.();
  await page.goto("/projects/p");
  await expect(page.getByTestId("composer-input-c")).toBeAttached();
  if (entry === "board") {
    await page.getByTestId("project-tab-board").click();
    await expect(page.getByTestId("board-card-j")).toBeVisible();
  }
  return {
    reads: () => reads,
    detailReads: () => detailReads,
    fail: (value: boolean) => {
      failBoard = value;
    },
    directory: (value: boolean) => {
      directoryFailure = value;
    },
    restore: () => {
      broken = false;
    },
    hold: () => {
      holdThread = new Promise<void>((resolve) => {
        releaseThread = resolve;
      });
    },
    releaseThread: () => releaseThread(),
    threadCount: () => threadCount,
    late: () => late,
    holdDetail: () => {
      holdDetail = new Promise<void>((resolve) => {
        releaseDetail = resolve;
      });
    },
    releaseDetail: () => releaseDetail(),
    readsAfterStop: () => readsAfterStop,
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

    const refresh = (page: Page) =>
      page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

    for (const scenario of [
      { label: "1 then 5 then result", indices: [1, 5], result: true },
      { label: "5 alone", indices: [5], result: false },
      { label: "result alone", indices: [], result: true },
      { label: "result after reopening from notice", indices: [1], result: true },
    ]) {
      test(`S13 same-state: ${scenario.label}`, async ({ page }, testInfo) => {
        const log: string[] = [];
        page.on("console", (message) => {
          if (message.text().startsWith("T24-row:")) log.push(message.text());
        });
        page.on("response", (res) => {
          if (res.url().includes("/conversations/c/sync")) log.push(`sync:${res.status()}`);
        });
        await mount(page, "records");
        const url = page.url();
        const panel = page.getByTestId("s13-job-j");
        await page.evaluate(() => {
          let previous = "";
          const record = () => {
            const pane = document.querySelector<HTMLElement>("[data-landing-generation]");
            const target = pane?.dataset.landingTarget;
            const row = Array.from(
              document.querySelectorAll<HTMLElement>("[data-message-id]"),
            ).find((el) => el.dataset.messageId === target && el.dataset.conversation === "c");
            const state = JSON.stringify({
              closed: !document.querySelector('[data-testid="s13-job-j"]'),
              generation: pane?.dataset.landingGeneration,
              phase: pane?.dataset.landingPhase,
              target,
              seq: pane?.dataset.landingSeq,
              conv: pane?.dataset.landingConversation,
              mounted: !!row,
              turn: row?.dataset.turn,
              ready: row?.dataset.ready,
              actual: row?.dataset.rowSeq,
              job: row?.dataset.rowJob,
              kind: row?.dataset.boardKind,
              rect: row?.getBoundingClientRect().toJSON(),
              active: document.activeElement?.getAttribute("data-message-id"),
            });
            if (state !== previous) console.info(`T24-row:${state}`);
            previous = state;
          };
          new MutationObserver(record).observe(document.body, {
            childList: true,
            attributes: true,
            subtree: true,
          });
          document.addEventListener("focusin", record);
        });
        const landed = async (id: string, kind: "notice" | "result", seq: number) => {
          const row = page.getByTestId(`message-row-${kind === "notice" ? "system-" : ""}${id}`);
          await expect(panel).toHaveCount(0);
          const pane = page.locator('[data-landing-conversation="c"]');
          await expect(pane).toHaveAttribute("data-landing-target", id);
          await expect(pane).toHaveAttribute(
            "data-landing-seq",
            kind === "notice" ? String(seq) : "",
          );
          await expect(pane).toHaveAttribute("data-landing-phase", "settled");
          await expect(row).toHaveAttribute("data-row-job", "j");
          await expect(row).toHaveAttribute("data-row-seq", String(seq));
          await expect(row).toHaveAttribute("data-turn", "1");
          await expect(row).toHaveAttribute("data-ready", "true");
          await expect(row).toHaveAttribute("data-board-kind", kind);
          await expect(row).toBeInViewport();
          await expect(row).toBeFocused();
          await page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
              ),
          );
          await expect(page).toHaveURL(url);
          await expect(row).toBeFocused();
          return row;
        };
        try {
          await page.getByTestId("board-card-j").getByText("ジョブ詳細", { exact: true }).click();
          for (const index of scenario.indices) {
            await expect(panel.getByRole("heading", { name: "承認対象" })).toBeVisible();
            const id = `record-${index}`;
            const seq = index + 2;
            const button = panel.locator(`[data-record-id="${id}"][data-record-seq="${seq}"]`);
            await expect(button).toHaveCount(1);
            log.push(`selected:${id}/${seq}`);
            await button.click();
            const row = await landed(id, "notice", seq);
            if (scenario.result) await row.getByText("ジョブ詳細").click();
          }
          if (scenario.result) {
            await panel.getByText("結果を開く").click();
            const result = await landed("result-j", "result", 42);
            await expect(result).toContainText("結果本文");
          }
        } finally {
          await testInfo.attach("S13-landing", { body: log.join("\n"), contentType: "text/plain" });
        }
      });
    }

    test("board title beats task order and immediate cancellation does not claim a recovery", async ({
      page,
    }) => {
      await mount(page);
      const origin = page.getByTestId("board-card-j");
      const panel = page.getByTestId("s13-job-j");
      for (const recovered of [false, true]) {
        await page.route("**/api/v1/jobs/j", (route) =>
          route.fulfill({
            json: {
              ...detail,
              conversation: null,
              job: {
                ...detail.job,
                message_id: null,
                status: "cancelled",
                status_label: recovered ? "中断済み（途中出力）" : "中断済み",
                result_message_id: recovered ? "result-j" : null,
              },
              related_tasks: [
                { id: "z", title: "Z先頭", status: "done" },
                { id: "a", title: "A先頭", status: "done" },
              ],
            },
          }),
        );
        await origin.getByRole("button", { name: "ジョブ詳細", exact: true }).click();
        await expect(panel.getByRole("heading", { name: "承認対象" })).toBeVisible();
        await expect(panel.getByRole("button", { name: "会話を開く" })).toHaveCount(1);
        await expect(panel.getByText(/回収された途中出力/)).toHaveCount(recovered ? 1 : 0);
        await panel.getByText("遷移元へ戻る").click();
        await expect(panel).toHaveCount(0);
      }
    });

    test("S13 no provider ID does not disclose the internal ID for copying", async ({ page }) => {
      await mount(page, "no-id");
      const origin = page.getByTestId("board-card-j");
      await origin
        .locator("p")
        .filter({ hasText: /^セッション状態/ })
        .scrollIntoViewIfNeeded();
      await expect(origin).toContainText("セッション状態：継続可能");
      await origin.getByText("ジョブ詳細", { exact: true }).click();
      const panel = page.getByTestId("s13-job-j");
      await expect(panel).toContainText("セッション状態：継続可能");
      await expect(panel.getByText("IDをコピー")).toHaveCount(0);
      await expect(panel.locator("code")).toHaveCount(0);
      await expect(panel).not.toContainText("実行セッション ID");
      await expect(page.locator("html")).not.toHaveAttribute("data-copied", /.+/);
    });

    test("thread failure retries the identical target and lands after expansion", async ({
      page,
    }) => {
      const mock = await mount(page, "thread");
      mock.breakOrigin();
      await refresh(page);
      const origin = page.getByTestId("board-card-j");
      await expect(origin).not.toContainText("子会議");
      mock.restore();
      await origin.getByText("会話で承認を確認").click();
      await expect(page.getByRole("button", { name: "同じ対象で再試行" })).toBeVisible();
      await page.getByRole("button", { name: /元の表示に戻る/ }).click();
      await refresh(page);
      await expect(origin).toContainText("子会議");
      let failed = false;
      await page.route("**/api/v1/conversations/thread", async (route) => {
        if (failed) return route.fallback();
        failed = true;
        return route.fulfill({ status: 503, json: { error: "offline" } });
      });
      await origin.getByText("会話で承認を確認").click();
      await page.getByRole("button", { name: "同じ対象で再試行" }).click();
      const target = page.getByTestId("job-status-item-j");
      await expect(target).toBeFocused();
      await expect(target).toHaveAttribute("data-board-conversation", "thread");
      await expect(target).toHaveAttribute("data-board-origin", "child");
    });

    test("thread without origin reveals its tail, not an approval landing", async ({ page }) => {
      await mount(page, "tail");
      await page.getByTestId("board-card-j").getByText("会話を開く").click();
      const item = page.getByTestId("message-row-child");
      await expect(item).toBeInViewport();
      await expect(item).toContainText("末尾本文");
      await expect(page.getByTestId("job-status-item-j")).not.toBeFocused();
      await expect(page.getByText(/状態が更新されました。現在/)).toHaveCount(0);
    });

    test("an abandoned lookup cannot refocus or expand after a tab change", async ({ page }) => {
      const mock = await mount(page, "thread");
      mock.hold();
      const before = mock.threadCount();
      await page.getByTestId("board-card-j").getByText("会話で承認を確認").click();
      await expect.poll(mock.threadCount).toBeGreaterThan(before);
      const tab = page.getByTestId("project-tab-board");
      await tab.click();
      const url = page.url();
      mock.releaseThread();
      await expect.poll(mock.late).toBe(true);
      await expect(tab).toBeFocused();
      await expect(page.getByTestId("message-row-child")).toHaveCount(0);
      await expect(page).toHaveURL(url);
    });

    test("conversation rejection wakes a stopped board and updates current actions", async ({
      page,
    }) => {
      const mock = await mount(page, "approval");
      await page.getByTestId("board-card-j").getByText("会話で承認を確認").click();
      const target = page.getByTestId("job-status-item-j");
      await expect(target).toBeFocused();
      const n = mock.reads();
      await page.getByTestId("job-reject-j").click();
      await expect.poll(mock.reads).toBeGreaterThan(n);
      await expect(page.getByTestId("board-total")).toHaveText("0");
      await expect(target.getByTestId("job-reject-j")).toHaveCount(0);
      await expect(target).not.toContainText("現在の状態は「承認待ち」");
      expect(mock.posts()).toBe(1);
    });

    test("S13 moves focus before failed detail recheck and leaves subsequent focus alone", async ({
      page,
    }) => {
      const mock = await mount(page);
      mock.start();
      await refresh(page);
      await page.getByTestId("board-card-active").getByText("ジョブ詳細", { exact: true }).click();
      const body = page.getByTestId("s13-job-active");
      const stop = body.getByRole("button", { name: "停止" });
      mock.holdDetail();
      await stop.focus();
      await stop.press("Enter");
      await expect.poll(mock.readsAfterStop).toBeGreaterThan(0);
      await expect(body.locator('div[tabindex="-1"]').first()).toBeFocused();
      const link = body.getByRole("button", { name: "起点メッセージを開く" });
      await link.focus();
      mock.releaseDetail();
      await expect(body).toContainText("最新の状態を取得できません");
      await expect(link).toBeFocused();
      await expect(stop).toHaveCount(0);
      expect(mock.posts()).toBe(1);
    });

    test("clock ticks, freezes on failure, then restarts twice", async ({ page }) => {
      const mock = await mount(page);
      mock.start();
      await refresh(page);
      const line = page.getByTestId("board-card-active").locator("p").filter({ hasText: /^経過/ });
      await expect(line).toBeVisible();
      // biome-ignore lint/performance/useDomNodeTextContent: Playwright Locator の innerText で可視テキストを読むことが目的（DOM ノードの innerText ではない）
      const visible = () => line.innerText();
      for (let round = 0; round < 2; round++) {
        await expect.poll(visible).toMatch(/45秒/);
        await expect.poll(visible).toMatch(/4[6-9]秒/);
        mock.fail(true);
        await refresh(page);
        await expect(page.getByTestId("board-total")).toHaveCount(0);
        await expect.poll(visible).toMatch(/45秒/);
        await page.evaluate(() => new Promise((resolve) => window.setTimeout(resolve, 1300)));
        expect(await visible()).toMatch(/45秒/);
        mock.fail(false);
        await refresh(page);
        await expect(page.getByTestId("board-total")).toHaveText("7");
      }
      await expect.poll(visible).toMatch(/4[6-9]秒/);
    });

    async function historyFixture(page: Page) {
      await mount(page);
      const view = page.getByTestId("s14-board");
      const columns = view.locator("[data-member-column]");
      const recent = Array.from({ length: 21 }, (_, i) => ({
        ...card,
        card_key: `done-${i}`,
        title: `完了記録${i}`,
        group: "completed",
        status: "completed",
        status_label: "完了",
        execution_session: null,
        updated_at: new Date(Date.parse(now) - i * 1000).toISOString(),
      }));
      const older = ["11-29", "11-28", "11-27"].map((day, i) => ({
        ...recent[0],
        card_key: `past-${i}`,
        title: `履歴${i}`,
        updated_at: `2026-${day}T00:00:00.000Z`,
      }));
      let phase = 0;
      const paths: Array<string | null> = [];
      const pathOf = (url: string) => new URL(url).searchParams.get("cursor");
      const log: unknown[] = [];
      const isCards = (url: string) => url.includes("/projects/p/board/cards?");
      page.on("request", (req) => {
        if (isCards(req.url())) log.push(["request", pathOf(req.url())]);
      });
      page.on("requestfailed", (req) => {
        if (isCards(req.url()))
          log.push(["abort-or-failure", pathOf(req.url()), req.failure()?.errorText]);
      });
      page.on("response", (res) => {
        if (isCards(res.url())) log.push(["response", pathOf(res.url()), res.status()]);
      });
      const cursor = btoa(JSON.stringify({ sort_key: recent[19]?.updated_at, card_id: "done-19" }))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, "");
      await page.route("**/api/v1/projects/p/board**", (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith("/cards")) {
          const after = url.searchParams.get("cursor");
          paths.push(after);
          const first = phase !== 3 && !after;
          return route.fulfill({
            json: {
              member_id: "alice",
              group: "completed",
              cards: first
                ? recent.slice(0, 20)
                : phase === 3
                  ? older
                  : [...recent.slice(20), ...older],
              has_more: first,
              next_cursor: first ? cursor : null,
            },
          });
        }
        const completed = {
          ...empty,
          window_days: 7,
          total_count: phase === 3 ? 3 : 24,
          older_count: 3,
          omitted_count: phase === 3 ? 3 : 4,
          has_more: true,
          next_cursor: cursor,
          cards: phase === 3 ? [] : recent.slice(0, 20),
        };
        const a = { ...column, groups: { ...other.groups, completed } };
        return route.fulfill({
          json: {
            ...board,
            action_required_total: 0,
            columns: phase === 1 ? [other, a] : phase === 2 ? [a] : [a, other],
          },
        });
      });
      await refresh(page);
      await expect(view).toContainText("表示 20 件・省略 1 件");
      return {
        view,
        columns,
        log,
        cursor,
        paths,
        setPhase: (n: number) => {
          phase = n;
        },
      };
    }

    test("P-04: 21 recent on the board without duplicates", async ({ page }) => {
      const { view, cursor, paths } = await historyFixture(page);
      await view.getByText("続きを取得", { exact: true }).click();
      await expect(view).toContainText("表示 21 件・省略 0 件");
      expect(paths).toEqual([cursor]);
      await expect(view.locator('[data-card^="done-"]')).toHaveCount(21);
    });

    for (const entry of ["top", "column"]) {
      test(`P-04: adopted cursor series, order and revisit from ${entry}`, async ({
        page,
      }, testInfo) => {
        const { view, paths, cursor, log } = await historyFixture(page);
        const button =
          entry === "top"
            ? view.getByTestId("history-top")
            : view
                .locator('[data-member-column="alice"]')
                .getByRole("button", { name: "完了履歴を開く" });
        try {
          for (let visit = 0; visit < 2; visit++) {
            paths.length = 0;
            await button.click();
            const history = view.locator("[data-history-reads]");
            await expect(history).toHaveAttribute("data-history-count", "24");
            const adopted = (await history.getAttribute("data-history-reads"))
              ?.split(",")
              .map(Number);
            log.push([
              "accepted",
              adopted,
              "rendered",
              await history.locator("[data-card]").count(),
            ]);
            expect(adopted).toHaveLength(2);
            expect(adopted?.[1] ?? 0).toBeGreaterThan(adopted?.[0] ?? 0);
            expect(paths).toEqual([null, cursor]);
            await expect(history.locator("[data-card] h5")).toHaveText(["履歴0", "履歴1", "履歴2"]);
            await view.getByText("ボードに戻る").click();
            await expect(history).toHaveCount(0);
          }
        } finally {
          await testInfo.attach("P04-sequence", {
            body: JSON.stringify(log),
            contentType: "application/json",
          });
        }
      });
    }

    test("P-04: column churn preserves the selected member and scroll", async ({ page }) => {
      const { view, columns, setPhase } = await historyFixture(page);
      const alice = columns.and(view.locator('[data-member-column="alice"]'));
      await alice.evaluate((node) => {
        node.scrollTop = 100;
      });
      await expect.poll(() => alice.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
      for (const phase of [1, 2, 0]) {
        setPhase(phase);
        await refresh(page);
        if (vp.width < 768) {
          await expect(view).toContainText(phase === 1 ? "2 / 2" : phase === 2 ? "1 / 1" : "1 / 2");
        } else {
          await expect(columns).toHaveCount(phase === 2 ? 1 : 2);
          await expect(columns.first()).toHaveAttribute(
            "data-member-column",
            phase === 1 ? "bob" : "alice",
          );
        }
        await expect.poll(() => alice.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
      }
    });

    test("P-04: independent empty-state entry", async ({ page }) => {
      const { view, setPhase } = await historyFixture(page);
      setPhase(3);
      await refresh(page);
      await view.getByTestId("board-empty").getByText("完了履歴を開く").click();
      await expect(view.locator("[data-history-reads] [data-card] h5")).toHaveText([
        "履歴0",
        "履歴1",
        "履歴2",
      ]);
    });

    test("S13 A-B-C, board B, one B, back to A", async ({ page }) => {
      await mount(page, "chain");
      await page.getByTestId("board-card-j").getByText("ジョブ詳細", { exact: true }).click();
      const a = page.getByTestId("s13-job-j");
      const b = page.getByTestId("s13-job-prev");
      await a.getByText("前任ジョブを開く").click();
      await expect(b.getByRole("heading", { name: "前任", exact: true })).toBeVisible();
      await b.getByText("前任ジョブを開く").click();
      const c = page.getByTestId("s13-job-grand");
      await expect(c).toBeVisible();
      if (vp.width >= 768) {
        await page.getByTestId("window-switch-floating-job:j").click();
        await page.getByTestId("board-card-prev").getByText("ジョブ詳細", { exact: true }).click();
      } else {
        await c.getByText("前のジョブに戻る").click();
      }
      await expect(b).toHaveCount(1);
      await expect(b).toBeVisible();
      await b.getByText("前のジョブに戻る").click();
      await expect(a).toBeVisible();
      await expect(b).toHaveCount(0);
    });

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
        mock.directory(true);
        await refresh(page);
        await expect(page.getByTestId("s14-board")).toContainText("会話一覧を取得できませんでした");
        await expect(local).toBeVisible();
        mock.directory(false);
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
      await origin
        .locator("p")
        .filter({ hasText: /^セッション状態/ })
        .scrollIntoViewIfNeeded();
      await expect(origin).toContainText("セッション状態：継続可能");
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
      await expect(panel.locator("code")).toHaveText("provider-record");
      await expect(panel.getByText("実行セッション ID（接続側）")).toBeVisible();
      await expect(panel.getByText("受付時設定：design-model / high")).toBeVisible();
      await expect(panel.getByText("実使用：actual-model")).toBeVisible();
      await expect(panel.getByText("観測：observed-model")).toBeVisible();
      await expect(panel.getByText("このジョブ", { exact: true }).locator("..")).toContainText(
        "入力 0 トークン",
      );
      await expect(
        panel.getByText("セッション報告値", { exact: true }).locator(".."),
      ).toContainText("出力 12 トークン");
      await expect(panel.getByText("接続報告ターン数", { exact: false })).toHaveCount(0);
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

    test("N2: slow stable detail, rotation, failure and zero hidden retries", async ({
      page,
    }, testInfo) => {
      let generation = 1;
      let requests = 0;
      let fail = false;
      let released = false;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      await mount(page, "normal", async () => {
        await page.route("**/api/v1/projects/p/board", (route) =>
          route.fulfill({
            json: {
              ...board,
              columns: [
                {
                  ...column,
                  groups: {
                    ...column.groups,
                    awaiting_action: {
                      ...column.groups.awaiting_action,
                      cards: [
                        {
                          ...card,
                          execution_session: {
                            ...card.execution_session,
                            id: `s${generation}`,
                            provider_session_id: `connection${generation}`,
                          },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          }),
        );
        await page.route("**/api/v1/jobs/j", async (route) => {
          const captured = generation;
          requests++;
          if (captured === 1) await new Promise<void>((done) => setTimeout(done, 6000));
          if (captured === 2) {
            await gate;
            released = true;
          }
          if (fail && captured === 3)
            return route.fulfill({ json: { error: "offline" }, status: 503 });
          return route.fulfill({
            json: {
              ...detail,
              execution_session: {
                ...detail.execution_session,
                id: `s${captured}`,
                provider_session_id: `connection${captured}`,
                session_state_label: `世代${captured}`,
              },
            },
          });
        });
      });
      const target = page.getByTestId("board-card-j");
      await target.getByText("セッション状態を取得中").scrollIntoViewIfNeeded();
      await expect.poll(() => requests).toBe(1);
      await refresh(page);
      await refresh(page);
      await expect(target).toContainText("セッション状態：世代1", { timeout: 12_000 });
      expect(requests).toBe(1);
      generation = 2;
      await refresh(page);
      await expect.poll(() => requests).toBe(2);
      await expect(target).not.toContainText("世代1");
      generation = 3;
      fail = true;
      await refresh(page);
      await expect(target).toContainText("セッション状態を取得できませんでした");
      release();
      await expect.poll(() => released).toBe(true);
      await expect(target).not.toContainText("世代2");
      const hidden = (value: boolean) =>
        page.evaluate((flag) => {
          Object.defineProperty(document, "hidden", { value: flag, configurable: true });
          document.dispatchEvent(new Event("visibilitychange"));
        }, value);
      await hidden(true);
      const before = requests;
      await page.evaluate(() => new Promise<void>((done) => window.setTimeout(done, 5200)));
      await testInfo.attach("N2-count", {
        body: JSON.stringify({ width: vp.width, before, hidden: requests - before }),
        contentType: "application/json",
      });
      expect(requests).toBe(before);
      fail = false;
      await hidden(false);
      await expect(target).toContainText("セッション状態：世代3");
      await expect(target).not.toContainText("世代2");
      expect(requests).toBe(before + 1);
    });

    test("I2: both open surfaces GET after stop; failed board is manually recoverable", async ({
      page,
    }) => {
      const mock = await mount(page);
      mock.start();
      await refresh(page);
      const active = page.getByTestId("board-card-active");
      await active.getByText("ジョブ詳細", { exact: true }).click();
      const panel = page.getByTestId("s13-job-active");
      const stop = panel.getByRole("button", { name: "停止", exact: true });
      await expect(stop).toBeVisible();
      const reads = mock.reads();
      const result = page.waitForResponse(
        (r) => r.url().endsWith("/jobs/active") && r.status() === 200,
      );
      mock.fail(true);
      await stop.click();
      await result;
      await expect.poll(mock.reads).toBeGreaterThan(reads);
      await expect(panel).toContainText("停止を要求しました");
      await panel.getByText("遷移元へ戻る").click();
      const banner = page
        .getByTestId("s14-board")
        .getByRole("alert")
        .filter({ hasText: "最新の状態" });
      await expect(banner).toBeVisible();
      mock.fail(false);
      await banner.getByRole("button", { name: "再取得" }).click();
      await expect(banner).toHaveCount(0);
      await expect(active).toContainText("停止を要求しました");
      await expect(page.getByTestId("board-total")).toHaveText("7");
      expect(mock.posts()).toBe(1);
    });

    test("I2: stale approval-only head after a failed GET needs an explicit retry", async ({
      page,
    }) => {
      const mock = await mount(page, "approval");
      await page.getByTestId("board-card-j").getByText("会話で承認を確認").click();
      await expect(page.getByTestId("job-status-item-j")).toBeFocused();
      mock.fail(true);
      await page.getByTestId("job-reject-j").click();
      await expect(page.getByTestId("board-total")).toHaveCount(0);
      await page.getByTestId("project-tab-board").click();
      const alert = page
        .getByTestId("s14-board")
        .getByRole("alert")
        .filter({ hasText: "最新の状態" });
      await expect(alert).toBeVisible();
      await expect(page.getByTestId("board-card-j")).toBeVisible();
      mock.fail(false);
      await alert.getByRole("button", { name: "再取得" }).click();
      await expect(page.getByTestId("board-total")).toHaveText("0");
      await expect(page.getByTestId("board-card-j")).toHaveCount(0);
      expect(mock.posts()).toBe(1);
    });

    test("I3: parent row sync failure, return, and retry the same thread", async ({ page }) => {
      await mount(page, "thread");
      const before = page.url();
      let down = true;
      let refused = 0;
      await page.route("**/api/v1/conversations/c/sync**", (route) => {
        if (!down) return route.fallback();
        refused++;
        return route.fulfill({ status: 503, json: { error: "parent unavailable" } });
      });
      const open = page.getByTestId("board-card-j").getByText("会話で承認を確認");
      await open.click();
      const back = page.getByRole("button", { name: /元の表示に戻る/ });
      await expect(back).toBeVisible({ timeout: 20_000 });
      expect(refused).toBeGreaterThan(0);
      await back.click();
      await expect(page).toHaveURL(before);
      await expect(open).toBeVisible();
      await open.click();
      const retry = page.getByRole("button", { name: "同じ対象で再試行" });
      await expect(retry).toBeVisible({ timeout: 20_000 });
      down = false;
      await retry.click();
      const target = page.getByTestId("job-status-item-j");
      await expect(target).toHaveAttribute("data-board-conversation", "thread");
      await expect(target).toHaveAttribute("data-board-origin", "child");
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport();
      await expect(page).toHaveURL(before);
    });

    test("I3: empty thread confirms zero at the sync boundary", async ({ page }) => {
      let zero = 0;
      await mount(page, "tail", async () => {
        await page.route("**/api/v1/conversations/thread", (route) =>
          route.fulfill({
            json: {
              ...conversation,
              id: "thread",
              parent_conversation_id: "c",
              root_message_id: "m",
              title: "子会議",
              scope_type: "thread",
              last_server_seq: 0,
              last_turn_seq: 0,
            },
          }),
        );
        await page.route("**/api/v1/conversations/thread/sync**", (route) => {
          zero++;
          return route.fulfill({
            json: {
              conversation_id: "thread",
              boundary_seq: 0,
              applied_last_seq: 0,
              has_more: false,
              reset_required: false,
              messages: [],
              job_snapshot: [],
              thread_reply_counts: [],
              summary: { needs_attention: false, auto_progressing: false },
            },
          });
        });
      });
      const before = page.url();
      await page.getByTestId("board-card-j").getByText("会話を開く").click();
      await expect(page.locator('[data-landing-phase="empty-tail"]')).toHaveCount(1);
      expect(zero).toBeGreaterThan(0);
      await expect(page.getByTestId("composer-input-thread")).toBeInViewport();
      await expect(page.getByText(/状態が更新されました。現在/)).toHaveCount(0);
      await expect(page).toHaveURL(before);
    });

    for (const source of ["conversation", "notice"]) {
      test(`I7: ${source} starts without board name, recovers, then follows rename`, async ({
        page,
      }) => {
        let read = 0;
        await mount(
          page,
          source === "notice" ? "records" : "normal",
          async () => {
            await page.route("**/api/v1/projects/p/board", (route) =>
              route.fulfill({ json: { ...board, columns: [], action_required_total: 0 } }),
            );
            await page.route("**/api/v1/projects/p/board/cards**", (route) => {
              read++;
              if (read === 1) return route.fulfill({ status: 503, json: { error: "offline" } });
              return route.fulfill({
                json: {
                  ...empty,
                  member_id: "alice",
                  group: "completed",
                  cards: [
                    {
                      ...card,
                      group: "completed",
                      status: "completed",
                      title: read === 2 ? "取得名" : "改名後",
                    },
                  ],
                },
              });
            });
          },
          "conversation",
        );
        const row = page.getByTestId(
          source === "notice" ? "message-row-system-record-39" : "job-status-item-j",
        );
        await row.getByRole("button", { name: "ジョブ詳細" }).click();
        const panel = page.getByTestId("s13-job-j");
        await expect(panel.getByRole("heading", { name: "ジョブ j", exact: true })).toBeVisible();
        await expect.poll(() => read).toBe(1);
        for (const name of ["取得名", "改名後"]) {
          await refresh(page);
          await expect(panel.getByRole("heading", { name, exact: true })).toBeVisible();
        }
      });
    }

    if (vp.width >= 768) {
      test("I8: minimized detail and a second window reuse the same owner", async ({ page }) => {
        await mount(page, "chain");
        const open = (id: string) =>
          page.getByTestId(`board-card-${id}`).getByText("ジョブ詳細", { exact: true });
        await open("j").click();
        const a = page.getByTestId("s13-job-j");
        await page.getByTestId("window-switch-floating-job:j").click();
        const y = await a.evaluate((node) => {
          node.scrollTop = 100;
          return node.scrollTop;
        });
        expect(y).toBeGreaterThan(0);
        await page.getByRole("button", { name: /最小化/ }).click();
        await expect(a).toBeHidden();
        await open("j").click();
        await expect(a).toHaveCount(1);
        await expect(a).toBeVisible();
        await expect.poll(() => a.evaluate((node) => node.scrollTop)).toBe(y);
        await open("prev").click();
        const b = page.getByTestId("s13-job-prev");
        await expect(b).toBeVisible();
        await b.getByRole("button", { name: /後継ジョブ/ }).click();
        await expect(a).toHaveCount(1);
        await expect(b).toHaveCount(1);
        await expect(a.getByRole("heading", { name: "承認対象" })).toBeVisible();
        await expect.poll(() => a.evaluate((node) => node.scrollTop)).toBe(y);
      });
    }

    for (const shape of ["outer-null", "no-id"]) {
      test(`I9: no card session or copy (${shape})`, async ({ page }) => {
        const missing = shape === "outer-null" ? null : { has_session: false, id: null };
        await mount(page, "normal", async () => {
          await page.route("**/api/v1/projects/p/board", (route) =>
            route.fulfill({
              json: {
                ...board,
                columns: [
                  {
                    ...column,
                    groups: {
                      ...column.groups,
                      awaiting_action: {
                        ...column.groups.awaiting_action,
                        cards: [{ ...card, execution_session: missing }],
                      },
                    },
                  },
                ],
              },
            }),
          );
          await page.route("**/api/v1/jobs/j", (route) =>
            route.fulfill({
              json: { ...detail, execution_session: missing },
            }),
          );
        });
        const row = page.getByTestId("board-card-j");
        await expect(row).not.toContainText("AI 実行セッション");
        await row.getByText("ジョブ詳細", { exact: true }).click();
        const panel = page.getByTestId("s13-job-j");
        await expect(panel.getByRole("heading", { name: "承認対象" })).toBeVisible();
        await expect(panel.getByRole("button", { name: "IDをコピー" })).toHaveCount(0);
        await expect(page.locator("html")).not.toHaveAttribute("data-copied", /.+/);
      });
    }

    test("I5: AX count has no retained stale number on failure", async ({ page }, testInfo) => {
      await mount(page);
      const tab = page.getByTestId("project-tab-board");
      const badge = tab.getByTestId("board-total");
      const snapshots: string[] = [];
      let count = 0;
      await page.route("**/api/v1/projects/p/board", (route) =>
        count < 0
          ? route.fulfill({ status: 503, json: {} })
          : route.fulfill({ json: { ...board, action_required_total: count } }),
      );
      await expect(tab).toHaveRole("tab");
      for (count of [0, 7, 3, -1, 2]) {
        await refresh(page);
        if (count < 0) await expect(badge).toHaveCount(0);
        else {
          await expect(badge).toHaveCount(1);
          await expect(badge).toHaveText(String(count));
          await expect(badge).toHaveAttribute("aria-label", `要対応 ${count} 件`);
        }
        snapshots.push(await tab.ariaSnapshot());
      }
      await testInfo.attach("S14-AX", {
        body: snapshots.join("\n---\n"),
        contentType: "text/plain",
      });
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
