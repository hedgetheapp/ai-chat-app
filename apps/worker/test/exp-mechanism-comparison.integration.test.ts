import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createHarness, type Harness } from "./harness";

/**
 * T-17 / B12 Q-06: EXP 計上方式の比較検証（検証用 D1）
 *
 * 方式A「行 ID バインド」: 挿入試行ごとに新規発行した行 ID を条件付き INSERT に使い、
 *   後続の残高・Lv・帯・戦歴更新を「その行 ID のイベント行が存在すること」でゲートする。
 * 方式B「トリガー」: exp_events への INSERT トリガーで残高・Lv・帯・戦歴を更新する。
 *
 * 両方式で B10 後半 §6／B8 §7.2 の不変条件を確認する：
 * - 新規計上時に結果確定の db.batch() 内でイベント・残高・Lv・戦歴が一貫して更新される
 * - 同一キーの順次再送・並行実行・一部競合で、一意キー競合側の差分がすべて0になる
 * - バッチ途中の失敗で部分更新が残らず、再試行が成立する
 * - 方式Aでは同一バッチの後続処理が実際に挿入された行を識別できる
 * - 方式Bでは新規挿入時と一意キー競合時の発火・更新範囲を確認する
 * - 通常時・競合時の読み取り行数・書き込み行数を meta で計測する
 */

const hookTimeout = 120_000;

type MemberState = {
  rpg_exp: number;
  rpg_level: number;
  rpg_frame_tier: string;
  completed_tasks_count: number;
  created_docs_count: number;
};

type Ev = {
  rowId: string;
  eventType: string;
  delta: number;
  sourceRefId: string;
  counter?: "completed_tasks_count" | "created_docs_count" | null;
};

describe("T-17 Q-06 EXP mechanism comparison", () => {
  let harness: Harness;
  let db: D1Database;
  let seq = 0;

  const nextId = (prefix: string) => `${prefix}-${++seq}`;

  async function createMember(memberId: string, initialExp = 0) {
    await db
      .prepare(
        `INSERT INTO ai_providers (id, provider_key, display_name, adapter_type, created_at, updated_at)
         VALUES ('provider-q06', 'gemini_agy', 'Q06', 'gemini_agy', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
         ON CONFLICT(id) DO NOTHING`,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO ai_members (id, name, provider_id, rpg_exp, created_at, updated_at)
         VALUES (?, ?, 'provider-q06', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .bind(memberId, memberId, initialExp)
      .run();
    // 初期 EXP に見合う Lv・帯に揃える
    await db
      .prepare(
        `UPDATE ai_members SET rpg_level = ${levelSql}, rpg_frame_tier = 'bronze' WHERE id = ?`,
      )
      .bind(memberId)
      .run();
    await db
      .prepare(`UPDATE ai_members SET rpg_frame_tier = ${tierSql} WHERE id = ?`)
      .bind(memberId)
      .run();
  }

  async function memberState(memberId: string): Promise<MemberState> {
    const row = await db
      .prepare(
        "SELECT rpg_exp, rpg_level, rpg_frame_tier, completed_tasks_count, created_docs_count FROM ai_members WHERE id = ?",
      )
      .bind(memberId)
      .first<MemberState>();
    if (!row) throw new Error("member not found");
    return row;
  }

  async function eventCount(memberId: string): Promise<number> {
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM exp_events WHERE target_id = ?")
      .bind(memberId)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  // レベル曲線 50*L*(L-1) の閾値（L2=100, L3=300, L4=600, L5=1000, L6=1500）による換算
  const levelSql = `(CASE WHEN rpg_exp >= 1500 THEN 6 WHEN rpg_exp >= 1000 THEN 5 WHEN rpg_exp >= 600 THEN 4 WHEN rpg_exp >= 300 THEN 3 WHEN rpg_exp >= 100 THEN 2 ELSE 1 END)`;
  const tierSql = `(CASE WHEN rpg_level >= 20 THEN 'epic' WHEN rpg_level >= 10 THEN 'gold' WHEN rpg_level >= 5 THEN 'silver' ELSE 'bronze' END)`;

  function insertEventSql() {
    return `INSERT INTO exp_events (id, target_type, target_id, event_type, exp_delta, source_ref_type, source_ref_id, created_at)
            SELECT ?, 'ai_member', ?, ?, ?, 'ai_job', ?, '2026-01-01T00:00:00.000Z'
            WHERE NOT EXISTS (
              SELECT 1 FROM exp_events
              WHERE target_type = 'ai_member' AND target_id = ? AND event_type = ? AND source_ref_id = ?
            )`;
  }

  // ---- 方式A: 行 ID バインド ----
  function creditBatchA(memberId: string, events: Ev[]) {
    const statements: D1PreparedStatement[] = [];
    for (const ev of events) {
      statements.push(
        db
          .prepare(insertEventSql())
          .bind(
            ev.rowId,
            memberId,
            ev.eventType,
            ev.delta,
            ev.sourceRefId,
            memberId,
            ev.eventType,
            ev.sourceRefId,
          ),
      );
    }
    for (const ev of events) {
      statements.push(
        db
          .prepare(
            `UPDATE ai_members
             SET rpg_exp = rpg_exp + ?
             WHERE id = ?
               AND EXISTS (
                 SELECT 1 FROM exp_events
                 WHERE id = ? AND target_type = 'ai_member' AND target_id = ai_members.id AND event_type = ?
               )`,
          )
          .bind(ev.delta, memberId, ev.rowId, ev.eventType),
      );
      if (ev.counter) {
        statements.push(
          db
            .prepare(
              `UPDATE ai_members
               SET ${ev.counter} = ${ev.counter} + 1
               WHERE id = ?
                 AND EXISTS (
                   SELECT 1 FROM exp_events
                   WHERE id = ? AND target_type = 'ai_member' AND target_id = ai_members.id AND event_type = ?
                 )`,
            )
            .bind(memberId, ev.rowId, ev.eventType),
        );
      }
    }
    // Lv・帯の再計算も、今回のバッチで実挿入された行が1件以上ある場合にだけ従属させる
    const idList = events.map(() => "?").join(",");
    statements.push(
      db
        .prepare(
          `UPDATE ai_members SET rpg_level = ${levelSql}
           WHERE id = ?
             AND EXISTS (
               SELECT 1 FROM exp_events
               WHERE id IN (${idList}) AND target_type = 'ai_member' AND target_id = ai_members.id
             )`,
        )
        .bind(memberId, ...events.map((e) => e.rowId)),
    );
    statements.push(
      db
        .prepare(
          `UPDATE ai_members SET rpg_frame_tier = ${tierSql}
           WHERE id = ?
             AND EXISTS (
               SELECT 1 FROM exp_events
               WHERE id IN (${idList}) AND target_type = 'ai_member' AND target_id = ai_members.id
             )`,
        )
        .bind(memberId, ...events.map((e) => e.rowId)),
    );
    return statements;
  }

  // ---- 方式B: トリガー ----
  async function installTriggerB() {
    await db
      .prepare(
        `CREATE TRIGGER IF NOT EXISTS exp_events_after_insert AFTER INSERT ON exp_events BEGIN
           UPDATE ai_members SET rpg_exp = rpg_exp + NEW.exp_delta WHERE id = NEW.target_id AND NEW.target_type = 'ai_member';
           UPDATE ai_members SET completed_tasks_count = completed_tasks_count + 1 WHERE id = NEW.target_id AND NEW.target_type = 'ai_member' AND NEW.event_type = 'task_completed';
           UPDATE ai_members SET created_docs_count = created_docs_count + 1 WHERE id = NEW.target_id AND NEW.target_type = 'ai_member' AND NEW.event_type = 'doc_created';
           UPDATE ai_members SET rpg_level = ${levelSql} WHERE id = NEW.target_id AND NEW.target_type = 'ai_member';
           UPDATE ai_members SET rpg_frame_tier = ${tierSql} WHERE id = NEW.target_id AND NEW.target_type = 'ai_member';
         END`,
      )
      .run();
  }

  function creditBatchB(memberId: string, events: Ev[]) {
    return events.map((ev) =>
      db
        .prepare(insertEventSql())
        .bind(
          ev.rowId,
          memberId,
          ev.eventType,
          ev.delta,
          ev.sourceRefId,
          memberId,
          ev.eventType,
          ev.sourceRefId,
        ),
    );
  }

  function sumMeta(results: D1Result[], key: "rows_read" | "rows_written") {
    return results.reduce((acc, r) => {
      const value = (r.meta as unknown as Record<string, unknown>)[key];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`Missing or invalid D1 meta: ${key}`);
      }
      return acc + value;
    }, 0);
  }

  beforeAll(async () => {
    harness = await createHarness();
    db = harness.appDb;
  }, hookTimeout);

  describe("mechanism A (row-id binding)", () => {
    test("new credit updates event, balance, level and counter consistently in one batch", async () => {
      const member = nextId("member-a");
      await createMember(member);
      const rowId1 = nextId("ev");
      const rowId2 = nextId("ev");
      const results = await db.batch(
        creditBatchA(member, [
          { rowId: rowId1, eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
          {
            rowId: rowId2,
            eventType: "task_completed",
            delta: 20,
            sourceRefId: "task-1",
            counter: "completed_tasks_count",
          },
        ]),
      );
      const inserted = await db
        .prepare("SELECT id FROM exp_events WHERE id IN (?, ?)")
        .bind(rowId1, rowId2)
        .all();
      expect(inserted.results).toHaveLength(2);
      expect(results[0]?.meta.changes).toBe(1);
      expect(await memberState(member)).toEqual({
        rpg_exp: 120,
        rpg_level: 2,
        rpg_frame_tier: "bronze",
        completed_tasks_count: 1,
        created_docs_count: 0,
      });
    }, 60_000);

    test("full conflict resend: every subsequent update reports 0 changes", async () => {
      const member = nextId("member-a");
      await createMember(member);
      await db.batch(
        creditBatchA(member, [
          { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
          {
            rowId: nextId("ev"),
            eventType: "task_completed",
            delta: 20,
            sourceRefId: "task-1",
            counter: "completed_tasks_count",
          },
        ]),
      );
      const before = await memberState(member);
      const results = await db.batch(
        creditBatchA(member, [
          { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
          {
            rowId: nextId("ev"),
            eventType: "task_completed",
            delta: 20,
            sourceRefId: "task-1",
            counter: "completed_tasks_count",
          },
        ]),
      );
      // 挿入だけでなく、残高・カウンタ・Lv・帯の全後続更新が0件であることを changes で確認する
      for (const r of results) expect(r.meta.changes).toBe(0);
      expect(await memberState(member)).toEqual(before);
      expect(await eventCount(member)).toBe(2);
    }, 60_000);

    test("partial conflicts credit only the newly inserted events", async () => {
      // job 計上済み → job+task の入力では task 分だけが加算される
      const m1 = nextId("member-a");
      await createMember(m1);
      await db.batch(
        creditBatchA(m1, [
          { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
        ]),
      );
      await db.batch(
        creditBatchA(m1, [
          { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
          {
            rowId: nextId("ev"),
            eventType: "task_completed",
            delta: 20,
            sourceRefId: "task-1",
            counter: "completed_tasks_count",
          },
        ]),
      );
      expect(await memberState(m1)).toEqual({
        rpg_exp: 120,
        rpg_level: 2,
        rpg_frame_tier: "bronze",
        completed_tasks_count: 1,
        created_docs_count: 0,
      });
      expect(await eventCount(m1)).toBe(2);

      // task 計上済み → job+task の入力では job 分だけが加算され、カウンタは再加算されない
      const m2 = nextId("member-a");
      await createMember(m2);
      await db.batch(
        creditBatchA(m2, [
          {
            rowId: nextId("ev"),
            eventType: "task_completed",
            delta: 20,
            sourceRefId: "task-1",
            counter: "completed_tasks_count",
          },
        ]),
      );
      await db.batch(
        creditBatchA(m2, [
          { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
          {
            rowId: nextId("ev"),
            eventType: "task_completed",
            delta: 20,
            sourceRefId: "task-1",
            counter: "completed_tasks_count",
          },
        ]),
      );
      expect(await memberState(m2)).toEqual({
        rpg_exp: 120,
        rpg_level: 2,
        rpg_frame_tier: "bronze",
        completed_tasks_count: 1,
        created_docs_count: 0,
      });
      expect(await eventCount(m2)).toBe(2);
    }, 60_000);

    test("concurrent duplicate batches credit exactly once", async () => {
      const member = nextId("member-a");
      await createMember(member);
      const build = () =>
        creditBatchA(member, [
          { rowId: nextId("ev"), eventType: "job_completed", delta: 10, sourceRefId: "job-1" },
        ]);
      await Promise.all([db.batch(build()), db.batch(build())]);
      expect((await memberState(member)).rpg_exp).toBe(10);
      expect(await eventCount(member)).toBe(1);
    }, 60_000);

    test("mid-batch failure rolls back event, balance, level, tier and counter; retry credits exactly once", async () => {
      const member = nextId("member-a");
      await createMember(member, 900);
      const before = await memberState(member);
      expect(before).toEqual({
        rpg_exp: 900,
        rpg_level: 4,
        rpg_frame_tier: "bronze",
        completed_tasks_count: 0,
        created_docs_count: 0,
      });
      const statements = creditBatchA(member, [
        { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
        {
          rowId: nextId("ev"),
          eventType: "task_completed",
          delta: 20,
          sourceRefId: "task-1",
          counter: "completed_tasks_count",
        },
      ]);
      // 先行文が実行された後に失敗する文（主キー競合）を末尾に置く
      statements.push(
        db.prepare(
          "INSERT INTO ai_providers (id, provider_key, display_name, adapter_type, created_at, updated_at) VALUES ('provider-q06', 'dup', 'dup', 'gemini_agy', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
        ),
      );
      await expect(db.batch(statements)).rejects.toThrow(
        /UNIQUE constraint failed: ai_providers\.id/,
      );
      expect(await memberState(member)).toEqual(before);
      expect(await eventCount(member)).toBe(0);
      await db.batch(
        creditBatchA(member, [
          { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
          {
            rowId: nextId("ev"),
            eventType: "task_completed",
            delta: 20,
            sourceRefId: "task-1",
            counter: "completed_tasks_count",
          },
        ]),
      );
      expect(await memberState(member)).toEqual({
        rpg_exp: 1020,
        rpg_level: 5,
        rpg_frame_tier: "silver",
        completed_tasks_count: 1,
        created_docs_count: 0,
      });
      expect(await eventCount(member)).toBe(2);
    }, 60_000);

    test("re-executing the identical batch arguments is the known hazard (same row id re-recognized)", async () => {
      const member = nextId("member-a");
      await createMember(member);
      const rowId = nextId("ev");
      const build = () =>
        creditBatchA(member, [
          { rowId, eventType: "job_completed", delta: 10, sourceRefId: "job-1" },
        ]);
      await db.batch(build());
      // 同一引数（同一行 ID）のバッチをそのまま再実行すると、既存行を今回の挿入と誤認して二重加算する。
      // B8 §7.2 の成立条件「行 ID は挿入試行ごとに新規発行し、再実行され得るバッチで流用しない」が必須であることの実証。
      await db.batch(build());
      expect((await memberState(member)).rpg_exp).toBe(20);
      expect(await eventCount(member)).toBe(1);
    }, 60_000);
  });

  describe("mechanism B (trigger)", () => {
    beforeAll(async () => {
      await installTriggerB();
    }, hookTimeout);

    afterAll(async () => {
      await db.prepare("DROP TRIGGER IF EXISTS exp_events_after_insert").run();
    });

    test("new credit updates event, balance, level and counter via trigger", async () => {
      const member = nextId("member-b");
      await createMember(member);
      await db.batch(
        creditBatchB(member, [
          { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
          { rowId: nextId("ev"), eventType: "task_completed", delta: 20, sourceRefId: "task-1" },
        ]),
      );
      expect(await memberState(member)).toEqual({
        rpg_exp: 120,
        rpg_level: 2,
        rpg_frame_tier: "bronze",
        completed_tasks_count: 1,
        created_docs_count: 0,
      });
    }, 60_000);

    test("full conflict resend and partial conflicts behave per unique key", async () => {
      const member = nextId("member-b");
      await createMember(member);
      await db.batch(
        creditBatchB(member, [
          { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
        ]),
      );
      // 一部競合：task 分だけ加算される
      await db.batch(
        creditBatchB(member, [
          { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
          { rowId: nextId("ev"), eventType: "task_completed", delta: 20, sourceRefId: "task-1" },
        ]),
      );
      expect(await memberState(member)).toEqual({
        rpg_exp: 120,
        rpg_level: 2,
        rpg_frame_tier: "bronze",
        completed_tasks_count: 1,
        created_docs_count: 0,
      });
      expect(await eventCount(member)).toBe(2);
      // 全件競合：差分0
      const beforeB = await memberState(member);
      await db.batch(
        creditBatchB(member, [
          { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
          { rowId: nextId("ev"), eventType: "task_completed", delta: 20, sourceRefId: "task-1" },
        ]),
      );
      expect(await memberState(member)).toEqual(beforeB);
      expect(await eventCount(member)).toBe(2);

      // task 計上済み → job+task の入力では job 分だけが加算され、カウンタは再加算されない
      const member2 = nextId("member-b");
      await createMember(member2);
      await db.batch(
        creditBatchB(member2, [
          { rowId: nextId("ev"), eventType: "task_completed", delta: 20, sourceRefId: "task-1" },
        ]),
      );
      expect(await memberState(member2)).toMatchObject({ rpg_exp: 20, completed_tasks_count: 1 });
      expect(await eventCount(member2)).toBe(1);
      await db.batch(
        creditBatchB(member2, [
          { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
          { rowId: nextId("ev"), eventType: "task_completed", delta: 20, sourceRefId: "task-1" },
        ]),
      );
      expect(await memberState(member2)).toEqual({
        rpg_exp: 120,
        rpg_level: 2,
        rpg_frame_tier: "bronze",
        completed_tasks_count: 1,
        created_docs_count: 0,
      });
      expect(await eventCount(member2)).toBe(2);
    }, 60_000);

    test("concurrent duplicates credit exactly once; identical-batch re-execution is safe", async () => {
      const member = nextId("member-b");
      await createMember(member);
      const rowId = nextId("ev");
      const build = () =>
        creditBatchB(member, [
          { rowId, eventType: "job_completed", delta: 10, sourceRefId: "job-1" },
        ]);
      await Promise.all([db.batch(build()), db.batch(build())]);
      await db.batch(build());
      expect((await memberState(member)).rpg_exp).toBe(10);
      expect(await eventCount(member)).toBe(1);
    }, 60_000);

    test("mid-batch failure rolls back trigger effects too; retry credits exactly once", async () => {
      const member = nextId("member-b");
      await createMember(member, 900);
      const before = await memberState(member);
      expect(before).toEqual({
        rpg_exp: 900,
        rpg_level: 4,
        rpg_frame_tier: "bronze",
        completed_tasks_count: 0,
        created_docs_count: 0,
      });
      const statements = creditBatchB(member, [
        { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
        { rowId: nextId("ev"), eventType: "task_completed", delta: 20, sourceRefId: "task-1" },
      ]);
      statements.push(
        db.prepare(
          "INSERT INTO ai_providers (id, provider_key, display_name, adapter_type, created_at, updated_at) VALUES ('provider-q06', 'dup', 'dup', 'gemini_agy', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
        ),
      );
      await expect(db.batch(statements)).rejects.toThrow(
        /UNIQUE constraint failed: ai_providers\.id/,
      );
      expect(await memberState(member)).toEqual(before);
      expect(await eventCount(member)).toBe(0);
      await db.batch(
        creditBatchB(member, [
          { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: "job-1" },
          { rowId: nextId("ev"), eventType: "task_completed", delta: 20, sourceRefId: "task-1" },
        ]),
      );
      expect(await memberState(member)).toEqual({
        rpg_exp: 1020,
        rpg_level: 5,
        rpg_frame_tier: "silver",
        completed_tasks_count: 1,
        created_docs_count: 0,
      });
      expect(await eventCount(member)).toBe(2);
    }, 60_000);

    test("trigger scope: user-target events do not touch member balances", async () => {
      const member = nextId("member-b");
      await createMember(member);
      await db
        .prepare(
          `INSERT INTO exp_events (id, target_type, target_id, event_type, exp_delta, source_ref_type, source_ref_id, created_at)
             VALUES (?, 'user', ?, 'approval_granted', 10, 'approval', 'job-1', '2026-01-01T00:00:00.000Z')`,
        )
        .bind(nextId("ev"), member)
        .run();
      expect((await memberState(member)).rpg_exp).toBe(0);
    }, 60_000);
  });

  test("measurement: rows read/written and explain plans for both mechanisms", async () => {
    const events = (tag: string): Ev[] => [
      { rowId: nextId("ev"), eventType: "job_completed", delta: 100, sourceRefId: `job-${tag}` },
      {
        rowId: nextId("ev"),
        eventType: "task_completed",
        delta: 20,
        sourceRefId: `task-${tag}`,
        counter: "completed_tasks_count",
      },
    ];

    // 方式A：新規・競合
    const mA = nextId("member-m");
    await createMember(mA);
    const aNew = await db.batch(creditBatchA(mA, events("a")));
    const aConflict = await db.batch(creditBatchA(mA, events("a")));
    const aNewMeta = {
      statements: aNew.length,
      rowsRead: sumMeta(aNew, "rows_read"),
      rowsWritten: sumMeta(aNew, "rows_written"),
    };
    const aConflictMeta = {
      statements: aConflict.length,
      rowsRead: sumMeta(aConflict, "rows_read"),
      rowsWritten: sumMeta(aConflict, "rows_written"),
    };
    expect(aConflictMeta.rowsWritten).toBe(0);
    expect(aNewMeta.statements).toBe(7);
    expect(aNewMeta.rowsRead).toBeGreaterThan(0);
    expect(aNewMeta.rowsWritten).toBeGreaterThan(0);

    // 方式B：新規・競合（トリガーはこのテスト内だけ設置し、失敗時も必ず外す）
    await installTriggerB();
    let bNewMeta: { statements: number; rowsRead: number; rowsWritten: number };
    let bConflictMeta: { statements: number; rowsRead: number; rowsWritten: number };
    try {
      const mB = nextId("member-m");
      await createMember(mB);
      const bNew = await db.batch(creditBatchB(mB, events("b")));
      const bConflict = await db.batch(creditBatchB(mB, events("b")));
      bNewMeta = {
        statements: bNew.length,
        rowsRead: sumMeta(bNew, "rows_read"),
        rowsWritten: sumMeta(bNew, "rows_written"),
      };
      bConflictMeta = {
        statements: bConflict.length,
        rowsRead: sumMeta(bConflict, "rows_read"),
        rowsWritten: sumMeta(bConflict, "rows_written"),
      };
    } finally {
      await db.prepare("DROP TRIGGER IF EXISTS exp_events_after_insert").run();
    }
    expect(bConflictMeta.rowsWritten).toBe(0);
    expect(bNewMeta.statements).toBe(2);
    expect(bNewMeta.rowsRead).toBeGreaterThan(0);
    expect(bNewMeta.rowsWritten).toBeGreaterThan(0);

    console.log(
      `Q-06 measurement: A new=${JSON.stringify(aNewMeta)} A conflict=${JSON.stringify(aConflictMeta)} B new=${JSON.stringify(bNewMeta)} B conflict=${JSON.stringify(bConflictMeta)}`,
    );

    // 実行計画：挿入の一意キー照合は UNIQUE インデックスの SEARCH で、exp_events の全表走査はない
    const planInsert = await db
      .prepare(
        `EXPLAIN QUERY PLAN
           INSERT INTO exp_events (id, target_type, target_id, event_type, exp_delta, source_ref_type, source_ref_id, created_at)
           SELECT 'x', 'ai_member', 'm', 'job_completed', 10, 'ai_job', 'j', '2026-01-01T00:00:00.000Z'
           WHERE NOT EXISTS (SELECT 1 FROM exp_events WHERE target_type = 'ai_member' AND target_id = 'm' AND event_type = 'job_completed' AND source_ref_id = 'j')`,
      )
      .all<{ detail: string }>();
    const insertText = planInsert.results.map((r) => r.detail).join(" | ");
    expect(insertText).toContain(
      "SEARCH exp_events USING COVERING INDEX sqlite_autoindex_exp_events_2",
    );
    expect(insertText).not.toContain("SCAN exp_events");

    // 方式A固有の後続更新（EXISTS 照合）も主キー／インデックスで処理される
    const planGated = await db
      .prepare(
        `EXPLAIN QUERY PLAN
           UPDATE ai_members SET rpg_exp = rpg_exp + 10
           WHERE id = 'm' AND EXISTS (SELECT 1 FROM exp_events WHERE id = 'e' AND target_type = 'ai_member' AND target_id = ai_members.id AND event_type = 'job_completed')`,
      )
      .all<{ detail: string }>();
    const gatedText = planGated.results.map((r) => r.detail).join(" | ");
    expect(gatedText).toContain("SEARCH ai_members USING INDEX sqlite_autoindex_ai_members_1");
    expect(gatedText).toContain("SEARCH exp_events USING INDEX sqlite_autoindex_exp_events_1");
    expect(gatedText).not.toContain("SCAN exp_events");
    expect(gatedText).not.toContain("SCAN ai_members");
    console.log(`Q-06 plans: insert: ${insertText} || gated update: ${gatedText}`);
  }, 60_000);
});
