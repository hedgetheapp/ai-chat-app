/**
 * B12 | Playwright (PC/Android幅、モック API) | 別途
 * T-01 UI | 未作成版0・競合で非反映 | D1同時更新はWave 3
 * T-02 | 日付・画面・上下とドラッグ・保存・競合 | Android実機は介入ポイント3/T-32
 * T-03 UI | 人の明示承認・依存・部分結果・同一再送 | AI即時反映は対象外
 * S15 / A5 | ノート、到着印、移動先版、提案着地 | ボード/会話の統合は製品一式でも確認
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

const today = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date());
function task(id: string, title: string, day: string | null) {
  return {
    id,
    title,
    scheduled_date: day,
    project_id: "p",
    owner_member_id: null,
    owner_type: "user",
    status: "todo",
    revision: 1,
    sort_order: 1,
    description_md: "",
    estimated_sec: 1500,
    source_type: "user_manual",
    linked_job_id: null,
    linked_conversation_id: null,
    created_at: now,
    updated_at: now,
    started_at: null,
    ended_at: null,
    actual_sec: null,
  };
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const reload = (page: Page) =>
  page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
async function mock(
  page: Page,
  mode: "normal" | "empty" | "only" | "other" | "lost" | "partial" = "normal",
) {
  const day = today();
  const initial = ["empty", "only", "other"].includes(mode)
    ? []
    : [task("a", "原稿", day), task("b", "確認", day), task("c", "提出", day)];
  let rows = mode === "only" ? [task("u", "未定", null)] : initial,
    version = rows.length ? 2 : 0;
  let conflict = false,
    missing = false,
    offline = false,
    failLink = false,
    failSync = false;
  let linked = false,
    noteCreates = 0,
    posts = 0;
  const note = { id: "doc", title: "メモ", doc_status: "active", project_id: "p" };
  const orders: Record<string, unknown>[] = [],
    applies: Record<string, unknown>[] = [],
    moves: Record<string, unknown>[] = [];
  const proposal = {
    base_list_version: 0,
    target_date: day,
    add_user_tasks: [{ item_key: "add", title: "企画案" }],
    reorder_user_tasks: [
      {
        item_key: "sort",
        ordered_tasks: [
          ...initial.map((r) => ({ task_id: r.id, expected_revision: r.revision })),
          { item_key: "add" },
        ],
      },
    ],
    delegate_ai_tasks: [{ item_key: "ai", title: "相談", owner_member_id: "alice" }],
    link_documents: [{ item_key: "link", task: { item_key: "add" }, document_id: "doc" }],
  };
  const history = new Map<string, unknown>();
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname.slice(7),
      method = req.method();
    const ok = (json: unknown, status = 200) => route.fulfill({ status, json });
    const data = req.postData() ? req.postDataJSON() : null;
    if (path === "/runner/status")
      return ok({ judged_at: new Date().toISOString(), online_window_sec: 150, runners: [] });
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
    if (path === "/projects/p/board")
      return ok({
        ...board,
        columns: [
          {
            ...column,
            groups: {
              ...column.groups,
              awaiting_action: {
                ...empty,
                cards: [{ ...card, message_id: "proposal" }],
                total_count: 1,
              },
            },
          },
        ],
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
    if (path === "/conversations/c/sync") {
      if (failSync) return ok({ error: "offline" }, 503);
      const message = {
        id: "proposal",
        conversation_id: "c",
        project_id: "p",
        server_seq: 1,
        turn_seq: 1,
        sender_type: "ai_member",
        sender_member_id: "alice",
        content_md: "案",
        delivery_status: "completed",
        job_id: "j",
        structured_actions_json: JSON.stringify(proposal),
        created_at: now,
        updated_at: now,
      };
      const job = {
        job_id: "j",
        message_id: "proposal",
        turn_seq: 1,
        status: "waiting_approval",
        cancel_requested: false,
        baton_source_type: "user_instruction",
        baton_source_member_id: null,
        baton_source_job_id: null,
        result_message_id: "proposal",
        error_code: null,
        error_message: null,
        started_at: now,
        ended_at: null,
        updated_at: now,
      };
      return ok({
        conversation_id: "c",
        boundary_seq: 1,
        applied_last_seq: 1,
        has_more: false,
        reset_required: false,
        messages: Number(url.searchParams.get("after_seq")) ? [] : [message],
        job_snapshot: [job],
        summary: { needs_attention: true, auto_progressing: false },
        thread_reply_counts: [],
      });
    }
    if (path === "/tasks/undated")
      return ok({
        tasks: rows.filter((t) => !t.scheduled_date),
        has_any_tasks: !!rows.length || mode === "other",
      });
    if (path.startsWith("/tasks/dates/")) {
      const selected = path.split("/").at(-1);
      if (offline || (missing && selected !== day)) return ok({ error: "offline" }, 503);
      return ok({
        date: selected,
        tasks: rows.filter((r) => r.scheduled_date === selected),
        list_version:
          selected === day ? version : moves.some((m) => m.to_date === selected) ? 8 : 7,
      });
    }
    if (path === "/tasks/apply-organization") {
      applies.push(data);
      if (history.has(data.operation_id)) return ok(history.get(data.operation_id));
      const keys: string[] =
        data.selection.mode === "all" ? ["add", "sort", "ai", "link"] : data.selection.item_keys;
      const results = keys.map((item_key) => {
        if (item_key === "add") {
          if (!rows.some((r) => r.id === "new"))
            rows.push({ ...task("new", "企画案", day), source_type: "ai_organized_approved" });
          version++;
          return { item_key, status: "applied", task_id: "new" };
        }
        if (mode === "partial")
          return {
            item_key,
            status:
              item_key === "sort"
                ? "conflict"
                : item_key === "link"
                  ? "requires_reconfirmation"
                  : "already_applied",
            reason: "更新あり",
          };
        return { item_key, status: "applied" };
      });
      const result = {
        operation_id: data.operation_id,
        proposal_id: data.proposal_id,
        target_date: day,
        list_version: version,
        results,
      };
      history.set(data.operation_id, result);
      if (mode === "lost" && applies.length === 1) return route.abort("failed");
      return ok(result);
    }
    if (path === "/tasks" && method === "POST") {
      posts++;
      const row = task("new", data.title, data.scheduled_date);
      rows.push(row);
      version++;
      await new Promise((r) => setTimeout(r, 60));
      return ok({ task: row, list_version: row.scheduled_date ? version : null }, 201);
    }
    if (path === "/projects/p/documents") return ok({ documents: [note] });
    if (path === "/documents" && method === "POST") {
      noteCreates++;
      return ok({ document: note }, 201);
    }
    const item = rows.find((r) => r.id === path.split("/")[2]);
    if (!item) return ok({ error: "not_found" }, 404);
    const moved = () => {
      item.revision++;
      version++;
    };
    if (path.endsWith("/document-links") && method === "GET")
      return ok({ task_id: item.id, documents: linked ? [note] : [] });
    if (path.includes("/document-links")) {
      if (failLink) {
        failLink = false;
        return ok({ error: "revision_conflict" }, 409);
      }
      linked = method === "POST";
      moved();
      return ok({ task: item, list_version: version, link: { document_id: "doc" }, removed: true });
    }
    if (method === "PATCH") {
      if (data.status) item.status = data.status;
      if (data.title) item.title = data.title;
      moved();
      return ok({ task: item, list_version: version });
    }
    if (path.endsWith("/move-date")) {
      moves.push(data);
      item.scheduled_date = data.to_date;
      moved();
      return ok({
        task: item,
        from_list_version: version,
        to_list_version: data.to_date === null ? null : 8,
      });
    }
    if (path.endsWith("/reorder")) {
      orders.push(data);
      if (conflict || data.expected_list_version !== version)
        return ok({ error: "stale_state", current: { task: item, list_version: version } }, 409);
      const rest = rows.filter((r) => r !== item);
      const at =
        data.before_task_id === null ? 0 : rest.findIndex((r) => r.id === data.before_task_id) + 1;
      if ((rest[at]?.id ?? null) !== data.after_task_id)
        return ok({ error: "stale_state", reason: "invalid_position" }, 409);
      rest.splice(at, 0, item);
      rows = rest;
      moved();
      return ok({ task: item, list_version: version });
    }
    return ok({ error: "not_found" }, 404);
  });
  return {
    day,
    orders,
    applies,
    moves,
    posts: () => posts,
    creates: () => noteCreates,
    conflict: () => {
      conflict = true;
    },
    other: () => {
      version++;
      rows = [...rows, task("foreign", "他タブ", day)];
    },
    missing: (v: boolean) => {
      missing = v;
    },
    offline: (v: boolean) => {
      offline = v;
    },
    failLink: () => {
      failLink = true;
    },
    failSync: (v: boolean) => {
      failSync = v;
    },
  };
}
const double = (page: Page, name: string) =>
  button(page, name).evaluate((el) => {
    (el as HTMLButtonElement).click();
    (el as HTMLButtonElement).click();
  });
const row = (page: Page, id: string) => page.locator('[data-task-id="' + id + '"]');
for (const viewport of [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
]) {
  test.describe("T25 " + viewport.width, () => {
    test.use({ viewport });
    test("T02 navigation and calendar focus", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/tasks");
      await expect(row(page, "a")).toBeVisible();
      await button(page, "前日").click();
      await expect(page.getByText("この日のタスクはありません")).toBeVisible();
      await button(page, "翌日").click();
      await expect(row(page, "a")).toBeVisible();
      const calendar = page.getByRole("button", { name: /^カレンダー：/ });
      await calendar.click();
      await expect(page.locator("[data-task-calendar]")).toBeVisible();
      await expect(page.locator("[data-day][data-selected] button")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(calendar).toBeFocused();
      await button(page, "日付未指定").click();
      await expect(button(page, "明日")).toBeVisible();
      await button(page, "明日").click();
      await button(page, "前日").click();
      await calendar.click();
      await page
        .locator('[data-day="' + state.day + '"] button')
        .first()
        .click();
      await expect(calendar).toBeFocused();
      await expect(row(page, "a")).toBeVisible();
      await button(page, "日付未指定").click();
      await button(page, "今日").click();
      await expect(row(page, "a")).toBeVisible();
    });
    for (const [mode, text] of [
      ["empty", "タスクはまだありません"],
      ["other", "この日のタスクはありません"],
      ["only", "日付未指定のタスクがあります"],
    ] as const) {
      test("T01 empty: " + mode, async ({ page }) => {
        const state = await mock(page, mode);
        await page.goto("/tasks");
        await expect(page.getByText(text)).toBeVisible();
        if (mode === "only") {
          await button(page, "日付未指定を開く").click();
          await expect(row(page, "u")).toBeVisible();
          await expect(page.locator("[data-grip]:enabled")).toHaveCount(0);
        } else if (mode === "empty") {
          await button(page, "タスクを追加").click();
          await page.getByLabel("タイトル", { exact: true }).fill("作業");
          await double(page, "追加");
          await expect(row(page, "new")).toContainText("作業");
          expect(state.posts()).toBe(1);
          await expect(page.locator("[data-grip]:enabled")).toHaveCount(0);
        }
      });
    }
    test("T02 status, arrows and handle give the same position", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/tasks");
      const status = page.getByLabel("原稿のステータス");
      await status.selectOption("done");
      await expect(status).toHaveValue("done");
      const down = button(page, "原稿を下へ移動"),
        up = button(page, "原稿を上へ移動");
      await down.click();
      await expect(down).toBeFocused();
      await expect(up).toBeEnabled();
      expect(state.orders[0]).toMatchObject({ before_task_id: "b", after_task_id: "c" });
      await up.click();
      await expect(down).toBeEnabled();
      await expect(up).toBeDisabled();
      await expect(down).toBeFocused();
      const grip = button(page, "原稿を並び替え");
      await grip.scrollIntoViewIfNeeded();
      const a = await grip.boundingBox(),
        b = await row(page, "b").boundingBox();
      if (!a || !b) throw Error("行がありません");
      await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
      await page.mouse.down();
      await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2 + 12, { steps: 3 });
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 12 });
      await page.mouse.up();
      await expect.poll(() => state.orders.length).toBe(3);
      expect(state.orders[2]).toMatchObject({ before_task_id: "b", after_task_id: "c" });
      await expect(grip).toBeEnabled();
      await grip.press("Space");
      await expect(grip).toHaveAttribute("aria-pressed", "true");
      // dnd-kit attaches the keydown listener in the next task, then measures droppables.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            setTimeout(
              () => requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
              0,
            ),
          ),
      );
      await page.keyboard.press("ArrowDown");
      await expect(row(page, "c")).toHaveAttribute("data-line", "bottom");
      await page.keyboard.press("Escape");
      await expect(grip).not.toHaveAttribute("aria-pressed", "true");
      expect(state.orders).toHaveLength(3);
      await expect(grip).toBeEnabled();
      await grip.press("Space");
      await expect(grip).toHaveAttribute("aria-pressed", "true");
      // dnd-kit attaches the keydown listener in the next task, then measures droppables.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            setTimeout(
              () => requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
              0,
            ),
          ),
      );
      await page.keyboard.press("ArrowDown");
      await expect(row(page, "c")).toHaveAttribute("data-line", "bottom");
      await page.keyboard.press("Enter");
      await expect.poll(() => state.orders.length).toBe(4);
      expect(state.orders[3]).toMatchObject({ before_task_id: "c", after_task_id: null });
    });
    test("T01 conflict, retain old list when refresh fails", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/tasks");
      await expect(row(page, "a")).toBeVisible();
      state.conflict();
      state.offline(true);
      await button(page, "原稿を下へ移動").click();
      await expect(page.getByText(/並び順を保存できませんでした/)).toBeVisible();
      await expect(page.getByText(/最新のタスクを取得できません/)).toBeVisible();
      await expect(page.locator("[data-task-id]").first()).toContainText("原稿");
      state.offline(false);
      state.other();
      await reload(page);
      await expect(row(page, "foreign")).toBeVisible();
      expect(state.orders).toHaveLength(1);
    });
    test("T02 never show a different date on initial failure or retry", async ({ page }) => {
      const state = await mock(page);
      state.offline(true);
      await page.goto("/tasks");
      await expect(page.getByText("タスクを取得できませんでした")).toBeVisible();
      state.offline(false);
      await button(page, "再取得").click();
      await expect(row(page, "a")).toBeVisible();
      state.missing(true);
      await button(page, "翌日").click();
      await expect(page.getByText("タスクを取得できませんでした")).toBeVisible();
      await expect(row(page, "a")).toHaveCount(0);
      state.missing(false);
      await button(page, "再取得").click();
      await expect(page.getByText("この日のタスクはありません")).toBeVisible();
    });
    test("S15 arrives during edit, destination version and open", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/tasks");
      await row(page, "a").getByText("編集").click();
      const dialog = page.getByRole("dialog", { name: "タスクを編集" }),
        title = dialog.getByLabel("タイトル", { exact: true });
      await title.fill("別原稿");
      state.other();
      await reload(page);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("t25:proposal-arrived")));
      await expect(dialog.getByText(/整理案が届きました/)).toBeVisible();
      await expect(title).toBeFocused();
      await expect(title).toHaveValue("別原稿");
      await expect(dialog.getByText("新しい一覧があります")).toBeVisible();
      await expect(row(page, "foreign")).toHaveCount(0);
      state.missing(true);
      const calendar = dialog.getByRole("button", { name: /^カレンダー：/ });
      await calendar.click();
      await page.keyboard.press("Escape");
      await expect(title).toHaveValue("別原稿");
      await expect(calendar).toBeFocused();
      await calendar.click();
      await page
        .locator("[data-day]:not([data-selected]):not([data-outside]) button")
        .first()
        .click();
      await expect(button(page, "移動先を再取得")).toBeVisible();
      await expect(button(page, "保存")).toBeDisabled();
      state.missing(false);
      await button(page, "移動先を再取得").click();
      await button(page, "保存").click();
      await button(page, "移動先を開く").click();
      await expect(row(page, "a")).toContainText("別原稿");
      expect(state.moves[0]).toMatchObject({ to_list_version: 7, expected_revision: 2 });
    });
    test("S15 link, unlink; new note created once even on link conflict", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/tasks");
      await row(page, "a")
        .getByRole("button", { name: /関連ノート/ })
        .click();
      await button(page, "既存ノートを紐づける").click();
      await button(page, "メモ を紐づける").click();
      await button(page, "紐づけを解除").click();
      await expect(page.getByText("紐づけを解除しました")).toBeVisible();
      await button(page, "新規ノートを作成して紐づける").click();
      await page.getByLabel("ノート名").fill("メモ");
      state.failLink();
      await button(page, "作成して紐づける").click();
      await button(page, "紐づけだけ再試行").click();
      await expect(page.getByText("紐づけました")).toBeVisible();
      expect(state.creates()).toBe(1);
    });
    test("T03 approve all, no spontaneous write, no double post", async ({ page }) => {
      const state = await mock(page, "partial");
      await page.goto("/projects/p");
      await expect(button(page, "すべて反映")).toBeVisible();
      expect(state.applies).toHaveLength(0);
      await double(page, "すべて反映");
      await expect(page.getByText(/今回の操作結果：反映済み 2件・未反映 2件/)).toBeVisible();
      for (const text of ["競合で未反映", "再確認が必要", "反映済みとして扱いました"])
        await expect(page.getByText(new RegExp(text)).first()).toBeVisible();
      expect(state.applies).toHaveLength(1);
      expect(state.applies[0]).toMatchObject({
        expected_list_version: 0,
        selection: { mode: "all" },
      });
      await button(page, "最新の一覧で整理案を作り直す").click();
      await expect(page.getByTestId("composer-input-c")).toHaveValue(/並び替え案/);
      expect(state.applies).toHaveLength(1);
      await page.getByText("タスクを確認", { exact: true }).first().click();
      await expect(row(page, "new")).toContainText("企画案");
    });
    test("T03 selected, dependencies, fresh approval", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/projects/p");
      await button(page, "項目選択").click();
      const add = page.getByLabel("本人タスクを追加：企画案"),
        sort = page.getByLabel("並び替え：sort");
      await expect(sort).toBeDisabled();
      await add.check();
      await sort.check();
      await add.uncheck();
      await expect(sort).not.toBeChecked();
      await expect(sort).toBeDisabled();
      await add.check();
      await button(page, "選択した項目を反映").click();
      await expect(page.getByText(/一部反映済み/)).toBeVisible();
      await page.getByLabel("AI メンバーに委任：相談").check();
      await button(page, "選択した項目を反映").click();
      await expect(page.getByText("実行依頼を作成しました")).toBeVisible();
      expect(state.applies).toHaveLength(2);
      expect(state.applies[0]).toMatchObject({
        selection: { mode: "selected", item_keys: ["add"] },
      });
      expect(state.applies[1]?.operation_id).not.toBe(state.applies[0]?.operation_id);
      await page.goto("/tasks");
      await expect(row(page, "new")).toContainText("企画案");
    });
    test("T03 result unknown, reload then replay only after confirmation", async ({ page }) => {
      const state = await mock(page, "lost");
      await page.goto("/projects/p");
      await button(page, "項目選択").click();
      await page.getByLabel("本人タスクを追加：企画案").check();
      await button(page, "選択した項目を反映").click();
      await expect(page.getByText("反映結果を確認中")).toBeVisible();
      await page.reload();
      await expect(button(page, "結果を確認する")).toBeEnabled();
      expect(state.applies).toHaveLength(1);
      await expect(page.getByLabel("AI メンバーに委任：相談")).not.toBeChecked();
      await button(page, "結果を確認する").click();
      await expect(page.getByText(/今回の操作結果：反映済み 1件/)).toBeVisible();
      expect(state.applies).toHaveLength(2);
      expect(state.applies[1]).toEqual(state.applies[0]);
    });
    test("A5 board opens the exact proposal without approval", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/projects/p");
      await page.getByTestId("project-tab-board").click();
      await page.getByTestId("board-card-j").getByText("会話で承認を確認").click();
      await expect(page.locator('[data-proposal-heading="proposal"]')).toBeFocused();
      expect(state.applies).toHaveLength(0);
    });
    test("A5 failed fetch, retry and back", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/projects/p");
      await page.getByTestId("project-tab-board").click();
      state.failSync(true);
      const target = page.getByTestId("board-card-j");
      await target.getByText("会話で承認を確認").click();
      await button(page, "同じ対象で再試行").click();
      await page.getByRole("button", { name: /ボードに戻る|元の表示に戻る/ }).click();
      await expect(target).toBeVisible();
      expect(state.applies).toHaveLength(0);
    });
  });
}
