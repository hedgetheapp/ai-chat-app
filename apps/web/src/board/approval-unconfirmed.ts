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
  // Causal order of this record's first save, from the shared monotonic
  // counter below (review round 5, item 9): unlike saved_at, this never
  // runs backwards when the device clock is corrected, so resolutions can
  // be ordered against the operation they belong to by *which record was
  // saved first*, not by wall-clock timestamps. Absent on old records.
  seq?: number;
};

const keyFor = (jobId: string) => `ai-chat-app:u28:unconfirmed-approval:${jobId}`;
const KEY_PREFIX = "ai-chat-app:u28:unconfirmed-approval:";
const RESOLUTION_KEY_PREFIX = "ai-chat-app:u28:approval-resolution:";
const RESOLUTION_ENTRY_KEY_PREFIX = "ai-chat-app:u28:approval-resolution-entry:";
const BOARD_DEBT_KEY_PREFIX = "ai-chat-app:u28:pending-board-refresh:";
const LOCK_PREFIX = "ai-chat-app:u28:unconfirmed-approval-lock:";
const ORDER_SEQ_KEY = "ai-chat-app:u28:order-seq";

// ---------------------------------------------------------------------------
// Shared monotonic counter (review round 5, items 7/9). Wall-clock
// timestamps (Date.now) cannot order events across a clock correction: a
// clock that jumps backwards makes a *newer* resolution look older than
// the record it supersedes, and a board load started *before* a success
// look newer than the success. This counter lives in the shared storage
// itself and is only ever incremented, so the order it assigns is the
// causal order in which records, resolutions and debts were actually
// created, in every tab.
//
// Review round 6, item 10: the read → increment → write of this counter
// must itself be atomic across tabs. A per-job lock cannot serialize it
// (different jobs allocate concurrently), so EVERY allocation goes
// through one global Web Lock and the read-modify-write inside the lock
// is a single synchronous step that never yields. Round 8, item 10-A:
// when that lock cannot be taken — selective rejection, total lock
// manager rejection, or no Web Locks at all — there is NO local-chain
// fallback, because a per-tab chain cannot stop another tab's counter
// write from interleaving and reversing the counter. Allocation failure
// (lock unavailable, storage full/unavailable) resolves to 0, and
// callers treat a 0 as "no causal order could be established": a brand
// new record is not saved, and a resolution is reported unpublished
// rather than falling back to wall-clock ordering (item 10-B).

const SEQ_LOCK_NAME = "ai-chat-app:u28:order-seq-lock";

export async function allocateOrderSeq(): Promise<number> {
  const attempt = (): number => {
    const store = storage();
    if (!store) return 0;
    try {
      const raw = store.getItem(ORDER_SEQ_KEY);
      const current = raw ? Number.parseInt(raw, 10) : 0;
      const next = (Number.isFinite(current) && current > 0 ? current : 0) + 1;
      store.setItem(ORDER_SEQ_KEY, String(next));
      return next;
    } catch {
      return 0;
    }
  };
  // Review round 8, item 10-A (reviewer decision): monotonicity is
  // guaranteed ONLY under the cross-tab Web Lock. The module-level FIFO
  // chain serializes just this tab, and a synchronous read-modify-write
  // can still interleave with another tab's, letting the counter move
  // backwards. That holds when the counter's lock request alone is
  // rejected, when EVERY request is rejected, and when Web Locks is not
  // provided at all — none of these proves that no other tab is racing.
  // All of them are therefore allocation FAILURE (0): callers refuse the
  // save/publication (keeping any unconfirmed record for a same-ID
  // recovery once locks recover) instead of degrading to an unguaranteed
  // order. A directly confirmed server result is never reclassified by
  // this failure — the recovery layer keeps returning it and keeps the
  // record (round 8, item 10-A / item 8 separation).
  const locks = webLocks();
  if (!locks) return 0;
  try {
    return (await locks.request(SEQ_LOCK_NAME, attempt)) as number;
  } catch {
    let managerAlive = false;
    try {
      await locks.request(`${SEQ_LOCK_NAME}:probe`, () => true);
      managerAlive = true;
    } catch {
      managerAlive = false;
    }
    if (!managerAlive) return 0;
    // One retry: a transient rejection must not fail a save that a
    // working manager can still serialize.
    try {
      return (await locks.request(SEQ_LOCK_NAME, attempt)) as number;
    } catch {
      return 0;
    }
  }
}

export function currentOrderSeq(): number {
  const store = storage();
  if (!store) return 0;
  try {
    const raw = store.getItem(ORDER_SEQ_KEY);
    const value = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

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
    if (typeof row.seq === "number" && Number.isFinite(row.seq) && row.seq > 0) {
      record.seq = row.seq;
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
    // Round 10, item 10-A: a record removed by ANOTHER tab ends this
    // tab's direct-confirmation registry entry for that operation too.
    // The storage event is the only signal this tab gets of that
    // removal: the removed record's operation is recovered from the
    // event's oldValue when it can be parsed; otherwise every registry
    // entry for the job ends (a whole-storage clear ends them all).
    if (event.key === null) {
      endAllDirectConfirmations();
    } else if (event.key.startsWith(KEY_PREFIX) && event.newValue === null) {
      endDirectConfirmationsForRemovedRecord(event.key.slice(KEY_PREFIX.length), event.oldValue);
    }
    if (
      event.key === null ||
      event.key.startsWith(KEY_PREFIX) ||
      event.key.startsWith(RESOLUTION_KEY_PREFIX) ||
      event.key.startsWith(RESOLUTION_ENTRY_KEY_PREFIX) ||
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
/**
 * Saves the record and returns the record AS STORED — with the saved_at
 * and seq stamps that were actually persisted (review round 6, item 9-B:
 * the normal tap path previously kept using its unstamped in-memory copy,
 * so the late-outcome ordering silently fell back to wall-clock
 * comparisons even though the stored record carried a seq). Returns null
 * when the save failed or was refused. A brand-new record whose causal
 * seq cannot be allocated (item 10-B) is NOT saved: an unordered record
 * would reintroduce exactly the wall-clock dependence the counter exists
 * to remove, and §4-2 already forbids sending when the save fails.
 */
export async function saveUnconfirmedApprovalStamped(
  record: UnconfirmedApproval,
  options?: {
    // Review round 8, item 11: invoked INSIDE the per-job lock, after
    // every asynchronous wait (lock acquisition and seq allocation) has
    // completed and immediately before the record is written. Returning
    // false aborts the write: the caller's precondition (e.g. the
    // approval eligibility verified at tap time) no longer holds, so
    // the record must not be persisted — and therefore never sent.
    preWriteGuard?: () => boolean;
    onGuardFailed?: () => void;
  },
): Promise<UnconfirmedApproval | null> {
  const store = storage();
  if (!store) return null;
  let changed = false;
  let stamped: UnconfirmedApproval | null;
  try {
    stamped = await withUnconfirmedApprovalLock(record.job_id, async () => {
      const existing = loadUnconfirmedApproval(record.job_id);
      if (existing && existing.operation_id !== record.operation_id) return null;
      // Stamp the first-save time (review round 4, item 9): re-saving the
      // same operation keeps the original stamp, so a shared resolution
      // can always be ordered against the operation it claims to settle.
      // The causal seq (round 5, item 9) is stamped the same way: a new
      // operation takes the next counter value, a re-save keeps its own.
      let seq = existing?.seq ?? record.seq;
      if (seq === undefined) {
        seq = await allocateOrderSeq();
        if (seq === 0) {
          // No causal order could be persisted. A re-save of an existing
          // (legacy, seq-less) record keeps its seq-less form; a brand
          // new record is refused outright (item 10-B).
          if (!existing) return null;
          seq = undefined;
        }
      }
      const out: UnconfirmedApproval = {
        ...(existing && existing.operation_id === record.operation_id ? existing : {}),
        ...record,
        saved_at: existing?.saved_at ?? record.saved_at ?? Date.now(),
        ...(seq !== undefined ? { seq } : {}),
      };
      // Item 11 (round 8): the last-moment guard runs here — after the
      // lock and the allocation have both completed, at the exact point
      // where the record is about to be persisted.
      if (options?.preWriteGuard && !options.preWriteGuard()) {
        options.onGuardFailed?.();
        return null;
      }
      try {
        store.setItem(keyFor(record.job_id), JSON.stringify(out));
      } catch {
        return null;
      }
      changed = !existing || existing.operation_id !== record.operation_id;
      return out;
    });
  } catch {
    // Review item 8: the Web Locks request itself can be rejected (e.g.
    // SecurityError when the lock manager is unavailable). That is a plain
    // persistence failure — the caller must not send (§4-2) and shows the
    // existing save-failure message — never an unhandled rejection.
    return null;
  }
  if (stamped && changed) notifyUnconfirmedChanged();
  return stamped;
}

export async function saveUnconfirmedApproval(record: UnconfirmedApproval): Promise<boolean> {
  return (await saveUnconfirmedApprovalStamped(record)) !== null;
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
  let removedOperationId: string | null = null;
  try {
    removed = await withUnconfirmedApprovalLock(jobId, () => {
      const existing = loadUnconfirmedApproval(jobId);
      if (operationId !== undefined) {
        if (!existing || existing.operation_id !== operationId) return false;
      }
      try {
        store.removeItem(keyFor(jobId));
      } catch {
        // A failed removal leaves the record for a later resend; it must not
        // turn a confirmed outcome into an error.
        return false;
      }
      removedOperationId = existing?.operation_id ?? operationId ?? null;
      return true;
    });
  } catch {
    // Review item 8: a rejected Web Locks request during removal leaves the
    // record in place for a later resend. It is reported as "not removed",
    // never thrown — a confirmed approval outcome must not be reclassified
    // as unconfirmed because the cleanup lock could not be taken.
    return false;
  }
  if (removed) {
    // Round 9, item 10: a direct confirmation's lifecycle ends with
    // its record. Once the record is actually removed, the registry
    // entry for that operation is dropped — the shared outcome (or a
    // later same-ID re-confirmation) is the only word from here on,
    // and a future record can never inherit a stale confirmation.
    // When the removal FAILS the entry is kept: the surviving record
    // is exactly the case the registry exists for.
    if (removedOperationId) directlyConfirmed.delete(`${jobId}:${removedOperationId}`);
    notifyUnconfirmedChanged();
  }
  return removed;
}

/**
 * Round 12, item 7-B②: removal of a record whose outcome was just
 * published, used by the recovery layer instead of the plain clear.
 * Publication and removal take the per-job lock SEPARATELY, so another
 * tab's complement save (project learned, first causal seq stamped)
 * can land in between: it waits out the publication lock, succeeds,
 * and the plain clear then deleted the enriched record, erasing the
 * complement from every copy. This variant re-reads the record INSIDE
 * the removal lock: complement the published copies do not yet carry
 * (a project_id they lack, a larger record order) is reflected onto
 * them first — and since round 13 (items 4-B①/7-B②) the removal only
 * proceeds once a re-read confirms BOTH copies carry the complement;
 * while either copy cannot be reflected, the record is NOT removed,
 * so a later recovery can retry.
 */
export async function clearUnconfirmedApprovalAfterPublish(
  jobId: string,
  operationId: string,
): Promise<boolean> {
  const store = storage();
  if (!store) return false;
  let removed: boolean;
  let removedOperationId: string | null = null;
  // Round 14, item 7-B②: whether a shared copy was actually changed
  // by the pre-removal reflection below. Subscribers in this tab must
  // be notified whenever a shared copy changed, even when the removal
  // itself is held — round 13 notified only on removal, so a partial
  // reflection (one copy complemented, the other still failing) left
  // this tab's board unaware that the shared result now carries the
  // project, and it never re-read.
  let sharedChanged = false;
  try {
    removed = await withUnconfirmedApprovalLock(jobId, () => {
      const existing = loadUnconfirmedApproval(jobId);
      if (!existing || existing.operation_id !== operationId) return false;
      const entryRow = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
      const slotRow = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
      const slotMine =
        slotRow && slotRow.resolution.operation_id === operationId ? slotRow : null;
      const publishedMetas: ApprovalResolutionMeta[] = [];
      if (entryRow && !entryRow.meta.pending) publishedMetas.push(entryRow.meta);
      if (slotMine) publishedMetas.push(slotMine.meta);
      if (publishedMetas.length > 0) {
        const publishedRecordSeq = Math.max(...publishedMetas.map((m) => m.record_seq));
        // Round 13, item 7-B②: the need is judged PER COPY, not from
        // the aggregate of both copies. The aggregate view hid a copy
        // that lacked the complement whenever the other copy carried
        // it (including the state a previous partial reflection left
        // behind), so the record was deleted without ever repairing
        // the lacking copy.
        const targetRecordSeq = Math.max(publishedRecordSeq, existing.seq ?? 0);
        const lacksComplement = (m: ApprovalResolutionMeta): boolean =>
          (existing.project_id !== undefined && m.project_id !== existing.project_id) ||
          m.record_seq < targetRecordSeq;
        // Round 14, item 9-B①: the pre-removal verification also
        // covers the entry_seq correspondence. Round 13 checked only
        // project_id / record_seq here, so a slot whose entry_seq
        // stayed behind the entry's seq did not block the removal
        // even though the publication was incomplete in the round-13
        // sense. The slot is reflected with the entry's seq, and the
        // re-read below verifies the correspondence too.
        const entrySeqTarget =
          entryRow !== null && !entryRow.meta.pending && entryRow.meta.seq > 0
            ? entryRow.meta.seq
            : 0;
        const slotSeqMismatch =
          slotMine !== null && entrySeqTarget > 0 && slotMine.meta.entry_seq !== entrySeqTarget;
        const entryLacks =
          entryRow !== null && !entryRow.meta.pending && lacksComplement(entryRow.meta);
        const slotLacks = slotMine !== null && (lacksComplement(slotMine.meta) || slotSeqMismatch);
        if (entryLacks || slotLacks) {
          // Round 15, item 9-B①: the reflection target is decided
          // from a FRESH re-read taken here — at the moment of the
          // complement writes — never from the rows read at the top
          // of this block. A delayed publication in another tab can
          // rewind the confirmed entry to an older seq and then
          // repair it again while this removal waits; the round-14
          // code took its target from the FIRST read, so it could
          // (a) write that temporarily-rewound seq into a slot that
          // already held the correct, higher entry_seq — erasing the
          // last copy of the correct seq from every copy — and
          // (b) verify the result against the stale target instead
          // of comparing the two re-read copies with each other, so
          // a removal proceeded on copies it had itself just left
          // inconsistent (entry 10 / slot 9). The goal below is
          // therefore the MAXIMUM of the freshest entry seq and the
          // slot's current entry_seq: a value smaller than what the
          // slot already holds is never written, and the
          // verification after the writes compares the re-read
          // entry's seq directly against the re-read slot's
          // entry_seq. While the two copies disagree, the record is
          // NOT removed — the delayed publication's own post-write
          // repair (or a later recovery) restores the entry first.
          const entryFresh = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
          const slotFreshRow = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
          const slotFresh =
            slotFreshRow && slotFreshRow.resolution.operation_id === operationId
              ? slotFreshRow
              : null;
          const freshEntrySeq =
            entryFresh !== null && !entryFresh.meta.pending && entryFresh.meta.seq > 0
              ? entryFresh.meta.seq
              : 0;
          const freshSlotEntrySeq = slotFresh?.meta.entry_seq ?? 0;
          let entrySeqGoal = Math.max(freshEntrySeq, freshSlotEntrySeq);
          const entryLacksNow =
            entryFresh !== null && !entryFresh.meta.pending && lacksComplement(entryFresh.meta);
          let slotLacksNow =
            slotFresh !== null &&
            (lacksComplement(slotFresh.meta) ||
              (entrySeqGoal > 0 && slotFresh.meta.entry_seq !== entrySeqGoal));
          // Round 13, items 4-B①/7-B②: publication is complete only
          // when the complement is carried by BOTH published copies.
          // The round-12 rule ("either copy carries it") let the
          // record be deleted while one copy still lacked the project
          // / record order; a later delayed write then overwrote the
          // carrying copy from its stale snapshot and the complement
          // was lost from every copy. Each copy that holds this
          // operation is reflected individually, and the reflection is
          // verified by re-reading both copies: while either one
          // still lacks the complement, the record is NOT removed, so
          // a later recovery can retry the reflection.
          const carriesComplement = (m: ApprovalResolutionMeta): boolean =>
            !lacksComplement(m);
          if (entryLacksNow && entryFresh) {
            // Round 16, item 9-B①: the entry complement write is
            // based on a re-read taken IMMEDIATELY before the write,
            // never on entryFresh alone. The delayed publication can
            // repair the confirmed entry (e.g. seq 6 → 7) after
            // entryFresh was read but before this write; writing the
            // entryFresh row back would rewind that repair, and the
            // later same-ID re-publication would then pull the slot
            // down to the rewound seq too (both copies lost). When
            // the latest row has advanced, the complement is built
            // on THAT row — its seq is never lowered — and when it
            // already carries the complement, no write happens at
            // all. The raised goal is propagated to the slot
            // judgement below as well.
            const entryLatest = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
            const entryBase =
              entryLatest !== null && !entryLatest.meta.pending ? entryLatest : entryFresh;
            if (entryBase.meta.seq > 0) {
              entrySeqGoal = Math.max(entrySeqGoal, entryBase.meta.seq);
              slotLacksNow =
                slotFresh !== null &&
                (lacksComplement(slotFresh.meta) ||
                  (entrySeqGoal > 0 && slotFresh.meta.entry_seq !== entrySeqGoal));
            }
            if (lacksComplement(entryBase.meta)) {
              try {
                store.setItem(
                  entryKeyFor(jobId, operationId),
                  JSON.stringify({
                    ...entryBase.meta,
                    ...(existing.project_id !== undefined
                      ? { project_id: existing.project_id }
                      : {}),
                    record_seq: Math.max(targetRecordSeq, entryBase.meta.record_seq),
                  }),
                );
              } catch {
                // Verified by the re-read below; the slot is still tried.
              }
            }
          }
          if (slotLacksNow && slotFresh) {
            try {
              store.setItem(
                `${RESOLUTION_KEY_PREFIX}${jobId}`,
                JSON.stringify({
                  ...slotFresh.meta,
                  ...(existing.project_id !== undefined
                    ? { project_id: existing.project_id }
                    : {}),
                  record_seq: Math.max(slotFresh.meta.record_seq, targetRecordSeq),
                  // Round 15, item 9-B①: entry_seq is only ever
                  // RAISED to the goal — a slot that already points
                  // at (or beyond) the goal keeps its value, so a
                  // temporarily rewound entry can never pull the
                  // slot's correct seq down with it.
                  ...(entrySeqGoal > freshSlotEntrySeq
                    ? { entry_seq: entrySeqGoal }
                    : {}),
                }),
              );
            } catch {
              // Verified by the re-read below.
            }
          }
          const entryAfter = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
          const slotAfter = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
          const slotAfterMine =
            slotAfter !== null && slotAfter.resolution.operation_id === operationId
              ? slotAfter
              : null;
          // Round 15, item 9-B①: the correspondence is verified by
          // comparing the two RE-READ copies directly — the entry's
          // own seq against the slot's entry_seq — not against the
          // target captured at the start of this block. While both
          // copies exist and disagree, the publication is not
          // complete in the round-13 sense and the record stays.
          const seqConsistent =
            entryAfter === null ||
            entryAfter.meta.pending ||
            slotAfterMine === null ||
            slotAfterMine.meta.entry_seq === entryAfter.meta.seq;
          const entryOk =
            !entryRow ||
            (entryAfter !== null &&
              !entryAfter.meta.pending &&
              carriesComplement(entryAfter.meta) &&
              seqConsistent);
          const slotOk =
            !slotMine ||
            (slotAfterMine !== null &&
              carriesComplement(slotAfterMine.meta) &&
              seqConsistent &&
              (entrySeqGoal <= 0 || slotAfterMine.meta.entry_seq === entrySeqGoal));
          // Round 14, item 7-B②: record whether either shared copy
          // actually changed under the reflection, so the caller can
          // notify this tab's subscribers even when the removal is
          // held below.
          const entryChangedNow =
            entryRow !== null &&
            entryAfter !== null &&
            JSON.stringify(entryAfter.meta) !== JSON.stringify(entryRow.meta);
          const slotChangedNow =
            slotMine !== null &&
            slotAfter !== null &&
            JSON.stringify(slotAfter.meta) !== JSON.stringify(slotMine.meta);
          if (entryChangedNow || slotChangedNow) sharedChanged = true;
          if (!entryOk || !slotOk) return false;
        }
      }
      try {
        store.removeItem(keyFor(jobId));
      } catch {
        return false;
      }
      removedOperationId = existing.operation_id;
      return true;
    });
  } catch {
    // Same contract as the plain clear: a rejected lock request is
    // "not removed", never an error into a confirmed outcome.
    return false;
  }
  if (removed) {
    if (removedOperationId) directlyConfirmed.delete(`${jobId}:${removedOperationId}`);
    notifyUnconfirmedChanged();
  } else if (sharedChanged) {
    // Round 14, item 7-B②: the removal was held, but a shared copy
    // WAS complemented — this tab's subscribers (the board) must
    // learn that the shared result changed, removal or not.
    notifyUnconfirmedChanged();
  }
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

// Ordering / addressing metadata for a shared resolution (review round 5,
// items 7/9). Kept out of SavedApprovalResolution itself: the causal order
// comes from the shared monotonic counter, never from `at`, so a clock
// correction cannot make a newer operation's resolution look older.
export type ApprovalResolutionMeta = {
  job_id: string;
  operation_id: string;
  resolution: ApprovalResolutionKind;
  at: number;
  // Publication order (monotonic counter at publish time); 0 when absent.
  seq: number;
  // Causal order of the *record* this resolution settles (the record's
  // own seq). A resolution whose record was saved later belongs to a
  // newer operation, whatever the publication/clock order was.
  record_seq: number;
  // Project saved in the record at send time, when known: lets a board
  // refresh for a success whose job card it has not loaded (item 7-B).
  project_id?: string;
  // Review round 7, item 4-B: an entry written while its publication is
  // still in flight (shared slot not yet stored) is NOT a confirmed
  // resolution. Readers must never settle (clear a record, adopt an
  // outcome) on a pending entry; only the completed publication — the
  // entry rewritten without this flag once the slot is stored — counts.
  pending?: boolean;
  // Review round 8, item 4-B: ownership token of the ONE publication
  // attempt that wrote this entry. Entry seqs are reused across
  // re-publications of the same operation, so seq alone cannot tell a
  // rollback "this pending entry is still mine" from "another tab's
  // publication has since taken over this entry". The token can.
  pub_token?: string;
  // Round 10, items 4-B/7-B: on a SLOT row only, the seq that the same
  // publication stamped on its per-operation ENTRY. The slot's own seq
  // is a separate allocation (allocated after the entry's), so without
  // this field a delayed entry write that overwrote a completed
  // publication's entry could restore every field EXCEPT that entry's
  // exact seq. The post-write reconciliation reads it back from here.
  entry_seq?: number;
  // Round 11, item 9-B: the slot seq of the publication that wrote this
  // row, carried on ENTRY and STAGING rows. A staging row is written
  // before its slot, so without this field a slot restored from a
  // staging row could only reuse the staging (entry) seq and the
  // original slot seq was lost. Both seqs are allocated before the
  // staging write, so the staging row can already carry the slot's.
  slot_seq?: number;
};

function parseResolutionRow(
  jobId: string,
  value: unknown,
): { resolution: SavedApprovalResolution; meta: ApprovalResolutionMeta } | null {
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
  const at = typeof row.at === "number" && Number.isFinite(row.at) && row.at > 0 ? row.at : 0;
  const resolution: SavedApprovalResolution = {
    job_id: jobId,
    operation_id: row.operation_id,
    resolution: row.resolution as ApprovalResolutionKind,
    at,
  };
  const meta: ApprovalResolutionMeta = {
    ...resolution,
    seq: typeof row.seq === "number" && Number.isFinite(row.seq) && row.seq > 0 ? row.seq : 0,
    record_seq:
      typeof row.record_seq === "number" && Number.isFinite(row.record_seq) && row.record_seq > 0
        ? row.record_seq
        : 0,
  };
  if (typeof row.project_id === "string" && row.project_id.length > 0)
    meta.project_id = row.project_id;
  if (typeof row.entry_seq === "number" && Number.isFinite(row.entry_seq) && row.entry_seq > 0)
    meta.entry_seq = row.entry_seq;
  if (typeof row.slot_seq === "number" && Number.isFinite(row.slot_seq) && row.slot_seq > 0)
    meta.slot_seq = row.slot_seq;
  if (row.pending === true) meta.pending = true;
  if (typeof row.pub_token === "string" && row.pub_token.length > 0) meta.pub_token = row.pub_token;
  return { resolution, meta };
}

function readResolutionRow(key: string, jobId: string) {
  const store = storage();
  if (!store) return null;
  let raw: string | null;
  try {
    raw = store.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return parseResolutionRow(jobId, JSON.parse(raw));
  } catch {
    return null;
  }
}

// Per-operation resolution entries (review round 5, item 4-B): the single
// shared slot above can be overwritten by a late publish whose lock was
// degraded, so every published outcome is ALSO kept under its own
// operation's key, where no other operation's publish can erase it.
// Readers order entries by the record seq of the operation they settle:
// the entry whose record was saved last is the newest operation's result,
// regardless of publication order or clock corrections.
const entryKeyFor = (jobId: string, operationId: string) =>
  `${RESOLUTION_ENTRY_KEY_PREFIX}${jobId}:${operationId}`;

// Round 9, items 4-B/9-B: an in-flight publication stages its pending
// entry under its OWN attempt key (unique per publication attempt),
// never on the per-operation entry key. The entry key only ever holds
// CONFIRMED entries, and no publication path — pending write, rollback,
// or delayed confirmed write — may overwrite or delete a confirmed
// entry another tab already stored there. The rollback of a failed
// publication removes only the attempt's own staging key, which by
// construction cannot name anything another tab owns. Staging keys sit
// under the entry prefix so storage-capacity failures on the entry
// family still surface at staging time, before the shared slot is
// touched; readers ignore them (their rows carry `pending: true`, and
// the entry scan below also skips the `:pending:` key segment).
const pendingKeyFor = (jobId: string, operationId: string, pubToken: string) =>
  `${RESOLUTION_ENTRY_KEY_PREFIX}${jobId}:${operationId}:pending:${pubToken}`;

function findPendingAttempt(
  jobId: string,
  operationId: string,
): { key: string; meta: ApprovalResolutionMeta } | null {
  const store = storage();
  if (!store) return null;
  const prefix = `${RESOLUTION_ENTRY_KEY_PREFIX}${jobId}:${operationId}:pending:`;
  try {
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const parsed = readResolutionRow(key, jobId);
      if (parsed?.meta.pending) return { key, meta: parsed.meta };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Round 10, items 4-B/7-B: merge the two stored copies (shared slot and
 * per-operation entry) of the SAME operation's resolution. Neither copy
 * alone is guaranteed to be the richest: a publication that completed
 * in another tab may have enriched one copy (a backfilled project_id, a
 * higher record_seq) while a delayed write overwrote the other with an
 * older snapshot. The merged view takes the copy with the higher
 * publication seq as the base and fills every field it lacks — or that
 * the other copy carries further — from the other copy, so a completed
 * enrichment is never lost to a later overwrite of a single copy.
 */
function mergeSameOperationMeta(
  a: ApprovalResolutionMeta,
  b: ApprovalResolutionMeta,
): ApprovalResolutionMeta {
  const primary = b.seq > a.seq ? b : a;
  const secondary = primary === a ? b : a;
  return {
    ...primary,
    project_id: primary.project_id ?? secondary.project_id,
    record_seq: Math.max(primary.record_seq, secondary.record_seq),
    entry_seq: primary.entry_seq ?? secondary.entry_seq,
    slot_seq: primary.slot_seq ?? secondary.slot_seq,
  };
}

/** Every in-flight (pending) staging row stored for a job, any operation. */
function loadPendingAttempts(jobId: string): ApprovalResolutionMeta[] {
  const store = storage();
  if (!store) return [];
  const rows: ApprovalResolutionMeta[] = [];
  try {
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (!key || !key.startsWith(`${RESOLUTION_ENTRY_KEY_PREFIX}${jobId}:`)) continue;
      if (!key.includes(":pending:")) continue;
      const parsed = readResolutionRow(key, jobId);
      if (parsed?.meta.pending) rows.push(parsed.meta);
    }
  } catch {
    return rows;
  }
  return rows;
}

/** Removes every staging row of one operation (its own and retained ones). */
function removeStagingKeysFor(jobId: string, operationId: string): void {
  const store = storage();
  if (!store) return;
  const prefix = `${RESOLUTION_ENTRY_KEY_PREFIX}${jobId}:${operationId}:pending:`;
  try {
    const keys: string[] = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) {
      try {
        store.removeItem(key);
      } catch {
        // Best effort, as with a single staging removal.
      }
    }
  } catch {
    // Best effort.
  }
}

function loadResolutionEntries(jobId: string): ApprovalResolutionMeta[] {
  const store = storage();
  if (!store) return [];
  const entries: ApprovalResolutionMeta[] = [];
  try {
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (!key || !key.startsWith(`${RESOLUTION_ENTRY_KEY_PREFIX}${jobId}:`)) continue;
      // Staging keys of in-flight publications (round 9) are not entries.
      if (key.includes(":pending:")) continue;
      const parsed = readResolutionRow(key, jobId);
      // Pending entries (publication still in flight, item 4-B round 7)
      // are not confirmed results and are invisible to readers.
      if (parsed && !parsed.meta.pending) entries.push(parsed.meta);
    }
  } catch {
    return entries;
  }
  return entries;
}

/** The causally newest resolution entry for a job, or null. */
export function newestResolutionEntry(jobId: string): ApprovalResolutionMeta | null {
  const entries = loadResolutionEntries(jobId);
  let best: ApprovalResolutionMeta | null = null;
  for (const entry of entries) {
    if (
      !best ||
      entry.record_seq > best.record_seq ||
      (entry.record_seq === best.record_seq && entry.seq > best.seq)
    )
      best = entry;
  }
  return best;
}

const RESOLUTION_KINDS: ReadonlySet<string> = new Set([
  "success",
  "refusal",
  "target_changed",
  "invalid_state",
]);

export type PublishResolutionResult = "published" | "superseded" | "failed";

/**
 * Round 14, items 4/9: post-write slot restoration, shared by the
 * publication paths that write the shared slot from a snapshot taken
 * before the write. A re-read BEFORE the write cannot close the
 * check→write window: another tab's NEWER operation can publish its
 * slot alone (slot stored, confirmed entry failed on quota) in that
 * window, and this path's write then overwrites it. While the slot
 * still holds THIS operation's row, scan the newer operation's
 * evidence (its confirmed entry, or the staging row its incomplete
 * publication retained) and restore its slot row from it.
 *
 * Round 15, optional item B: this is the ONE restoration
 * implementation. Every exit path that runs after this publication
 * wrote the shared slot — published, failed, or superseded — goes
 * through it (the fresh-publication path's restoreSlotIfSuperseded
 * below is a thin wrapper), so no exit can silently skip the
 * restoration the way the round-14 beforeConfirm early exit did
 * (round 15, items 4/9). `onRestored` fires after a restore write
 * lands, for callers that track whether shared storage changed.
 * Returns true when a row was restored.
 */
function restoreSlotFromNewerEvidence(
  jobId: string,
  operationId: string,
  floorRecordSeq: number,
  onRestored?: () => void,
): boolean {
  const store = storage();
  if (!store) return false;
  const slotRow = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
  if (!slotRow || slotRow.resolution.operation_id !== operationId) return false;
  const pickNewerThan = (floor: number, excludeOperationId: string) => {
    const candidates = [...loadResolutionEntries(jobId), ...loadPendingAttempts(jobId)].filter(
      (row) => row.operation_id !== excludeOperationId && row.record_seq > floor,
    );
    let best: ApprovalResolutionMeta | null = null;
    for (const row of candidates) {
      if (
        !best ||
        row.record_seq > best.record_seq ||
        (row.record_seq === best.record_seq && row.seq > best.seq)
      )
        best = row;
    }
    return best;
  };
  const writeRestored = (row: ApprovalResolutionMeta) => {
    store.setItem(
      `${RESOLUTION_KEY_PREFIX}${jobId}`,
      JSON.stringify({
        ...row,
        pending: undefined,
        pub_token: undefined,
        // Round 12, item 9-B②: slot_seq served its purpose in the
        // `seq` below; a normal slot row never carries the field, so
        // the restored row must not either — keeping it made every
        // restored row larger than a normal slot row, and a later
        // re-restore of a newer operation could fail on quota purely
        // because of those extra bytes, rewinding the shared result
        // to the older operation.
        slot_seq: undefined,
        // Round 11, item 9-B: a row that carries the slot seq of its
        // own publication (entry/staging rows written by this build)
        // restores the slot with THAT seq, so the slot seq survives
        // the round trip; older rows fall back to their own seq.
        seq: row.slot_seq ?? row.seq,
        entry_seq: row.seq,
      }),
    );
    onRestored?.();
  };
  const best = pickNewerThan(floorRecordSeq, operationId);
  if (!best) return false;
  try {
    writeRestored(best);
  } catch {
    return false;
  }
  // A still newer operation may have landed in the restore window
  // itself; re-scan once while the slot holds the restored row.
  const slotAfterRestore = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
  if (
    slotAfterRestore &&
    slotAfterRestore.resolution.operation_id === best.operation_id &&
    slotAfterRestore.meta.record_seq === best.record_seq
  ) {
    const newer = pickNewerThan(best.record_seq, best.operation_id);
    if (newer) {
      try {
        writeRestored(newer);
      } catch {
        // Best effort, as above.
      }
    }
  }
  return true;
}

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
  meta?: { recordSeq?: number; projectId?: string },
): Promise<PublishResolutionResult> {
  const store = storage();
  if (!store) return "failed";
  let changed = false;
  const result = await withUnconfirmedApprovalLockOrLocal(jobId, async () => {
    const existing = loadApprovalResolution(jobId);
    if (existing) {
      if (existing.operation_id === operationId) {
        if (existing.resolution !== resolution) return "superseded";
        // Already published in the shared slot. Round 7, item 4-B: do
        // NOT report "published" until the per-operation entry is also
        // stored in confirmed form — returning success while that save
        // is unverified let a later rollback erase the only durable
        // copy of the result.
        const existingMeta = loadApprovalResolutionMeta(jobId);
        const entryRow = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
        // Round 12, items 4-B①/7-B①: this branch now also runs when a
        // confirmed entry already exists but either copy still lacks
        // the completion this publication can offer (the caller's or
        // the stored record's project / record order) — e.g. a delayed
        // stale entry write displaced the completed entry after the
        // original completion. "Already fully published" is only true
        // once both copies carry the completion (verified below).
        if (existingMeta && existingMeta.operation_id === operationId) {
          // Round 11, items 4-B①/7-B/9: completing the entry must use
          // the freshest addressing this publication knows — the project
          // / record order passed by the caller or carried by the
          // record as currently stored — not only the (possibly older)
          // slot snapshot the entry is copied from. And the completed
          // information is reflected onto the SLOT copy in the same
          // synchronous block: the entry-only completion used to leave
          // the slot carrying this tab's own older stamps, so a delayed
          // publication in another tab whose entry write then overwrote
          // this entry found only its own stale values on the slot and
          // restored those, erasing this completion's seq / project /
          // record order from BOTH copies. With the slot carrying the
          // same information (entry_seq pointing at the completed
          // entry's seq), that tab's post-write reconciliation restores
          // exactly this completion.
          const heldNow = loadUnconfirmedApproval(jobId);
          const completedProjectId =
            existingMeta.project_id ??
            meta?.projectId ??
            (heldNow?.operation_id === operationId ? heldNow.project_id : undefined);
          const completedRecordSeq = Math.max(
            existingMeta.record_seq,
            meta?.recordSeq ?? 0,
            heldNow?.operation_id === operationId ? (heldNow.seq ?? 0) : 0,
          );
          // Round 12, items 4-B①/7-B①: a confirmed entry that is
          // already stored keeps its own seq (re-stamping it would
          // corrupt the causal order, round 7 item 9-B); only a
          // missing/pending entry is completed with the merged seq.
          const completedEntry = {
            ...existingMeta,
            pending: undefined,
            ...(entryRow && !entryRow.meta.pending ? { seq: entryRow.meta.seq } : {}),
            ...(completedProjectId ? { project_id: completedProjectId } : {}),
            record_seq: completedRecordSeq,
          };
          // Round 13, item 9-B①: the verification also covers the
          // entry_seq correspondence — the entry copy must carry the
          // completed entry's own seq, and the slot copy must point at
          // that same seq through its entry_seq. Round 12 verified
          // only record_seq / project_id, so a slot whose entry_seq
          // stayed behind the completed entry's seq (a one-digit
          // growth that no longer fit the quota) still passed as
          // "published" and a delayed write then rewound the entry.
          const carriesCompletion = (
            m: ApprovalResolutionMeta,
            copy: "entry" | "slot",
          ): boolean =>
            m.record_seq >= completedRecordSeq &&
            (!completedProjectId || m.project_id === completedProjectId) &&
            (completedEntry.seq <= 0 ||
              (copy === "entry" ? m.seq === completedEntry.seq : m.entry_seq === completedEntry.seq));
          const slotRowForCompletion = readResolutionRow(
            `${RESOLUTION_KEY_PREFIX}${jobId}`,
            jobId,
          );
          const slotMineForCompletion =
            slotRowForCompletion &&
            slotRowForCompletion.resolution.operation_id === operationId &&
            slotRowForCompletion.resolution.resolution === resolution
              ? slotRowForCompletion
              : null;
          const entryNeedsCompletion =
            !entryRow ||
            entryRow.meta.pending ||
            entryRow.meta.record_seq < completedRecordSeq ||
            (completedProjectId !== undefined &&
              entryRow.meta.project_id !== completedProjectId);
          const slotNeedsCompletion =
            slotMineForCompletion !== null &&
            (slotMineForCompletion.meta.record_seq < completedRecordSeq ||
              (completedProjectId !== undefined &&
                slotMineForCompletion.meta.project_id !== completedProjectId) ||
              slotMineForCompletion.meta.entry_seq !== completedEntry.seq);
          if (entryNeedsCompletion) {
            try {
              store.setItem(entryKeyFor(jobId, operationId), JSON.stringify(completedEntry));
            } catch {
              return "failed";
            }
            changed = true;
          }
          // Round 13, items 4/9 regression: the slot write below runs
          // ONLY when the slot actually needs this completion. Round
          // 12 ran it unconditionally in this branch, and — unlike the
          // fresh-publication path — it had no superseded guard, so a
          // delayed completion attempt for an OLD operation rewrote
          // the shared slot over a NEWER operation's slot-only
          // publication, erasing the newer result from every reader.
          // When a write IS needed, the slot is re-read immediately
          // before it (the same synchronous block): a slot that no
          // longer holds this operation is never written back.
          const slotNow = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
          if (
            slotNeedsCompletion &&
            slotNow &&
            slotNow.resolution.operation_id === operationId &&
            slotNow.resolution.resolution === resolution
          ) {
            try {
              store.setItem(
                `${RESOLUTION_KEY_PREFIX}${jobId}`,
                JSON.stringify({
                  ...slotNow.meta,
                  ...(completedProjectId ? { project_id: completedProjectId } : {}),
                  record_seq: Math.max(slotNow.meta.record_seq, completedRecordSeq),
                  // Round 16, item 9-B①: the same never-rewind rule
                  // the round-15 pre-removal complement applies —
                  // the slot's entry_seq is only ever RAISED to the
                  // completed entry's seq. A slot that already holds
                  // a HIGHER entry_seq (the correct seq a delayed
                  // write temporarily rewound on the entry side)
                  // keeps it: writing the entry's current, smaller
                  // seq would erase the last copy of the correct
                  // seq from every copy, and the verification below
                  // then fails on the disagreement, so the record
                  // is kept until the entry itself is repaired.
                  entry_seq: Math.max(completedEntry.seq, slotNow.meta.entry_seq ?? 0),
                }),
              );
              changed = true;
            } catch {
              // The entry copy above already carries the completion.
            }
            // Re-read the entry in the same synchronous block: a
            // delayed write from another tab may have landed on it
            // during the writes above; if it displaced this completion
            // with older stamps, restore the completed row once.
            const entryAfter = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
            if (
              entryAfter &&
              !entryAfter.meta.pending &&
              // Round 16, item 9-B①: a row that has ADVANCED past
              // the completed entry's seq (a repair that landed
              // during the writes above) is never rewritten with
              // the older stamps — that would rewind the confirmed
              // entry this block exists to protect.
              entryAfter.meta.seq <= completedEntry.seq &&
              (entryAfter.meta.seq !== completedEntry.seq ||
                entryAfter.meta.record_seq < completedRecordSeq ||
                (completedProjectId && entryAfter.meta.project_id !== completedProjectId))
            ) {
              try {
                store.setItem(entryKeyFor(jobId, operationId), JSON.stringify(completedEntry));
              } catch {
                // The slot copy above carries the same information.
              }
            }
            // Round 14, items 4/9: the re-read above (slotNow) cannot
            // close the check→write window either — a NEWER operation
            // may have published its slot alone between that re-read
            // and this write, and this write then overwrote it. This
            // branch previously had no post-write restoration (the
            // fresh-publication path's restoreSlotIfSuperseded had no
            // counterpart here), so the newer result vanished from
            // every shared reader. Restore it from its evidence now,
            // while the slot still holds this operation's row.
            restoreSlotFromNewerEvidence(jobId, operationId, completedRecordSeq);
          }
          if (entryNeedsCompletion || slotNeedsCompletion) {
            // Round 12, items 4-B①/7-B①: verify the completion by
            // re-reading BOTH copies. Round 11 swallowed a quota
            // failure of the slot reflection on the theory that the
            // entry copy carried the completion — but a delayed
            // publication in another tab overwrites that entry from
            // its own stale snapshot and reconciles from the slot,
            // so entry-only completion was erased from both copies,
            // and the caller then cleared the unconfirmed record on
            // the strength of "published". While either copy that
            // holds this operation still lacks the completion, the
            // publication is NOT complete: stage the completed
            // information (a delayed publication's slot restoration
            // reads staging rows as evidence of a newer result) and
            // report "failed", so the caller keeps the record and a
            // later recovery retries the completion.
            const verifyEntry = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
            const verifySlot = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
            const verifySlotMine =
              verifySlot &&
              verifySlot.resolution.operation_id === operationId &&
              verifySlot.resolution.resolution === resolution
                ? verifySlot
                : null;
            const entryComplete =
              verifyEntry !== null &&
              !verifyEntry.meta.pending &&
              carriesCompletion(verifyEntry.meta, "entry");
            const slotComplete =
              verifySlotMine === null || carriesCompletion(verifySlotMine.meta, "slot");
            if (!entryComplete || !slotComplete) {
              const stageToken =
                typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
                  ? crypto.randomUUID()
                  : `pub-${Date.now()}-${Math.random().toString(36).slice(2)}`;
              // Round 16, item 7: `changed` must track an ACTUAL
              // change to a shared copy. Round 15 set it
              // unconditionally here, so a re-publication in which
              // the slot complement AND this staging save both
              // failed — storage byte-for-byte unchanged — still
              // notified this tab, and the board's notification
              // handler aborted its in-flight (healthy) board GET
              // for a refresh that then had nothing new to show
              // (and lost the board update entirely when the extra
              // GET failed). The staging write is therefore
              // verified by re-reading the staging key: only a row
              // that actually landed counts as a change. (The
              // round-15 case this notification exists for — slot
              // stored, confirmed-entry save failed — sets
              // `changed` at the slot write itself, above, and is
              // unaffected.)
              let staged = false;
              try {
                store.setItem(
                  pendingKeyFor(jobId, operationId, stageToken),
                  JSON.stringify({
                    ...completedEntry,
                    pending: true,
                    pub_token: stageToken,
                  }),
                );
                const stagedRow = readResolutionRow(
                  pendingKeyFor(jobId, operationId, stageToken),
                  jobId,
                );
                staged = stagedRow !== null && stagedRow.meta.pending === true;
              } catch {
                // Best effort: the kept unconfirmed record is the
                // retry channel when even staging cannot be stored.
              }
              if (staged) changed = true;
              return "failed";
            }
          }
          // Round 11, item 9 regression: the publication is now
          // complete (slot + confirmed entry), so any staging row a
          // failed earlier attempt of this operation retained is
          // finished — leaving it behind kept occupying quota and
          // blocked the next approval's save after capacity recovered.
          // Staging retention protects only INCOMPLETE publications.
          removeStagingKeysFor(jobId, operationId);
          changed = true;
        }
        return "published";
      }
      const held = loadUnconfirmedApproval(jobId);
      if (!held || held.operation_id !== operationId) return "superseded";
    }
    const held = loadUnconfirmedApproval(jobId);
    // Round 10, item 7-B: the row this publication stores is built from
    // the freshest values known AT THIS MOMENT — the record as stored
    // right now (another tab may have enriched it with the project, or
    // a seq, while this publication waited on its lock/allocations)
    // merged with the caller's values — never from a stale snapshot
    // taken when the attempt started.
    const freshProjectId =
      (held?.operation_id === operationId ? held.project_id : undefined) ?? meta?.projectId;
    const base = {
      job_id: jobId,
      operation_id: operationId,
      resolution,
      record_seq: Math.max(
        meta?.recordSeq ?? 0,
        held?.operation_id === operationId ? (held.seq ?? 0) : 0,
      ),
      ...(freshProjectId ? { project_id: freshProjectId } : {}),
    };
    // Review round 6, items 4-B/10-B: both order stamps are allocated
    // BEFORE anything is written, and a failed allocation makes the
    // whole publication "failed" — the result is never stored in a form
    // that later readers could only order by wall clock.
    // Round 7, item 9-B: an entry already stored for THIS operation
    // keeps its original publication seq across a delayed re-publication.
    // Re-stamping it would make the older operation look causally newer
    // than a later operation that resolved in between, inverting the
    // superseding judgement.
    const priorEntry = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
    // Round 9, items 4-B/9-B: a still-in-flight publication of this
    // operation (its staging row, or a legacy pending row on the entry
    // key written by an older build) already reserved the entry seq;
    // reuse it instead of allocating a competing one.
    const priorPending =
      priorEntry?.meta.pending && priorEntry.meta.seq > 0
        ? priorEntry.meta
        : findPendingAttempt(jobId, operationId)?.meta;
    const allocatedEntrySeq =
      priorEntry && !priorEntry.meta.pending && priorEntry.meta.seq > 0
        ? priorEntry.meta.seq
        : priorPending && priorPending.seq > 0
          ? priorPending.seq
          : await allocateOrderSeq();
    const slotSeq = await allocateOrderSeq();
    if (slotSeq === 0 || allocatedEntrySeq === 0) return "failed";
    // Review round 8, item 9-B: the entry landscape may have changed
    // while this publication waited for its seq allocations — another
    // tab can publish THIS operation in between. Re-read the entry NOW,
    // after allocation: a confirmed entry for this operation is already
    // the durable result, so this delayed publication must neither
    // re-stamp it with a newer seq (inverting the new/old judgement
    // against operations resolved in between) nor overwrite the slot.
    const freshEntry = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
    if (freshEntry && !freshEntry.meta.pending) {
      if (freshEntry.resolution.resolution !== resolution) return "superseded";
      // Round 14, items 7-B①/9-B①: a confirmed ENTRY alone does not
      // prove the publication is complete — the other tab may have
      // stored the entry while its slot complement failed, leaving
      // the copies short of the complement or apart on entry_seq.
      // "published" (and the staging cleanup) requires the round-13
      // completion judgement over BOTH copies; while it fails, this
      // is "failed" and the record and staging rows are kept so a
      // later recovery can complete the publication.
      if (!resolutionPublicationComplete(jobId, operationId)) return "failed";
      // Round 11, item 9 regression: this operation's publication is
      // already complete, so staging rows retained by its failed
      // attempts are finished and removed (see the early branch).
      removeStagingKeysFor(jobId, operationId);
      return "published";
    }
    const entrySeq =
      freshEntry && freshEntry.meta.seq > 0
        ? freshEntry.meta.seq
        : priorPending && priorPending.seq > 0
          ? priorPending.seq
          : allocatedEntrySeq;
    if (entrySeq === 0) return "failed";
    // Round 11, item 7-B: `base` was built BEFORE the allocation waits
    // above. Another tab may have enriched the unconfirmed record
    // (project_id, or a first causal seq on an old-format record) while
    // this publication waited on those allocations — or right up to the
    // slot write below. Re-read the record NOW, in the synchronous
    // block that leads directly into the staging/slot/entry writes
    // (no await intervenes from here on), and rebuild the published
    // row from the freshest values, so a complement that landed during
    // the wait is not lost from the shared result.
    const heldLatest = loadUnconfirmedApproval(jobId);
    if (heldLatest && heldLatest.operation_id === operationId) {
      if (heldLatest.project_id) base.project_id = heldLatest.project_id;
      base.record_seq = Math.max(base.record_seq, heldLatest.seq ?? 0);
    }
    // Ownership token for THIS publication attempt (round 8, item 4-B),
    // now also the staging key's unique segment (round 9): everything
    // this attempt may later remove is addressed by this token alone.
    const pubToken =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `pub-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const stagingKey = pendingKeyFor(jobId, operationId, pubToken);
    const removeStaging = () => {
      try {
        store.removeItem(stagingKey);
      } catch {
        // Best effort: a stranded staging row is invisible to readers.
      }
    };
    // The publication is staged FIRST (round 6, item 4-B) as PENDING
    // (round 7, item 4-B), but on the attempt's own staging key (round
    // 9, items 4-B/9-B): until the shared slot below is stored and the
    // entry is written in confirmed form, no reader may treat the
    // result as confirmed — and the staging write itself can never
    // overwrite a confirmed entry another tab stored in the meantime,
    // however the tabs interleave. If staging cannot be stored
    // (quota), the publication is "failed" as a whole and the shared
    // slot is left untouched. The caller keeps the unconfirmed record,
    // so the outcome stays recoverable by a same-ID resend.
    try {
      store.setItem(
        stagingKey,
        JSON.stringify({
          ...base,
          at: Date.now(),
          seq: entrySeq,
          // Round 11, item 9-B: the slot seq is already allocated at
          // this point, so the staging row can carry it — a slot later
          // restored from this row keeps the original slot seq instead
          // of falling back to the entry seq.
          slot_seq: slotSeq,
          pending: true,
          pub_token: pubToken,
        }),
      );
    } catch {
      return "failed";
    }
    // Round 9, item 9-B: re-check the entry key AFTER staging, before
    // the slot write. Another tab may have confirmed this operation
    // while this attempt staged: its confirmed entry (and its slot) is
    // already the durable result, so this attempt adopts it instead of
    // overwriting either copy with its own stamps.
    const stagedEntry = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
    if (stagedEntry && !stagedEntry.meta.pending) {
      if (stagedEntry.resolution.resolution !== resolution) {
        removeStaging();
        return "superseded";
      }
      // Round 14, items 7-B①/9-B①: same completion gate as the other
      // early exits — a confirmed entry whose slot copy still lacks
      // the complement (or disagrees on entry_seq) is NOT a completed
      // publication. Keep this attempt's staging row and the record,
      // and report "failed".
      if (!resolutionPublicationComplete(jobId, operationId)) return "failed";
      removeStaging();
      // Round 11, item 9 regression: a completed publication ends
      // this operation's retained staging rows as well.
      removeStagingKeysFor(jobId, operationId);
      return "published";
    }
    // Round 10, item 9-B (slot side): if this publication's slot write
    // overwrote the slot of a NEWER operation whose own publication
    // could not complete (its confirmed entry failed on quota, so the
    // slot was the only shared copy of its result), restore that
    // operation's slot row from the evidence it left behind — its
    // confirmed entry, or the staging row its failed publication
    // retained (kept exactly for this, see the entry-write failure
    // below). "Newer" is judged by the causal record order, never by
    // the wall clock. Runs after this attempt's own writes: the slot
    // is restored only while it still holds THIS operation's row.
    // Round 15, optional item B: the restoration is the shared
    // restoreSlotFromNewerEvidence above — this wrapper only binds
    // this publication's record order as the floor and records the
    // change. EVERY exit below that runs after this publication's
    // slot write calls it, whatever the exit's own verdict is.
    const restoreSlotIfSuperseded = () => {
      restoreSlotFromNewerEvidence(jobId, operationId, base.record_seq, () => {
        changed = true;
      });
    };
    try {
      // A slot already holding THIS operation's same result (stored by
      // the other tab's completed publication) is merged, not blindly
      // kept or blindly overwritten (round 10, items 4-B/7-B): the
      // merged row keeps the richer of the two copies — the other
      // tab's higher stamps and backfilled project survive, and this
      // publication's fresher addressing is added — so whichever copy
      // a later delayed write overwrites, the other still carries the
      // completed information for the post-write reconciliation below.
      const slotNow = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
      if (
        slotNow &&
        slotNow.resolution.operation_id !== operationId &&
        base.record_seq > 0 &&
        slotNow.meta.record_seq > base.record_seq
      ) {
        // Round 10, item 9-B: the slot already holds a NEWER
        // operation's result (both sides carry causal record order, so
        // the comparison is conclusive). This (older) operation's
        // publication must not overwrite it; its own per-operation
        // entry below is where its result lives. A record_seq of 0 on
        // this side proves nothing about the order, so the guard does
        // not fire then — the post-write restoration below covers the
        // legacy case from the newer operation's own evidence.
      } else if (
        slotNow &&
        slotNow.resolution.operation_id === operationId &&
        slotNow.resolution.resolution === resolution
      ) {
        const merged = {
          ...mergeSameOperationMeta(slotNow.meta, {
            ...base,
            at: Date.now(),
            seq: slotSeq,
          }),
          entry_seq: slotNow.meta.entry_seq ?? entrySeq,
        };
        if (JSON.stringify(merged) !== JSON.stringify(slotNow.meta)) {
          store.setItem(`${RESOLUTION_KEY_PREFIX}${jobId}`, JSON.stringify(merged));
          changed = true;
        }
      } else {
        store.setItem(
          `${RESOLUTION_KEY_PREFIX}${jobId}`,
          JSON.stringify({ ...base, at: Date.now(), seq: slotSeq, entry_seq: entrySeq }),
        );
        changed = true;
      }
    } catch {
      // The publication is all-or-nothing. Round 9, item 4-B: the
      // rollback removes ONLY this attempt's staging key — there is no
      // check-then-delete of the shared entry key anymore, so a
      // confirmed entry another tab stored in the check→delete window
      // (or at any other moment) cannot be erased by this attempt.
      removeStaging();
      return "failed";
    }
    // The slot is stored. Write the entry in confirmed form (same seq,
    // same token) — unless another tab's confirmed entry for this
    // operation is already there, in which case it is preserved as-is
    // (round 9, item 9-B: a delayed publication must never rewrite a
    // confirmed entry's seq, e.g. 8 → 6). A legacy PENDING row on the
    // entry key is not a confirmed entry and is completed by this
    // write. Round 8, item 4-B: the FIRST publication is no exception —
    // if this confirmed entry cannot be stored, the result is not
    // durably recoverable per operation, so the publication is "failed"
    // as a whole and the caller keeps the unconfirmed record for a
    // same-ID re-confirmation instead of dropping it on the strength of
    // the slot alone.
    const beforeConfirm = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
    if (beforeConfirm && !beforeConfirm.meta.pending) {
      if (beforeConfirm.resolution.resolution !== resolution) {
        removeStaging();
        removeStagingKeysFor(jobId, operationId);
        // Round 15, items 4/9: this attempt already wrote the shared
        // slot above, so EVERY exit from here — superseded included —
        // runs the newer-evidence restoration first: the slot write
        // may have overwritten a newer operation's slot-only
        // publication, and that result must not vanish from the
        // shared readers because this exit's own verdict failed.
        restoreSlotIfSuperseded();
        return "superseded";
      }
      // Round 14, items 7-B①/9-B①: the confirmed entry's existence
      // alone is not publication completion. The other tab may have
      // stored ONLY the entry (its slot complement failed on the
      // one-digit entry_seq growth), leaving the slot short of the
      // complement and apart on entry_seq. Gate "published" — and
      // the staging cleanup — on the round-13 completion judgement;
      // while incomplete, keep the record and the staging rows and
      // report "failed".
      if (!resolutionPublicationComplete(jobId, operationId)) {
        // Round 15, items 4/9 (regression of the round-14 fix): this
        // early exit returned "failed" WITHOUT the restoration,
        // although this attempt's slot write above had already
        // overwritten the shared slot — a newer operation whose
        // publication had landed slot-only in the meantime lost its
        // only shared copy. The restoration runs on this exit too,
        // exactly as on the other post-slot-write failure exits
        // below; the "failed" verdict and the record / staging
        // retention are unchanged.
        restoreSlotIfSuperseded();
        return "failed";
      }
      removeStaging();
      removeStagingKeysFor(jobId, operationId);
      restoreSlotIfSuperseded();
      changed = true;
      return "published";
    }
    const myEntry: ApprovalResolutionMeta = {
      ...base,
      at: Date.now(),
      seq: entrySeq,
      // Round 11, item 9-B: carry this publication's slot seq on the
      // entry too, so a slot restored from the entry keeps it.
      slot_seq: slotSeq,
      pub_token: pubToken,
    };
    try {
      store.setItem(entryKeyFor(jobId, operationId), JSON.stringify(myEntry));
    } catch {
      // Round 10, item 9-B: the slot above WAS stored, so this staging
      // row is retained instead of removed — it is the evidence from
      // which a delayed older publication that overwrites this
      // operation's slot restores it (restoreSlotIfSuperseded), and
      // from which this operation's own retry reuses its seq. A later
      // completed publication of this operation removes it.
      restoreSlotIfSuperseded();
      changed = true;
      return "failed";
    }
    // Round 10, items 4-B/7-B/9-B: post-write reconciliation. The
    // check→write window above cannot be closed by re-reading alone —
    // another tab's publication can complete between the last check
    // and this write (its lock may have been granted while this
    // attempt's was rejected). But that tab's completed publication
    // also updated the shared SLOT with its own stamps (the slot merge
    // above guarantees the slot carries them), so if the slot now
    // shows this operation with a higher seq, a richer record order or
    // a project this entry lacks, the other tab's information won the
    // race and this entry is rewritten from the merged copies —
    // restoring exactly what the overwrite displaced. If the entry no
    // longer holds this attempt's token, another write already landed
    // after it and is left alone.
    const writtenEntry = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
    const slotAfter = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
    if (
      writtenEntry &&
      !writtenEntry.meta.pending &&
      writtenEntry.meta.pub_token === pubToken &&
      slotAfter &&
      slotAfter.resolution.operation_id === operationId &&
      slotAfter.resolution.resolution === resolution
    ) {
      const mergedFromSlot = mergeSameOperationMeta(writtenEntry.meta, slotAfter.meta);
      // The slot's own seq is a different allocation than the entry's;
      // the completed publication's exact entry seq travels on the slot
      // row as entry_seq, and THAT is what the restored entry must carry
      // (falling back to the merged seq for rows written by older
      // builds, which carry no entry_seq).
      const merged = slotAfter.meta.entry_seq
        ? { ...mergedFromSlot, seq: slotAfter.meta.entry_seq }
        : mergedFromSlot;
      if (
        merged.seq !== writtenEntry.meta.seq ||
        merged.record_seq !== writtenEntry.meta.record_seq ||
        merged.project_id !== writtenEntry.meta.project_id
      ) {
        try {
          store.setItem(
            entryKeyFor(jobId, operationId),
            JSON.stringify({ ...merged, pub_token: pubToken }),
          );
        } catch {
          // The slot copy still carries the merged information.
        }
      }
    }
    // Round 11, items 7-B/9-B: final synchronous repair. Everything
    // above is separated from the writes it protects by storage
    // operations another tab can interleave with (a degraded lock
    // cannot close that window), and two information sources can still
    // hold more than the copies just written: the unconfirmed RECORD
    // (enriched with a project / first seq by another tab right up to
    // the slot or entry write) and a same-operation completion that
    // landed on ONE copy during those writes. Re-read all three
    // sources now — after the last await and after this attempt's own
    // writes — and repair whichever copy is behind, in one synchronous
    // block. A copy another attempt has since taken over (different
    // pub_token on the entry, a different operation on the slot) is
    // left alone.
    {
      const finalEntry = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
      const finalSlot = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
      const slotIsMine =
        finalSlot &&
        finalSlot.resolution.operation_id === operationId &&
        finalSlot.resolution.resolution === resolution
          ? finalSlot
          : null;
      const heldFinal = loadUnconfirmedApproval(jobId);
      let mergedFinal: ApprovalResolutionMeta | null = null;
      if (finalEntry && !finalEntry.meta.pending) {
        mergedFinal = finalEntry.meta;
        if (slotIsMine) mergedFinal = mergeSameOperationMeta(mergedFinal, slotIsMine.meta);
        if (heldFinal && heldFinal.operation_id === operationId) {
          mergedFinal = {
            ...mergedFinal,
            project_id: mergedFinal.project_id ?? heldFinal.project_id,
            record_seq: Math.max(mergedFinal.record_seq, heldFinal.seq ?? 0),
          };
        }
        const desiredEntrySeq =
          (slotIsMine?.meta.entry_seq && slotIsMine.meta.entry_seq > 0
            ? slotIsMine.meta.entry_seq
            : undefined) ?? mergedFinal.seq;
        if (
          finalEntry.meta.pub_token === pubToken &&
          (desiredEntrySeq !== finalEntry.meta.seq ||
            mergedFinal.record_seq !== finalEntry.meta.record_seq ||
            mergedFinal.project_id !== finalEntry.meta.project_id)
        ) {
          try {
            store.setItem(
              entryKeyFor(jobId, operationId),
              JSON.stringify({ ...mergedFinal, seq: desiredEntrySeq, pub_token: pubToken }),
            );
          } catch {
            // The slot copy still carries the merged information.
          }
        }
        if (
          slotIsMine &&
          (mergedFinal.record_seq > slotIsMine.meta.record_seq ||
            (mergedFinal.project_id && !slotIsMine.meta.project_id) ||
            (desiredEntrySeq > 0 && slotIsMine.meta.entry_seq !== desiredEntrySeq))
        ) {
          try {
            store.setItem(
              `${RESOLUTION_KEY_PREFIX}${jobId}`,
              JSON.stringify({
                ...slotIsMine.meta,
                project_id: slotIsMine.meta.project_id ?? mergedFinal.project_id,
                record_seq: Math.max(slotIsMine.meta.record_seq, mergedFinal.record_seq),
                entry_seq: desiredEntrySeq,
              }),
            );
          } catch {
            // The entry copy above carries the merged information.
          }
        }
      }
      // Round 12, item 7-B①: verify the repair actually landed. The
      // unconfirmed record is the one source that can hold a
      // complement (project / first causal seq) neither published
      // copy has; when BOTH repair writes above fail on quota, round
      // 11 still reported "published" and the caller cleared the
      // record, erasing the complement from every copy. While either
      // copy still lacks the record's complement (round 13: both
      // copies must carry it), this publication is
      // NOT complete: refresh this attempt's staging row with the
      // merged information (a delayed publication's slot restoration
      // reads staging rows as evidence of a newer result) and report
      // "failed", so the caller keeps the record and a later
      // same-ID recovery retries the complement.
      if (heldFinal && heldFinal.operation_id === operationId) {
        const entryNow = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
        const slotNowRow = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
        // Round 13, items 4-B①/7-B①: the round-12 check above passed
        // when the complement survived on EITHER copy. That still let
        // the caller clear the record while one copy lacked it, and a
        // delayed write overwriting the carrying copy then erased the
        // complement from every copy. Publication is complete only
        // when a re-read confirms that BOTH copies holding this
        // operation carry the complement — and (item 9-B①) that the
        // slot's entry_seq still points at the entry's seq: a slot
        // left pointing at an older entry seq passed the round-12
        // verification even though a delayed write could then rewind
        // the confirmed entry to that older seq. A copy that no
        // longer holds this operation (the slot was superseded) is
        // judged by the superseded-restoration instead and does not
        // block completion; a missing entry copy always blocks it.
        const slotIsMineNow =
          slotNowRow && slotNowRow.resolution.operation_id === operationId ? slotNowRow : null;
        const entryCarriesProject =
          entryNow !== null &&
          !entryNow.meta.pending &&
          entryNow.meta.project_id === heldFinal.project_id;
        const slotCarriesProject =
          slotIsMineNow === null || slotIsMineNow.meta.project_id === heldFinal.project_id;
        const projectLost =
          heldFinal.project_id !== undefined && !(entryCarriesProject && slotCarriesProject);
        const entryCarriesOrder =
          entryNow !== null &&
          !entryNow.meta.pending &&
          entryNow.meta.record_seq >= (heldFinal.seq ?? 0);
        const slotCarriesOrder =
          slotIsMineNow === null || slotIsMineNow.meta.record_seq >= (heldFinal.seq ?? 0);
        const orderLost = (heldFinal.seq ?? 0) > 0 && !(entryCarriesOrder && slotCarriesOrder);
        const seqMismatch =
          entryNow !== null &&
          !entryNow.meta.pending &&
          entryNow.meta.seq > 0 &&
          slotIsMineNow !== null &&
          slotIsMineNow.meta.entry_seq !== entryNow.meta.seq;
        if (projectLost || orderLost || seqMismatch) {
          const stagedBase: ApprovalResolutionMeta =
            mergedFinal ??
            ({
              ...base,
              at: Date.now(),
              seq: entrySeq,
              slot_seq: slotSeq,
            } as ApprovalResolutionMeta);
          try {
            store.setItem(
              stagingKey,
              JSON.stringify({
                ...stagedBase,
                ...(heldFinal.project_id ? { project_id: heldFinal.project_id } : {}),
                record_seq: Math.max(stagedBase.record_seq, heldFinal.seq ?? 0),
                pending: true,
                pub_token: pubToken,
              }),
            );
          } catch {
            // Best effort: the kept unconfirmed record is the retry
            // channel when even staging cannot be stored.
          }
          restoreSlotIfSuperseded();
          changed = true;
          return "failed";
        }
      }
    }
    removeStaging();
    removeStagingKeysFor(jobId, operationId);
    restoreSlotIfSuperseded();
    changed = true;
    return "published";
  });
  // Round 15, item 7-B: notify whenever a shared copy actually
  // changed — NOT only on "published". A publication that stored the
  // slot and then failed on the confirmed-entry save returns "failed"
  // with changed set, and the shared readers can already see the new
  // result; gating the notification on the verdict left this tab's
  // board unaware of a result it could have adopted (the same
  // sharedChanged rule round 14 applied to the pre-removal
  // reflection in clearUnconfirmedApprovalAfterPublish). The
  // "failed" verdict itself — and the record / staging retention
  // that goes with it — is unchanged.
  if (changed) notifyUnconfirmedChanged();
  return result;
}

export function loadApprovalResolution(jobId: string): SavedApprovalResolution | null {
  const parsed = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
  const pointer = parsed?.resolution ?? null;
  // Review round 5, item 4-B/9: if the shared slot was overwritten by a
  // late publish for an older operation (its lock degraded), the
  // per-operation entries still hold every outcome, and the entry whose
  // record was saved last is the newest operation's confirmed result.
  const newest = newestResolutionEntry(jobId);
  if (newest && newest.record_seq > 0) {
    if (!pointer) return { ...newest };
    const pointerMeta = parsed?.meta;
    if (
      pointer.operation_id !== newest.operation_id &&
      pointerMeta &&
      pointerMeta.record_seq < newest.record_seq
    )
      return {
        job_id: jobId,
        operation_id: newest.operation_id,
        resolution: newest.resolution,
        at: newest.at,
      };
  }
  return pointer;
}

/** Ordering/addressing metadata of the shared resolution (items 7/9). */
export function loadApprovalResolutionMeta(jobId: string): ApprovalResolutionMeta | null {
  const parsed = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
  const newest = newestResolutionEntry(jobId);
  if (newest) {
    if (!parsed) return newest;
    if (parsed.resolution.operation_id === newest.operation_id) {
      // Same operation, two copies. The per-operation entry is the
      // copy a project backfill may have reached when the slot copy
      // could not be written (round 8, item 7-B: old-format records
      // with record_seq 0 included — the record_seq gate used to hide
      // an entry-only backfill entirely). Round 10, items 4-B/7-B:
      // merge the two copies — a delayed write may have overwritten
      // one of them with an older snapshot after the other was
      // enriched, and the reader must still see the completed
      // publication's stamps and project.
      return mergeSameOperationMeta(newest, parsed.meta);
    }
    if (newest.record_seq > 0 && parsed.meta.record_seq < newest.record_seq) return newest;
  }
  return parsed?.meta ?? null;
}

/** Every job's causally-newest resolution (board-wide watch, item 7-B). */
export function loadAllApprovalResolutions(): ApprovalResolutionMeta[] {
  const store = storage();
  if (!store) return [];
  const jobIds = new Set<string>();
  try {
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (!key) continue;
      if (key.startsWith(RESOLUTION_KEY_PREFIX))
        jobIds.add(key.slice(RESOLUTION_KEY_PREFIX.length));
      else if (key.startsWith(RESOLUTION_ENTRY_KEY_PREFIX)) {
        const rest = key.slice(RESOLUTION_ENTRY_KEY_PREFIX.length);
        const sep = rest.lastIndexOf(":");
        if (sep > 0) jobIds.add(rest.slice(0, sep));
      }
    }
  } catch {
    return [];
  }
  const result: ApprovalResolutionMeta[] = [];
  for (const jobId of jobIds) {
    const meta = loadApprovalResolutionMeta(jobId);
    if (meta) result.push(meta);
  }
  return result;
}

/**
 * Review round 7, item 7-B: a project learned only AFTER a resolution was
 * published (an old-format record auto-recovered and cleared before the
 * detail read revealed the project) is propagated onto the already
 * published shared resolution, preserving both order stamps. Boards that
 * never loaded the job's card are addressed by this project, so without
 * this backfill they would never refresh. Returns true when a stored
 * resolution was updated.
 */
export async function updateApprovalResolutionProject(
  jobId: string,
  projectId: string,
): Promise<boolean> {
  const store = storage();
  if (!store || !projectId) return false;
  let changed = false;
  try {
    await withUnconfirmedApprovalLockOrLocal(jobId, () => {
      const meta = loadApprovalResolutionMeta(jobId);
      if (!meta || meta.project_id) return;
      // Round 8, item 7-B: backfill EACH copy from its own stored row,
      // preserving that copy's original order stamps (seq/record_seq).
      // Writing one merged row into both copies used to rewrite the
      // entry's seq with the slot's (1→2 on old-format records),
      // corrupting the causal order the copies are ordered by. A copy
      // that cannot be written (quota) does not stop the other copy:
      // readers adopt a backfill found on either copy of the same
      // operation (loadApprovalResolutionMeta).
      const entry = readResolutionRow(entryKeyFor(jobId, meta.operation_id), jobId);
      if (entry && !entry.meta.project_id) {
        try {
          store.setItem(
            entryKeyFor(jobId, meta.operation_id),
            JSON.stringify({ ...entry.meta, project_id: projectId }),
          );
          changed = true;
        } catch {
          // Keep the slot update attempt below; either copy carries it.
        }
      }
      const slot = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
      if (slot && slot.resolution.operation_id === meta.operation_id && !slot.meta.project_id) {
        try {
          store.setItem(
            `${RESOLUTION_KEY_PREFIX}${jobId}`,
            JSON.stringify({ ...slot.meta, project_id: projectId }),
          );
          changed = true;
        } catch {
          // The entry copy above may still have been updated.
        }
        // Round 16, items 4/9: this slot write is a publication-path
        // slot write like every other — the re-read above cannot
        // close the check→write window, so a NEWER operation that
        // published its slot alone (slot stored, confirmed entry
        // failed on quota) in that window is overwritten by the
        // project backfill of this older operation, and its result
        // vanished from every shared reader. Run the shared
        // post-write restoration, with this operation's record
        // order as the floor, exactly as the publication paths do.
        if (changed) {
          restoreSlotFromNewerEvidence(jobId, meta.operation_id, meta.record_seq, () => {
            changed = true;
          });
        }
      }
    });
  } catch {
    return false;
  }
  if (changed) notifyUnconfirmedChanged();
  return changed;
}

/**
 * Review round 5, items 4-A/9: the shared resolution that supersedes the
 * outcome of `operationId`, or null when there is none. Causal, not
 * clock-based: while the record for `operationId` itself is still held in
 * storage, no newer operation could have started (a different ID can only
 * be saved after this record is cleared), so a different operation's
 * shared resolution is necessarily *older* and never supersedes. Once
 * this record is gone, a different operation's shared resolution could
 * only have been produced by an operation that started after this one
 * was resolved and cleared — it supersedes, however the clocks compare.
 */
export function supersedingResolution(
  jobId: string,
  operationId: string,
  myRecordSeq?: number,
  mySavedAt?: number,
): SavedApprovalResolution | null {
  const shared = loadApprovalResolution(jobId);
  if (!shared || shared.operation_id === operationId) return null;
  const current = loadUnconfirmedApproval(jobId);
  if (current && current.operation_id === operationId) return null;
  // A record can also vanish without any newer operation (cleared after
  // an unshared resolution, or by a screen that failed to publish): the
  // shared resolution then supersedes only when the operation it settles
  // was *saved after* this operation. The proof, in order of strength:
  // (1) causal record seqs on both sides; (2) for records that predate
  // seq but carry a save timestamp, publication order against it;
  // (3) for records with neither, this operation must itself have a
  // published resolution entry (it provably finished) and the shared
  // one must have been published after it. Anything less — a merely
  // different operation_id — never supersedes (round 5, item 9-A).
  const meta = loadApprovalResolutionMeta(jobId);
  if (!meta || meta.operation_id !== shared.operation_id) return null;
  if (myRecordSeq && meta.record_seq) return meta.record_seq > myRecordSeq ? shared : null;
  // Causal proofs are tried BEFORE any wall-clock comparison (round 6,
  // item 9-B): this operation's own published entry proves it finished,
  // and a shared resolution published after it — for an operation whose
  // record was saved no earlier — supersedes it, however the device
  // clock moved in between. A seq-less legacy record (saved_at only)
  // reaches this proof through its entry, not through its timestamp.
  const mine = loadResolutionEntries(jobId).find((entry) => entry.operation_id === operationId);
  if (mine && meta.seq > mine.seq && meta.record_seq >= mine.record_seq) return shared;
  // Pure legacy fallback: only when the shared side carries no causal
  // order at all may the publication timestamp decide. A seq-carrying
  // resolution is never *rejected* by the clock alone.
  if (mySavedAt && meta.at && meta.seq === 0 && meta.record_seq === 0)
    return meta.at > mySavedAt ? shared : null;
  return null;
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
  // The per-operation entry is authoritative for its own operation: it
  // survives even when the shared slot was overwritten by another
  // operation's late publish (round 5, item 4-B). A PENDING entry
  // (round 7, item 4-B) is a publication still in flight and confirms
  // nothing on its own.
  const entry = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
  if (entry && !entry.meta.pending && entry.resolution.operation_id === operationId)
    return entry.resolution;
  const shared = loadApprovalResolution(jobId);
  return shared && shared.operation_id === operationId ? shared : null;
}

/**
 * Round 13, item 9: whether the publication of this operation is
 * COMPLETE in the round-13 sense — a confirmed entry exists, every
 * copy holding this operation (entry, and the shared slot while it is
 * this operation's) carries the full complement (the richest project /
 * record order known across the copies and the still-held record),
 * and the slot's entry_seq points at the entry's seq. Callers that
 * report a failure stage (the job detail's re-settle guidance) use
 * this to distinguish "the publication save did not complete" from
 * "the publication is complete but the record removal failed": while
 * this is false, neither the record nor the staging rows may be
 * deleted, because the kept record is the retry channel for the
 * completion.
 */
export function resolutionPublicationComplete(jobId: string, operationId: string): boolean {
  const entry = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
  if (!entry || entry.meta.pending) return false;
  const slot = readResolutionRow(`${RESOLUTION_KEY_PREFIX}${jobId}`, jobId);
  const slotMine =
    slot && slot.resolution.operation_id === operationId ? slot.meta : null;
  const record = loadUnconfirmedApproval(jobId);
  const heldRecord = record && record.operation_id === operationId ? record : null;
  const copies: ApprovalResolutionMeta[] = [entry.meta, ...(slotMine ? [slotMine] : [])];
  const requiredRecordSeq = Math.max(
    ...copies.map((m) => m.record_seq),
    heldRecord?.seq ?? 0,
  );
  const requiredProject =
    copies.find((m) => m.project_id)?.project_id ?? heldRecord?.project_id;
  for (const copy of copies) {
    if (copy.record_seq < requiredRecordSeq) return false;
    if (requiredProject !== undefined && copy.project_id !== requiredProject) return false;
  }
  if (heldRecord?.project_id !== undefined && requiredProject === undefined) return false;
  if (slotMine && entry.meta.seq > 0 && slotMine.entry_seq !== entry.meta.seq) return false;
  return true;
}

/**
 * Round 9, item 9-C: the per-operation CONFIRMED entry only, without the
 * shared-slot fallback above. A slot-only state means a publication
 * stored the slot but failed before its confirmed entry landed — the
 * publication is incomplete, and callers that act on the distinction
 * (re-settle guidance, entry restoration) must not mistake the slot
 * alone for a completed publication.
 */
export function loadConfirmedResolutionEntryFor(
  jobId: string,
  operationId: string,
): SavedApprovalResolution | null {
  const entry = readResolutionRow(entryKeyFor(jobId, operationId), jobId);
  if (entry && !entry.meta.pending && entry.resolution.operation_id === operationId)
    return entry.resolution;
  return null;
}

// ---------------------------------------------------------------------------
// Direct confirmations held by THIS tab (review round 8, item 10-A
// regression): when publication of a confirmed result fails — e.g. the
// shared counter's lock is rejected, so no seq can be allocated — the
// record stays in storage for a same-ID recovery, and shared storage
// cannot prove the outcome. But a screen in this tab that received the
// server's terminal result DIRECTLY (the recovery layer below) has
// confirmed it: suppressions for that exact operation (e.g. the
// conversation reject) must lift, exactly as they do for a shared
// confirmation. The registry is keyed by job+operation, so an operation
// that is still unconfirmed anywhere — including another operation of
// the same job — keeps its suppression untouched.
const directlyConfirmed = new Map<string, ApprovalResolutionKind>();

// Round 10, item 10-A: the registry entry's lifecycle is tied to the
// unconfirmed RECORD, however the record ends. A removal performed by
// another tab is observed only through the "storage" event (wired up
// near the top of this module; these helpers are function declarations
// so the handler can call them before this section is evaluated).
function endDirectConfirmationsForRemovedRecord(jobId: string, oldValue: string | null): void {
  let operationId: string | null = null;
  if (oldValue) {
    try {
      const row: unknown = JSON.parse(oldValue);
      if (row && typeof row === "object" && !Array.isArray(row)) {
        const candidate = (row as Record<string, unknown>).operation_id;
        if (typeof candidate === "string" && candidate.length > 0) operationId = candidate;
      }
    } catch {
      operationId = null;
    }
  }
  let changed = false;
  if (operationId) {
    changed = directlyConfirmed.delete(`${jobId}:${operationId}`);
  } else {
    for (const key of [...directlyConfirmed.keys()]) {
      if (key.startsWith(`${jobId}:`)) {
        directlyConfirmed.delete(key);
        changed = true;
      }
    }
  }
  if (changed) notifyUnconfirmedChanged();
}

function endAllDirectConfirmations(): void {
  if (directlyConfirmed.size === 0) return;
  directlyConfirmed.clear();
  notifyUnconfirmedChanged();
}

export function noteDirectlyConfirmedResolution(
  jobId: string,
  operationId: string,
  resolution: ApprovalResolutionKind,
): void {
  // Round 10, item 10-A: a late-arriving response for an operation
  // whose record ANOTHER tab already resolved and removed must not
  // (re)register: the record is gone, so the registry entry could
  // never end through the usual removal path and would outlive the
  // operation it describes. Registration requires the record for this
  // exact operation to still be held.
  const held = loadUnconfirmedApproval(jobId);
  if (!held || held.operation_id !== operationId) return;
  const key = `${jobId}:${operationId}`;
  if (directlyConfirmed.get(key) === resolution) return;
  directlyConfirmed.set(key, resolution);
  // Round 9, item 10: a registry change is a change to the shared
  // unconfirmed state every screen subscribes to. Notify subscribers
  // (the version bump re-renders the conversation status bar), so a
  // suppression this confirmation lifts reaches the screen on its own —
  // not only when some unrelated notification happens to arrive.
  notifyUnconfirmedChanged();
}

export function loadDirectlyConfirmedResolution(
  jobId: string,
  operationId: string,
): ApprovalResolutionKind | null {
  return directlyConfirmed.get(`${jobId}:${operationId}`) ?? null;
}

/** True while a record exists whose outcome is not yet confirmed anywhere. */
export function hasUnresolvedApproval(jobId: string): boolean {
  const record = loadUnconfirmedApproval(jobId);
  if (!record) return false;
  if (loadDirectlyConfirmedResolution(jobId, record.operation_id) !== null) return false;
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

export type PendingBoardRefresh = { job_id: string; at: number; seq?: number };

export async function savePendingBoardRefresh(jobId: string): Promise<boolean> {
  const store = storage();
  if (!store) return false;
  // Item 10-B: a debt whose causal seq could not be allocated is not
  // persisted in a wall-clock-only form; the caller's in-memory debt
  // (the detail's pending flag) still covers the mounted case.
  const seq = await allocateOrderSeq();
  if (seq === 0) return false;
  try {
    store.setItem(
      `${BOARD_DEBT_KEY_PREFIX}${jobId}`,
      JSON.stringify({ job_id: jobId, at: Date.now(), seq }),
    );
  } catch {
    return false;
  }
  notifyUnconfirmedChanged();
  return true;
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
        debts.push({
          job_id: row.job_id,
          at: row.at,
          ...(typeof row.seq === "number" && Number.isFinite(row.seq) && row.seq > 0
            ? { seq: row.seq }
            : {}),
        });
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
