// U-28 §4-2/§5: an approval whose result is not yet confirmed is persisted in
// browser storage BEFORE it is sent, so the same operation_id can be resent
// after a reload or a lost response. The record is removed only on a terminal
// outcome defined in §2.6/§5 (success, definitive acceptance refusal,
// approval_target_changed with confirmed target expiry, or invalid_state with
// a confirmed terminal job state). Network failures, 5xx and uninterpretable
// responses never remove it.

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

/** Returns false when persistence failed; the caller must not send (§4-2). */
export function saveUnconfirmedApproval(record: UnconfirmedApproval): boolean {
  const store = storage();
  if (!store) return false;
  try {
    store.setItem(keyFor(record.job_id), JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

export function clearUnconfirmedApproval(jobId: string): void {
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(keyFor(jobId));
  } catch {
    // A failed removal leaves the record for a later resend; it must not turn
    // a confirmed outcome into an error.
  }
}
