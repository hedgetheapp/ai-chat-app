import { TASK_STATUSES } from "@ai-chat-app/shared";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createAuth } from "../src/auth";
import {
  bumpTaskRevisionStatement,
  getTaskListVersion,
  incrementTaskListVersionStatement,
  incrementTaskListVersionsGuardedStatement,
} from "../src/tasks/list-versions";
import type { TaskRow } from "../src/tasks/routes";
import { planInsertionSortOrder } from "../src/tasks/sort-order";
import {
  buildMoveDateWriteBatch,
  buildPatchWriteBatch,
  buildReorderWriteBatch,
} from "../src/tasks/write-batches";
import type { Harness } from "./harness";
import { createHarness, PUBLIC_ORIGIN } from "./harness";

const tasksPath = "/api/v1/tasks";
const seedTimestamp = "2026-12-13T00:00:00.000Z";
let harness: Harness;
let cookie: string;
let opSeq = 0;

function nextOpId(prefix = "op"): string {
  opSeq += 1;
  return `${prefix}-${opSeq}`;
}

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

async function rawApi<T = unknown>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const response = await harness.dispatchFetch(`${PUBLIC_ORIGIN}${path}`, {
    method,
    headers: { Cookie: cookie, Origin: PUBLIC_ORIGIN, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as T };
}

async function api<T = unknown>(
  path: string,
  status: number,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const { status: actualStatus, body: json } = await rawApi<T>(path, method, body);
  expect(actualStatus, JSON.stringify(json)).toBe(status);
  return json;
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
    operation_id: nextOpId(),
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
    operation_id: nextOpId(),
    title: "A",
    scheduled_date: date,
  });
  expect(first.task.sort_order).toBe(1);
  expect(first.list_version).toBe(1);

  const tail = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId(),
    title: "B",
    scheduled_date: date,
  });
  expect(tail.task.sort_order).toBe(2);
  expect(tail.list_version).toBe(2);

  const head = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId(),
    title: "Head",
    scheduled_date: date,
    before_task_id: null,
    after_task_id: first.task.id,
  });
  expect(head.task.sort_order).toBe(0);
  expect(head.list_version).toBe(3);

  const middle = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId(),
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
    operation_id: nextOpId(),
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
    operation_id: nextOpId(),
    title: "Invalid project",
    project_id: "non-existent-project",
    scheduled_date: date,
  });

  const created = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId(),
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
    operation_id: nextOpId(),
    title: "Move me",
    scheduled_date: fromDate,
  });
  const t2 = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId(),
    title: "Stay on fromDate",
    scheduled_date: fromDate,
  });
  const targetExisting = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId(),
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
    operation_id: nextOpId(),
    title: "A",
    scheduled_date: date,
  });
  const b = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId(),
    title: "B",
    scheduled_date: date,
  });
  const c = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId(),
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
    operation_id: nextOpId(),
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

  // M-01: 重複日付を渡しても +1 のみ進む
  await incrementTaskListVersionsGuardedStatement(db, "user", [date, date], {
    sql: "1 = 1",
    binds: [],
  }).run();
  expect(await getTaskListVersion(db, "user", date)).toBe(3);
}, 60_000);

test("I-01 追加の再送冪等性：同一 operation_id は 200 で保存応答を返し重複登録・版加算しない、異内容は 409、日付未指定も重複なし", async () => {
  const date = "2026-12-11";

  // operation_id 欠落・空は 400
  await api(tasksPath, 400, "POST", { title: "No op id", scheduled_date: date });
  await api(tasksPath, 400, "POST", {
    operation_id: "   ",
    title: "Blank op id",
    scheduled_date: date,
  });

  // 日付指定：同一 operation_id で 2 回送信 -> 初回 201・再送 200、登録 1 件・版は 1 回だけ増加
  const opId = nextOpId("idem-dated");
  const payload = {
    operation_id: opId,
    title: "冪等タスク",
    description_md: "詳細",
    scheduled_date: date,
    estimated_sec: 600,
  };
  const first = await api<TaskMutationResponse>(tasksPath, 201, "POST", payload);
  expect(first.list_version).toBe(1);

  const replay = await api<TaskMutationResponse>(tasksPath, 200, "POST", payload);
  expect(replay).toEqual(first);

  const afterReplay = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(afterReplay.list_version).toBe(1);
  expect(afterReplay.tasks).toHaveLength(1);
  expect(afterReplay.tasks[0]?.id).toBe(first.task.id);

  // 同一 operation_id で異内容 -> 409 fingerprint_mismatch、登録も版も増えない
  const mismatch = await api<{ error: string }>(tasksPath, 409, "POST", {
    ...payload,
    title: "別のタイトル",
  });
  expect(mismatch).toEqual({ error: "fingerprint_mismatch" });
  const afterMismatch = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(afterMismatch.list_version).toBe(1);
  expect(afterMismatch.tasks).toHaveLength(1);

  // 異なる operation_id なら同一内容でも別タスクとして追加可能
  const second = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    ...payload,
    operation_id: nextOpId("idem-dated-2"),
  });
  expect(second.task.id).not.toBe(first.task.id);
  expect(second.list_version).toBe(2);

  // 日付未指定：同一 operation_id で 2 回送信 -> 初回 201・再送 200、重複登録なし
  const undatedOpId = nextOpId("idem-undated");
  const undatedPayload = {
    operation_id: undatedOpId,
    title: "日付未指定の冪等タスク",
    scheduled_date: null,
  };
  const undatedFirst = await api<TaskMutationResponse>(tasksPath, 201, "POST", undatedPayload);
  expect(undatedFirst.list_version).toBeNull();
  const undatedReplay = await api<TaskMutationResponse>(tasksPath, 200, "POST", undatedPayload);
  expect(undatedReplay).toEqual(undatedFirst);

  const undatedList = await api<UndatedListResponse>(`${tasksPath}/undated`, 200);
  expect(undatedList.tasks.filter((t) => t.title === "日付未指定の冪等タスク")).toHaveLength(1);
}, 60_000);

test("M-02 REAL 精度限界の再採番：1 と 1 + Number.EPSILON の間への挿入で 1,2,3 に再採番される", async () => {
  const date = "2026-12-12";
  await harness.appDb.batch([
    harness.appDb
      .prepare(
        `INSERT INTO tasks (id, owner_type, title, scheduled_date, sort_order, status, source_type, revision, created_at, updated_at)
         VALUES ('019b0000-0000-7000-8000-000000000011', 'user', 'Eps A', ?, ?, 'todo', 'user_manual', 1, ?, ?)`,
      )
      .bind(date, 1, seedTimestamp, seedTimestamp),
    harness.appDb
      .prepare(
        `INSERT INTO tasks (id, owner_type, title, scheduled_date, sort_order, status, source_type, revision, created_at, updated_at)
         VALUES ('019b0000-0000-7000-8000-000000000012', 'user', 'Eps B', ?, ?, 'todo', 'user_manual', 1, ?, ?)`,
      )
      .bind(date, 1 + Number.EPSILON, seedTimestamp, seedTimestamp),
  ]);

  const inserted = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId("eps"),
    title: "Eps Between",
    scheduled_date: date,
    before_task_id: "019b0000-0000-7000-8000-000000000011",
    after_task_id: "019b0000-0000-7000-8000-000000000012",
  });
  expect(inserted.list_version).toBe(1);
  expect(inserted.task.sort_order).toBe(2);

  const listed = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(
    listed.tasks.map((t) => ({ title: t.title, sort_order: t.sort_order, revision: t.revision })),
  ).toEqual([
    { title: "Eps A", sort_order: 1, revision: 1 },
    { title: "Eps Between", sort_order: 2, revision: 1 },
    { title: "Eps B", sort_order: 3, revision: 2 },
  ]);
}, 60_000);

test("C-02 同日 move-date に位置指定がある場合は 400 とし、位置指定なしは 200 変更なし", async () => {
  const date = "2026-12-14";
  const a = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId("c02"),
    title: "Same day A",
    scheduled_date: date,
  });
  const b = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId("c02"),
    title: "Same day B",
    scheduled_date: date,
  });

  // before_task_id / after_task_id のいずれかがあると 400（M-05: 理由コードまで検査）
  const errWithAfter = await api<{ error: string; details: { field: string; reason: string }[] }>(
    `${tasksPath}/${b.task.id}/move-date`,
    400,
    "POST",
    {
      expected_revision: b.task.revision,
      from_date: date,
      from_list_version: 2,
      to_date: date,
      to_list_version: 2,
      before_task_id: null,
      after_task_id: a.task.id,
    },
  );
  expect(errWithAfter.error).toBe("validation_error");
  expect(errWithAfter.details).toContainEqual({
    field: "to_date",
    reason: "same_date_position_use_reorder",
  });

  const errWithBefore = await api<{ error: string; details: { field: string; reason: string }[] }>(
    `${tasksPath}/${b.task.id}/move-date`,
    400,
    "POST",
    {
      expected_revision: b.task.revision,
      from_date: date,
      from_list_version: 2,
      to_date: date,
      to_list_version: 2,
      before_task_id: a.task.id,
    },
  );
  expect(errWithBefore.error).toBe("validation_error");
  expect(errWithBefore.details).toContainEqual({
    field: "to_date",
    reason: "same_date_position_use_reorder",
  });

  // 位置指定なしなら 200 変更なし
  const noop = await api<MoveDateResponse>(`${tasksPath}/${b.task.id}/move-date`, 200, "POST", {
    expected_revision: b.task.revision,
    from_date: date,
    from_list_version: 2,
    to_date: date,
    to_list_version: 2,
  });
  expect(noop.task.revision).toBe(1);
  expect(noop.from_list_version).toBe(2);
  expect(noop.to_list_version).toBe(2);
}, 60_000);

test("I-03 書き込み時競合（reorder）：スナップショット後の別タスク追加で旧 batch は全 changes 0・版と並び順不変", async () => {
  const date = "2026-12-15";
  const db = harness.appDb;
  // 再採番を伴う競合も同時に検証するため、同値 sort_order=1 の2行＋移動対象1行を準備
  await db.batch([
    db
      .prepare(
        `INSERT INTO tasks (id, owner_type, title, scheduled_date, sort_order, status, source_type, revision, created_at, updated_at)
         VALUES ('019b0000-0000-7000-8000-000000000021', 'user', 'R1', ?, 1, 'todo', 'user_manual', 1, ?, ?)`,
      )
      .bind(date, seedTimestamp, seedTimestamp),
    db
      .prepare(
        `INSERT INTO tasks (id, owner_type, title, scheduled_date, sort_order, status, source_type, revision, created_at, updated_at)
         VALUES ('019b0000-0000-7000-8000-000000000022', 'user', 'R2', ?, 1, 'todo', 'user_manual', 1, ?, ?)`,
      )
      .bind(date, seedTimestamp, seedTimestamp),
    db
      .prepare(
        `INSERT INTO tasks (id, owner_type, title, scheduled_date, sort_order, status, source_type, revision, created_at, updated_at)
         VALUES ('019b0000-0000-7000-8000-000000000023', 'user', 'R3', ?, 2, 'todo', 'user_manual', 1, ?, ?)`,
      )
      .bind(date, seedTimestamp, seedTimestamp),
  ]);

  // スナップショット取得（list_version = 0）し、R3 を R1 と R2 の間へ挿入する計画を作成（再採番あり）
  const snapshot = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(snapshot.list_version).toBe(0);
  const target = snapshot.tasks[2];
  if (!target) {
    throw new Error("Expected 3rd task in snapshot");
  }
  const others = snapshot.tasks.filter((t) => t.id !== target.id);
  const plan = planInsertionSortOrder(others, 1);
  expect(plan.renumberUpdates.length).toBeGreaterThan(0);

  const staleBatch = buildReorderWriteBatch(db, {
    taskId: target.id,
    scheduledDate: date,
    expectedRevision: target.revision,
    actualVersion: snapshot.list_version,
    sortOrder: plan.sortOrder,
    renumberUpdates: plan.renumberUpdates,
    nowIso: "2026-12-13T03:00:00.000Z",
  });

  // 書き込み前に別タスクを API で追加（list_version が 0 -> 1 に進む）
  const intruder = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId("conflict-reorder"),
    title: "Intruder",
    scheduled_date: date,
  });
  expect(intruder.list_version).toBe(1);

  // 旧スナップショットの batch を直接実行 -> 全 statement の meta.changes が 0
  const results = await db.batch(staleBatch.statements);
  for (const result of results) {
    expect(result.meta.changes).toBe(0);
  }
  expect(results[staleBatch.taskResultIndex]?.results).toEqual([]);

  // 一覧版は競合側の 1 のまま、並び順・兄弟行 revision ともに不変
  const after = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(after.list_version).toBe(1);
  expect(
    after.tasks.map((t) => ({ title: t.title, sort_order: t.sort_order, revision: t.revision })),
  ).toEqual([
    { title: "R1", sort_order: 1, revision: 1 },
    { title: "R2", sort_order: 1, revision: 1 },
    { title: "R3", sort_order: 2, revision: 1 },
    { title: "Intruder", sort_order: 3, revision: 1 },
  ]);
}, 60_000);

test("I-03 書き込み時競合（move-date）：スナップショット後の移動先追加で旧 batch は全 changes 0・両日版不変・未移動", async () => {
  const fromDate = "2026-12-16";
  const toDate = "2026-12-17";
  const db = harness.appDb;

  const mover = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId("conflict-move"),
    title: "Mover",
    scheduled_date: fromDate,
  });
  expect(mover.list_version).toBe(1);

  const fromSnap = await api<DateListResponse>(`${tasksPath}/dates/${fromDate}`, 200);
  const toSnap = await api<DateListResponse>(`${tasksPath}/dates/${toDate}`, 200);
  expect(fromSnap.list_version).toBe(1);
  expect(toSnap.list_version).toBe(0);

  const staleBatch = buildMoveDateWriteBatch(db, {
    taskId: mover.task.id,
    expectedRevision: mover.task.revision,
    fromDate,
    toDate,
    actualFromVersion: fromSnap.list_version,
    actualToVersion: toSnap.list_version,
    sortOrder: 1,
    renumberUpdates: [],
    nowIso: "2026-12-13T03:00:00.000Z",
  });

  // 書き込み前に移動先へ別タスクを追加（toDate の list_version が 0 -> 1 に進む）
  const intruder = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId("conflict-move-to"),
    title: "ToDate Intruder",
    scheduled_date: toDate,
  });
  expect(intruder.list_version).toBe(1);

  // 旧 batch を実行 -> 全 statement の meta.changes が 0
  const results = await db.batch(staleBatch.statements);
  for (const result of results) {
    expect(result.meta.changes).toBe(0);
  }
  expect(results[staleBatch.taskResultIndex]?.results).toEqual([]);

  // 移動元・移動先の版とも敗者による加算なし、対象タスクは移動していない
  const fromAfter = await api<DateListResponse>(`${tasksPath}/dates/${fromDate}`, 200);
  const toAfter = await api<DateListResponse>(`${tasksPath}/dates/${toDate}`, 200);
  expect(fromAfter.list_version).toBe(1);
  expect(fromAfter.tasks.map((t) => ({ id: t.id, revision: t.revision }))).toEqual([
    { id: mover.task.id, revision: 1 },
  ]);
  expect(toAfter.list_version).toBe(1);
  expect(toAfter.tasks.map((t) => t.id)).toEqual([intruder.task.id]);
}, 60_000);

test("I-03 書き込み時競合（PATCH）：スナップショット後の別編集で旧 batch は全 changes 0・版加算なし", async () => {
  const date = "2026-12-18";
  const db = harness.appDb;

  const created = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId("conflict-patch"),
    title: "Original",
    scheduled_date: date,
  });
  expect(created.list_version).toBe(1);

  // スナップショット（revision=1）をもとに旧 PATCH batch を構築
  const staleBatch = buildPatchWriteBatch(db, {
    taskId: created.task.id,
    scheduledDate: date,
    expectedRevision: created.task.revision,
    updates: [["title", "Loser Title"]],
    nowIso: "2026-12-13T03:00:00.000Z",
  });

  // 書き込み前に同じタスクを API で編集（revision: 1 -> 2, list_version: 1 -> 2）
  const winner = await api<TaskMutationResponse>(`${tasksPath}/${created.task.id}`, 200, "PATCH", {
    expected_revision: 1,
    title: "Winner Title",
  });
  expect(winner.task.revision).toBe(2);
  expect(winner.list_version).toBe(2);

  // 旧 batch を実行 -> 全 statement の meta.changes が 0
  const results = await db.batch(staleBatch.statements);
  for (const result of results) {
    expect(result.meta.changes).toBe(0);
  }
  expect(results[staleBatch.taskResultIndex]?.results).toEqual([]);

  // 版加算なし・勝者の編集内容が保持されている
  const after = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(after.list_version).toBe(2);
  expect(after.tasks[0]).toMatchObject({
    id: created.task.id,
    title: "Winner Title",
    revision: 2,
  });
}, 60_000);

test("M-04 初回作成応答（保存応答と同一生成元）が DB 上の実体（GET）と完全一致する（非デフォルト項目・位置指定あり／日付なし）", async () => {
  const date = "2026-12-19";
  const a = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId("m04-a"),
    title: "M04 A",
    scheduled_date: date,
  });
  const b = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId("m04-b"),
    title: "M04 B",
    scheduled_date: date,
  });

  // 日付あり：description_md・project_id・estimated_sec・位置指定をすべて非デフォルトで指定
  const datedPayload = {
    operation_id: nextOpId("m04-dated"),
    title: "M04 中間タスク",
    description_md: "## 詳細\n- 箇条書き",
    project_id: "proj-1",
    scheduled_date: date,
    estimated_sec: 1500,
    before_task_id: a.task.id,
    after_task_id: b.task.id,
  };
  const createdDated = await api<TaskMutationResponse>(tasksPath, 201, "POST", datedPayload);
  expect(createdDated.list_version).toBe(3);

  const listedDated = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  const fetchedDated = listedDated.tasks.find((t) => t.id === createdDated.task.id);
  expect(fetchedDated).toEqual(createdDated.task);

  const replayedDated = await api<TaskMutationResponse>(tasksPath, 200, "POST", datedPayload);
  expect(replayedDated).toEqual(createdDated);

  // 日付なし：非デフォルト項目を含む作成でも DB 上の実体と完全一致
  const undatedPayload = {
    operation_id: nextOpId("m04-undated"),
    title: "M04 日付未指定タスク",
    description_md: "未指定本文",
    project_id: "proj-1",
    scheduled_date: null,
    estimated_sec: 900,
  };
  const createdUndated = await api<TaskMutationResponse>(tasksPath, 201, "POST", undatedPayload);
  expect(createdUndated.list_version).toBeNull();

  const listedUndated = await api<UndatedListResponse>(`${tasksPath}/undated`, 200);
  const fetchedUndated = listedUndated.tasks.find((t) => t.id === createdUndated.task.id);
  expect(fetchedUndated).toEqual(createdUndated.task);

  const replayedUndated = await api<TaskMutationResponse>(tasksPath, 200, "POST", undatedPayload);
  expect(replayedUndated).toEqual(createdUndated);
}, 60_000);

test("I-04 並行再送（位置指定なし・同一内容）：Promise.all で 201/200・同一タスク ID・登録 1 件・一覧版 +1 のみ", async () => {
  const date = "2026-12-20";
  const payload = {
    operation_id: nextOpId("concurrent-same"),
    title: "並行同一タスク",
    description_md: "同時送信",
    scheduled_date: date,
  };

  const [r1, r2] = await Promise.all([
    rawApi<TaskMutationResponse>(tasksPath, "POST", payload),
    rawApi<TaskMutationResponse>(tasksPath, "POST", payload),
  ]);

  expect([r1.status, r2.status].sort((x, y) => x - y)).toEqual([200, 201]);
  expect(r1.body).toEqual(r2.body);
  expect(r1.body.list_version).toBe(1);

  const listed = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(listed.list_version).toBe(1);
  expect(listed.tasks).toHaveLength(1);
  expect(listed.tasks[0]?.id).toBe(r1.body.task.id);
}, 60_000);

test("C-03 並行再送（位置指定あり・同一内容）：勝者の挿入で敗者の隣接指定が無効化されても 200 保存応答・登録 1 件", async () => {
  const date = "2026-12-21";
  const a = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId("concurrent-pos-a"),
    title: "Pos A",
    scheduled_date: date,
  });
  const b = await api<TaskMutationResponse>(tasksPath, 201, "POST", {
    operation_id: nextOpId("concurrent-pos-b"),
    title: "Pos B",
    scheduled_date: date,
  });

  const payload = {
    operation_id: nextOpId("concurrent-pos-between"),
    title: "Pos Between",
    scheduled_date: date,
    before_task_id: a.task.id,
    after_task_id: b.task.id,
  };

  const [r1, r2] = await Promise.all([
    rawApi<TaskMutationResponse>(tasksPath, "POST", payload),
    rawApi<TaskMutationResponse>(tasksPath, "POST", payload),
  ]);

  expect([r1.status, r2.status].sort((x, y) => x - y)).toEqual([200, 201]);
  expect(r1.body).toEqual(r2.body);
  expect(r1.body.list_version).toBe(3);

  const listed = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(listed.list_version).toBe(3);
  expect(listed.tasks.map((t) => t.id)).toEqual([a.task.id, r1.body.task.id, b.task.id]);
}, 60_000);

test("I-04 並行再送（異内容）：同一 operation_id で一方だけ 201、他方は 409 fingerprint_mismatch、登録 1 件", async () => {
  const date = "2026-12-22";
  const opId = nextOpId("concurrent-diff");
  const payloadA = {
    operation_id: opId,
    title: "並行内容 A",
    scheduled_date: date,
  };
  const payloadB = {
    operation_id: opId,
    title: "並行内容 B",
    scheduled_date: date,
  };

  const [r1, r2] = await Promise.all([
    rawApi<TaskMutationResponse | { error: string }>(tasksPath, "POST", payloadA),
    rawApi<TaskMutationResponse | { error: string }>(tasksPath, "POST", payloadB),
  ]);

  expect([r1.status, r2.status].sort((x, y) => x - y)).toEqual([201, 409]);
  const winner = r1.status === 201 ? r1 : r2;
  const loser = r1.status === 409 ? r1 : r2;
  expect(loser.body).toEqual({ error: "fingerprint_mismatch" });

  const winnerBody = winner.body as TaskMutationResponse;
  expect(winnerBody.list_version).toBe(1);

  const listed = await api<DateListResponse>(`${tasksPath}/dates/${date}`, 200);
  expect(listed.list_version).toBe(1);
  expect(listed.tasks).toHaveLength(1);
  expect(listed.tasks[0]).toEqual(winnerBody.task);
}, 60_000);
