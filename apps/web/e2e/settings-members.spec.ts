import { expect, type Page, test } from "@playwright/test";

const at = "2026-12-17T00:00:00.000Z";
const later = "2026-12-17T00:02:00.000Z";
const project = {
  id: "p",
  name: "開発",
  status: "active",
  sort_order: 1,
  description: "",
  created_at: at,
  updated_at: at,
};
const p = {
  id: "ai",
  provider_key: "codex",
  display_name: "AI",
  adapter_type: "codex_exec",
  is_enabled: 1,
  supports_model_selection: 1,
  supports_effort_selection: 1,
  supports_custom_prompt: 1,
  supports_usage_reporting: 1,
  supports_server_session: 0,
  supports_file_injection: 0,
  supports_streaming: 0,
  observed_model_only: 0,
  capabilities_meta_json: null,
  updated_at: at,
  member_count: 3,
  models: [
    {
      model_slug: "one",
      display_name: "One",
      allowed_efforts_json: ["low", "high"],
      is_default: 1,
      is_enabled: 1,
      sort_order: 1,
    },
  ],
  jobs: { queued: 0, running: 0 },
};
const muse = {
  ...p,
  id: "muse",
  provider_key: "muse_gadget",
  display_name: "Muse",
  adapter_type: "muse_gadget",
  supports_model_selection: 0,
  supports_effort_selection: 0,
  supports_custom_prompt: 0,
  supports_usage_reporting: 0,
  observed_model_only: 1,
  member_count: 0,
  models: [],
};
const settings = {
  model: "one",
  effort: null,
  custom_prompt: null,
  adjustments: [],
  config_hash: "0".repeat(64),
};
function create(id: string, name: string) {
  return {
    id,
    name,
    provider_id: "ai",
    provider_display_name: "AI",
    role_title: "",
    icon_preset_id: null,
    default_model: null,
    default_effort: null,
    default_custom_prompt: null,
    is_archived: 0,
    created_at: at,
    updated_at: at,
    effective_settings: settings,
    capabilities: p,
    jobs: p.jobs,
    rpg_level: 1,
    rpg_exp: 0,
    rpg_frame_tier: "bronze",
    completed_tasks_count: 0,
    created_docs_count: 0,
    total_active_sec: 0,
  };
}
function assignment(member: ReturnType<typeof create>, sort_order: number) {
  return {
    id: "r" + member.id,
    member_id: member.id,
    project_id: "p",
    sort_order,
    member,
    is_active: 1,
    override_model: null,
    override_effort: null,
    override_custom_prompt: null,
    project_prompt_append: null,
    updated_at: at,
    created_at: at,
    effective_settings: settings,
    can_nominate: true,
    nomination_reasons: [],
  };
}
type Options = {
  job?: boolean;
  scrollRows?: boolean;
  knownUnknown?: "restore-unapplied" | "restore-applied" | "edit-unapplied" | "edit-applied";
  customCombination?: "append" | "override" | "both";
  failRead?: boolean;
  stale?: boolean;
  conflict?: boolean;
  reject?: boolean;
  noAck?: boolean;
  forbid?: boolean;
  expired?: boolean;
  staleMember?: boolean;
  already?: boolean;
  missProject?: boolean;
  unavailable?: boolean;
  dropped?: boolean;
  blocked?: boolean;
  partialUnknown?: boolean;
  expiredPath?: string;
  committedNoAck?: boolean;
  serverDrops?: boolean;
  unrecognizedDrop?: boolean;
  jobStatus?: "queued" | "running" | "handoff";
  cancelMode?: "claim" | "unknown";
  staleArchive?: boolean;
  failAfterStale?: boolean;
};
async function install(page: Page, opts: Options = {}) {
  const current = { ...p },
    first = create("a", "あお"),
    second = create("b", "しろ");
  const directory = [first, second, create("c", "しま")],
    rows = [assignment(first, 0), { ...assignment(second, 1), is_active: 0 }];
  const writes: { path: string; data: Record<string, unknown> }[] = [];
  let reads = 0;
  // 画面の初回取得は実フレームでは複数回走るため、回数ではなく状態で応答を切り替える。
  const state = {
    failRead: !!opts.failRead,
    jobActive: !!opts.job || !!opts.jobStatus,
    failMembers: false,
    failAssignments: false,
    failDetail: false,
    requested: false,
    jobStatus: opts.jobStatus ?? "handoff",
    cancelDone: false,
    jobDetailReads: 0,
    knownDetail: "ok" as "ok" | "fail" | "wrong",
    knownReads: 0,
    recoveredReason: false,
    failAfterActive: false,
    assignmentView: "normal" as "normal" | "old" | "conflict",
    promptVerdict: "dropped" as "dropped" | "kept" | "silent-null",
  };
  const droppedRow = rows[1];
  if (opts.knownUnknown?.startsWith("restore")) first.is_archived = 1;
  if (opts.customCombination && droppedRow) {
    Object.assign(droppedRow, {
      override_custom_prompt: opts.customCombination === "append" ? null : "旧上書き",
      project_prompt_append: opts.customCombination === "override" ? null : "旧追加",
    });
  }
  if (opts.dropped && droppedRow)
    Object.assign(droppedRow, { project_prompt_append: "保存中の追加指示" });
  if (opts.committedNoAck) {
    directory.push(
      { ...create("taken", "同名候補"), role_title: "先にいた行" },
      { ...create("arch", "過去"), is_archived: 1 },
    );
  }
  if (opts.serverDrops && droppedRow) {
    Object.assign(second, { default_model: "one" });
    Object.assign(droppedRow, {
      override_effort: "high",
      effective_settings: { ...settings, effort: "high" },
    });
  }
  if (opts.unavailable)
    Object.assign(first, {
      default_model: "old",
      effective_settings: {
        ...settings,
        adjustments: [{ field: "model", reason: "model_unavailable", savedValue: "old" }],
      },
    });
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request(),
      u = new URL(req.url()),
      path = u.pathname.slice(8),
      read = req.method() === "GET";
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    const data = (req.postData() ? req.postDataJSON() : {}) as Record<string, unknown>;
    if (!read) writes.push({ path, data });
    if (!read && path === opts.expiredPath && data.is_archived !== 1) return send({}, 401);
    if (path === "me") return send({ appUserId: "app-user-1" });
    if (path === "runner/status")
      return send({ judged_at: new Date().toISOString(), online_window_sec: 150, runners: [] });
    if (path === "projects")
      return send({
        projects: [project, { ...project, id: "old", name: "保存", status: "archived" }],
      });
    if (path === "projects/p") return send(project);
    if (path === "projects/old")
      return send({ ...project, id: "old", name: "保存", status: "archived" });
    if (path === "conversations/main" || path === "conversations/cv") {
      const main = path === "conversations/main";
      return send({
        id: main ? "main" : "cv",
        scope_type: main ? "main" : "project_stream",
        project_id: main ? null : "p",
        title: "開発",
        is_archived: 0,
        created_at: at,
        updated_at: at,
        project_status: main ? null : "active",
        project_is_archived: false,
        reply_count: 0,
        last_server_seq: 0,
        last_turn_seq: 0,
        parent_conversation_id: null,
        root_message_id: null,
        last_message_at: null,
      });
    }
    if (path === "projects/old/members")
      return opts.missProject ? send({}, 503) : send({ assignments: [] });
    if (path === "projects/p/board")
      return send({
        project,
        generated_at: at,
        action_required_total: 0,
        commander: null,
        columns: [],
      });
    if (path === "conversations")
      return send({
        conversations: [
          {
            id: "cv",
            scope_type: "project_stream",
            project_id: "p",
            title: "開発",
            is_archived: 0,
            created_at: at,
            updated_at: at,
            project_status: "active",
            project_is_archived: false,
            reply_count: 0,
            last_server_seq: 0,
            last_turn_seq: 0,
            parent_conversation_id: null,
            root_message_id: null,
            last_message_at: null,
          },
        ],
      });
    if (path.startsWith("conversations/cv/sync"))
      return send({
        conversation_id: "cv",
        boundary_seq: 0,
        applied_last_seq: null,
        has_more: false,
        reset_required: false,
        messages: [],
        job_snapshot: [],
        summary: { needs_attention: false, auto_progressing: false },
        thread_reply_counts: [],
      });
    if (path === "providers")
      return send({
        providers: [
          current,
          muse,
          ...(opts.serverDrops || opts.customCombination
            ? [{ ...p, id: "ai2", display_name: "別AI" }]
            : []),
        ],
      });
    const job = {
      id: "j",
      title: "保護対象",
      project_name: null,
      target_member_name: "あお",
      status: state.jobStatus,
      created_at: at,
      started_at: state.jobStatus === "queued" ? null : at,
    };
    if (path.endsWith("/protection-jobs")) {
      reads++;
      if (state.failRead) return send({}, 500);
      const active = state.jobActive;
      if (opts.scrollRows) {
        const remaining = Array.from({ length: 24 }, (_, i) => ({
          ...job,
          id: "keep-" + i,
          title: "維持行 " + i,
          status: "queued",
          started_at: null,
        }));
        return send({
          counts: { queued: remaining.length, working: active ? 1 : 0 },
          jobs: [...remaining.slice(0, 12), ...(active ? [job] : []), ...remaining.slice(12)],
        });
      }
      return send({
        counts: {
          queued: active && state.jobStatus === "queued" ? 1 : 0,
          working: active && state.jobStatus !== "queued" ? 1 : 0,
        },
        jobs: active ? [job] : [],
      });
    }
    if (path === "jobs/j/cancel") {
      state.cancelDone = true;
      if (opts.cancelMode === "unknown") {
        state.failDetail = true;
        return route.abort();
      }
      if (opts.cancelMode === "claim") {
        state.jobStatus = "running";
        return send({ id: "j", job_id: "j", status: "running", cancel_requested: false });
      }
      if (state.jobStatus === "queued") {
        state.jobActive = false;
        return send({ id: "j", job_id: "j", status: "cancelled", cancel_requested: false });
      }
      state.requested = true;
      return send({ id: "j", job_id: "j", status: state.jobStatus, cancel_requested: true });
    }
    if (path === "jobs/j") {
      state.jobDetailReads++;
      if (state.failDetail) return send({}, 503);
      return send({
        job: {
          ...job,
          status: state.jobActive ? job.status : "cancelled",
          status_label: job.status === "queued" ? "待機中" : "作業中",
          job_type: "chat_reply",
          target_member_id: "a",
          provider_id: "ai",
          updated_at: at,
          cancel_requested: state.requested,
          timing: { started_at: at },
        },
        related_tasks: [],
        related_notes: [],
        arrival_history: [],
        successor_jobs: [],
      });
    }
    if (path === "providers/ai/enabled") {
      if (opts.already) {
        current.is_enabled = 0;
        current.updated_at = later;
        return send({ error: "stale_state", current }, 409);
      }
      if (opts.stale && current.updated_at === at) {
        if (opts.failAfterStale) state.failRead = true;
        current.updated_at = later;
        return send({ error: "stale_state", current }, 409);
      }
      current.is_enabled = 0;
      return send({ is_enabled: 0, updated_at: later });
    }
    if (path === "members") {
      if (opts.forbid) return send({}, 403);
      if (read && state.failMembers) return send({}, 503);
      if (read)
        return send({
          members: directory.filter(
            (m) =>
              (u.searchParams.get("include_archived") === "1" || !m.is_archived) &&
              m.name.includes(u.searchParams.get("q") ?? ""),
          ),
        });
      if (opts.expired) return send({}, 401);
      if (opts.noAck) return route.abort();
      const created = Object.assign(create("d", "新"), data);
      directory.push(created);
      if (opts.committedNoAck) return route.abort();
      return send(created, 201);
    }
    const [, mid, op] = path.split("/");
    const m = directory.find((item) => item.id === mid);
    if (path.startsWith("members/") && m) {
      if (read) {
        if (m.id === "a") {
          state.knownReads++;
          if (state.knownDetail === "fail") return send({}, 503);
          if (state.knownDetail === "wrong") return send({ ...m, id: "unexpected" });
        }
        return send(opts.staleMember ? { ...m, updated_at: later } : m);
      }
      if (opts.knownUnknown && mid === "a" && (op === "archive" || !op)) {
        if (opts.knownUnknown.endsWith("-applied")) Object.assign(m, data, { updated_at: later });
        return route.abort();
      }
      if (op === "archive" && opts.staleArchive && m.updated_at === at) {
        m.updated_at = later;
        if (opts.failAfterStale) state.failRead = true;
        return send({ error: "stale_state", current: m }, 409);
      }
      if (op === "switch-provider") {
        if (opts.customCombination) {
          const line = rows[1];
          if (!line) throw Error("missing test assignment");
          const edits = (data.assignment_updates as Partial<typeof line>[] | undefined)?.[0];
          const proposed = { ...line, ...edits };
          const text =
            [proposed.override_custom_prompt, proposed.project_prompt_append]
              .filter((x) => x != null)
              .join("\n\n") || null;
          return send({
            applied: !!data.confirm,
            member_dropped: [],
            impact: [
              {
                project_member_id: line.id,
                project_id: line.project_id,
                is_active: line.is_active,
                effective_settings: {
                  ...settings,
                  custom_prompt: state.promptVerdict === "kept" ? text : null,
                },
                dropped:
                  state.promptVerdict === "dropped"
                    ? [{ field: "custom_prompt", reason: "unsupported" }]
                    : [],
              },
            ],
          });
        }
        if (data.confirm)
          Object.assign(m, data, {
            provider_display_name: opts.serverDrops ? "別AI" : "Muse",
            capabilities: opts.serverDrops ? p : muse,
          });
        return send({
          impact: rows
            .filter((r) => r.member_id === mid)
            .map((r) => ({
              project_id: r.project_id,
              project_member_id: r.id,
              is_active: r.is_active,
              effective_settings: { ...settings, model: null },
              dropped: opts.serverDrops
                ? [
                    {
                      field: opts.unrecognizedDrop ? "unrecognized" : "effort",
                      reason: "unsupported",
                    },
                  ]
                : [],
            })),
          member_dropped:
            opts.serverDrops && data.default_model === null
              ? [{ field: "model", reason: "not_set" }]
              : [],
          applied: !!data.confirm,
        });
      }
      Object.assign(m, data, { updated_at: later });
      return send(m);
    }
    if (path === "projects/p/members" && read) {
      const assignments = rows.map((row) => {
        if (row.id !== "rb" || !state.recoveredReason) return row;
        return {
          ...row,
          effective_settings: settings,
          member: { ...row.member, name: "新表示名" },
          ...(state.assignmentView === "old" ? { updated_at: at } : {}),
          ...(state.assignmentView === "conflict" ? { project_prompt_append: "食い違い" } : {}),
        };
      });
      return state.failAssignments ? send({}, 503) : send({ assignments });
    }
    if (path === "projects/p/members/new" || path === "projects/p/members") {
      const fresh = path.endsWith("/new");
      if (fresh && opts.reject)
        return send(
          {
            error: "validation_error",
            details: [{ field: "name", reason: "expected_nonempty_string" }],
          },
          400,
        );
      const member = fresh
        ? Object.assign(create("e", "新"), data)
        : directory.find((v) => v.id === data.member_id);
      if (!member) return send({}, 404);
      if (fresh) directory.push(member);
      const a = assignment(member, rows.length);
      rows.push(a);
      return send(a, 201);
    }
    if (path === "projects/p/members/reorder") {
      if (opts.conflict)
        return send(
          {
            error: "validation_error",
            details: [{ field: "order", reason: "expected_all_active_assignment_ids" }],
          },
          400,
        );
      const order = data.order as string[];
      for (const r of rows) if (r.is_active) r.sort_order = order.indexOf(r.id);
      rows.sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
      return send({ order });
    }
    if (path.startsWith("projects/p/members/")) {
      const line = rows.find((r) => r.id === path.split("/")[3]);
      if (line) {
        if (opts.partialUnknown && data.is_active === 1) return route.abort();
        if (opts.blocked && !state.recoveredReason && data.is_active === 1) {
          Object.assign(line, {
            updated_at: later,
            effective_settings: {
              ...settings,
              adjustments: [{ field: "model", reason: "model_unavailable", savedValue: "one" }],
            },
          });
          return send({ ...line, is_active: 0, reactivated: false });
        }
        Object.assign(line, data, { updated_at: later });
        if (state.failAfterActive && data.is_active === 1) state.failAssignments = true;
        return send(line);
      }
    }
    return send({}, 404);
  });
  return { writes, reads: () => reads, state };
}
async function openProject(page: Page, id = "p") {
  await page.goto("/projects/" + id);
  await page.getByTestId("project-tab-members").click();
  await expect(page.getByTestId("screen-s6")).toBeVisible();
}
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
for (const [device, viewport] of [
  ["PC", { width: 1280, height: 800 }],
  ["Android", { width: 360, height: 740 }],
] as const) {
  test.describe("T-26 " + device, () => {
    test.use({ viewport });
    test("M-03/M-04: S4 初回失敗→再取得・古い版の拒否から再確認", async ({ page }) => {
      const mock = await install(page, { failRead: true, stale: true });
      await page.goto("/settings/providers/ai/disable");
      const confirm = button(page, "この接続を無効にする");
      await expect(confirm).toBeDisabled();
      await expect(page.getByText("対象ジョブを取得できませんでした")).toBeVisible();
      mock.state.failRead = false;
      await button(page, "再取得").click();
      await expect(page.getByText(/現在、受付済み/)).toBeVisible();
      await expect(page.getByText(/件数は .* 時点の値です/)).toBeVisible();
      await confirm.click();
      await expect(page.getByText(/確認画面を開いた後に状態が変更/)).toBeVisible();
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await expect(page).toHaveURL(/\/settings$/);
      expect(
        mock.writes
          .filter((w) => w.path === "providers/ai/enabled")
          .map((w) => w.data.expected_updated_at),
      ).toEqual([at, later]);
    });
    test("FIX I5 R2-4 S4→S13→S4 非ゼロの同一スクロール領域を維持", async ({ page }) => {
      const mock = await install(page, { job: true, scrollRows: true });
      await page.goto("/settings/providers/ai/disable");
      await expect(page.getByText(/作業中：1件/)).toBeVisible();
      await expect.poll(() => mock.state.jobDetailReads).toBeGreaterThan(0);
      const target = page
        .getByRole("listitem")
        .filter({ has: page.getByRole("heading", { name: "保護対象", exact: true }) });
      const detail = target.getByRole("button", { name: "ジョブ詳細" });
      const before = await detail.evaluate((el) => {
        el.scrollIntoView({ block: "center" });
        let node = el.parentElement;
        while (
          node &&
          !(
            node.scrollHeight > node.clientHeight &&
            /auto|scroll/.test(getComputedStyle(node).overflowY)
          )
        )
          node = node.parentElement;
        const owner = node ?? document.scrollingElement;
        if (!(owner instanceof HTMLElement)) throw Error("scroll owner missing");
        owner.dataset.fix2ScrollOwner = "before";
        return { top: owner.scrollTop, url: location.href };
      });
      expect(before.top).toBeGreaterThan(32);
      await detail.click();
      await expect(page.getByTestId("s13-job-j")).toBeVisible();
      await expect.poll(() => mock.state.jobDetailReads).toBeGreaterThan(1);
      mock.state.jobActive = false;
      const reads = mock.reads();
      await button(page, "遷移元へ戻る").click();
      await expect(page.getByText(/作業中：0件/)).toBeVisible();
      await expect(target).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "維持行 23", exact: true })).toBeVisible();
      expect(mock.reads()).toBeGreaterThan(reads);
      await expect(page).toHaveURL(before.url);
      const owner = page.locator('[data-fix2-scroll-owner="before"]');
      await expect(owner).toHaveCount(1);
      const after = await owner.evaluate((el) => ({
        top: el.scrollTop,
        max: el.scrollHeight - el.clientHeight,
        sameScreen:
          el.contains(document.querySelector('[data-testid="screen-s4"]')) ||
          !!el.closest('[data-testid="screen-s4"]'),
      }));
      expect(after.sameScreen).toBe(true);
      expect(after.max).toBeGreaterThanOrEqual(before.top - 2);
      expect(after.top).toBeGreaterThan(32);
      expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2);
      expect(mock.writes.filter((w) => w.path.endsWith("/cancel"))).toEqual([]);
    });
    test("M-02: 同じ接続に登録・編集・アイコン変更・差し替え・アーカイブ・復帰", async ({
      page,
    }) => {
      const mock = await install(page);
      await page.goto("/settings/members");
      await button(page, "新しいメンバーを作成").click();
      await page.getByLabel("名前", { exact: true }).fill("みどり");
      await page.getByLabel("接続先", { exact: true }).selectOption("muse");
      await expect(page.getByLabel("既定モデル", { exact: true })).toBeDisabled();
      await page.getByLabel("接続先", { exact: true }).selectOption("ai");
      await page.getByLabel("既定モデル", { exact: true }).selectOption("one");
      await page.getByLabel("既定推論レベル", { exact: true }).selectOption("high");
      await page.getByLabel("既定カスタムプロンプト", { exact: true }).fill("一行目\n二行目");
      await button(page, "作成する").click();
      const row = page.getByTestId("member-d");
      await expect(row).toContainText("みどり");
      expect(mock.writes.find((w) => w.path === "members")?.data).toMatchObject({
        name: "みどり",
        provider_id: "ai",
        default_model: "one",
        default_effort: "high",
        default_custom_prompt: "一行目\n二行目",
      });
      await row.getByRole("button", { name: "編集" }).click();
      await expect(page.getByRole("radio")).toHaveCount(13);
      await page.getByRole("radio").first().press("ArrowRight");
      await expect(page.getByRole("radio").nth(1)).toHaveAttribute("aria-checked", "true");
      await button(page, "保存する").click();
      await row.getByRole("button", { name: "編集" }).click();
      await button(page, "接続先を差し替える").click();
      await page.getByLabel("切替先接続").selectOption("muse");
      const apply = button(page, "接続先を差し替えて一括保存");
      await expect(apply).toBeDisabled();
      const approvals = page.getByRole("dialog").getByRole("checkbox");
      await expect(approvals).toHaveCount(3);
      for (let i = 0; i < 3; i++) {
        await expect(apply).toBeDisabled();
        await approvals.nth(i).check();
      }
      await apply.click();
      await expect(row).toContainText("Muse");
      await row.getByRole("link", { name: "アーカイブ" }).click();
      await button(page, "このメンバーをアーカイブする").click();
      await button(page, "アーカイブ済み").click();
      await row.getByRole("button", { name: "復帰" }).click();
      await button(page, "復帰する").click();
      await expect(row.getByRole("button", { name: "編集" })).toBeVisible();
      expect(mock.writes.find((w) => w.path === "members/d")?.data.icon_preset_id).toBeTruthy();
      expect(
        mock.writes.filter((w) => w.path === "members/d/archive").map((w) => w.data.is_archived),
      ).toEqual([1, 0]);
    });
    test("検索と絞り込み・作成結果不明は再取得で成功にしない", async ({ page }) => {
      const mock = await install(page, { noAck: true });
      await page.goto("/settings/members");
      await page.getByPlaceholder("メンバー名で検索").fill("しろ");
      await expect(page.getByTestId("member-a")).toHaveCount(0);
      await page.getByLabel("接続先絞り込み").selectOption("muse");
      await expect(page.getByText(/条件に一致する/)).toBeVisible();
      await button(page, "条件を解除").click();
      await button(page, "新しいメンバーを作成").click();
      await page.getByLabel("名前", { exact: true }).fill("しろ");
      await page.getByLabel("接続先", { exact: true }).selectOption("ai");
      await button(page, "作成する").click();
      await button(page, "最新の一覧を確認する").click();
      await expect(page.getByText(/同名の行だけでは/)).toBeVisible();
      await expect(page.getByLabel("名前", { exact: true })).toHaveValue("しろ");
      expect(mock.writes.filter((x) => x.path === "members")).toHaveLength(1);
    });
    test("M-03: S6 同時作成の拒否は入力と理由を保持", async ({ page }) => {
      await install(page, { reject: true });
      await openProject(page);
      await button(page, "このプロジェクトで新規作成").click();
      await page.getByLabel("名前", { exact: true }).fill("途中");
      await page.getByLabel("接続先", { exact: true }).selectOption("ai");
      await button(page, "作成して配属する").click();
      await expect(page.getByText(/空欄にできない項目があります/)).toBeVisible();
      await expect(page.getByLabel("名前", { exact: true })).toHaveValue("途中");
    });
    test("S6 名鑑3状態・初回配属・調整・解除・復帰・新規・上下・ドラッグ", async ({ page }) => {
      const mock = await install(page);
      await openProject(page);
      await button(page, "名鑑から呼ぶ").click();
      const modal = page.getByRole("dialog");
      for (const v of ["配属済み", "解除済み（設定保持あり）", "未配属"])
        await expect(modal).toContainText(v);
      await button(page, "選択").click();
      await button(page, "配属する").click();
      const row = page.getByTestId("assignment-rc");
      await row.getByRole("button", { name: "調整" }).click();
      await page.getByLabel("追加指示", { exact: true }).fill("追記");
      await button(page, "調整を保存する").click();
      await expect(row).toContainText("追加指示あり");
      await row.getByRole("button", { name: "配属を解除" }).click();
      await button(page, "配属を解除する").click();
      await button(page, "解除済みの配属").click();
      await row.getByRole("button", { name: "再配属（再有効化）" }).click();
      await expect(page.getByLabel("追加指示", { exact: true })).toHaveValue("追記");
      await button(page, "以前の設定で再配属する").click();
      const up = button(page, "しまを上へ移動");
      await up.click();
      await expect(button(page, "しまを下へ移動")).toBeFocused();
      const grip = button(page, "しまを並び替え");
      const target = button(page, "あおを並び替え");
      await target.scrollIntoViewIfNeeded();
      await grip.scrollIntoViewIfNeeded();
      const a = await grip.boundingBox(),
        b = await target.boundingBox();
      if (!a || !b) throw Error("grip");
      await page.mouse.move(a.x + 10, a.y + 10);
      await page.mouse.down();
      await page.mouse.move(a.x + 10, a.y + 22, { steps: 4 });
      await page.mouse.move(b.x + 10, b.y + 15, { steps: 10 });
      await page.mouse.up();
      await expect
        .poll(() => mock.writes.filter((w) => w.path.endsWith("/reorder")).map((w) => w.data.order))
        .toEqual([
          ["rc", "ra"],
          ["ra", "rc"],
        ]);
      await button(page, "このプロジェクトで新規作成").click();
      await page.getByLabel("名前", { exact: true }).fill("しん");
      await page.getByLabel("接続先", { exact: true }).selectOption("ai");
      await button(page, "作成して配属する").click();
      await expect(page.getByTestId("assignment-re")).toContainText("しん");
    });
    test("S6 集合不一致では楽観順を戻して警告", async ({ page }) => {
      await install(page, { conflict: true });
      await openProject(page);
      await button(page, "名鑑から呼ぶ").click();
      await button(page, "選択").click();
      await button(page, "配属する").click();
      await button(page, "しまを上へ移動").click();
      await expect(page.getByText(/編成が更新されたため/)).toBeVisible();
      await expect(button(page, "あおを上へ移動")).toBeDisabled();
    });
    test("S6 アーカイブ済みは閲覧専用", async ({ page }) => {
      await install(page);
      await openProject(page, "old");
      await expect(button(page, "名鑑から呼ぶ")).toBeDisabled();
      await expect(button(page, "このプロジェクトで新規作成")).toBeDisabled();
    });
    test("S4 最新が既に無効なら確定を隠す", async ({ page }) => {
      const mock = await install(page, { already: true });
      await page.goto("/settings/providers/ai/disable");
      await button(page, "この接続を無効にする").click();
      await expect(page.getByText(/現在：無効/)).toBeVisible();
      await expect(button(page, "この接続を無効にする")).toHaveCount(0);
      expect(mock.writes.filter((x) => x.path === "providers/ai/enabled")).toHaveLength(1);
    });
    test("401 は入力を維持し、再ログインは自動で行わない", async ({ page }) => {
      await install(page, { expired: true });
      await page.goto("/settings/members");
      await button(page, "新しいメンバーを作成").click();
      await page.getByLabel("名前", { exact: true }).fill("未保存");
      await page.getByLabel("接続先", { exact: true }).selectOption("ai");
      await button(page, "作成する").click();
      await expect(page.getByRole("link", { name: "再ログイン" })).toBeVisible();
      await expect(page.getByLabel("名前", { exact: true })).toHaveValue("未保存");
      await expect(button(page, "作成する")).toBeDisabled();
    });
    test("S5 差し替え再検証で解除済みの追加指示も本人が明示してクリア", async ({ page }) => {
      const mock = await install(page, { dropped: true });
      await page.goto("/settings/members");
      await page.getByTestId("member-b").getByRole("button", { name: "編集" }).click();
      await button(page, "接続先を差し替える").click();
      await page.getByLabel("切替先接続").selectOption("muse");
      await expect(page.getByText(/保存中の追加指示/)).toBeVisible();
      const apply = button(page, "接続先を差し替えて一括保存");
      await expect(apply).toBeDisabled();
      await page.getByLabel("開発 追加指示の対応").selectOption("clear");
      await apply.click();
      await expect(page.getByTestId("member-b")).toContainText("Muse");
      expect(
        mock.writes.filter((x) => x.data.confirm).map((x) => x.data.assignment_updates),
      ).toEqual([[{ project_member_id: "rb", project_prompt_append: null }]]);
    });
    test("S5 保存直前の版不一致では差し替えを送らない", async ({ page }) => {
      const mock = await install(page, { staleMember: true });
      await page.goto("/settings/members");
      await page.getByTestId("member-c").getByRole("button", { name: "編集" }).click();
      await button(page, "接続先を差し替える").click();
      await page.getByLabel("切替先接続").selectOption("muse");
      await button(page, "接続先を差し替えて一括保存").click();
      await expect(page.getByText(/別の操作で状態が変更/)).toBeVisible();
      expect(mock.writes.filter((x) => x.data.confirm)).toHaveLength(0);
    });
    test("S5 要調整を明示し、保存後の取得失敗で影響なしとしない", async ({ page }) => {
      await install(page, { missProject: true, unavailable: true });
      await page.goto("/settings/members");
      const row = page.getByTestId("member-a");
      await expect(row).toContainText("要調整");
      await expect(row).toContainText("配属先：取得できません");
      await row.getByRole("button", { name: "編集" }).click();
      await page.getByLabel("既定モデル", { exact: true }).selectOption("one");
      await button(page, "保存する").click();
      await expect(page.getByText(/影響を確認できませんでした/)).toBeVisible();
    });
    test("S6 再有効化の最終応答が blocked なら解除のまま理由表示", async ({ page }) => {
      await install(page, { blocked: true });
      await openProject(page);
      await button(page, "解除済みの配属").click();
      await button(page, "再配属（再有効化）").click();
      await button(page, "以前の設定で再配属する").click();
      await expect(page.getByText(/再配属されていません/)).toBeVisible();
      await expect(button(page, "設定を更新して再配属する")).toBeDisabled();
      await expect(page.getByRole("dialog")).toContainText("要調整");
    });

    for (const edit of [false, true]) {
      test("FIX I1 blocked 後の再表示 " + (edit ? "PATCHあり" : "PATCHなし"), async ({ page }) => {
        const mock = await install(page, { blocked: true });
        await openProject(page);
        await button(page, "解除済みの配属").click();
        await button(page, "再配属（再有効化）").click();
        if (edit) await page.getByLabel("追加指示", { exact: true }).fill("新しい保存値");
        await button(page, edit ? "設定を更新して再配属する" : "以前の設定で再配属する").click();
        const modal = page.getByRole("dialog");
        await expect(modal.getByText(/再配属されていません/)).toBeVisible();
        if (edit) await expect(modal.getByText(/設定は保存済み/)).toBeVisible();
        await button(page, "キャンセル").click();
        const row = page.getByTestId("assignment-rb");
        await expect(row).toContainText("要調整");
        await button(page, "名鑑から呼ぶ").click();
        const candidate = modal.getByRole("button", { name: "再配属（再有効化）", exact: true });
        await candidate.click();
        await expect(page.getByLabel("追加指示", { exact: true })).toHaveValue(
          edit ? "新しい保存値" : "",
        );
        await expect(modal).toContainText("要調整");
        await expect(modal).toContainText(later);
        await page.getByLabel("追加指示", { exact: true }).fill("再調整");
        await button(page, "設定を更新して再配属する").click();
        await expect(modal.getByText(/再配属されていません/)).toBeVisible();
        await expect
          .poll(() =>
            mock.writes
              .filter((x) => x.path === "projects/p/members/rb/active")
              .map((x) => x.data.expected_updated_at),
          )
          .toEqual([edit ? later : at, later]);
      });
    }
    test("FIX I1 M1 PATCHだけ確定・active不明、確認読取が失敗しても保持", async ({ page }) => {
      const mock = await install(page, { partialUnknown: true });
      await openProject(page);
      await button(page, "解除済みの配属").click();
      await button(page, "再配属（再有効化）").click();
      await page.getByLabel("追加指示", { exact: true }).fill("新しい保存値");
      await button(page, "設定を更新して再配属する").click();
      await expect(page.getByText(/変更が反映されたか確認できません/)).toBeVisible();
      await expect(page.getByText(/設定は保存済み/)).toBeVisible();
      mock.state.failAssignments = true;
      await button(page, "最新状態を確認する").click();
      await expect(page.getByText("確認用一覧を取得できませんでした。")).toBeVisible();
      await expect(button(page, "重複の可能性を確認して操作を再開")).toBeDisabled();
      await button(page, "キャンセル").click();
      await expect(page.getByText(/設定は保存済み/)).toBeVisible();
      await expect(page.getByTestId("assignment-rb")).toContainText("追加指示 あり");
      await expect(button(page, "再配属（再有効化）")).toBeDisabled();
      expect(mock.writes.filter((x) => x.path.endsWith("/active"))).toHaveLength(1);
    });
    test("FIX I2 M1 作成済み応答不明の確認を元の検索・アーカイブ条件から分離", async ({ page }) => {
      const mock = await install(page, { committedNoAck: true });
      await page.goto("/settings/members");
      await button(page, "アーカイブ済み").click();
      await page.getByPlaceholder("メンバー名で検索").fill("過去");
      await expect(page.getByTestId("member-arch")).toBeVisible();
      await button(page, "新しいメンバーを作成").click();
      await page.getByLabel("名前", { exact: true }).fill("同名候補");
      await page.getByLabel("接続先", { exact: true }).selectOption("ai");
      await button(page, "作成する").click();
      const reopen = button(page, "重複の可能性を確認して操作を再開");
      await expect(reopen).toBeDisabled();
      mock.state.failMembers = true;
      await button(page, "最新の一覧を確認する").click();
      await expect(page.getByText("確認用一覧を取得できませんでした。")).toBeVisible();
      await expect(reopen).toBeDisabled();
      mock.state.failMembers = false;
      await button(page, "最新の一覧を確認する").click();
      const evidence = page.getByRole("complementary", { name: "操作結果の確認" });
      await expect(evidence).toContainText(
        "確認先：名前検索・接続先の絞り込みなし／未アーカイブのメンバー",
      );
      await expect(evidence).toContainText("確認用一覧の取得時刻");
      await expect(evidence).toContainText("ID taken");
      await expect(evidence).toContainText("ID d");
      await expect(evidence).not.toContainText("ID arch");
      await expect(evidence).toContainText("成否は確定していません");
      await expect(reopen).toBeEnabled();
      mock.state.failMembers = true;
      await button(page, "最新の一覧を確認する").click();
      await expect(evidence).toContainText("前回表示の取得時刻");
      await expect(reopen).toBeDisabled();
      page.once("dialog", (d) => void d.accept());
      await button(page, "キャンセル").click();
      await expect(page.getByPlaceholder("メンバー名で検索")).toHaveValue("過去");
      await expect(button(page, "アーカイブ済み")).toHaveAttribute("aria-pressed", "true");
      expect(mock.writes.filter((x) => x.path === "members")).toHaveLength(1);
    });
    test("R2-1 同版の正常GET・保存値の衝突・旧版・取得失敗", async ({ page }) => {
      const mock = await install(page, { blocked: true });
      await openProject(page);
      await button(page, "解除済みの配属").click();
      await button(page, "再配属（再有効化）").click();
      await button(page, "以前の設定で再配属する").click();
      await expect(page.getByRole("dialog")).toContainText("再配属されていません");
      await button(page, "キャンセル").click();
      const row = page.getByTestId("assignment-rb");
      await expect(row).toContainText("要調整");
      mock.state.recoveredReason = true;
      await button(page, "再取得").click();
      await expect(row).toContainText("新表示名");
      await expect(row).not.toContainText("要調整");
      for (const view of ["old", "conflict"] as const) {
        mock.state.assignmentView = view;
        await button(page, "再取得").click();
        await expect(
          page.getByRole("alert").filter({ hasText: "版を照合できません" }),
        ).toBeVisible();
        await expect(button(page, "名鑑から呼ぶ")).toBeDisabled();
      }
      mock.state.assignmentView = "normal";
      mock.state.failAssignments = true;
      await button(page, "再取得").click();
      await expect(button(page, "名鑑から呼ぶ")).toBeDisabled();
      mock.state.failAssignments = false;
      await button(page, "再取得").first().click();
      await expect(row).toContainText("新表示名");
      await expect(row).not.toContainText("要調整");
      await button(page, "名鑑から呼ぶ").click();
      const modal = page.getByRole("dialog");
      await expect(modal).not.toContainText("要調整");
      await modal.getByRole("button", { name: "再配属（再有効化）" }).click();
      await expect(modal).toContainText(later);
      await expect(modal).not.toContainText("要調整");
      mock.state.failAfterActive = true;
      await button(page, "以前の設定で再配属する").click();
      await expect
        .poll(() =>
          mock.writes
            .filter((x) => x.path.endsWith("/rb/active"))
            .map((x) => x.data.expected_updated_at),
        )
        .toEqual([at, later]);
      await expect(page.getByTestId("assignment-rb")).toBeVisible();
      await expect(button(page, "有効な配属")).toHaveAttribute("aria-pressed", "true");
      await expect(button(page, "名鑑から呼ぶ")).toBeDisabled();
      mock.state.failAssignments = false;
      await button(page, "再取得").first().click();
      await expect(button(page, "名鑑から呼ぶ")).toBeEnabled();
      await expect(page.getByTestId("assignment-rb")).toContainText("新表示名");
    });
    for (const mode of [
      "restore-unapplied",
      "restore-applied",
      "edit-unapplied",
      "edit-applied",
    ] as const) {
      test("R2-2 既知IDを確認して再送せず同期 " + mode, async ({ page }) => {
        const mock = await install(page, { knownUnknown: mode });
        const restoring = mode.startsWith("restore");
        await page.goto("/settings/members");
        if (restoring) await button(page, "アーカイブ済み").click();
        await page.getByPlaceholder("メンバー名で検索").fill("あお");
        const row = page.getByTestId("member-a");
        await row.getByRole("button", { name: restoring ? "復帰" : "編集", exact: true }).click();
        if (!restoring) await page.getByLabel("既定モデル", { exact: true }).selectOption("one");
        await button(page, restoring ? "復帰する" : "保存する").click();
        const evidence = page.getByRole("complementary", { name: "操作結果の確認" });
        const verify = page.getByRole("button", { name: /最新.*確認する/ });
        const resume = button(page, "確認した対象の状態を反映");
        const path = restoring ? "members/a/archive" : "members/a";
        const writes = () => mock.writes.filter((w) => w.path === path);
        for (const bad of ["fail", "wrong"] as const) {
          mock.state.knownDetail = bad;
          await verify.click();
          await expect(evidence).toContainText("取得できませんでした");
          await expect(resume).toBeDisabled();
        }
        mock.state.knownDetail = "ok";
        const reads = mock.state.knownReads;
        await verify.click();
        await expect(evidence).toContainText("ID a");
        await expect(evidence).toContainText("成否は確定していません");
        await expect(resume).toBeEnabled();
        expect(mock.state.knownReads).toBeGreaterThan(reads);
        const applied = mode.endsWith("-applied");
        if (restoring)
          await expect(evidence).toContainText(applied ? "未アーカイブ" : "アーカイブ済み");
        else
          await expect(evidence).toContainText("既定モデル：現在 " + (applied ? "one" : "未指定"));
        await expect(evidence).toContainText(applied ? later : at);
        page.once("dialog", (d) => void d.accept());
        await resume.click();
        await expect(evidence).toHaveCount(0);
        expect(writes()).toHaveLength(1);
        if (applied) {
          await expect(button(page, restoring ? "復帰する" : "保存する")).toHaveCount(0);
          await expect(page.getByPlaceholder("メンバー名で検索")).toHaveValue("あお");
          if (restoring) {
            await expect(button(page, "アーカイブ済み")).toHaveAttribute("aria-pressed", "true");
            await expect(row).toHaveCount(0);
          } else await expect(row).toContainText("モデル：one");
        } else if (restoring) await expect(button(page, "復帰する")).toBeEnabled();
        else await expect(page.getByLabel("既定モデル", { exact: true })).toHaveValue("one");
      });
    }
    for (const mode of ["append", "override", "both"] as const) {
      test("R2-3 合成プロンプトのクリア・新値・直前照合 " + mode, async ({ page }) => {
        const mock = await install(page, { customCombination: mode });
        await page.goto("/settings/members");
        await page.getByTestId("member-b").getByRole("button", { name: "編集" }).click();
        await button(page, "接続先を差し替える").click();
        await page.getByLabel("切替先接続").selectOption("ai2");
        const apply = button(page, "接続先を差し替えて一括保存");
        const field = (k: string) => page.getByLabel("開発 " + k + "の対応");
        const old = mode === "override" ? "上書きプロンプト" : "追加指示";
        const newer = old === "追加指示" ? "上書きプロンプト" : "追加指示";
        await field(old).selectOption("clear");
        if (mode === "both") {
          await expect(apply).toBeDisabled();
          await field(newer).selectOption("clear");
          await expect(apply).toBeEnabled();
          await apply.click();
          await expect.poll(() => mock.writes.filter((w) => w.data.confirm).length).toBe(1);
        } else {
          await field(newer).selectOption("edit");
          const input = page.getByLabel(newer, { exact: true });
          await input.fill("新しい成分");
          await expect(page.getByText("再検証中…")).toHaveCount(0);
          await expect(apply).toBeDisabled();
          mock.state.promptVerdict = "silent-null";
          await input.fill("消えた値");
          await expect(page.getByText("再検証中…")).toHaveCount(0);
          await expect(apply).toBeDisabled();
          mock.state.promptVerdict = "kept";
          await input.fill("保存できる値");
          await expect(apply).toBeEnabled();
          if (mode === "override") {
            await apply.click();
            await expect.poll(() => mock.writes.filter((w) => w.data.confirm).length).toBe(1);
            return;
          }
          // プレビュー後に同じ提案が脱落する場合、最終再検証も同じ判定で拒否する。
          mock.state.promptVerdict = "dropped";
          await apply.click();
          await expect
            .poll(() => mock.writes.filter((w) => w.path.endsWith("/switch-provider")).length)
            .toBeGreaterThan(2);
          await expect(
            page.getByText("別の操作で状態が変更されました。最新の内容を確認してください"),
          ).toBeVisible();
          expect(mock.writes.filter((w) => w.data.confirm)).toHaveLength(0);
        }
      });
    }
    for (const mode of ["edit", "switch", "restore", "project"] as const) {
      test("FIX I3 認証停止を閉じても保持 " + mode, async ({ page }) => {
        const paths = {
          edit: "members/a",
          switch: "members/a/switch-provider",
          restore: "members/a/archive",
          project: "projects/p/members/new",
        };
        const mock = await install(page, { expiredPath: paths[mode] });
        if (mode === "project") {
          await openProject(page);
          await button(page, "このプロジェクトで新規作成").click();
          await page.getByLabel("名前", { exact: true }).fill("未保存");
          await page.getByLabel("接続先", { exact: true }).selectOption("ai");
          await button(page, "作成して配属する").click();
        } else {
          await page.goto("/settings/members");
          if (mode === "restore") {
            await page.getByTestId("member-a").getByRole("link", { name: "アーカイブ" }).click();
            await button(page, "このメンバーをアーカイブする").click();
            await button(page, "アーカイブ済み").click();
            await page.getByTestId("member-a").getByRole("button", { name: "復帰" }).click();
            await button(page, "復帰する").click();
          } else {
            await page.getByTestId("member-a").getByRole("button", { name: "編集" }).click();
            if (mode === "edit") {
              await page.getByLabel("名前", { exact: true }).fill("未保存");
              await button(page, "保存する").click();
            } else {
              await button(page, "接続先を差し替える").click();
              await page.getByLabel("切替先接続").selectOption("muse");
            }
          }
        }
        const dialog = page.getByRole("dialog"),
          inDialog = mode !== "edit";
        const scope = inDialog ? dialog : page;
        await expect(scope.getByRole("link", { name: "再ログイン" })).toBeVisible();
        if (mode === "edit" || mode === "project")
          await expect(scope.getByLabel("名前", { exact: true })).toHaveValue("未保存");
        if (mode !== "restore") page.once("dialog", (d) => void d.accept());
        await scope.getByRole("button", { name: "キャンセル", exact: true }).click();
        if (mode === "switch") {
          await expect(page.getByRole("link", { name: "再ログイン" })).toBeVisible();
          await expect(button(page, "保存する")).toBeDisabled();
          await button(page, "キャンセル").click();
        }
        await expect(page.getByRole("link", { name: "再ログイン" })).toBeVisible();
        await expect(
          button(page, mode === "project" ? "名鑑から呼ぶ" : "新しいメンバーを作成"),
        ).toBeDisabled();
        const attempts = mock.writes.filter(
          (x) => x.path === paths[mode] && !(mode === "restore" && x.data.is_archived === 1),
        );
        expect(attempts).toHaveLength(1);
      });
    }
    test("FIX I4 解除済みを含むサーバー脱落の対応付け・未解消では確定しない", async ({ page }) => {
      const mock = await install(page, { serverDrops: true });
      await page.goto("/settings/members");
      await page.getByTestId("member-b").getByRole("button", { name: "編集" }).click();
      await button(page, "接続先を差し替える").click();
      await page.getByLabel("切替先接続").selectOption("ai2");
      const apply = button(page, "接続先を差し替えて一括保存"),
        modal = page.getByRole("dialog");
      await expect(modal.getByText(/開発（解除済み）/)).toBeVisible();
      await expect(modal).toContainText("上書き推論レベル：high");
      await expect(modal).toContainText("上書き推論レベル：解除対象");
      await expect(modal).not.toContainText("そのまま引き継ぎ");
      await expect(apply).toBeDisabled();
      await modal.getByLabel("既定モデル", { exact: true }).selectOption("");
      await modal.getByRole("checkbox", { name: /既定モデル：現在値 one/ }).check();
      await expect(apply).toBeDisabled();
      await page.getByLabel("開発 上書き推論レベルの対応").selectOption("clear");
      await apply.click();
      await expect(page.getByTestId("member-b")).toContainText("別AI");
      const confirmations = mock.writes.filter((x) => x.data.confirm);
      expect(confirmations.map((x) => x.data.assignment_updates)).toEqual([
        [{ project_member_id: "rb", override_effort: null }],
      ]);
    });
    test("FIX I4 解釈できない脱落項目の確定を拒否", async ({ page }) => {
      await install(page, { serverDrops: true, unrecognizedDrop: true });
      await page.goto("/settings/members");
      await page.getByTestId("member-b").getByRole("button", { name: "編集" }).click();
      await button(page, "接続先を差し替える").click();
      await page.getByLabel("切替先接続").selectOption("ai2");
      await expect(page.getByText(/解釈できない配属設定/)).toBeVisible();
      await expect(button(page, "接続先を差し替えて一括保存")).toBeDisabled();
    });
    for (const jobStatus of ["queued", "running", "handoff"] as const) {
      test("FIX I5 B1 手動個別操作と再取得 " + jobStatus, async ({ page }) => {
        const mock = await install(page, { jobStatus });
        await page.goto("/settings/providers/ai/disable");
        await page
          .getByRole("button", {
            name: jobStatus === "queued" ? /^(取消|取り消す)$/ : /^(停止|停止要求|停止を要求する)$/,
          })
          .click();
        if (jobStatus === "queued") {
          await expect(page.getByText(/待機中.：0件/)).toBeVisible();
          await expect(button(page, "ジョブ詳細")).toHaveCount(0);
        } else {
          await expect(page.getByText("停止を要求しました", { exact: true })).toBeVisible();
          await page.reload();
          await expect(page.getByText("停止を要求しました", { exact: true })).toBeVisible();
        }
        expect(mock.writes.filter((x) => x.path === "jobs/j/cancel")).toHaveLength(1);
      });
    }
    test("FIX I5 claim先行後に自動停止しない", async ({ page }) => {
      const mock = await install(page, { jobStatus: "queued", cancelMode: "claim" });
      await page.goto("/settings/providers/ai/disable");
      await page.getByRole("button", { name: /^(取消|取り消す)$/ }).click();
      await expect(page.getByText(/作業中：1件/)).toBeVisible();
      await expect(page.getByText("停止を要求しました", { exact: true })).toHaveCount(0);
      expect(mock.writes.filter((x) => x.path === "jobs/j/cancel")).toHaveLength(1);
    });
    test("FIX I5 B1 応答不明が個別詳細の再取得失敗で消えない", async ({ page }) => {
      const mock = await install(page, { jobStatus: "handoff", cancelMode: "unknown" });
      await page.goto("/settings/providers/ai/disable");
      await page.getByRole("button", { name: /^(停止|停止要求|停止を要求する)$/ }).click();
      await expect(button(page, "個別操作の状態を再取得")).toBeVisible();
      await expect(
        page
          .getByText(/応答不明|確認できません/)
          .filter({ hasNotText: /取得できません/ })
          .first(),
      ).toBeVisible();
      expect(mock.writes.filter((x) => x.path === "jobs/j/cancel")).toHaveLength(1);
    });
    for (const member of [false, true]) {
      test(
        "FIX I5 409後の取得失敗では旧版を使わない " + (member ? "メンバー" : "接続"),
        async ({ page }) => {
          const mock = await install(page, {
            stale: !member,
            staleArchive: member,
            failAfterStale: true,
          });
          await page.goto(
            member ? "/settings/members/a/archive" : "/settings/providers/ai/disable",
          );
          const apply = button(
            page,
            member ? "このメンバーをアーカイブする" : "この接続を無効にする",
          );
          await apply.click();
          await expect(page.getByText("対象ジョブを取得できませんでした")).toBeVisible();
          await expect(apply).toBeDisabled();
          await expect(page.getByText(/件数は .* 時点の値です/)).toHaveCount(0);
          mock.state.failRead = false;
          await button(page, "再取得").click();
          await expect(apply).toBeEnabled();
          await apply.click();
          await expect
            .poll(() =>
              mock.writes
                .filter((x) => x.path === (member ? "members/a/archive" : "providers/ai/enabled"))
                .map((x) => x.data.expected_updated_at),
            )
            .toEqual([at, later]);
        },
      );
    }
    test("403 は認証切れにしない", async ({ page }) => {
      await install(page, { forbid: true });
      await page.goto("/settings/members");
      await expect(page.getByText("このアカウントでは利用できません")).toBeVisible();
      await expect(page.getByText("再ログイン")).toHaveCount(0);
    });
  });
}
