import { TASK_STATUSES } from "@ai-chat-app/shared";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import {
  bumpTaskRevisionStatement,
  getTaskListVersion,
  incrementTaskListVersionStatement,
} from "../src/tasks/list-versions";
import type { TaskRow } from "../src/tasks/routes";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN } from "./harness";

const tasksPath = "/api/v1/tasks";
const seedTimestamp = "2026-12-13T00:00:00.000Z";
let harness: Harness;
let cookie: string;

beforeAll(async () => {
  harness = await createHarness();
  const email = "b2-tasks@example.com";
  const password = "owner-test-password-1234";
  const { user } = await createAuth(harness.env, { allowSignUp: true }).api.signUpEmail({
    body: { email, password, name: "Owner" },
  });
  const signIn = await harness.dispatchFetch(`${PUBLIC_ORIGIN}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(signIn.status).toBe(200);
  const session = signIn.headers
    .getSetCookie()
    .find((value) => value.startsWith("__Secure-better-auth.session_token="));
  if (!session) {
    throw new Error("Missing session cookie");
  }
  cookie = session.split(";")[0] ?? "";

  const db = harness.appDb;
  await db.batch([
    db
      .prepare(
        `INSERT INTO app_users (id, auth_subject_id, display_name, created_at, updated_at)
         VALUES ('owner', ?, 'Owner', ?, ?)`,
      )
      .bind(user.id, seedTimestamp, seedTimestamp),
    db
      .prepare(
        `INSERT INTO ai_providers
           (id, provider_key, display_name, adapter_type, created_at, updated_at)
         VALUES ('prov-1', 'codex_exec', 'Codex', 'codex', ?, ?)`,
      )
      .bind(seedTimestamp, seedTimestamp),
    db
      .prepare(
        `INSERT INTO ai_members
           (id, name, provider_id, created_at, updated_at)
         VALUES ('member-1', 'Neon', 'prov-1', ?, ?)`,
      )
      .bind(seedTimestamp, seedTimestamp),
    db
      .prepare(
        `INSERT INTO projects (id, name, description, status, sort_order, created_at, updated_at)
         VALUES ('proj-1', 'Project One', '', 'active', 0, ?, ?)`,
      )
      .bind(seedTimestamp, seedTimestamp),
  ]);
}, 120_000);

afterAll(async () => {
  await harness?.dispose();
}, 120_000);

async function api<T = unknown>(
  path: string,
  status: number,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const response = await harness.dispatchFetch(`${PUBLIC_ORIGIN}${path}`, {
    method,
    headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json();
  expect(response.status, JSON.stringify(json)).toBe(status);
  return json as T;
}

type DateListResponse = { date: string; list_version: number; tasks: TaskRow[] };
type UndatedListResponse = { tasks: TaskRow[]; has_any_tasks: boolean };
type TaskMutationResponse = { task: TaskRow; list_version: number | null };
type MoveDateResponse = {
  task: TaskRow;
  from_list_version: number | null;
  to_list_version: number | null;
};

test("初期状態：has_any_tasks は false、版行のない日付の list_version は 0、最初の変更で 1 になる", async () => {
  const emptyUndated = await api<UndatedListResponse>(`${tasksPath}/undated`, 200);
  expect(emptyUndated).toEqual({ tasks: [], has_any_tasks: false });

  const date = "2026-12-01";
  const initialDate = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(initialDate).toEqual({ date, list_version: 0, tasks: [] });

  const created = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    title: "最初のタスク",
    scheduled_date: date,
  });
  expect(created.list_version).toBe(1);
  expect(created.task).toMatchObject({
    title: "最初のタスク",
    owner_type: "user",
    source_type: "user_manual",
    status: "todo",
    scheduled_date: date,
    sort_order: 1,
    revision: 1,
  });

  const afterUndated = await api<UndatedListResponse>(`${tasksPath}/undated`, 200);
  expect(afterUndated).toEqual({ tasks: [], has_any_tasks: true });

  const afterDate = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(afterDate.list_version).toBe(1);
  expect(afterDate.tasks).toEqual([created.task]);
}, 60_000);

test("追加の並び順規則：空で 1・末尾は直前+1・先頭は直後-1・中間は中間値", async () => {
  const date = "2026-12-02";

  const first = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    title: "A",
    scheduled_date: date,
  });
  expect(first.task.sort_order).toBe(1);
  expect(first.list_version).toBe(1);

  const tail = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    title: "B",
    scheduled_date: date,
  });
  expect(tail.task.sort_order).toBe(2);
  expect(tail.list_version).toBe(2);

  const head = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    title: "Head",
    scheduled_date: date,
    before_task_id: null,
    after_task_id: first.task.id,
  });
  expect(head.task.sort_order).toBe(0);
  expect(head.list_version).toBe(3);

  const middle = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    title: "Middle",
    scheduled_date: date,
    before_task_id: first.task.id,
    after_task_id: tail.task.id,
  });
  expect(middle.task.sort_order).toBe(1.5);
  expect(middle.list_version).toBe(4);

  const listed = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(listed.list_version).toBe(4);
  expect(listed.tasks.map((t) => ({ title: t.title, sort_order: t.sort_order }))).toEqual([
    { title: "Head", sort_order: 0 },
    { title: "A", sort_order: 1 },
    { title: "Middle", sort_order: 1.5 },
    { title: "B", sort_order: 2 },
  ]);
}, 60_000);

test("再採番：同値の sort_order の間へ挿入すると全件 1,2,… になり、変わった行だけ revision が進む", async () => {
  const date = "2026-12-03";
  // sort_order = 1 の2行を直接シード（ID 昇順で task-tie-a < task-tie-b）
  await harness.appDb.batch([
    harness.appDb
      .prepare(
        `INSERT INTO tasks (id, owner_type, title, scheduled_date, sort_order, status, source_type, revision, created_at, updated_at)
         VALUES ('019b0000-0000-7000-8000-000000000001', 'user', 'Tie A', ?, 1, 'todo', 'user_manual', 1, ?, ?)`,
      )
      .bind(date, seedTimestamp, seedTimestamp),
    harness.appDb
      .prepare(
        `INSERT INTO tasks (id, owner_type, title, scheduled_date, sort_order, status, source_type, revision, created_at, updated_at)
         VALUES ('019b0000-0000-7000-8000-000000000002', 'user', 'Tie B', ?, 1, 'todo', 'user_manual', 1, ?, ?)`,
      )
      .bind(date, seedTimestamp, seedTimestamp),
  ]);

  const inserted = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    title: "Between",
    scheduled_date: date,
    before_task_id: "019b0000-0000-7000-8000-000000000001",
    after_task_id: "019b0000-0000-7000-8000-000000000002",
  });
  expect(inserted.list_version).toBe(1);
  expect(inserted.task.sort_order).toBe(2);

  const listed = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(listed.list_version).toBe(1);
  expect(
    listed.tasks.map((t) => ({ title: t.title, sort_order: t.sort_order, revision: t.revision })),
  ).toEqual([
    // Tie A は sort_order が 1 のまま不変なので revision は 1 のまま
    { title: "Tie A", sort_order: 1, revision: 1 },
    { title: "Between", sort_order: 2, revision: 1 },
    // Tie B は sort_order が 1 -> 3 に変わったので revision が 2 に進む
    { title: "Tie B", sort_order: 3, revision: 2 },
  ]);
}, 60_000);

test("編集・プロジェクト検証・ステータス5値切替・revision 不一致 409・同値編集変更なし", async () => {
  const date = "2026-12-04";
  // 存在しない project_id は 400
  await api(tasksPath, 400, "POST", {
    title: "Invalid project",
    project_id: "non-existent-project",
    scheduled_date: date,
  });

  const created = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    title: "編集対象",
    description_md: "初期本文",
    project_id: "proj-1",
    scheduled_date: date,
    estimated_sec: 1800,
  });
  expect(created.list_version).toBe(1);

  // 同値編集は変更なしで revision・list_version ともに進まない
  const noopEdit = await api<TaskMutationResponse>(
    `${tasksPath}/${created.task.id}`,
    200,
    "PATCH",
    {
      expected_revision: 1,
      title: "編集対象",
      description_md: "初期本文",
      project_id: "proj-1",
      estimated_sec: 1800,
      status: "todo",
    },
  );
  expect(noopEdit.task.revision).toBe(1);
  expect(noopEdit.list_version).toBe(1);

  // 実際の編集で revision と list_version が進む（project_id を null で所属解除）
  const edited = await api<TaskMutationResponse>(`${tasksPath}/${created.task.id}`, 200, "PATCH", {
    expected_revision: 1,
    title: "更新後タイトル",
    project_id: null,
    estimated_sec: null,
  });
  expect(edited.task).toMatchObject({
    title: "更新後タイトル",
    project_id: null,
    estimated_sec: null,
    revision: 2,
  });
  expect(edited.list_version).toBe(2);

  // 古い revision は 409 stale_state かつ版が進まない
  const stale = await api<{ error: string; current: TaskRow }>(
    `${tasksPath}/${created.task.id}`,
    409,
    "PATCH",
    {
      expected_revision: 1,
      title: "競合タイトル",
    },
  );
  expect(stale).toEqual({ error: "stale_state", current: edited.task });
  expect((await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200)).list_version).toBe(2);

  // 5つのステータスすべてへ切替でき、同じ値の指定は変更なし
  let currentRev = edited.task.revision;
  let currentVer = edited.list_version ?? 0;
  const sequence = ["in_progress", "done", "deferred", "cancelled", "todo"] as const;
  expect(new Set(sequence)).toEqual(new Set(TASK_STATUSES));

  for (const status of sequence) {
    const changed = await api<TaskMutationResponse>(
      `${tasksPath}/${created.task.id}`,
      200,
      "PATCH",
      {
        expected_revision: currentRev,
        status,
      },
    );
    expect(changed.task.status).toBe(status);
    expect(changed.task.revision).toBe(currentRev + 1);
    expect(changed.list_version).toBe(currentVer + 1);
    currentRev = changed.task.revision;
    currentVer = changed.list_version ?? 0;

    // 同じステータスを再指定しても変更なし
    const same = await api<TaskMutationResponse>(`${tasksPath}/${created.task.id}`, 200, "PATCH", {
      expected_revision: currentRev,
      status,
    });
    expect(same.task.revision).toBe(currentRev);
    expect(same.list_version).toBe(currentVer);
  }
}, 60_000);

test("日付移動：両日の版更新・日付未指定との往復・移動先版不一致 409 で両日不変", async () => {
  const fromDate = "2026-12-05";
  const toDate = "2026-12-06";

  const t1 = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    title: "Move me",
    scheduled_date: fromDate,
  });
  const t2 = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    title: "Stay on fromDate",
    scheduled_date: fromDate,
  });
  const targetExisting = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    title: "Existing on toDate",
    scheduled_date: toDate,
  });
  expect(t2.list_version).toBe(2);
  expect(targetExisting.list_version).toBe(1);

  // 移動先の版不一致 -> 409 かつ両日とも不変
  await api(`${tasksPath}/${t1.task.id}/move-date`, 409, "POST", {
    expected_revision: t1.task.revision,
    from_date: fromDate,
    from_list_version: 2,
    to_date: toDate,
    to_list_version: 0, // 正しくは 1
  });
  expect((await api<DateListResponse>(`${tasksPath}/dates/${fromDate}`, 200)).list_version).toBe(2);
  expect((await api<DateListResponse>(`${tasksPath}/dates/${toDate}`, 200)).list_version).toBe(1);

  // from_date === to_date は変更なし
  const sameDate = await api<MoveDateResponse>(
    `${tasksPath}/${t1.task.id}/move-date`,
    200,
    "POST",
    {
      expected_revision: t1.task.revision,
      from_date: fromDate,
      from_list_version: 2,
      to_date: fromDate,
      to_list_version: 2,
    },
  );
  expect(sameDate.task.revision).toBe(t1.task.revision);
  expect(sameDate.from_list_version).toBe(2);

  // 正常な日付間移動 -> 両日の版が進み、移動元の欠番は詰めない
  const moved = await api<MoveDateResponse>(`${tasksPath}/${t1.task.id}/move-date`, 200, "POST", {
    expected_revision: t1.task.revision,
    from_date: fromDate,
    from_list_version: 2,
    to_date: toDate,
    to_list_version: 1,
  });
  expect(moved.from_list_version).toBe(3);
  expect(moved.to_list_version).toBe(2);
  expect(moved.task).toMatchObject({
    scheduled_date: toDate,
    sort_order: 2,
    revision: 2,
  });

  const fromListAfter = await api<DateListResponse>(`${tasksPath}/dates/${fromDate}`, 200);
  expect(fromListAfter.list_version).toBe(3);
  expect(fromListAfter.tasks.map((t) => ({ id: t.id, sort_order: t.sort_order }))).toEqual([
    { id: t2.task.id, sort_order: 2 }, // 欠番 1 は詰めない
  ]);

  // 日付あり -> 日付未指定（null）への移動：日付側だけ版が進み、sort_order = 0
  const toUndated = await api<MoveDateResponse>(
    `${tasksPath}/${t1.task.id}/move-date`,
    200,
    "POST",
    {
      expected_revision: moved.task.revision,
      from_date: toDate,
      from_list_version: 2,
      to_date: null,
      to_list_version: null,
    },
  );
  expect(toUndated.from_list_version).toBe(3);
  expect(toUndated.to_list_version).toBeNull();
  expect(toUndated.task).toMatchObject({
    scheduled_date: null,
    sort_order: 0,
    revision: 3,
  });

  const undatedList = await api<UndatedListResponse>(`${tasksPath}/undated`, 200);
  expect(undatedList.tasks.map((t) => t.id)).toContain(t1.task.id);

  // 日付未指定 -> 日付あり への移動（先頭へ挿入）：移動先の日付側だけ版が進む
  const backToDate = await api<MoveDateResponse>(
    `${tasksPath}/${t1.task.id}/move-date`,
    200,
    "POST",
    {
      expected_revision: toUndated.task.revision,
      from_date: null,
      from_list_version: null,
      to_date: toDate,
      to_list_version: 3,
      before_task_id: null,
      after_task_id: targetExisting.task.id,
    },
  );
  expect(backToDate.from_list_version).toBeNull();
  expect(backToDate.to_list_version).toBe(4);
  expect(backToDate.task).toMatchObject({
    scheduled_date: toDate,
    sort_order: 0,
    revision: 4,
  });

  // 最後のタスクを日付から外して空になっても、版行は削除されず 0 に戻らない
  const emptyMove = await api<MoveDateResponse>(
    `${tasksPath}/${t2.task.id}/move-date`,
    200,
    "POST",
    {
      expected_revision: t2.task.revision,
      from_date: fromDate,
      from_list_version: 3,
      to_date: null,
      to_list_version: null,
    },
  );
  expect(emptyMove.from_list_version).toBe(4);
  const emptyDay = await api<DateListResponse>(`${tasksPath}/dates/${fromDate}`, 200);
  expect(emptyDay).toEqual({ date: fromDate, list_version: 4, tasks: [] });
}, 60_000);

test("並び替え：隣接不成立 409・版不一致 409・同位置確定は変更なし・正常移動で版と revision が進む", async () => {
  const date = "2026-12-07";
  const a = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    title: "A",
    scheduled_date: date,
  });
  const b = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    title: "B",
    scheduled_date: date,
  });
  const c = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    title: "C",
    scheduled_date: date,
  });
  // 初期順序: [A(1), B(2), C(3)], list_version = 3

  // 同じ位置への確定（B を A と C の間へ）-> 変更なし（sort_order・revision・版 不変）
  const samePos = await api<TaskMutationResponse>(
    `${tasksPath}/${b.task.id}/reorder`,
    200,
    "POST",
    {
      expected_revision: b.task.revision,
      scheduled_date: date,
      expected_list_version: 3,
      before_task_id: a.task.id,
      after_task_id: c.task.id,
    },
  );
  expect(samePos.list_version).toBe(3);
  expect(samePos.task.revision).toBe(1);
  expect(samePos.task.sort_order).toBe(2);

  // 隣接でない ID の指定（C を除いた [A, B] で before=B, after=A は非隣接）-> 409
  await api(`${tasksPath}/${c.task.id}/reorder`, 409, "POST", {
    expected_revision: c.task.revision,
    scheduled_date: date,
    expected_list_version: 3,
    before_task_id: b.task.id,
    after_task_id: a.task.id,
  });

  // 版不一致 -> 409
  await api(`${tasksPath}/${c.task.id}/reorder`, 409, "POST", {
    expected_revision: c.task.revision,
    scheduled_date: date,
    expected_list_version: 2,
    before_task_id: null,
    after_task_id: a.task.id,
  });

  // C を先頭へ移動 -> [C(0), A(1), B(2)], list_version = 4
  const movedHead = await api<TaskMutationResponse>(
    `${tasksPath}/${c.task.id}/reorder`,
    200,
    "POST",
    {
      expected_revision: c.task.revision,
      scheduled_date: date,
      expected_list_version: 3,
      before_task_id: null,
      after_task_id: a.task.id,
    },
  );
  expect(movedHead.list_version).toBe(4);
  expect(movedHead.task.revision).toBe(2);
  expect(movedHead.task.sort_order).toBe(0);

  const afterList = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(afterList.list_version).toBe(4);
  expect(afterList.tasks.map((t) => t.title)).toEqual(["C", "A", "B"]);
}, 60_000);

test("AI 担当タスク（owner_type='ai_member'）への手動操作はすべて 409 ai_task_not_editable で拒否される", async () => {
  const date = "2026-12-08";
  const aiTaskId = "019b0000-0000-7000-8000-0000000000aa";
  await harness.appDb
    .prepare(
      `INSERT INTO tasks
         (id, owner_type, owner_member_id, title, scheduled_date, sort_order, status, source_type, revision, created_at, updated_at)
       VALUES (?, 'ai_member', 'member-1', 'AI Task', ?, 1, 'todo', 'ai_delegated', 1, ?, ?)`,
    )
    .bind(aiTaskId, date, seedTimestamp, seedTimestamp)
    .run();

  // 本人の日付別一覧には含まれない
  const dateList = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(dateList.tasks).toEqual([]);

  // 編集拒否
  expect(
    await api(`${tasksPath}/${aiTaskId}`, 409, "PATCH", {
      expected_revision: 1,
      title: "Hacked",
    }),
  ).toEqual({ error: "ai_task_not_editable" });

  // ステータス変更拒否
  expect(
    await api(`${tasksPath}/${aiTaskId}`, 409, "PATCH", {
      expected_revision: 1,
      status: "done",
    }),
  ).toEqual({ error: "ai_task_not_editable" });

  // 日付移動拒否
  expect(
    await api(`${tasksPath}/${aiTaskId}/move-date`, 409, "POST", {
      expected_revision: 1,
      from_date: date,
      from_list_version: 0,
      to_date: "2026-12-09",
      to_list_version: 0,
    }),
  ).toEqual({ error: "ai_task_not_editable" });

  // 並び替え拒否
  expect(
    await api(`${tasksPath}/${aiTaskId}/reorder`, 409, "POST", {
      expected_revision: 1,
      scheduled_date: date,
      expected_list_version: 0,
      before_task_id: null,
      after_task_id: null,
    }),
  ).toEqual({ error: "ai_task_not_editable" });

  // 存在しないタスクは 404
  expect(
    await api(`${tasksPath}/does-not-exist`, 404, "PATCH", {
      expected_revision: 1,
      title: "Nope",
    }),
  ).toEqual({ error: "not_found" });
}, 60_000);

test("共用ヘルパー（list-versions.ts）で版読み取り・版加算・revision 条件付き加算が D1 バッチで機能する", async () => {
  const date = "2026-12-10";
  const db = harness.appDb;

  expect(await getTaskListVersion(db, "user", date)).toBe(0);

  const created = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    title: "Helper target",
    scheduled_date: date,
  });
  expect(await getTaskListVersion(db, "user", date)).toBe(1);

  const [revResult] = await db.batch([
    bumpTaskRevisionStatement(db, {
      taskId: created.task.id,
      expectedRevision: 1,
      updatedAt: "2026-12-13T01:00:00.000Z",
    }),
    incrementTaskListVersionStatement(db, "user", date),
  ]);
  expect(revResult?.meta.changes).toBe(1);
  expect(await getTaskListVersion(db, "user", date)).toBe(2);

  // 古い revision では更新件数 0
  const staleRev = await bumpTaskRevisionStatement(db, {
    taskId: created.task.id,
    expectedRevision: 1,
    updatedAt: "2026-12-13T02:00:00.000Z",
  }).run();
  expect(staleRev.meta.changes).toBe(0);
}, 60_000);
