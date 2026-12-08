export type JobCounts = {
  queued: number;
  running: number;
};

type JobOwnerColumn = "provider_id" | "target_member_id";

const countColumns = `
  COUNT(CASE WHEN status = 'queued' THEN 1 END) AS queued,
  COUNT(CASE WHEN status = 'running' THEN 1 END) AS running
`;

async function countJobs(db: D1Database, column: JobOwnerColumn, id: string): Promise<JobCounts> {
  const counts = await db
    .prepare(
      `SELECT ${countColumns}
       FROM ai_jobs
       WHERE ${column} = ? AND status IN ('queued', 'running')`,
    )
    .bind(id)
    .first<JobCounts>();

  return counts ?? { queued: 0, running: 0 };
}

async function countJobsBy(
  db: D1Database,
  column: JobOwnerColumn,
): Promise<Map<string, JobCounts>> {
  const { results } = await db
    .prepare(
      `SELECT ${column} AS id, ${countColumns}
       FROM ai_jobs
       WHERE status IN ('queued', 'running')
       GROUP BY ${column}`,
    )
    .all<JobCounts & { id: string }>();

  return new Map(results.map(({ id, queued, running }) => [id, { queued, running }]));
}

export function countJobsForProvider(db: D1Database, providerId: string): Promise<JobCounts> {
  return countJobs(db, "provider_id", providerId);
}

export function countJobsForMember(db: D1Database, memberId: string): Promise<JobCounts> {
  return countJobs(db, "target_member_id", memberId);
}

export function countJobsByProvider(db: D1Database): Promise<Map<string, JobCounts>> {
  return countJobsBy(db, "provider_id");
}

export function countJobsByMember(db: D1Database): Promise<Map<string, JobCounts>> {
  return countJobsBy(db, "target_member_id");
}
