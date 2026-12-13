import {
  type ExpEventType,
  type ExpSourceRefType,
  type ExpTargetType,
  generateUuidV7,
} from "@ai-chat-app/shared";
import { nextUpdatedAtSql } from "../jobs/shared";

export type ExpCounterColumn = "completed_tasks_count" | "created_docs_count";

export type ExpCredit = {
  target_type: ExpTargetType;
  target_id: string;
  event_type: ExpEventType;
  exp_delta: number;
  source_ref_type: ExpSourceRefType;
  source_ref_id: string;
  counter?: ExpCounterColumn;
};

export type ExpSqlGuard = {
  sql: string;
  binds: readonly unknown[];
};

/**
 * B8 §7.3 レベル曲線 `50 * L * (L - 1)` に基づき、累計 EXP カラムから最大到達 Lv を算出する SQL 式。
 * 浮動小数点誤差や math 拡張の有無に依存しない整数再帰 CTE を使用する。
 */
function levelFromExpSql(expColumn: string): string {
  return `(
    WITH RECURSIVE lv(l) AS (
      SELECT 1
      UNION ALL
      SELECT l + 1 FROM lv WHERE 50 * (l + 1) * l <= ${expColumn}
    )
    SELECT MAX(l) FROM lv
  )`;
}

/**
 * B8 §7.3 フレーム帯（bronze 1-4 / silver 5-9 / gold 10-19 / epic 20+）。
 * 各帯の境界 EXP は 50*L*(L-1): Lv5=1000, Lv10=4500, Lv20=19000。
 */
function frameTierFromExpSql(expColumn: string): string {
  return `CASE
    WHEN ${expColumn} < 1000 THEN 'bronze'
    WHEN ${expColumn} < 4500 THEN 'silver'
    WHEN ${expColumn} < 19000 THEN 'gold'
    ELSE 'epic'
  END`;
}

function newExpRowId(timestampMs: number): string {
  return generateUuidV7({
    timestampMs,
    randomBytes: crypto.getRandomValues(new Uint8Array(10)),
  });
}

/**
 * 発生源タスク ID に対して、対象を問わず既存の task_completed イベントが存在するかを返す。
 * B8 §7.1 の「task_completed の初回保証（タスク単位）」の事前判定に利用できる。
 */
export async function hasExistingTaskCompletedExp(
  db: D1Database,
  taskId: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS found FROM exp_events
       WHERE event_type = 'task_completed' AND source_ref_id = ?
       LIMIT 1`,
    )
    .bind(taskId)
    .first<{ found: number }>();
  return row !== null;
}

/**
 * B8 §7.2 行 ID バインド方式による EXP 計上 SQL 群を構築する。
 *
 * - 呼び出しごとに各クレジットへ新規 UUIDv7 の行 ID を発行する（再実行で流用しない）。
 * - 同一バッチ内で重複する一意キー（および同一タスクの task_completed）は1件にまとめる。
 * - 各イベントについて：
 *   1. 条件付き INSERT OR IGNORE（一意キー競合、task_completed の既存チェック、呼び出し元ガードを検証）
 *   2. 残高更新（ai_members.rpg_exp / app_users.commander_exp）＋必要なら戦歴カウンタ更新
 *      ※新規発行した行 ID・target_type・target_id・event_type を照合
 * - 対象ごとに1回だけ Lv（および ai_members は rpg_frame_tier）を再計算する。
 *   今回の行 ID 群に対象種別・対象 ID が一致する実挿入行が1件以上ある場合のみ発火する。
 */
export function buildExpCreditStatements(
  db: D1Database,
  credits: readonly ExpCredit[],
  nowIso: string,
  guard?: ExpSqlGuard,
): D1PreparedStatement[] {
  if (credits.length === 0) return [];

  const timestampMs = Date.parse(nowIso);
  const seenKeys = new Set<string>();
  const seenTaskCompleted = new Set<string>();
  const deduped: Array<ExpCredit & { rowId: string }> = [];

  for (const credit of credits) {
    if (!Number.isSafeInteger(credit.exp_delta) || credit.exp_delta < 0) {
      throw new RangeError(
        `exp_delta must be a non-negative safe integer, got ${credit.exp_delta}`,
      );
    }
    const uniqueKey = `${credit.target_type}\0${credit.target_id}\0${credit.event_type}\0${credit.source_ref_id}`;
    if (seenKeys.has(uniqueKey)) continue;
    if (credit.event_type === "task_completed") {
      if (seenTaskCompleted.has(credit.source_ref_id)) continue;
      seenTaskCompleted.add(credit.source_ref_id);
    }
    seenKeys.add(uniqueKey);
    deduped.push({ ...credit, rowId: newExpRowId(timestampMs) });
  }

  if (deduped.length === 0) return [];

  const statements: D1PreparedStatement[] = [];
  const rowIdsByTarget = new Map<
    string,
    { targetType: ExpTargetType; targetId: string; rowIds: string[] }
  >();

  for (const item of deduped) {
    const taskFirstGuardSql =
      item.event_type === "task_completed"
        ? ` AND NOT EXISTS (
            SELECT 1 FROM exp_events
            WHERE event_type = 'task_completed' AND source_ref_id = ?
          )`
        : "";
    const taskFirstGuardBinds = item.event_type === "task_completed" ? [item.source_ref_id] : [];
    const callerGuardSql = guard ? ` AND (${guard.sql})` : "";
    const callerGuardBinds = guard?.binds ?? [];

    // 1. 条件付き INSERT（行 ID は今回の試行専用）
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO exp_events (
             id, target_type, target_id, event_type, exp_delta,
             source_ref_type, source_ref_id, created_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?
           WHERE NOT EXISTS (
             SELECT 1 FROM exp_events
             WHERE target_type = ? AND target_id = ? AND event_type = ? AND source_ref_id = ?
           )${taskFirstGuardSql}${callerGuardSql}`,
        )
        .bind(
          item.rowId,
          item.target_type,
          item.target_id,
          item.event_type,
          item.exp_delta,
          item.source_ref_type,
          item.source_ref_id,
          nowIso,
          item.target_type,
          item.target_id,
          item.event_type,
          item.source_ref_id,
          ...taskFirstGuardBinds,
          ...callerGuardBinds,
        ),
    );

    // 2. 残高・戦歴カウンタ更新（今回の行 ID・対象・イベント種別を照合）
    if (item.target_type === "ai_member") {
      const counterSql =
        item.counter === "completed_tasks_count"
          ? ", completed_tasks_count = completed_tasks_count + 1"
          : item.counter === "created_docs_count"
            ? ", created_docs_count = created_docs_count + 1"
            : "";
      statements.push(
        db
          .prepare(
            `UPDATE ai_members
             SET rpg_exp = rpg_exp + ?${counterSql},
                 updated_at = ${nextUpdatedAtSql}
             WHERE id = ?
               AND EXISTS (
                 SELECT 1 FROM exp_events
                 WHERE id = ? AND target_type = 'ai_member'
                   AND target_id = ? AND event_type = ?
               )`,
          )
          .bind(
            item.exp_delta,
            nowIso,
            item.target_id,
            item.rowId,
            item.target_id,
            item.event_type,
          ),
      );
    } else {
      statements.push(
        db
          .prepare(
            `UPDATE app_users
             SET commander_exp = commander_exp + ?,
                 updated_at = ${nextUpdatedAtSql}
             WHERE id = ?
               AND EXISTS (
                 SELECT 1 FROM exp_events
                 WHERE id = ? AND target_type = 'user'
                   AND target_id = ? AND event_type = ?
               )`,
          )
          .bind(
            item.exp_delta,
            nowIso,
            item.target_id,
            item.rowId,
            item.target_id,
            item.event_type,
          ),
      );
    }

    const targetKey = `${item.target_type}\0${item.target_id}`;
    const existing = rowIdsByTarget.get(targetKey);
    if (existing) {
      existing.rowIds.push(item.rowId);
    } else {
      rowIdsByTarget.set(targetKey, {
        targetType: item.target_type,
        targetId: item.target_id,
        rowIds: [item.rowId],
      });
    }
  }

  // 3. 対象ごとの Lv・フレーム帯再計算（今回実挿入された行が1件以上ある場合のみ）
  for (const { targetType, targetId, rowIds } of rowIdsByTarget.values()) {
    const rowIdsJson = JSON.stringify(rowIds);
    if (targetType === "ai_member") {
      statements.push(
        db
          .prepare(
            `UPDATE ai_members
             SET rpg_level = ${levelFromExpSql("ai_members.rpg_exp")},
                 rpg_frame_tier = ${frameTierFromExpSql("ai_members.rpg_exp")},
                 updated_at = ${nextUpdatedAtSql}
             WHERE id = ?
               AND EXISTS (
                 SELECT 1 FROM exp_events
                 WHERE target_type = 'ai_member' AND target_id = ai_members.id
                   AND id IN (SELECT value FROM json_each(?))
               )`,
          )
          .bind(nowIso, targetId, rowIdsJson),
      );
    } else {
      statements.push(
        db
          .prepare(
            `UPDATE app_users
             SET commander_level = ${levelFromExpSql("app_users.commander_exp")},
                 updated_at = ${nextUpdatedAtSql}
             WHERE id = ?
               AND EXISTS (
                 SELECT 1 FROM exp_events
                 WHERE target_type = 'user' AND target_id = app_users.id
                   AND id IN (SELECT value FROM json_each(?))
               )`,
          )
          .bind(nowIso, targetId, rowIdsJson),
      );
    }
  }

  return statements;
}
