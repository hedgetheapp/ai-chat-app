export type DatabaseName = "APP_DB" | "AUTH_DB";

type FilesByDatabase = Readonly<Record<DatabaseName, readonly string[]>>;

export interface ApplyCheckInput {
  approval: {
    revision: string;
    pending: FilesByDatabase;
  };
  checkoutRevision: string;
  repository: FilesByDatabase;
  /** Migration basenames in recorded application order, independently for each DB. */
  applied: FilesByDatabase;
}

export type ApplyIssue =
  | { code: "invalid_revision"; source: "approval" | "checkout" }
  | { code: "revision_mismatch" }
  | { code: "invalid_repository_sequence"; database: DatabaseName }
  | { code: "unknown_applied" | "duplicate_applied"; database: DatabaseName; file: string }
  | { code: "applied_not_prefix" | "pending_mismatch"; database: DatabaseName };

type PendingFiles = Record<DatabaseName, string[]>;

export type ApplyCheckResult =
  | { ok: true; pending: PendingFiles; issues: ApplyIssue[] }
  | { ok: false; diagnosticPending: PendingFiles; issues: ApplyIssue[] };

const databases: readonly DatabaseName[] = ["APP_DB", "AUTH_DB"];
const initialFile: Record<DatabaseName, string> = {
  APP_DB: "0001_phase1_initial.sql",
  AUTH_DB: "0001_auth_initial.sql",
};

const migrationName = /^[0-9]{4}_[^/\\\r\n]+\.sql$/;

function sameFiles(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((file, index) => file === right[index]);
}

export function checkApply(input: ApplyCheckInput): ApplyCheckResult {
  const issues: ApplyIssue[] = [];
  const pending: PendingFiles = { APP_DB: [], AUTH_DB: [] };
  const commitSha = /^[0-9a-f]{40}$/i;
  const approvedRevision = input.approval.revision;
  const actualRevision = input.checkoutRevision;

  if (approvedRevision.length !== 40 || !commitSha.test(approvedRevision)) {
    issues.push({ code: "invalid_revision", source: "approval" });
  }
  if (actualRevision.length !== 40 || !commitSha.test(actualRevision)) {
    issues.push({ code: "invalid_revision", source: "checkout" });
  }
  if (actualRevision.toLowerCase() !== approvedRevision.toLowerCase()) {
    issues.push({ code: "revision_mismatch" });
  }

  for (const database of databases) {
    const repository = [...input.repository[database]].sort();

    if (
      repository[0] !== initialFile[database] ||
      repository.some(
        (file, index) => !migrationName.test(file) || Number(file.slice(0, 4)) !== index + 1,
      )
    ) {
      issues.push({ code: "invalid_repository_sequence", database });
      continue;
    }

    const applied = input.applied[database];
    const known = new Set(repository);
    const recorded = new Set<string>();

    for (const file of applied) {
      if (!known.has(file)) {
        issues.push({ code: "unknown_applied", database, file });
      }
      if (recorded.has(file)) {
        issues.push({ code: "duplicate_applied", database, file });
      }
      recorded.add(file);
    }

    if (!sameFiles(applied, repository.slice(0, applied.length))) {
      issues.push({ code: "applied_not_prefix", database });
    }

    pending[database] = repository.filter((file) => !recorded.has(file));
    if (!sameFiles(pending[database], input.approval.pending[database])) {
      issues.push({ code: "pending_mismatch", database });
    }
  }

  if (issues.length > 0) {
    return { ok: false, diagnosticPending: pending, issues };
  }

  return { ok: true, pending, issues };
}
