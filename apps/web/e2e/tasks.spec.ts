/**
 * B12 | Playwright (PC/Android幅、モック API) | 別途
 * T-01 UI | 未作成版0・競合で非反映 | D1同時更新はWave 3
 * T-02 | 日付・画面・上下とドラッグ・保存・競合 | Android実機は介入ポイント3/T-32
 * T-03 UI | 人の明示承認・依存・部分結果・同一再送 | AI即時反映は対象外
 * S15 / A5 | ノート、既存受信→到着印、移動先版、提案着地 | 503・未特定・復帰・非提案を別々に確認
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
  mode:
    | "normal"
    | "n1"
    | "n1-other"
    | "empty"
    | "only"
    | "other"
    | "lost"
    | "partial"
    | "references"
    | "landing" = "normal",
) {
  const day = today();
  const tomorrow = new Date(Date.parse(day + "T00:00:00Z") + 86400000).toISOString().slice(0, 10);
  const initial = ["empty", "only", "other"].includes(mode)
    ? []
    : [task("a", "原稿", day), task("b", "確認", day), task("c", "提出", day)];
  let rows = mode === "only" ? [task("u", "未定", null)] : initial,
    version = mode === "n1" || mode === "n1-other" ? 7 : rows.length ? 2 : 0;
  let approvalGate: Promise<void> | null = null;
  if (mode === "references") {
    rows.push(task("far", "同じ名前", tomorrow), task("undated-ref", "同じ名前", null));
  }
  let conflict = false,
    missing = false,
    offline = false,
    failLink = false;
  type LandingRead = { at: number; after: number; conversation: string; status: number };
  const landingReads: LandingRead[] = [];
  let landingMode: "unloaded" | "offline" | "success" | "ordinary" = "unloaded";
  let landingHold: Promise<void> | null = null;
  let mainLive: { id: string; seq: number } | null = null;
  let rejectLinkScope = false;
  let linked = false,
    noteCreates = 0,
    posts = 0;
  const note = {
    id: "doc",
    title: "メモ",
    content_md: "原文",
    doc_status: "draft",
    doc_kind: "project_note",
    project_id: "p",
    is_pinned_context: 0,
    revision: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    base_document_id: null,
    base_document_revision: null,
    successor_document_id: null,
    latest_canonical_document_id: null,
    base_document: null,
    author: {
      type: "user",
      member_id: null,
      display_name: null,
      model_snapshot: null,
      effort_snapshot: null,
    },
    link_type: "manual",
    created_by_type: "user",
    linked_at: "2026-01-01T00:00:00Z",
  };
  let made: typeof note | null = null;
  let applyRejection = 0;
  let nextLost = false;
  let orderResult: "invalid_item" | null = null;
  let onDestination: (() => Promise<number>) | null = null;
  let narrowOrder = false,
    failPatch = false,
    failMove = false,
    loseMove = false;
  let holdingLinkRevision = false;
  const writes: string[] = [];
  const orders: Record<string, unknown>[] = [],
    applies: Record<string, unknown>[] = [],
    moves: Record<string, unknown>[] = [];
  const proposal = {
    base_list_version: mode === "n1" || mode === "n1-other" ? 7 : 0,
    target_date: mode === "n1-other" ? tomorrow : day,
    add_user_tasks: [{ item_key: "add", title: "企画案" }],
    reorder_user_tasks:
      mode === "references" || mode === "n1-other"
        ? []
        : [
            {
              item_key: "sort",
              ordered_tasks: [
                ...initial.map((r) => ({ task_id: r.id, expected_revision: r.revision })),
                { item_key: "add" },
              ],
            },
          ],
    delegate_ai_tasks: [{ item_key: "ai", title: "相談", owner_member_id: "alice" }],
    link_documents:
      mode === "references"
        ? ["far", "undated-ref"].map((task_id) => ({
            item_key: task_id,
            task: { task_id, expected_revision: 1 },
            document_id: "doc",
          }))
        : [{ item_key: "link", task: { item_key: "add" }, document_id: "doc" }],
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
    if (path === "/conversations/c/sync" || path === "/conversations/main/sync") {
      const scope = path === "/conversations/main/sync" ? "main" : "c";
      const after = Number(url.searchParams.get("after_seq"));
      const phase = landingMode;
      if (scope === "c" && mode === "landing") {
        landingReads.push({
          at: Date.now(),
          after,
          conversation: scope,
          status: phase === "offline" ? 503 : 200,
        });
        if (landingHold) await landingHold;
      }
      if (scope === "c" && phase === "offline") return ok({ error: "offline" }, 503);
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
      if (scope === "main") {
        const initial = {
          ...message,
          id: "main-history",
          conversation_id: scope,
          project_id: null,
          job_id: null,
        };
        const incoming = mainLive
          ? { ...initial, id: mainLive.id, server_seq: mainLive.seq, turn_seq: mainLive.seq }
          : null;
        const boundary = incoming?.server_seq ?? 1;
        return ok({
          conversation_id: scope,
          boundary_seq: boundary,
          applied_last_seq: boundary,
          has_more: false,
          reset_required: false,
          // Echoing the same confirmed row is deliberate; duplicate sync must not announce again.
          messages: incoming ? [initial, incoming] : [initial],
          job_snapshot: [],
          summary: { needs_attention: false, auto_progressing: false },
          thread_reply_counts: [],
        });
      }
      if (mode === "landing") {
        const unrelated = { ...message, id: "old", job_id: "different-job" };
        const target = { ...message, server_seq: 2, turn_seq: 2 };
        const resolved = phase === "success" || phase === "ordinary";
        const messages = resolved
          ? [
              unrelated,
              phase === "ordinary"
                ? {
                    ...target,
                    sender_type: "user",
                    sender_member_id: null,
                    structured_actions_json: null,
                    job_id: null,
                  }
                : target,
            ]
          : [unrelated];
        return ok({
          conversation_id: "c",
          boundary_seq: messages.length,
          applied_last_seq: messages.length,
          has_more: false,
          reset_required: false,
          messages: messages.filter((row) => row.server_seq > after),
          job_snapshot: resolved
            ? [{ ...job, turn_seq: 2, result_message_id: phase === "ordinary" ? null : "proposal" }]
            : [],
          summary: { needs_attention: false, auto_progressing: false },
          thread_reply_counts: [],
        });
      }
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
    if (path === "/tasks/undated") {
      return ok({
        tasks: rows.filter((t) => !t.scheduled_date),
        has_any_tasks: !!rows.length || mode === "other",
      });
    }
    if (path.startsWith("/tasks/dates/")) {
      const selected = path.split("/").at(-1);
      const hold = onDestination;
      if (selected === tomorrow && hold) {
        const status = await hold();
        if (status === 503) return ok({ error: "offline" }, 503);
      }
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
      if (approvalGate) await approvalGate;
      if (applyRejection) {
        const status = applyRejection;
        applyRejection = 0;
        return ok({ error: status === 401 ? "unauthenticated" : "approval_basis_invalid" }, status);
      }
      if (history.has(data.operation_id)) return ok(history.get(data.operation_id));
      const keys: string[] =
        data.selection.mode === "all"
          ? [
              ...proposal.add_user_tasks,
              ...proposal.reorder_user_tasks,
              ...proposal.delegate_ai_tasks,
              ...proposal.link_documents,
            ].map((item) => item.item_key)
          : data.selection.item_keys;
      const results = keys.map((item_key) => {
        if (item_key === "link" && rejectLinkScope)
          return { item_key, status: "invalid_item", reason: "project_mismatch" };
        if (item_key === "add") {
          if (!rows.some((r) => r.id === "new"))
            rows.push({
              ...task("new", "企画案", proposal.target_date),
              source_type: "ai_organized_approved",
            });
          if (proposal.target_date === day) version++;
          return { item_key, status: "applied", task_id: "new" };
        }
        if (mode === "references" && (item_key === "far" || item_key === "undated-ref"))
          return { item_key, status: "applied", task_id: item_key, document_id: "doc" };
        if (item_key === "sort" && orderResult) return { item_key, status: orderResult };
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
        target_date: proposal.target_date,
        list_version: proposal.target_date === day ? version : 8,
        results,
      };
      history.set(data.operation_id, result);
      if (nextLost || (mode === "lost" && applies.length === 1)) {
        nextLost = false;
        return route.abort("failed");
      }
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
    if (path === "/documents/doc") return ok({ document: note });
    if (path === "/documents/doc/task-links") return ok({ document_id: note.id, tasks: [] });
    if (path === "/tasks/candidates") return ok({ tasks: rows });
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
      return ok({ task_id: item.id, documents: linked ? [made ?? note] : [] });
    if (path.includes("/document-links")) {
      if (failLink) {
        failLink = false;
        return ok({ error: "revision_conflict" }, 409);
      }
      linked = method === "POST";
      if (path.endsWith("/create-and-link")) {
        noteCreates++;
        made = {
          ...note,
          id: String(data.document_id),
          title: String(data.title),
          content_md: String(data.content_md),
        };
        moved();
        return ok(
          {
            document: made,
            task: item,
            list_version: item.scheduled_date ? version : null,
            link: { document_id: made.id },
          },
          201,
        );
      }
      if (!holdingLinkRevision) moved();
      return ok({
        task: item,
        list_version: item.scheduled_date ? version : null,
        link: { document_id: "doc" },
        removed: true,
      });
    }
    if (method === "PATCH") {
      writes.push("PATCH " + item.id);
      if (failPatch) {
        failPatch = false;
        return ok({ error: "stale_state", current: item }, 409);
      }
      if (data.status) item.status = data.status;
      if (data.title) item.title = data.title;
      moved();
      return ok({ task: item, list_version: version });
    }
    if (path.endsWith("/move-date")) {
      moves.push(data);
      writes.push("MOVE " + item.id);
      if (failMove) {
        failMove = false;
        return ok(
          {
            error: "stale_state",
            current: { task: item, from_list_version: version, to_list_version: 8 },
          },
          409,
        );
      }
      item.scheduled_date = data.to_date;
      moved();
      if (loseMove) {
        loseMove = false;
        return route.abort("failed");
      }
      return ok({
        task: item,
        from_list_version: version,
        to_list_version: data.to_date === null ? null : 8,
      });
    }
    if (path.endsWith("/reorder")) {
      orders.push(data);
      if (narrowOrder) {
        narrowOrder = false;
        rows = [item];
        version++;
        return ok({ error: "stale_state", current: { task: item, list_version: version } }, 409);
      }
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
    tomorrow,
    writes,
    landingReads,
    landingMode: (value: typeof landingMode) => {
      landingMode = value;
    },
    holdApproval: (gate: Promise<void>) => {
      approvalGate = gate;
    },
    holdLanding: (gate: Promise<void> | null) => {
      landingHold = gate;
    },
    mainProposal: (id: string, seq: number) => {
      mainLive = { id, seq };
    },
    keepLinkRevision: () => {
      holdingLinkRevision = true;
    },
    rejectApply: (status: number) => {
      applyRejection = status;
    },
    loseApply: () => {
      nextLost = true;
    },
    invalidOrder: () => {
      orderResult = "invalid_item";
    },
    narrow: () => {
      narrowOrder = true;
    },
    rejectPatch: () => {
      failPatch = true;
    },
    rejectMove: () => {
      failMove = true;
    },
    loseMove: () => {
      loseMove = true;
    },
    addDestination: () => {
      rows.push(task("dest", "宛先の既存行", tomorrow));
    },
    holdDestination: (wait: () => Promise<number>) => {
      onDestination = wait;
    },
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
    rejectLinkScope: () => {
      rejectLinkScope = true;
    },
    failLink: () => {
      failLink = true;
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
    test("S15 refresh preserves input; destination version and open", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/tasks");
      await row(page, "a").getByText("編集").click();
      const dialog = page.getByRole("dialog", { name: "タスクを編集" }),
        title = dialog.getByLabel("タイトル", { exact: true });
      await title.fill("別原稿");
      state.other();
      await reload(page);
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
    test("T28 S15 link, unlink; create creates once after revision conflict", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/tasks");
      await row(page, "a")
        .getByRole("button", { name: /関連ノート/ })
        .click();
      await button(page, "既存ノートを紐づける").click();
      await page.getByRole("button", { name: /メモ（/ }).click();
      await button(page, "紐づける").click();
      await button(page, "解除").click();
      await expect(page.getByText("紐づけを解除しました")).toBeVisible();
      await button(page, "新規ノートを作成して紐づける").click();
      await page.getByLabel("タイトル", { exact: true }).fill("メモ");
      state.failLink();
      await button(page, "作成して紐づける").click();
      await button(page, "再読み込み").click();
      await button(page, "作成して紐づける").click();
      await expect(page.getByText("ノートを作成して紐づけました", { exact: true })).toBeVisible();
      expect(state.creates()).toBe(1);
    });
    test("T28 S16 別所属の不正項目からS18へ着地する", async ({ page }) => {
      const state = await mock(page, "partial");
      state.rejectLinkScope();
      await page.goto("/projects/p");
      await button(page, "すべて反映").click();
      await expect(page.getByText(/整理提案では同じ所属のタスクとノートのみ/)).toBeVisible();
      await page.getByRole("link", { name: "ノート詳細を開く", exact: true }).click();
      await expect(page).toHaveURL(/\/documents\/doc$/);
      await expect(page.getByRole("heading", { name: "メモ", exact: true })).toBeVisible();
    });
    test("T28 S16 所属別ノート参照を実選択するとS18へ着地する", async ({ page }) => {
      await mock(page, "references");
      await page.goto("/projects/p");
      await button(page, "すべて反映").click();
      const note = page.getByRole("link", { name: "関連ノート：メモ", exact: true }).first();
      await expect(note).toHaveAttribute("href", "/projects/p#document-doc");
      const listing = page.waitForRequest((r) => {
        const u = new URL(r.url());
        return (
          u.pathname === "/api/v1/projects/p/documents" &&
          u.searchParams.get("include_archived") === "true"
        );
      });
      await note.click();
      await listing;
      await expect(page).toHaveURL(/\/documents\/doc$/);
      await expect(page.getByRole("heading", { name: "メモ", exact: true })).toBeVisible();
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
      await page
        .getByRole("link", { name: /^タスクを確認/ })
        .first()
        .click();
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
    test("S15 stale status and partial update need explicit retry without redoing PATCH", async ({
      page,
    }) => {
      const state = await mock(page);
      await page.goto("/tasks");
      const status = page.getByLabel("原稿のステータス");
      state.rejectPatch();
      await status.selectOption("done");
      await expect(page.getByText(/タスクを保存できませんでした：stale_state/)).toBeVisible();
      await expect(status).toHaveValue("todo");
      await row(page, "a").getByRole("button", { name: "編集" }).click();
      const dialog = page.getByRole("dialog"),
        title = dialog.getByLabel("タイトル", { exact: true });
      await title.fill("部分成功");
      await dialog.getByRole("button", { name: /^カレンダー：/ }).click();
      await page.locator('[data-day="' + state.tomorrow + '"]:not([data-outside]) button').click();
      state.rejectMove();
      state.writes.length = 0;
      await button(page, "保存").click();
      await expect(page.getByText("日付以外の変更は保存済みです")).toBeVisible();
      await expect(page.getByText(/移動先の一覧が更新されました/)).toBeVisible();
      await expect(title).toHaveValue("部分成功");
      await button(page, "最新の内容を確認し、入力を維持").click();
      await button(page, "保存").click();
      await expect(button(page, "移動先を開く")).toBeVisible();
      expect(state.writes).toEqual(["PATCH a", "MOVE a", "MOVE a"]);
      expect(state.moves.map((m) => m.expected_revision)).toEqual([2, 2]);
    });
    test("S15 unknown movement missing from source does not assume success", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/tasks");
      await row(page, "a").getByRole("button", { name: "編集" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: /^カレンダー：/ }).click();
      await page.locator('[data-day="' + state.tomorrow + '"]:not([data-outside]) button').click();
      state.loseMove();
      await button(page, "保存").click();
      await expect(dialog.getByText(/移動元の日付にこのタスクはありません/)).toBeVisible();
      await expect(dialog.getByText(/保存できたか確認中/)).toBeVisible();
      await expect(button(page, "保存")).toBeDisabled();
      expect(state.moves).toHaveLength(1);
    });
    test("S15 delayed prior destination cannot unlock or replace the newer date", async ({
      page,
    }) => {
      const state = await mock(page);
      await page.goto("/tasks");
      await row(page, "a").getByRole("button", { name: "編集" }).click();
      const calendar = page.getByRole("dialog").getByRole("button", { name: /^カレンダー：/ });
      let release: (status: number) => void = () => {
        throw new Error("Missing request");
      };
      const held = new Promise<number>((resolve) => {
        release = resolve;
      });
      state.holdDestination(() => held);
      await calendar.click();
      await page.locator('[data-day="' + state.tomorrow + '"]:not([data-outside]) button').click();
      await expect(page.getByText("移動先の版を取得中")).toBeVisible();
      await expect(button(page, "保存")).toBeDisabled();
      await button(page, "日付を外す").click();
      await expect(button(page, "保存")).toBeEnabled();
      release(200);
      await button(page, "保存").click();
      await expect(button(page, "移動先を開く")).toBeVisible();
      expect(state.moves).toHaveLength(1);
      expect(state.moves[0]).toMatchObject({ to_date: null, to_list_version: null });
    });
    test("I1 refused confirmation keeps the original operation after reload", async ({ page }) => {
      const state = await mock(page, "lost");
      await page.goto("/projects/p");
      await button(page, "項目選択").click();
      await page.getByLabel("本人タスクを追加：企画案").check();
      await button(page, "選択した項目を反映").click();
      await expect(page.getByText("反映結果を確認中", { exact: true })).toBeVisible();
      state.rejectApply(401);
      await button(page, "結果を確認する").click();
      await expect(page.getByText(/操作の結果確認に失敗/)).toBeVisible();
      await expect(button(page, "項目選択")).toBeDisabled();
      await expect(button(page, "選択した項目を反映")).toHaveCount(0);
      await page.reload();
      await expect(button(page, "結果を確認する")).toBeEnabled();
      await expect(page.getByLabel("本人タスクを追加：企画案")).toBeChecked();
      await button(page, "結果を確認する").click();
      await expect(page.getByText(/今回の操作結果：反映済み 1件/)).toBeVisible();
      expect(state.applies).toHaveLength(3);
      expect(state.applies[1]).toEqual(state.applies[0]);
      expect(state.applies[2]).toEqual(state.applies[0]);
      const journal = await page.evaluate(() =>
        JSON.parse(sessionStorage.getItem("t25:organization:proposal") ?? "null"),
      );
      expect(journal.receipts).toHaveLength(1);
      expect(journal.pending).toBeNull();
    });
    test("I2 prior A success, B rejected then uncertain and replayed", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/projects/p");
      await button(page, "項目選択").click();
      await page.getByLabel("本人タスクを追加：企画案").check();
      await button(page, "選択した項目を反映").click();
      await expect(page.getByText(/今回の操作結果：反映済み 1件/)).toBeVisible();
      // Wait for the post-approval reference refresh before locating the next
      // checkbox; the mobile card reflows when the reference labels return.
      await expect(page.getByText(/企画案 .* → メモ/)).toBeVisible();
      await expect(button(page, "項目選択")).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByText(/追加は反映済みで、並び替えは未反映/)).toBeVisible();
      const delegate = page.getByLabel("AI メンバーに委任：相談");
      const entry = page
        .getByRole("region", { name: "整理案" })
        .getByRole("listitem")
        .filter({ has: delegate });
      await delegate.check();
      await expect(button(page, "項目選択")).toHaveAttribute("aria-pressed", "true");
      state.rejectApply(409);
      await button(page, "選択した項目を反映").click();
      await expect(entry.getByText("今回：開始できませんでした")).toBeVisible();
      await expect(page.getByText(/前回の確定結果：反映済み 1件/)).toBeVisible();
      await expect(entry.getByText("今回：未選択", { exact: true })).toHaveCount(0);
      await expect(delegate).toBeEnabled();
      state.loseApply();
      await button(page, "選択した項目を反映").click();
      await expect(entry.getByText("今回：結果未確認")).toBeVisible();
      expect(state.applies[1]?.operation_id).not.toBe(state.applies[0]?.operation_id);
      expect(state.applies[2]?.operation_id).not.toBe(state.applies[1]?.operation_id);
      await button(page, "結果を確認する").click();
      await expect(entry.getByText("今回：反映済み", { exact: true })).toBeVisible();
      expect(state.applies[3]).toEqual(state.applies[2]);
    });
    test("I2 invalid order does not claim list changed", async ({ page }) => {
      const state = await mock(page);
      state.invalidOrder();
      await page.goto("/projects/p");
      await button(page, "すべて反映").click();
      await expect(page.getByText("今回：項目が不正", { exact: true })).toBeVisible();
      await expect(page.getByText(/並び替えは反映されませんでした/)).toHaveCount(0);
      await expect(button(page, "修正した整理案を依頼")).toBeVisible();
    });
    test("I3 rendering past history is not a new reception", async ({ page }) => {
      await mock(page);
      await page.goto("/projects/p");
      await expect(button(page, "すべて反映")).toBeVisible();
      expect(await page.evaluate(() => sessionStorage.getItem("t25:proposal-arrived"))).toBeNull();
      await page.reload();
      await expect(button(page, "すべて反映")).toBeVisible();
      expect(await page.evaluate(() => sessionStorage.getItem("t25:proposal-arrived"))).toBeNull();
    });
    test("I4 unknown other day is not proposal day; actual undated reference lands", async ({
      page,
    }) => {
      const state = await mock(page, "references");
      await page.goto("/projects/p");
      state.offline(true); // Dated lookup unavailable; independent undated lookup succeeds.
      await button(page, "すべて反映").click();
      await expect(
        page.getByText(/対象タスクの日付・所属を確認できません（ID：far）/),
      ).toBeVisible();
      const card = page.getByRole("region", { name: "整理案" });
      const far = card
        .getByRole("listitem")
        .filter({ has: page.getByLabel("ノートを紐づける：far") });
      const undated = card
        .getByRole("listitem")
        .filter({ has: page.getByLabel("ノートを紐づける：undated-ref") });
      await expect(far.getByRole("link", { name: /タスクを確認/ })).toHaveCount(0);
      await expect(undated.getByText(/同じ名前 \/ 日付未指定/)).toBeVisible();
      await undated.getByRole("link", { name: "タスクを確認", exact: true }).click();
      await expect(page.getByRole("heading", { name: "日付未指定", exact: true })).toBeVisible();
      await expect(row(page, "undated-ref")).toBeFocused();
    });
    test("I5 old cached destination stays read only through delay and 503", async ({ page }) => {
      const state = await mock(page);
      state.addDestination();
      await page.goto("/tasks");
      await button(page, "翌日").click();
      await expect(row(page, "dest")).toBeVisible();
      await button(page, "前日").click();
      await row(page, "a").getByRole("button", { name: "編集" }).click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: /^カレンダー：/ })
        .click();
      await page.locator('[data-day="' + state.tomorrow + '"]:not([data-outside]) button').click();
      await button(page, "保存").click();
      await expect(button(page, "移動先を開く")).toBeVisible();
      let finish: (status: number) => void = () => {
        throw new Error("Missing response");
      };
      const held = new Promise<number>((resolve) => {
        finish = resolve;
      });
      state.holdDestination(() => held);
      await button(page, "移動先を開く").click();
      await expect(row(page, "dest")).toBeVisible();
      await expect(button(page, "タスクを追加")).toBeDisabled();
      await expect(row(page, "dest").getByRole("button", { name: "編集" })).toBeDisabled();
      finish(503);
      await expect(page.getByText(/最新のタスクを取得できません/)).toBeVisible();
      await expect(row(page, "dest").getByRole("combobox")).toBeDisabled();
      await expect(row(page, "dest").getByRole("button", { name: /関連ノート/ })).toBeDisabled();
      state.holdDestination(async () => 200);
      await button(page, "再取得").click();
      await expect(row(page, "a")).toBeVisible();
      await expect(row(page, "dest").getByRole("button", { name: "編集" })).toBeEnabled();
      expect(state.writes).toEqual(["MOVE a"]);
    });
    for (const scenario of ["before", "after", "before-503", "after-503", "same", "Esc", "other"]) {
      test(`N1 pending approval during drag: ${scenario}`, async ({ page }) => {
        const other = scenario === "other",
          late = scenario.startsWith("after"),
          fail = scenario.endsWith("503");
        const state = await mock(page, other ? "n1-other" : "n1");
        let release: () => void = () => {
          throw new Error("Missing gate");
        };
        state.holdApproval(
          new Promise<void>((resolve) => {
            release = resolve;
          }),
        );
        await page.goto("/projects/p");
        await button(page, "項目選択").click();
        await page.getByLabel("本人タスクを追加：企画案").check();
        await button(page, "選択した項目を反映").click();
        await expect.poll(() => state.applies.length).toBe(1);
        expect(state.applies[0]).toMatchObject({
          expected_list_version: 7,
          selection: { item_keys: ["add"] },
        });
        await page
          .getByRole("link", { name: "タスク", exact: true })
          .filter({ visible: true })
          .first()
          .click();
        const grip = button(page, "原稿を並び替え");
        await expect(grip).toBeEnabled();
        await grip.press("Space");
        await expect(grip).toHaveAttribute("aria-pressed", "true");
        const datePath = `/api/v1/tasks/dates/${state.day}`;
        let unblock: () => void = () => {
          throw new Error("Missing GET");
        };
        const gate = new Promise<void>((resolve) => {
          unblock = resolve;
        });
        if (late) {
          await page.route(
            `**${datePath}`,
            async (route) => {
              await gate;
              await route.fallback();
            },
            { times: 1 },
          );
        }
        const arrival = late
          ? page.waitForRequest((r) => new URL(r.url()).pathname === datePath)
          : page.waitForResponse((r) => new URL(r.url()).pathname === datePath);
        release();
        await arrival;
        const busy = page.getByText(/更新前の一覧を表示中/);
        if (!other) {
          await expect(busy).toBeVisible();
          if (!late) await expect(page.getByText("新しい一覧があります")).toBeVisible();
        }
        await expect(row(page, "new")).toHaveCount(0);
        await expect(grip).toHaveAttribute("aria-pressed", "true");
        await expect(button(page, "タスクを追加")).toBeDisabled();
        await page.evaluate(
          () =>
            new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            ),
        );
        if (scenario !== "same") {
          await page.keyboard.press("ArrowDown");
          await expect(row(page, "b")).toHaveAttribute("data-line", "bottom");
        }
        const reads: string[] = [];
        page.on("request", (request) => {
          const path = new URL(request.url()).pathname;
          if (request.method() === "GET" && (path === datePath || path === "/api/v1/tasks/undated"))
            reads.push(path);
        });
        const pair = ["/api/v1/tasks/undated", datePath];
        if (fail) state.offline(true);
        await page.keyboard.press(scenario === "Esc" ? "Escape" : "Enter");
        await expect(grip).not.toHaveAttribute("aria-pressed", "true");
        unblock();
        const conflict = page.getByText(
          /並び順を保存できませんでした。最新の一覧で位置を選び直して/,
        );
        if (fail) {
          await expect(page.getByText(/最新のタスクを取得できません/)).toBeVisible();
          await expect(busy).toBeVisible();
          await expect(button(page, "タスクを追加")).toBeDisabled();
          await expect(grip).toBeDisabled();
          await expect(conflict).toBeVisible();
          expect(reads.toSorted()).toEqual(pair.toSorted());
          state.offline(false);
          await button(page, "再取得").click();
        }
        if (other) {
          await expect.poll(() => state.orders.length).toBe(1);
          expect(state.orders[0]).toMatchObject({
            expected_list_version: 7,
            before_task_id: "b",
            after_task_id: "c",
          });
          await expect(page.locator("[data-task-id]").first()).toHaveAttribute("data-task-id", "b");
          await expect(row(page, "new")).toHaveCount(0);
        } else {
          if (scenario !== "same" && scenario !== "Esc") await expect(conflict).toBeVisible();
          await expect(row(page, "new")).toContainText("企画案");
          await expect(page.locator("[data-task-id]").first()).toHaveAttribute("data-task-id", "a");
        }
        await expect(busy).toHaveCount(0);
        await expect(grip).toBeEnabled();
        await expect(button(page, "タスクを追加")).toBeEnabled();
        await expect(
          row(page, "a").getByRole("button", { name: "編集", exact: true }),
        ).toBeEnabled();
        if (other || scenario === "same" || scenario === "Esc")
          await expect(conflict).toHaveCount(0);
        if (scenario === "before" || scenario === "after" || other)
          await expect(grip).toBeFocused();
        expect(reads.toSorted()).toEqual((fail ? [...pair, ...pair] : pair).toSorted());
        expect(state.orders).toHaveLength(other ? 1 : 0);
        expect(state.applies).toHaveLength(1);
      });
    }
    test("N1 pointer drop outside cancels without posting", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/tasks");
      const grip = button(page, "原稿を並び替え");
      await expect(grip).toBeEnabled();
      await grip.scrollIntoViewIfNeeded();
      const box = await grip.boundingBox();
      if (!box) throw Error("Missing handle");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 12, { steps: 3 });
      await expect(grip).toHaveAttribute("aria-pressed", "true");
      await page.mouse.move(1, 1, { steps: 10 });
      await page.mouse.up();
      await expect(grip).not.toHaveAttribute("aria-pressed", "true");
      await expect(grip).toBeEnabled();
      await expect(button(page, "タスクを追加")).toBeEnabled();
      expect(state.orders).toHaveLength(0);
    });
    test("I6 exactly one refresh after save, one after cancel, conflict keeps input", async ({
      page,
    }) => {
      const state = await mock(page);
      // Count fetch attempts before transport, including attempts aborted before routing.
      await page.addInitScript(() => {
        const fetch = window.fetch.bind(window);
        window.fetch = (input, init) => {
          const url = new URL(
            typeof input === "string" || input instanceof URL ? input : input.url,
            location.href,
          );
          if (
            (init?.method ?? "GET") === "GET" &&
            /^\/api\/v1\/tasks\/(undated$|dates\/)/.test(url.pathname)
          ) {
            document.documentElement.dataset.t25Reads =
              (document.documentElement.dataset.t25Reads ?? "") + url.pathname + "\n";
          }
          return fetch(input, init);
        };
      });
      const clear = () =>
        page.evaluate(() => {
          document.documentElement.dataset.t25Reads = "";
        });
      const reads = () =>
        page.evaluate(() =>
          (document.documentElement.dataset.t25Reads ?? "").trim().split("\n").filter(Boolean),
        );
      await page.goto("/tasks");
      await row(page, "a").getByRole("button", { name: "編集" }).click();
      await clear();
      const title = page.getByRole("dialog").getByLabel("タイトル", { exact: true });
      await title.fill("更新版");
      await button(page, "保存").click();
      await expect(row(page, "a")).toContainText("更新版");
      expect(await reads()).toEqual(["/api/v1/tasks/undated", "/api/v1/tasks/dates/" + state.day]);
      await row(page, "a").getByRole("button", { name: "編集" }).click();
      await clear();
      await button(page, "閉じる").click();
      await expect.poll(async () => (await reads()).length).toBe(2);
      await row(page, "a").getByRole("button", { name: "編集" }).click();
      state.rejectPatch();
      await title.fill("保持する入力");
      await button(page, "保存").click();
      await expect(page.getByText(/このタスクは別の操作で更新されました/)).toBeVisible();
      await expect(title).toHaveValue("保持する入力");
    });
    test("M2 last remaining row keeps focus, adding rows does not steal it", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/tasks");
      state.narrow();
      await button(page, "原稿を下へ移動").click();
      await expect(row(page, "b")).toHaveCount(0);
      await expect(row(page, "a")).toBeFocused();
      const focus = button(page, "タスクを追加");
      await focus.focus();
      state.other();
      await reload(page);
      await expect(row(page, "foreign")).toBeVisible();
      await expect(focus).toBeFocused();
    });
    test("same revision note count invalidated after link", async ({ page }) => {
      const state = await mock(page);
      state.keepLinkRevision();
      await page.goto("/tasks");
      const target = row(page, "a");
      await target.getByRole("button", { name: "関連ノート 0件", exact: true }).click();
      await button(page, "既存ノートを紐づける").click();
      await page.getByRole("button", { name: /メモ（/ }).click();
      await button(page, "紐づける").click();
      await expect(page.getByText("紐づけました", { exact: true })).toBeVisible();
      await button(page, "閉じる").click();
      await expect(
        target.getByRole("button", { name: "関連ノート 1件", exact: true }),
      ).toBeVisible();
    });
    test("A5 board opens the exact proposal without approval", async ({ page }) => {
      const state = await mock(page);
      await page.goto("/projects/p");
      await page.getByTestId("project-tab-board").click();
      await page.getByTestId("board-card-j").getByText("会話で承認を確認").click();
      await expect(page.locator('[data-proposal-heading="proposal"]')).toBeFocused();
      expect(state.applies).toHaveLength(0);
    });
    async function approval(page: Page, already = false) {
      const state = await mock(page, "landing");
      if (already) state.landingMode("success");
      await page.goto("/projects/p");
      await expect(page.locator('[data-proposal-heading="old"]')).toBeVisible();
      if (!already) await expect(page.locator('[data-proposal-heading="proposal"]')).toHaveCount(0);
      await page.getByTestId("project-tab-board").click();
      const open = page.getByTestId("board-card-j").getByText("会話で承認を確認");
      await expect(open).toBeVisible();
      return { state, open };
    }
    async function traceA5(page: Page) {
      await page.addInitScript(() => {
        const data = document;
        const read = (key: string) => data.documentElement?.getAttribute(key);
        const append = (key: string, value: unknown) => {
          const rows = JSON.parse(read(key) ?? "[]");
          data.documentElement?.setAttribute(key, JSON.stringify([...rows, value]));
        };
        const original = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const response = await original(input, init);
          const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
          if (url.includes("/conversations/c/sync"))
            append("data-a5-response", [response.status, Date.now()]);
          return response;
        };
        const labels = [
          "整理案を取得できませんでした",
          "同じ対象で再試行",
          "ボードに戻る",
          "対象の整理案を特定できませんでした",
          "整理案の対象を確認中…",
        ];
        let previous = new Set<string>();
        new MutationObserver(() => {
          const live = Array.from(
            data.querySelectorAll<HTMLElement>('[role="alert"], [role="status"]'),
          ).filter((e) => e.getClientRects().length);
          const found = new Set(
            labels.filter((label) => live.some((el) => el.textContent?.includes(label))),
          );
          for (const label of found)
            if (!previous.has(label)) append("data-a5-ui", [label, Date.now()]);
          previous = found;
        }).observe(data, { childList: true, subtree: true });
      });
    }
    async function a5Failure(page: Page, headline = "整理案を取得できませんでした") {
      const alert = page.getByRole("alert").filter({ hasText: headline });
      await expect(alert).toBeVisible({ timeout: 2800 });
      await expect(
        alert.getByRole("button", { name: "同じ対象で再試行", exact: true }),
      ).toBeVisible();
      await expect(alert.getByRole("button", { name: "ボードに戻る", exact: true })).toBeVisible();
      await expect(
        page.getByText("指定されたメッセージを取得できませんでした", { exact: true }),
      ).toHaveCount(0);
      return alert;
    }
    async function evidence(page: Page, name: string) {
      const result = await page.evaluate(() => ({
        target: Array.from(document.querySelectorAll<HTMLElement>("[data-landing-target]")).map(
          (el) => ({
            proposal: el.dataset.landingTarget,
            conversation: el.dataset.landingConversation,
            serial: el.dataset.landingGeneration,
          }),
        ),
        ui: JSON.parse(document.documentElement.getAttribute("data-a5-ui") ?? "[]"),
        responses: JSON.parse(document.documentElement.getAttribute("data-a5-response") ?? "[]"),
      }));
      await test
        .info()
        .attach(name, { body: JSON.stringify(result), contentType: "application/json" });
      return result;
    }
    function verifyLatency(
      result: Awaited<ReturnType<typeof evidence>>,
      label: string,
      serial: number,
      status: number,
    ) {
      const responses = (result.responses as [number, number][]).filter(
        ([code]) => code === status,
      );
      const marks = (result.ui as [string, number][]).filter(([name]) => name === label);
      const mark = marks[serial],
        response = responses.filter(([, at]) => !!mark && at <= mark[1]).at(-1);
      expect(mark).toBeDefined();
      expect(response).toBeDefined();
      if (mark && response) expect(mark[1] - response[1]).toBeLessThan(2800);
    }
    test("FIX2 B1 503 immediately shows each label, no extra sync on return", async ({ page }) => {
      await traceA5(page);
      const { state, open } = await approval(page);
      let release: () => void = () => {
        throw new Error("No mock gate");
      };
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      state.landingMode("offline");
      state.holdLanding(held);
      await open.click();
      await expect.poll(() => state.landingReads.at(-1)?.status).toBe(503);
      const pendingShown = await page
        .getByText("整理案の対象を確認中…", { exact: true })
        .isVisible();
      release();
      const alert = await a5Failure(page);
      expect(pendingShown).toBe(true);
      const result = await evidence(page, "A5-503-direct");
      for (const label of ["整理案を取得できませんでした", "同じ対象で再試行", "ボードに戻る"])
        verifyLatency(result, label, 0, 503);
      const count = state.landingReads.length;
      await alert.getByRole("button", { name: "ボードに戻る", exact: true }).click();
      await expect(page.getByTestId("project-tab-board")).toHaveAttribute("aria-selected", "true");
      await expect(open).toBeVisible();
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      expect(state.landingReads).toHaveLength(count);
      expect(state.applies).toHaveLength(0);
    });
    test("FIX2 B1 repeat same target 503 then 503 and return", async ({ page }) => {
      await traceA5(page);
      const { state, open } = await approval(page);
      state.landingMode("offline");
      await open.click();
      const alert = await a5Failure(page),
        count = state.landingReads.length;
      const last = state.landingReads.at(-1);
      let release: () => void = () => {
        throw new Error("No mock gate");
      };
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      state.holdLanding(held);
      await alert.getByRole("button", { name: "同じ対象で再試行", exact: true }).click();
      await expect.poll(() => state.landingReads.length).toBe(count + 1);
      const pendingShown = await page
        .getByText("整理案の対象を確認中…", { exact: true })
        .isVisible();
      release();
      await a5Failure(page);
      expect(pendingShown).toBe(true);
      expect(state.landingReads.at(-1)).toMatchObject({
        conversation: last?.conversation,
        after: last?.after,
        status: 503,
      });
      const result = await evidence(page, "A5-503-retry");
      for (const label of ["整理案を取得できませんでした", "同じ対象で再試行", "ボードに戻る"])
        verifyLatency(result, label, 1, 503);
      await alert.getByRole("button", { name: "ボードに戻る", exact: true }).click();
      await expect(page.getByTestId("project-tab-board")).toHaveAttribute("aria-selected", "true");
      await expect(open).toBeVisible();
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      expect(state.landingReads).toHaveLength(count + 1);
      expect(state.applies).toHaveLength(0);
    });
    test("FIX2 B1 503 then 200 reaches only the original proposal", async ({ page }) => {
      const { state, open } = await approval(page);
      state.landingMode("offline");
      await open.click();
      const alert = await a5Failure(page);
      state.landingMode("success");
      await alert.getByRole("button", { name: "同じ対象で再試行", exact: true }).click();
      await expect(page.locator('[data-proposal-heading="proposal"]')).toBeFocused();
      await expect(page.locator('[data-proposal-heading="old"]')).not.toBeFocused();
      await expect(alert).toHaveCount(0);
      expect(state.applies).toHaveLength(0);
    });
    test("FIX2 B1 200 missing target distinguishes unknown, never selects old", async ({
      page,
    }) => {
      await traceA5(page);
      const { state, open } = await approval(page);
      await open.click();
      await a5Failure(page, "対象の整理案を特定できませんでした");
      const result = await evidence(page, "A5-missing-200");
      verifyLatency(result, "対象の整理案を特定できませんでした", 0, 200);
      await expect(page.locator('[data-proposal-heading="old"]')).not.toBeFocused();
      await expect(page.locator('[data-proposal-heading="proposal"]')).toHaveCount(0);
      expect(state.applies).toHaveLength(0);
    });
    test("FIX2 B1 non-proposal still reaches its own job status", async ({ page }) => {
      const { state, open } = await approval(page);
      state.landingMode("ordinary");
      await open.click();
      await expect(page.getByTestId("job-status-item-j")).toBeFocused();
      await expect(page.locator('[data-proposal-heading="old"]')).not.toBeFocused();
      expect(state.applies).toHaveLength(0);
    });
    test("FIX2 B1 already fetched and applied keeps known state on same card", async ({ page }) => {
      const { state, open } = await approval(page, true);
      await page.getByTestId("project-tab-conversation").click();
      const proposal = page.locator('[data-proposal-id="proposal"]');
      await proposal.getByRole("button", { name: "すべて反映", exact: true }).click();
      await expect(proposal.getByText(/今回の操作結果：反映済み/)).toBeVisible();
      await page.getByTestId("project-tab-board").click();
      await open.click();
      await expect(page.locator('[data-proposal-heading="proposal"]')).toBeFocused();
      await expect(proposal.getByText(/反映完了/)).toBeVisible();
      expect(state.applies).toHaveLength(1); // one explicit click only
    });
    test("FIX2 B1 return while response pending never refocuses a stale request", async ({
      page,
    }) => {
      const { state, open } = await approval(page);
      let release: () => void = () => {
        throw new Error("No mock gate");
      };
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      state.landingMode("success");
      state.holdLanding(held);
      const before = state.landingReads.length;
      await open.click();
      await expect.poll(() => state.landingReads.length).toBeGreaterThan(before);
      const tab = page.getByTestId("project-tab-board");
      await tab.click();
      release();
      await expect(tab).toHaveAttribute("aria-selected", "true");
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await expect(tab).toBeFocused();
      await expect(page.locator('[data-proposal-heading="proposal"]')).not.toBeFocused();
      expect(state.applies).toHaveLength(0);
    });
    test("FIX2 I3 real incremental commit while editing and dragging, no history or duplicate", async ({
      page,
    }) => {
      const state = await mock(page);
      await page.addInitScript(() => {
        const original = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          original.call(this, key, value);
          if (this !== sessionStorage || key !== "t25:proposal-arrived") return;
          const info = JSON.parse(value);
          const rendered = Array.from(
            document.querySelectorAll<HTMLElement>("[data-proposal-id]"),
          ).some((el) => el.dataset.proposalId === info.proposal_id);
          const root = document.documentElement;
          const previous = JSON.parse(root.dataset.proposalWitnesses ?? "[]");
          root.dataset.proposalWitnesses = JSON.stringify([...previous, { ...info, rendered }]);
        };
      });
      const witnesses = () =>
        page.evaluate(() => JSON.parse(document.documentElement.dataset.proposalWitnesses ?? "[]"));
      async function showMain() {
        await page.getByTestId("open-mini-window-menu-c").click();
        await page.getByRole("menuitem", { name: "メイン会話", exact: true }).click();
        await expect(page.locator('[data-proposal-heading="main-history"]')).toBeVisible();
      }
      await page.goto("/projects/p");
      await showMain();
      expect(await witnesses()).toEqual([]);
      await page
        .getByRole("link", { name: "タスク", exact: true })
        .filter({ visible: true })
        .first()
        .click();
      await row(page, "a").getByRole("button", { name: "編集", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "タスクを編集" });
      const title = dialog.getByLabel("タイトル", { exact: true });
      await title.fill("消さない入力");
      state.mainProposal("incoming-edit", 2);
      await reload(page);
      await expect(
        dialog.getByText("整理案が届きました。会話で確認できます", { exact: true }),
      ).toBeVisible();
      await expect(title).toHaveValue("消さない入力");
      await expect(title).toBeFocused();
      expect(await witnesses()).toEqual([
        {
          proposal_id: "incoming-edit",
          conversation_id: "main",
          at: expect.any(Number),
          rendered: false,
        },
      ]);
      await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
      const grip = page.getByRole("button", { name: "原稿を並び替え", exact: true });
      await grip.press("Space");
      await expect(grip).toHaveAttribute("aria-pressed", "true");
      state.mainProposal("incoming-drag", 3);
      await reload(page);
      await expect(
        page.getByText("整理案が届きました。会話で確認できます", { exact: true }),
      ).toBeVisible();
      await expect(grip).toHaveAttribute("aria-pressed", "true");
      await page.keyboard.press("Escape");
      await expect(grip).not.toHaveAttribute("aria-pressed", "true");
      await expect(
        page.getByText("整理案が届きました。会話で確認できます", { exact: true }),
      ).toHaveCount(0);
      const wire = await page.evaluate(() => sessionStorage.getItem("t25:proposal-arrived"));
      await reload(page); // same cursor, reports the same message again
      await expect(page.locator('[data-proposal-heading="incoming-drag"]')).toBeAttached();
      expect(await witnesses()).toHaveLength(2);
      expect(state.orders).toHaveLength(0);
      expect(state.applies).toHaveLength(0);
      await page.goto("/projects/p"); // reinitializes the document, not sessionStorage
      await showMain();
      expect(await witnesses()).toEqual([]);
      expect(await page.evaluate(() => sessionStorage.getItem("t25:proposal-arrived"))).toBe(wire);
    });
  });
}
