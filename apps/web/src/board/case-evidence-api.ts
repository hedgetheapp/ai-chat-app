import { FactoryEvidenceResponseSchema } from "@ai-chat-app/shared";
import { ApiHttpError, fetchJson, isRecord } from "../lib/api-client";

export type CaseDecision = "approve" | "reject";
const path = (id: string) => `/api/v1/cases/${encodeURIComponent(id)}`;

export async function readCaseEvidence(id: string, signal: AbortSignal) {
  const result = await fetchJson(`${path(id)}/evidences`, {
    cache: "no-store",
    signal,
    readBody: (response) => response.ok,
  });
  if (!result.ok) throw new ApiHttpError(result.status);
  const rows =
    isRecord(result.raw) && Array.isArray(result.raw.evidences) ? result.raw.evidences : result.raw;
  const packs = FactoryEvidenceResponseSchema.array().parse(rows);
  if (packs.some((pack) => pack.case_id !== id)) throw new Error("Invalid case evidence");
  return (
    packs.sort(
      (a, b) => b.round - a.round || Date.parse(b.updated_at) - Date.parse(a.updated_at),
    )[0] ?? null
  );
}

export async function decideCase(id: string, revision: number, decision: CaseDecision) {
  const result = await fetchJson(`${path(id)}/decide`, {
    method: "POST",
    body: { decision, revision },
    readBody: () => false,
  });
  if (!result.ok || result.redirected) throw new ApiHttpError(result.status);
}
