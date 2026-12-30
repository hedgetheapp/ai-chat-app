// U-28 §5 recovery, shared by the job detail (S13) and the conversation job
// status bar: while an unconfirmed approval record exists for a job, the same
// operation_id is resent — on revisit, on reconnect — and the record ends
// only on a §2.6/§5 terminal outcome. This module owns that classification so
// both screens resolve a record in exactly the same way.

import { approveJobApi } from "../conversation/api";
import { fetchApprovalTargetState } from "./api";
import {
  type ApprovalResolutionKind,
  clearUnconfirmedApprovalAfterPublish,
  loadConfirmedResolutionFor,
  loadUnconfirmedApproval,
  noteDirectlyConfirmedResolution,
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
//
// Review item 8: publishing and clearing are best-effort cleanup around an
// already-confirmed server result. Neither may throw into the caller — a
// failed clear (e.g. a rejected Web Locks request) leaves the record for a
// later resend, but must never reclassify the confirmed success/refusal as
// unconfirmed.
async function finishResolution(
  rec: UnconfirmedApproval,
  resolution: ApprovalResolutionKind,
): Promise<void> {
  // Round 6, item 7-B: the record as currently stored may carry stamps
  // this caller's copy lacks — an old-format record enriched with the
  // project (or a seq) by a detail that learned them while this attempt
  // was in flight. Publish with the stored values so the shared
  // resolution is addressed and ordered as richly as possible.
  const stored = loadUnconfirmedApproval(rec.job_id);
  const effective =
    stored && stored.operation_id === rec.operation_id
      ? {
          seq: rec.seq ?? stored.seq,
          project_id: rec.project_id ?? stored.project_id,
        }
      : { seq: rec.seq, project_id: rec.project_id };
  let published: Awaited<ReturnType<typeof saveApprovalResolution>>;
  try {
    published = await saveApprovalResolution(rec.job_id, rec.operation_id, resolution, {
      recordSeq: effective.seq,
      projectId: effective.project_id,
    });
  } catch {
    published = "failed";
  }
  // Review round 4, item 9: when the publication itself failed (e.g.
  // storage quota), the record is the only remaining channel that can
  // re-confirm this outcome — a later same-ID resend replays the server's
  // stored result. Clearing it here would leave an older operation's
  // shared resolution as the only "confirmed" result on other screens.
  // The local outcome stays confirmed either way; only the cleanup waits.
  if (published === "failed") return;
  try {
    // Round 12, item 7-B②: the removal re-reads the record inside
    // its lock and reflects any complement that landed between the
    // publication and the removal (a project / larger record order
    // saved by another tab that waited out the publication lock)
    // onto the published copies before deleting; when the reflection
    // cannot be stored anywhere, the record is kept instead.
    await clearUnconfirmedApprovalAfterPublish(rec.job_id, rec.operation_id);
  } catch {
    // The record stays for a later resend; the outcome stays confirmed.
  }
}

async function attemptApprovalResolution(rec: UnconfirmedApproval): Promise<ApprovalResolution> {
  // Review round 4, item 8: a shared resolution already confirms this
  // exact operation (an earlier attempt confirmed it but its record
  // clear failed, so the record survived). The outcome is already final:
  // retry only the publication/clear bookkeeping instead of resending —
  // and never let the surviving record be treated as unconfirmed again.
  const already = loadConfirmedResolutionFor(rec.job_id, rec.operation_id);
  if (already) {
    await finishResolution(rec, already.resolution);
    return already.resolution;
  }
  // Review item 8: the approve API call is classified on its own. The
  // terminal bookkeeping (finishResolution) runs outside this try so a
  // cleanup failure can never be misread as an approval failure.
  let resolution: ApprovalResolution;
  try {
    await approveJobApi(rec.job_id, {
      operationId: rec.operation_id,
      approvalSource: "job_detail",
    });
    // (a) success, including an idempotent replay of the stored response.
    resolution = "success";
  } catch (error) {
    const { status, code } = approvalError(error);
    if (status === 409 && code !== null && ACCEPTANCE_REFUSAL_CODES.has(code)) {
      // (b) definitive refusal recorded by the server (§2.6).
      resolution = "refusal";
    } else if (status === 409 && code === "approval_target_changed") {
      // (c) re-checked 409 plus confirmed expiry of the saved target.
      resolution = (await targetExpired(rec)) ? "target_changed" : "unconfirmed";
    } else if (status === 409 && code === "invalid_state") {
      // (d) re-checked 409 plus a confirmed terminal job state.
      resolution = (await jobTerminal(rec)) ? "invalid_state" : "unconfirmed";
    } else if (status === 409 && code === "fingerprint_mismatch") {
      // Never auto-issue a new operation_id; a human judges after a state check.
      resolution = "fingerprint_mismatch";
    } else {
      // Network failure, 5xx or an uninterpretable response: keep the record
      // and the suppression; only a same-ID resend can resolve it.
      resolution = "unconfirmed";
    }
  }
  if (
    resolution === "success" ||
    resolution === "refusal" ||
    resolution === "target_changed" ||
    resolution === "invalid_state"
  ) {
    // Round 8, item 10-A: this tab received the server's terminal
    // result directly. Record that fact BEFORE the publication attempt:
    // when publication itself fails (allocation failure under a
    // rejecting lock manager, quota, …), the record stays for a same-ID
    // recovery, but screens in this tab must keep treating this exact
    // operation as confirmed — never reclassify it as unconfirmed
    // (item 8) and never keep its suppressions alive.
    noteDirectlyConfirmedResolution(rec.job_id, rec.operation_id, resolution);
    await finishResolution(rec, resolution);
  }
  return resolution;
}

// Concurrent resends of the same record (detail + conversation + another tab
// surface in this page) share one in-flight attempt: the operation_id is
// idempotent on the server, and sharing keeps the UI state coherent.
const inFlight = new Map<string, Promise<ApprovalResolution>>();

export function resolveUnconfirmedApproval(rec: UnconfirmedApproval): Promise<ApprovalResolution> {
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
