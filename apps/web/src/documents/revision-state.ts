import type { Comparison } from "./documents-api";
export type RevisionIssue = "processed" | "archived" | "missing" | "mismatch" | "updated";
const order: readonly RevisionIssue[] = ["processed", "archived", "missing", "mismatch", "updated"];
const errors: Readonly<Record<string, RevisionIssue | undefined>> = {
  not_a_revision_proposal: "processed",
  base_not_canonical: "archived",
  base_revision_missing: "missing",
  base_revision_mismatch: "mismatch",
  revision_conflict: "updated",
};
export function revisionIssue({ proposal, base }: Comparison, code = "", updated = false) {
  const found = [
    ...(proposal.doc_status !== "proposal" ? ["processed"] : []),
    ...(base.doc_status !== "canonical" ? ["archived"] : []),
    ...(proposal.base_document_revision === null ? ["missing"] : []),
    ...(proposal.base_document_revision !== null &&
    proposal.base_document_revision !== base.revision
      ? ["mismatch"]
      : []),
    ...(updated ? ["updated"] : []),
    ...(Object.hasOwn(errors, code) ? [errors[code]] : []),
  ];
  return order.find((kind) => found.includes(kind));
}
export type ApprovalNotice = { previous: string; pinOmitted: boolean; tasks: number };
export const approvalNotices = new Map<string, ApprovalNotice>();
