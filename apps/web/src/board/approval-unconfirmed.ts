// U-28 §4-2/§5: an approval whose result is not yet confirmed is persisted in
// browser storage BEFORE it is sent, so the same operation_id can be resent
// after a reload or a lost response. The record is removed only on a terminal
// outcome defined in §2.6/§5 (success, definitive acceptance refusal,
// approval_target_changed with confirmed target expiry, or invalid_state with
// a confirmed terminal job state). Network failures, 5xx and uninterpretable
// responses never remove it.
//
// §4-2/§5 multi-tab rule: a job that already holds an unconfirmed record must
// never be overwritten by a different operation_id, and a terminal outcome
// may only remove the record for its own operation_id. Another tab (or
// another mounted screen in this tab) may hold the record; callers re-read
// storage before saving or clearing instead of trusting local state.

export type UnconfirmedApproval = {
  job_id: string;
  operation_id: string;
  approval_source: "job_detail";
  // Saved comparison base for the §2.6 target-expiry check. Present only when
  // a verified target existed at send time.
  document_id?: string;
  revision?: number;
};

const keyFor = (jobId: string) => `ai-chat-app:u28:unconfirmed-approval:${jobId}`;
const KEY_PREFIX = "ai-chat-app:u28:unconfirmed-approval:";

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadUnconfirmedApproval(jobId: string): UnconfirmedApproval | null {
  const store = storage();
  if (!store) return null;
  let raw: string | null;
  try {
    raw = store.getItem(keyFor(jobId));
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const row = value as Record<string, unknown>;
    if (
      row.job_id !== jobId ||
      typeof row.operation_id !== "string" ||
      row.operation_id.length === 0 ||
      row.approval_source !== "job_detail"
    )
      return null;
    const record: UnconfirmedApproval = {
      job_id: jobId,
      operation_id: row.operation_id,
      approval_source: "job_detail",
    };
    if (
      typeof row.document_id === "string" &&
      row.document_id.length > 0 &&
      typeof row.revision === "number" &&
      Number.isSafeInteger(row.revision) &&
      row.revision >= 1
    ) {
      record.document_id = row.document_id;
      record.revision = row.revision;
    }
    return record;
  } catch {
    return null;
  }
}

// Change notification so every mounted screen (job detail, conversation job
// status bar, another detail instance) observes saves/clears made elsewhere
// in this tab. Cross-tab changes arrive through the window "storage" event,
// which fires only in the *other* tabs, and are folded into the same counter.
const listeners = new Set<() => void>();
let version = 0;
function notifyUnconfirmedChanged(): void {
  version += 1;
  for (const listener of [...listeners]) listener();
}

export function subscribeUnconfirmedApprovals(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function unconfirmedApprovalsVersion(): number {
  return version;
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key.startsWith(KEY_PREFIX)) notifyUnconfirmedChanged();
  });
}

/**
 * Returns false when persistence failed; the caller must not send (§4-2).
 * Also returns false — without overwriting — when a *different* operation_id
 * is already recorded for this job (§5: never save/send a second ID while an
 * unconfirmed record exists). Re-saving the same operation_id is idempotent.
 */
export function saveUnconfirmedApproval(record: UnconfirmedApproval): boolean {
  const existing = loadUnconfirmedApproval(record.job_id);
  if (existing && existing.operation_id !== record.operation_id) return false;
  const store = storage();
  if (!store) return false;
  try {
    store.setItem(keyFor(record.job_id), JSON.stringify(record));
  } catch {
    return false;
  }
  if (!existing || existing.operation_id !== record.operation_id) notifyUnconfirmedChanged();
  return true;
}

/**
 * Removes the record for this job. When `operationId` is given, only the
 * record carrying that exact operation_id is removed: a late-arriving
 * outcome for an older operation must not erase a newer record saved by
 * another screen (§5). Returns true when a record was actually removed.
 */
export function clearUnconfirmedApproval(jobId: string, operationId?: string): boolean {
  const store = storage();
  if (!store) return false;
  if (operationId !== undefined) {
    const existing = loadUnconfirmedApproval(jobId);
    if (!existing || existing.operation_id !== operationId) return false;
  }
  try {
    store.removeItem(keyFor(jobId));
  } catch {
    // A failed removal leaves the record for a later resend; it must not turn
    // a confirmed outcome into an error.
    return false;
  }
  notifyUnconfirmedChanged();
  return true;
}
