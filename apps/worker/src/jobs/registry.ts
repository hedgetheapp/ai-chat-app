import type { CompleteArtifact } from "../documents/types";
import { type GenerationGuard, type JobRow, nextUpdatedAtSql } from "./shared";

export type JobTypeDefaults = {
  retry_policy: "at_least_once" | "manual_review_on_unknown";
  max_attempts: number;
};

export type CompleteContext = {
  db: D1Database;
  job: JobRow;
  resultMessageId: string;
  nowIso: string;
  artifact?: CompleteArtifact | null;
  structuredActionsJson?: string | null;
};

export interface JobCommitHandler {
  defaults: JobTypeDefaults;
  buildCompleteStatements(ctx: CompleteContext & { guard: GenerationGuard }): D1PreparedStatement[];
}

// 未統合のジョブ種別は受付で拒否する。
// complete の追加文はすべて ctx.guard.sql と ctx.guard.binds で世代を検証する。
// ai_jobs の最終更新は共通側がバッチの最後に行う。
const handlers = new Map<string, JobCommitHandler>();

export function registerJobCommitHandler(jobType: string, handler: JobCommitHandler): void {
  handlers.set(jobType, handler);
}

export function getJobCommitHandler(jobType: string): JobCommitHandler | undefined {
  return handlers.get(jobType);
}

registerJobCommitHandler("chat_reply", {
  defaults: { retry_policy: "at_least_once", max_attempts: 3 },
  buildCompleteStatements: () => [],
});

registerJobCommitHandler("task_organize", {
  defaults: { retry_policy: "at_least_once", max_attempts: 3 },
  buildCompleteStatements: ({ db, resultMessageId, nowIso, guard, structuredActionsJson }) => {
    if (!structuredActionsJson) return [];
    return [
      db
        .prepare(
          `UPDATE messages
           SET structured_actions_json = ?, updated_at = ${nextUpdatedAtSql}
           WHERE id = ? AND ${guard.sql}`,
        )
        .bind(structuredActionsJson, nowIso, resultMessageId, ...guard.binds),
    ];
  },
});
