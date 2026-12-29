// U-28 §5 recovery, shared by the job detail (S13) and the conversation job
// status bar: while an unconfirmed approval record exists for a job, the same
// operation_id is resent — on revisit, on reconnect — and the record ends
// only on a §2.6/§5 terminal outcome. This module owns that classification so
// both screens resolve a record in exactly the same way.

import { approveJobApi } from "../conversation/api";
import { fetchApprovalTargetState } from "./api";
import {
  type ApprovalResolutionKind,
  clearUnconfirmedApproval,
  saveApprovalResolution,
  type UnconfirmedApproval,
} from "./approval-unconfirmed";

// §5: acceptance-condition refusals are definitive server results (§2.6).
export const ACCEPTANCE_REFUSAL_CODES = new Set([
  "acceptance_conditions_changed",
  "project_archived",
  "member_not_nominatable",
  "settings_require_adjustment",
]);
// §2.6: job states in which approval can no longer happen (terminal).
export const TERMINAL_JOB_STATUSES = new Set(["completed", "cancelled", "failed", "unresumable"]);

export type ApprovalResolution =
  | "success"
  | "refusal"
  | "target_changed"
  | "invalid_state"
  | "fingerprint_mismatch"
  | "unconfirmed";

function approvalError(error: unknown): { status: number | null; code: string | null } {
  if (!error || typeof error !== "object") return { status: null, code: null };
  const row = error as Record<string, unknown>;
  return {
    status: typeof row.status === "number" ? row.status : null,
    code: typeof row.code === "string" ? row.code : null,
  };
}

// §2.6/§5: expiry is confirmed only by an explicit server null, or by a
// version mismatch against the document_id/revision saved before sending.
// An uninterpretable re-read ("invalid") never confirms expiry.
async function targetExpired(rec: UnconfirmedApproval): Promise<boolean> {
  let state: Awaited<ReturnType<typeof fetchApprovalTargetState>>;
  try {
    state = await fetchApprovalTargetState(rec.job_id, new AbortController().signal);
  } catch {
    return false;
  }
  if (state.target.state === "explicit_null") return true;
  if (state.target.state !== "target") return false;
  if (rec.document_id === undefined || rec.revision === undefined) return false;
  return (
    state.target.target.document_id !== rec.document_id ||
    state.target.target.revision !== rec.revision
  );
}

async function jobTerminal(rec: UnconfirmedApproval): Promise<boolean> {
  try {
    const state = await fetchApprovalTargetState(rec.job_id, new AbortController().signal);
    return TERMINAL_JOB_STATUSES.has(state.jobStatus);
  } catch {
    return false;
  }
}

// A terminal outcome is shared before the record is cleared (§5, review
// item 4): screens that still hold the record adopt the confirmed outcome
// from the shared resolution instead of seeing only a vanished record and
// re-enabling approval on a stale detail.
async function finishResolution(
  rec: UnconfirmedApproval,
  resolution: ApprovalResolutionKind,
): Promise<void> {
  saveApprovalResolution(rec.job_id, rec.operation_id, resolution);
  await clearUnconfirmedApproval(rec.job_id, rec.operation_id);
}

async function attemptApprovalResolution(rec: UnconfirmedApproval): Promise<ApprovalResolution> {
  try {
    await approveJobApi(rec.job_id, {
      operationId: rec.operation_id,
      approvalSource: "job_detail",
    });
    // (a) success, including an idempotent replay of the stored response.
    await finishResolution(rec, "success");
    return "success";
  } catch (error) {
    const { status, code } = approvalError(error);
    if (status === 409 && code !== null && ACCEPTANCE_REFUSAL_CODES.has(code)) {
      // (b) definitive refusal recorded by the server (§2.6).
      await finishResolution(rec, "refusal");
      return "refusal";
    }
    if (status === 409 && code === "approval_target_changed") {
      if (await targetExpired(rec)) {
        // (c) re-checked 409 plus confirmed expiry of the saved target.
        await finishResolution(rec, "target_changed");
        return "target_changed";
      }
      return "unconfirmed";
    }
    if (status === 409 && code === "invalid_state") {
      if (await jobTerminal(rec)) {
        // (d) re-checked 409 plus a confirmed terminal job state.
        await finishResolution(rec, "invalid_state");
        return "invalid_state";
      }
      return "unconfirmed";
    }
    if (status === 409 && code === "fingerprint_mismatch") {
      // Never auto-issue a new operation_id; a human judges after a state check.
      return "fingerprint_mismatch";
    }
    // Network failure, 5xx or an uninterpretable response: keep the record
    // and the suppression; only a same-ID resend can resolve it.
    return "unconfirmed";
  }
}

// Concurrent resends of the same record (detail + conversation + another tab
// surface in this page) share one in-flight attempt: the operation_id is
// idempotent on the server, and sharing keeps the UI state coherent.
const inFlight = new Map<string, Promise<ApprovalResolution>>();

export function resolveUnconfirmedApproval(
  rec: UnconfirmedApproval,
): Promise<ApprovalResolution> {
  const key = `${rec.job_id}:${rec.operation_id}`;
  const existing = inFlight.get(key);
  if (existing) return existing;
  const attempt = attemptApprovalResolution(rec).finally(() => {
    if (inFlight.get(key) === attempt) inFlight.delete(key);
  });
  inFlight.set(key, attempt);
  return attempt;
}

// Optional item A: an "online" that arrives while a resend is in flight is
// reserved once per job+operation across *all* screens sharing this module,
// not once per screen. The first screen whose attempt settles consumes the
// reservation and performs the single follow-up resend; other screens pick
// the outcome up from the shared record/resolution notifications.
const onlineReservations = new Set<string>();
const reservationKey = (rec: UnconfirmedApproval) => `${rec.job_id}:${rec.operation_id}`;

/** Returns true only for the first reservation of this record. */
export function reserveOnlineRetry(rec: UnconfirmedApproval): boolean {
  const key = reservationKey(rec);
  if (onlineReservations.has(key)) return false;
  onlineReservations.add(key);
  return true;
}

/** Returns true (once) when a reservation is waiting to be acted on. */
export function consumeOnlineRetry(rec: UnconfirmedApproval): boolean {
  return onlineReservations.delete(reservationKey(rec));
}
