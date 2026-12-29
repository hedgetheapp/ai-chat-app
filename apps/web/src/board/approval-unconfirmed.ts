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
//
// The check-and-mutate sequences (save: read existing → write; clear: match
// operation_id → remove) run under a per-job exclusive lock so the check and
// the mutation cannot be interleaved by another tab (§4-2/§5, review item 3).
// The Web Locks API provides the cross-tab lock where available; otherwise a
// module-level FIFO chain serializes callers within this tab (storage itself
// stays the shared record, so a later caller always re-reads the winner's
// write before deciding).

export type UnconfirmedApproval = {
  job_id: string;
  operation_id: string;
  approval_source: "job_detail";
  // Saved comparison base for the §2.6 target-expiry check. Present only when
  // a verified target existed at send time.
  document_id?: string;
  revision?: number;
  // Project of the job at send time. A later auto-recovery may succeed before
  // the detail re-read has revealed the project again; the board refresh for
  // that success is addressed with this saved value (§4-3, review item 7).
  project_id?: string;
  // When this record was first saved (ms epoch). A shared resolution
  // published at or before this moment belongs to an *older* operation and
  // must never be adopted as this record's outcome (review round 4, item 9).
  // Absent on records written before this field existed.
  saved_at?: number;
};

const keyFor = (jobId: string) => `ai-chat-app:u28:unconfirmed-approval:${jobId}`;
const KEY_PREFIX = "ai-chat-app:u28:unconfirmed-approval:";
const RESOLUTION_KEY_PREFIX = "ai-chat-app:u28:approval-resolution:";
const BOARD_DEBT_KEY_PREFIX = "ai-chat-app:u28:pending-board-refresh:";
const LOCK_PREFIX = "ai-chat-app:u28:unconfirmed-approval-lock:";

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
    if (typeof row.project_id === "string" && row.project_id.length > 0) {
      record.project_id = row.project_id;
    }
    if (typeof row.saved_at === "number" && Number.isFinite(row.saved_at) && row.saved_at > 0) {
      record.saved_at = row.saved_at;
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
    if (
      event.key === null ||
      event.key.startsWith(KEY_PREFIX) ||
      event.key.startsWith(RESOLUTION_KEY_PREFIX) ||
      event.key.startsWith(BOARD_DEBT_KEY_PREFIX)
    )
      notifyUnconfirmedChanged();
  });
}

// ---------------------------------------------------------------------------
// Per-job exclusive lock for the check-and-mutate sequences below.
//
// `navigator.locks` (Web Locks API) serializes across tabs of the same
// origin. Where it is unavailable (older browsers, jsdom), a module-level
// FIFO promise chain serializes callers in this tab; combined with the
// re-read inside the lock, a competing save/clear in the same tab can never
// slip between the check and the mutation.
type LockManagerLike = {
  request: (name: string, callback: () => unknown) => Promise<unknown>;
};

function webLocks(): LockManagerLike | null {
  try {
    const locks = (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;
    return locks && typeof locks.request === "function" ? locks : null;
  } catch {
    return null;
  }
}

const localChains = new Map<string, Promise<void>>();

async function withLocalLock<T>(jobId: string, fn: () => T | Promise<T>): Promise<T> {
  const previous = localChains.get(jobId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chain = previous.then(() => gate);
  localChains.set(jobId, chain);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (localChains.get(jobId) === chain) localChains.delete(jobId);
  }
}

export async function withUnconfirmedApprovalLock<T>(
  jobId: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  const locks = webLocks();
  if (locks) return (await locks.request(`${LOCK_PREFIX}${jobId}`, fn)) as T;
  return withLocalLock(jobId, fn);
}

/**
 * Same per-job lock, but when the Web Locks request itself is rejected
 * (the lock manager is unavailable, review item 8) the sequence still runs
 * under the module-level chain instead of being dropped. Used for
 * publishing a confirmed resolution: losing the publication entirely would
 * lose a result the server already confirmed, so availability wins and
 * cross-tab protection degrades to same-tab serialization in that case.
 */
export async function withUnconfirmedApprovalLockOrLocal<T>(
  jobId: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  const locks = webLocks();
  if (!locks) return withLocalLock(jobId, fn);
  try {
    return (await locks.request(`${LOCK_PREFIX}${jobId}`, fn)) as T;
  } catch {
    return withLocalLock(jobId, fn);
  }
}

/**
 * Returns false when persistence failed; the caller must not send (§4-2).
 * Also returns false — without overwriting — when a *different* operation_id
 * is already recorded for this job (§5: never save/send a second ID while an
 * unconfirmed record exists). Re-saving the same operation_id is idempotent.
 * The existence check and the write are one locked unit: a competing tab
 * that checked "empty" first cannot overwrite this record afterwards, and
 * this save cannot overwrite a record a competing tab saved first.
 */
export async function saveUnconfirmedApproval(record: UnconfirmedApproval): Promise<boolean> {
  const store = storage();
  if (!store) return false;
  let changed = false;
  let saved: boolean;
  try {
    saved = await withUnconfirmedApprovalLock(record.job_id, () => {
      const existing = loadUnconfirmedApproval(record.job_id);
      if (existing && existing.operation_id !== record.operation_id) return false;
      // Stamp the first-save time (review round 4, item 9): re-saving the
      // same operation keeps the original stamp, so a shared resolution
      // can always be ordered against the operation it claims to settle.
      const stamped: UnconfirmedApproval =
        existing && existing.operation_id === record.operation_id
          ? { ...record, saved_at: existing.saved_at ?? record.saved_at ?? Date.now() }
          : { ...record, saved_at: record.saved_at ?? Date.now() };
      try {
        store.setItem(keyFor(record.job_id), JSON.stringify(stamped));
      } catch {
        return false;
      }
      changed = !existing || existing.operation_id !== record.operation_id;
      return true;
    });
  } catch {
    // Review item 8: the Web Locks request itself can be rejected (e.g.
    // SecurityError when the lock manager is unavailable). That is a plain
    // persistence failure — the caller must not send (§4-2) and shows the
    // existing save-failure message — never an unhandled rejection.
    return false;
  }
  if (saved && changed) notifyUnconfirmedChanged();
  return saved;
}

/**
 * Removes the record for this job. When `operationId` is given, only the
 * record carrying that exact operation_id is removed: a late-arriving
 * outcome for an older operation must not erase a newer record saved by
 * another screen (§5). The ID match and the removal are one locked unit, so
 * a record saved by another tab after the match check survives this clear.
 * Returns true when a record was actually removed.
 */
export async function clearUnconfirmedApproval(
  jobId: string,
  operationId?: string,
): Promise<boolean> {
  const store = storage();
  if (!store) return false;
  let removed: boolean;
  try {
    removed = await withUnconfirmedApprovalLock(jobId, () => {
      if (operationId !== undefined) {
        const existing = loadUnconfirmedApproval(jobId);
        if (!existing || existing.operation_id !== operationId) return false;
      }
      try {
        store.removeItem(keyFor(jobId));
      } catch {
        // A failed removal leaves the record for a later resend; it must not
        // turn a confirmed outcome into an error.
        return false;
      }
      return true;
    });
  } catch {
    // Review item 8: a rejected Web Locks request during removal leaves the
    // record in place for a later resend. It is reported as "not removed",
    // never thrown — a confirmed approval outcome must not be reclassified
    // as unconfirmed because the cleanup lock could not be taken.
    return false;
  }
  if (removed) notifyUnconfirmedChanged();
  return removed;
}

// ---------------------------------------------------------------------------
// Confirmed-resolution sharing (§5, review item 4): when one screen resolves
// a record, the terminal outcome is published under the job's key *before*
// the record is cleared. Other screens (this tab via the listener set, other
// tabs via the "storage" event) can then adopt the confirmed outcome itself
// instead of merely observing that the record vanished — a vanished record
// alone must never re-enable approval on a stale detail.

export type ApprovalResolutionKind = "success" | "refusal" | "target_changed" | "invalid_state";

export type SavedApprovalResolution = {
  job_id: string;
  operation_id: string;
  resolution: ApprovalResolutionKind;
  // Publication time (ms epoch); 0 when the stored value predates this
  // field. Orders a shared resolution against the record it may settle
  // (review round 4, item 9).
  at: number;
};

const RESOLUTION_KINDS: ReadonlySet<string> = new Set([
  "success",
  "refusal",
  "target_changed",
  "invalid_state",
]);

export type PublishResolutionResult = "published" | "superseded" | "failed";

/**
 * Publishes a confirmed resolution for one operation.
 *
 * Review item 4-B: a late-arriving outcome for an OLD operation must never
 * overwrite the confirmed result of a NEWER operation. Publication is
 * therefore refused ("superseded") when a different operation's resolution
 * is already stored — unless this operation is the one whose unconfirmed
 * record is currently held (a genuinely newer operation superseding an
 * older published resolution: its own record is still in storage at
 * publish time, because publication precedes the clear). Re-publishing
 * the same operation is idempotent and the first kind stored wins.
 *
 * Review round 4, item 4-B: the eligibility check above and the write are
 * one unit under the same per-job exclusive lock that serializes record
 * saves and clears, so another tab's newer save/publish cannot slip
 * between this check and this write (and this publish cannot slip into a
 * newer operation's save either). "failed" means the write itself could
 * not be made (e.g. storage quota): the caller must keep the unconfirmed
 * record so the outcome stays recoverable by a same-ID resend (item 9).
 */
export async function saveApprovalResolution(
  jobId: string,
  operationId: string,
  resolution: ApprovalResolutionKind,
): Promise<PublishResolutionResult> {
  const store = storage();
  if (!store) return "failed";
  let changed = false;
  const result = await withUnconfirmedApprovalLockOrLocal(jobId, () => {
    const existing = loadApprovalResolution(jobId);
    if (existing) {
      if (existing.operation_id === operationId) {
        return existing.resolution === resolution ? "published" : "superseded";
      }
      const held = loadUnconfirmedApproval(jobId);
      if (!held || held.operation_id !== operationId) return "superseded";
    }
    try {
      store.setItem(
        `${RESOLUTION_KEY_PREFIX}${jobId}`,
        JSON.stringify({ job_id: jobId, operation_id: operationId, resolution, at: Date.now() }),
      );
    } catch {
      return "failed";
    }
    changed = true;
    return "published";
  });
  if (result === "published" && changed) notifyUnconfirmedChanged();
  return result;
}

export function loadApprovalResolution(jobId: string): SavedApprovalResolution | null {
  const store = storage();
  if (!store) return null;
  let raw: string | null;
  try {
    raw = store.getItem(`${RESOLUTION_KEY_PREFIX}${jobId}`);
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
      typeof row.resolution !== "string" ||
      !RESOLUTION_KINDS.has(row.resolution)
    )
      return null;
    return {
      job_id: jobId,
      operation_id: row.operation_id,
      resolution: row.resolution as ApprovalResolutionKind,
      at: typeof row.at === "number" && Number.isFinite(row.at) && row.at > 0 ? row.at : 0,
    };
  } catch {
    return null;
  }
}

/**
 * Review round 4, item 9: a shared resolution is *stale* for a record when
 * it was published no later than that record was saved — it then belongs
 * to an older operation and says nothing about this record's outcome,
 * however different its operation_id is. Records without a saved_at stamp
 * (written before the stamp existed) cannot be ordered this way and are
 * never treated as stale-proof.
 */
export function resolutionPredatesRecord(
  shared: SavedApprovalResolution,
  record: UnconfirmedApproval | null | undefined,
): boolean {
  if (!record || record.saved_at === undefined) return false;
  return shared.at <= record.saved_at;
}

/**
 * The shared confirmed resolution for exactly this operation, or null.
 * A record whose operation already has one is *confirmed*, not
 * unconfirmed, even when removing the record itself failed (review
 * round 4, item 8): screens must not keep showing it as unconfirmed or
 * keep suppressions (e.g. the conversation reject) alive for it.
 */
export function loadConfirmedResolutionFor(
  jobId: string,
  operationId: string,
): SavedApprovalResolution | null {
  const shared = loadApprovalResolution(jobId);
  return shared && shared.operation_id === operationId ? shared : null;
}

/** True while a record exists whose outcome is not yet confirmed anywhere. */
export function hasUnresolvedApproval(jobId: string): boolean {
  const record = loadUnconfirmedApproval(jobId);
  if (!record) return false;
  return loadConfirmedResolutionFor(jobId, record.operation_id) === null;
}

// ---------------------------------------------------------------------------
// Pending board refresh debts (§4-3, review item 7): a confirmed approval
// success owes the board a re-read addressed by project. When the project
// is not known at success time (an old record without project_id, resolved
// after the detail that opened it has closed), the debt is persisted here
// instead of living in a component ref, so it survives the detail's
// unmount. The board store pays a debt when its loaded data contains the
// job and predates the success; a load that lands after the success
// discharges it.

export type PendingBoardRefresh = { job_id: string; at: number };

export function savePendingBoardRefresh(jobId: string): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(
      `${BOARD_DEBT_KEY_PREFIX}${jobId}`,
      JSON.stringify({ job_id: jobId, at: Date.now() }),
    );
  } catch {
    return;
  }
  notifyUnconfirmedChanged();
}

export function loadPendingBoardRefreshes(): PendingBoardRefresh[] {
  const store = storage();
  if (!store) return [];
  const debts: PendingBoardRefresh[] = [];
  try {
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (!key || !key.startsWith(BOARD_DEBT_KEY_PREFIX)) continue;
      const raw = store.getItem(key);
      if (!raw) continue;
      const value: unknown = JSON.parse(raw);
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const row = value as Record<string, unknown>;
      if (
        typeof row.job_id === "string" &&
        row.job_id.length > 0 &&
        key === `${BOARD_DEBT_KEY_PREFIX}${row.job_id}` &&
        typeof row.at === "number" &&
        Number.isFinite(row.at)
      )
        debts.push({ job_id: row.job_id, at: row.at });
    }
  } catch {
    return debts;
  }
  return debts;
}

export function clearPendingBoardRefresh(jobId: string): void {
  const store = storage();
  if (!store) return;
  try {
    if (store.getItem(`${BOARD_DEBT_KEY_PREFIX}${jobId}`) === null) return;
    store.removeItem(`${BOARD_DEBT_KEY_PREFIX}${jobId}`);
  } catch {
    return;
  }
  notifyUnconfirmedChanged();
}
