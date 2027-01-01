import { FactoryEvidenceResponseSchema } from "@ai-chat-app/shared";
import { ApiHttpError, fetchJson, isRecord } from "../lib/api-client";

export type CaseDecision = "approve" | "reject";
const path = (id: string) => `/api/v1/cases/${encodeURIComponent(id)}`;

export function isCaseRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export async function readCaseEvidence(id: string, signal: AbortSignal) {
  const result = await fetchJson(`${path(id)}/evidences`, {
    cache: "no-store",
    signal,
    readBody: (response) => response.ok,
  });
  if (!result.ok || result.redirected) throw new ApiHttpError(result.status);
  const raw = result.raw;
  if (!isRecord(raw) || !isCaseRevision(raw.revision))
    throw new Error("Invalid case evidence revision");
  const evidences = FactoryEvidenceResponseSchema.array().parse(raw.evidences);
  if (evidences.some((pack) => pack.case_id !== id)) throw new Error("Invalid case evidence");
  // W1-1 reads the revision and evidence in one query, ordered by round DESC,
  // rowid DESC. The first record is current; updated_at is not insertion order.
  return { revision: raw.revision, evidences };
}

export async function decideCase(id: string, revision: number, decision: CaseDecision) {
  const result = await fetchJson(`${path(id)}/decide`, {
    method: "POST",
    body: { decision, revision },
    readBody: (response) => response.ok || response.status === 409,
  });
  if (!result.ok || result.redirected) throw new ApiHttpError(result.status, result.raw);
  const raw = result.raw;
  if (
    result.status !== 200 ||
    !isRecord(raw) ||
    raw.id !== id ||
    raw.state !== (decision === "approve" ? "completed" : "stopped") ||
    !isCaseRevision(raw.revision) ||
    raw.revision !== revision + 1
  )
    throw new ApiHttpError(result.status, raw);
  return raw.revision;
}
