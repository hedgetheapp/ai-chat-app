export type JobCounts = {
  queued: number;
  running: number;
};

async function countJobs(
  db: D1Database,
  column: "provider_id" | "target_member_id",
  id: string,
): Promise<JobCounts> {
  const counts = await db
    .prepare(
      `SELECT COUNT(CASE WHEN status = 'queued' THEN 1 END) AS queued,
              COUNT(CASE WHEN status = 'running' THEN 1 END) AS running
       FROM ai_jobs
       WHERE ${column} = ? AND status IN ('queued', 'running')`,
    )
    .bind(id)
    .first<JobCounts>();

  return counts ?? { queued: 0, running: 0 };
}

export function countJobsForProvider(db: D1Database, providerId: string): Promise<JobCounts> {
  return countJobs(db, "provider_id", providerId);
}

export function countJobsForMember(db: D1Database, memberId: string): Promise<JobCounts> {
  return countJobs(db, "target_member_id", memberId);
}
