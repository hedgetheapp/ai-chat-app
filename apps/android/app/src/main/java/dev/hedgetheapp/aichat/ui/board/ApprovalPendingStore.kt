package dev.hedgetheapp.aichat.ui.board

import dev.hedgetheapp.aichat.BuildConfig
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.session.SessionState
import java.io.File
import java.security.MessageDigest
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * U-28 §4-2/§5: an approve request may only be sent after its record has been
 * persisted, and the record survives process restarts until one of the §2.6
 * termination outcomes is observed. This is deliberately separate from
 * [BoardWriteGuard], whose process-local entries cannot prove anything
 * across a restart.
 */
internal data class PendingApproval(
    val jobId: String,
    val operationId: String,
    val documentId: String? = null,
    val revision: Long? = null,
    /**
     * True after a `fingerprint_mismatch` (§5): this record may only be used
     * for state reconciliation, never for resending approve with the same ID.
     * Persisted so the restriction survives reopening the detail (§6 of the
     * U-28 review follow-up).
     */
    val stateCheckOnly: Boolean = false,
)

internal sealed interface PendingApprovalLoad {
    data object None : PendingApprovalLoad
    data class Present(val record: PendingApproval) : PendingApprovalLoad
    /** A record exists but cannot be interpreted. It must keep suppressing. */
    data object Unreadable : PendingApprovalLoad
    /**
     * Mandatory 11: [record]'s save reported failure BEFORE anything was
     * sent, and the durable failed-save marker proves this exact record was
     * never published as a successful save. It must never be auto-sent, but
     * it is NOT the same as an ambiguous corrupted record: it must not
     * suppress the job forever — after the fault clears, a NEW explicit
     * user operation (new operation_id) has to be possible.
     *
     * Round 13 (mandatory 19, reviewer's qualification): the suppression
     * this classification provides is PRECISELY scoped, and the holder's
     * behaviour matches this description. FailedUnsent guarantees only
     * that THIS operation is never auto-sent and never resurrected as
     * Present. It does NOT by itself keep the job's sheet suppressed:
     * the holder attempts clearFailedUnsent(), and whether or not that
     * erasure completes, a still-FailedUnsent re-classification frees
     * the sheet for a NEW explicit operation (approvalPending=false) —
     * safe because the store proves this operation was never sent, and
     * because save() itself refuses a new save unless the unsent prior
     * can actually be retired (retireUnsent). Claims that "FailedUnsent
     * maintains suppression" beyond this scope are not true of the
     * implementation and must not be reintroduced.
     */
    data class FailedUnsent(val record: PendingApproval) : PendingApprovalLoad
}

internal interface ApprovalPendingStore {
    fun load(jobId: String): PendingApprovalLoad
    /** Returns true only after the record is durably stored. */
    fun save(record: PendingApproval): Boolean
    /**
     * Removes the record only when it still carries [operationId]. Returns
     * true when the caller may treat the operation as erased: the record is
     * gone, or a durable tombstone now guarantees that a later load of the
     * same operation_id reads as settled even if the deletion itself could
     * not be completed right now (mandatory 9).
     */
    fun clear(jobId: String, operationId: String): Boolean
    /**
     * Persists the state-check-only restriction for [record] through a
     * channel independent of the main record write, so the restriction
     * survives even when saving the restricted record itself fails
     * (mandatory 6). Returns true when the restriction is durable.
     */
    fun markRestricted(record: PendingApproval): Boolean = false
    /**
     * Cleanup whose PURPOSE is erasing a record that load() classified as
     * known-unsent (mandatory 12, round 7): unlike [clear] — which erases
     * a record whose outcome was settled by a definitive result — this
     * entry point re-verifies the classification first and refuses to
     * erase anything that now loads as possibly-sent (Present) or
     * indeterminate (Unreadable). The two purposes must not be conflated:
     * a committed-evidence existence fault can make a sent record load as
     * FailedUnsent for one call and as Present on the next.
     */
    fun clearFailedUnsent(jobId: String, operationId: String): Boolean = clear(jobId, operationId)

    /**
     * Round 24 (mandatory 11-3): cleanup of the failed-save REMNANT
     * shape — a lone `.committed=<operationId>` beside a failed-save
     * tombstone whose content is an armed form (any operation,
     * including the mismatched bytes a failed disarm publication
     * left) or proven-incomplete content, with no body, marker,
     * recovery copy, sidecar or temp left. load() must keep reading
     * that shape Unreadable (round 17: a complete foreign armed form
     * is indistinguishable from a successful disarm), so this entry
     * point may ONLY be called by the writing side that KNOWS this
     * operation's save failed and was therefore never sent (the
     * holder that just attempted the save). The store re-verifies
     * the exact remnant shape before erasing anything and confirms
     * the job reads None afterwards. Any other shape is refused.
     */
    fun clearFailedSaveRemnant(jobId: String, operationId: String): Boolean = false
}

internal class MemoryApprovalPendingStore : ApprovalPendingStore {
    private val records = mutableMapOf<String, PendingApproval>()
    @Synchronized override fun load(jobId: String): PendingApprovalLoad =
        records[jobId]?.let { PendingApprovalLoad.Present(it) } ?: PendingApprovalLoad.None
    @Synchronized override fun save(record: PendingApproval): Boolean {
        if (record.jobId.isBlank() || record.operationId.isBlank()) return false
        records[record.jobId] = record
        return true
    }
    @Synchronized override fun clear(jobId: String, operationId: String): Boolean {
        if (records[jobId]?.operationId != operationId) return records[jobId] == null
        records.remove(jobId)
        return true
    }
    @Synchronized override fun markRestricted(record: PendingApproval): Boolean {
        if (record.jobId.isBlank() || record.operationId.isBlank()) return false
        val current = records[record.jobId]
        if (current != null && current.operationId != record.operationId) return false
        // Even when the main record is (temporarily) absent, the restricted
        // record itself is what must survive — never a resendable original.
        records[record.jobId] = record.copy(stateCheckOnly = true)
        return true
    }
}

/** Strict v1 codec: unknown keys or wrong types are unreadable, never defaults. */
internal object PendingApprovalRecord {
    private val json = Json { ignoreUnknownKeys = false }
    private val keys = setOf("job_id", "operation_id", "source", "document_id", "revision",
        "state_check_only")
    const val SOURCE = "job_detail"

    fun encode(record: PendingApproval): ByteArray {
        val obj = buildJsonObject {
            put("job_id", record.jobId)
            put("operation_id", record.operationId)
            put("source", SOURCE)
            record.documentId?.let { put("document_id", it) }
            record.revision?.let { put("revision", it) }
            if (record.stateCheckOnly) put("state_check_only", true)
        }
        return json.encodeToString(JsonObject.serializer(), obj).toByteArray(Charsets.UTF_8)
    }

    fun decode(bytes: ByteArray, expectedJobId: String): PendingApproval {
        val obj = json.parseToJsonElement(bytes.decodeToString(throwOnInvalidSequence = true)) as? JsonObject
            ?: throw SerializationException("pending approval must be an object")
        if (obj.keys.any { it !in keys }) throw SerializationException("Unknown pending approval field")
        fun string(key: String): String =
            (obj[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
                ?: throw SerializationException("pending approval field $key must be a string")
        val jobId = string("job_id")
        if (jobId != expectedJobId) throw SerializationException("pending approval job mismatch")
        if (string("source") != SOURCE) throw SerializationException("pending approval source mismatch")
        val documentId = when (val raw = obj["document_id"]) {
            null, JsonNull -> null
            else -> (raw as? JsonPrimitive)?.takeIf { it.isString }?.content
                ?: throw SerializationException("document_id must be a string")
        }
        val revision = when (val raw = obj["revision"]) {
            null, JsonNull -> null
            else -> (raw as? JsonPrimitive)?.takeIf { !it.isString }?.content?.toLongOrNull()
                ?: throw SerializationException("revision must be a number")
        }
        if ((documentId == null) != (revision == null)) throw SerializationException("target pair incomplete")
        val stateCheckOnly = when (val raw = obj["state_check_only"]) {
            null, JsonNull -> false
            else -> when ((raw as? JsonPrimitive)?.takeIf { !it.isString }?.content) {
                "true" -> true
                "false" -> false
                else -> throw SerializationException("state_check_only must be a boolean")
            }
        }
        val operationId = string("operation_id")
        if (operationId.isBlank()) throw SerializationException("operation_id blank")
        return PendingApproval(jobId, operationId, documentId, revision, stateCheckOnly)
    }
}

// Plain java.io write-to-temp + rename instead of android.util.AtomicFile:
// the same atomic-replace semantics on device, and the store stays usable
// from JVM unit tests where the Android stub jar cannot run AtomicFile.
internal class FileApprovalPendingStore(
    private val dir: File, private val scope: String,
    // Test seams for the failure stages of save(); production uses java.io.
    private val renameOp: (File, File) -> Boolean = { from, to -> from.renameTo(to) },
    private val readOp: (File) -> ByteArray = { it.readBytes() },
    private val deleteOp: (File) -> Boolean = { it.delete() },
    // Seam for plain content writes (temp files, the restriction sidecar's
    // direct fallback). Returning false models a failed write.
    private val writeOp: (File, ByteArray) -> Boolean = { f, bytes ->
        try { f.writeBytes(bytes); true } catch (_: Exception) { false }
    },
    // Seam for the failed-marker / committed-evidence writes (mandatory 12:
    // an F: -> C: rewrite failure must be injectable in tests). Null uses
    // the production atomic temp+rename write, which never truncates the
    // existing marker in place.
    private val markerWriteOp: ((File, ByteArray) -> Boolean)? = null,
    // Seam for the post-rename verification read of a marker/evidence file
    // (mandatory 13: a read-back failure AFTER the rename published the
    // bytes must be injectable separately from a pre-publish failure).
    private val markerReadBackOp: (File) -> ByteArray = { it.readBytes() },
    // Seam for the existence oracle (mandatory 12, round 9): true =
    // present, false = absent, null = unknown. Null (the default) uses
    // the production Os.lstat() check described at [existenceOf].
    private val existenceOp: ((File) -> Boolean?)? = null,
) : ApprovalPendingStore {
    private fun restrictedFile(jobId: String) = File(fileFor(jobId).path + ".restricted")
    private fun clearedFile(jobId: String) = File(fileFor(jobId).path + ".cleared")
    private fun failedFile(jobId: String) = File(fileFor(jobId).path + ".failed")
    private fun committedFile(jobId: String) = File(fileFor(jobId).path + ".committed")
    /**
     * Mandatory 21 (round 11): redundant recovery channel. At the save's
     * commit point, the FULL record is stored here alongside the commit
     * evidence (which by itself carries only the operation_id). If the
     * body is later lost and only a single commit channel survives, the
     * record can still be restored as Present — with its saved target
     * (document_id / revision) and restriction state intact — so the
     * same-operation_id resend that §5 requires can actually be reached
     * from a fresh process. Without this channel a lone C:/.committed
     * could only ever read Unreadable: suppression with no recovery path.
     */
    private fun recoveryFile(jobId: String) = File(fileFor(jobId).path + ".recovery")
    /**
     * Failed-save tombstone. Round 14 introduced it as the failure-side
     * chain's last resort. Round 15 (mandatory 13) inverted its role:
     * a NORMAL save now ARMS it (writes the operation id) BEFORE
     * publishing anything, and DISARMS it only as its very last step,
     * after every success condition — body, recovery copy, and at
     * least one commit channel — is durable. The disarm itself is a
     * RENAME of the tombstone file aside to ".disarmed" (round 15;
     * round 16 added a verified "C:<op>" content rewrite as a fallback
     * channel and made the judgement tri-state — see
     * [disarmFailedSaveTombstoneResult]). The "C:<op>" CONTENT form
     * is the legacy/round-14 disarmed shape: [readFailedSaveResult]
     * still reads it as disarmed for compatibility, but the primary
     * write path is the rename. Its armed shape therefore cannot
     * collide with a save that reported success: success requires the
     * disarm to have been CONFIRMED, and every failure before
     * that point leaves the armed form (or an unreadable file, which
     * load() treats fail-closed) in place. This is what makes the
     * guarantee independent of any post-failure cleanup succeeding:
     * there is no "final fallback whose own failure reopens the hole"
     * because the discriminating evidence is written FIRST, while
     * storage is still healthy, not last. (The round-13 rejection of
     * load-side discrimination was about shapes a successful save can
     * also take at rest; an armed tombstone is not one, precisely
     * because the disarm is part of the success condition.)
     * Round 19 comment correction (optional 2): the sentence above
     * covers the failures that leave the armed form standing. The
     * one failure shape that can DESTROY the armed form — a
     * mismatched disarm publication whose restoration also fails —
     * is covered differently: the disarm judgement re-arms before
     * reporting (round 18), and if even that fails, saveInternal
     * runs the full failure-side chain, whose own end condition now
     * includes the recovery channel (round 19): while the
     * .committed + .recovery pair survives, settled-side evidence is
     * established before the body/marker deletions, so the chain —
     * not the tombstone alone — carries the guarantee at that depth.
     */
    private fun failedSaveFile(jobId: String) = File(fileFor(jobId).path + ".failedsave")

    /** Tri-state read: absence and failure are different facts (mandatory 6/9). */
    private sealed interface ReadResult<out T> {
        data object Absent : ReadResult<Nothing>
        data class Ok<T>(val value: T) : ReadResult<T>
        data object Failed : ReadResult<Nothing>
    }

    /**
     * Existence oracle that CAN distinguish a fault from absence
     * (mandatory 12, round 8; corrected round 9): stat the TARGET PATH
     * itself with Os.lstat() and split on the errno — ENOENT/ENOTDIR is
     * absence, any other errno (EIO and friends) is Unknown, success is
     * Present. Round 8 used the parent directory's listing instead, but
     * a listing is NOT proof of absence: Android's File.list() bottoms
     * out in readdir(), which returns NULL both at end-of-listing and
     * when getdents64 fails mid-listing, and the caller never checks
     * errno — so an I/O fault partway through the enumeration silently
     * yields an incomplete (possibly empty) array, and a name missing
     * from it was misread as Absent. Evidence was deleted or overwritten
     * on that basis (mandatories 6/9/12/15, round 9). A name not being
     * enumerable must therefore never prove absence again; only an
     * operation on the target path itself, with its error cause
     * distinguished, may do that.
     */
    private enum class Existence { Present, Absent, Unknown }

    private fun existenceOf(f: File): Existence {
        existenceOp?.let { injected ->
            return when (injected(f)) {
                true -> Existence.Present
                false -> Existence.Absent
                null -> Existence.Unknown
            }
        }
        return try {
            android.system.Os.lstat(f.path)
            Existence.Present
        } catch (e: android.system.ErrnoException) {
            if (e.errno == android.system.OsConstants.ENOENT ||
                e.errno == android.system.OsConstants.ENOTDIR) Existence.Absent
            else Existence.Unknown
        } catch (_: Exception) {
            // Reached only where android.system.Os is a stub (JVM unit
            // tests): the real filesystem answers exists() accurately
            // there. On device, Os.lstat above is authoritative.
            if (f.exists()) Existence.Present else Existence.Absent
        }
    }

    private fun confirmedAbsent(f: File): Boolean = existenceOf(f) == Existence.Absent

    /** True only when the file is deleted OR confirmed absent. */
    private fun gone(f: File): Boolean = deleteOp(f) || confirmedAbsent(f)

    /**
     * Raw tri-state read (mandatory 12, round 8): a FileNotFoundException
     * is Absent ONLY when the existence oracle confirms the file is not
     * there. An open fault on an existing file (or an existence check
     * that itself fails) is Failed — present but unconfirmable.
     */
    private fun readRaw(f: File): ReadResult<ByteArray> = try {
        ReadResult.Ok(readOp(f))
    } catch (_: Exception) {
        // The existence oracle is authoritative for existence: ANY read
        // failure on a confirmed-absent file is absence; a failure on an
        // existing (or unconfirmable) file is Failed.
        if (confirmedAbsent(f)) ReadResult.Absent else ReadResult.Failed
    }

    /**
     * True when neither resurrection channel still names [operationId]:
     * the committed file does not read as that operation, and the marker
     * file holds no F:/C:/S: reference to it. Unknown (unreadable) is
     * NOT gone — settled evidence must outlive unverifiable remnants
     * (mandatory 9, round 8).
     */
    private fun evidenceGone(
        jobId: String, operationId: String,
        observed: MutableSet<String>? = null,
        nonCommitObserved: MutableSet<String>? = null,
    ): Boolean {
        val committed = readCommittedResult(jobId)
        if (committed is ReadResult.Ok) {
            // Round 19 (mandatory 5): every operation id this check
            // actually READS is reported to the optional [observed]
            // collector — a caller arbitrating a save must be able to
            // honour evidence this helper obtained on its behalf
            // instead of losing the fact when its own later reads fail.
            observed?.add(committed.value)
            if (committed.value == operationId) return false
        }
        if (committed is ReadResult.Failed) return false
        // Mandatory 21: the recovery channel can restore the record as
        // Present, so it counts as evidence too — a tombstone may only
        // be dropped once it is gone (or verifiably another operation's).
        when (val recovery = readRecoveryResult(jobId)) {
            is ReadResult.Ok -> {
                observed?.add(recovery.value.operationId)
                // Round 27 (mandatory 5): the recovery channel is
                // NOT one of the settled pair's channels (.committed
                // / .cleared), so an operation obtained here is also
                // reported to [nonCommitObserved] — a settled-remnant
                // exclusion premised on "only the pair survives" is
                // overturned by evidence obtained from this channel
                // after the exclusion was judged.
                nonCommitObserved?.add(recovery.value.operationId)
                if (recovery.value.operationId == operationId) return false
            }
            ReadResult.Failed -> return false
            ReadResult.Absent -> Unit
        }
        return when (val marker = readFailedMarker(jobId)) {
            is FailedMarker.Uncommitted -> {
                observed?.add(marker.record.operationId)
                nonCommitObserved?.add(marker.record.operationId)
                marker.record.operationId != operationId
            }
            is FailedMarker.Committed -> {
                observed?.add(marker.operationId)
                nonCommitObserved?.add(marker.operationId)
                marker.operationId != operationId
            }
            is FailedMarker.Settled -> {
                observed?.add(marker.operationId)
                nonCommitObserved?.add(marker.operationId)
                marker.operationId != operationId
            }
            FailedMarker.ReadFailed -> false
            FailedMarker.Absent, FailedMarker.Corrupt -> true
        }
    }

    /**
     * Round 18 (mandatory 5): [evidenceGone] judged from a caller's
     * ALREADY-TAKEN snapshot instead of fresh re-reads. The restriction
     * judgements (markRestrictedDetailed and
     * restrictionRefusedForOtherOperation) used to call evidenceGone()
     * for the .cleared tombstone's operation mid-judgement; that helper
     * re-read every channel, and when the re-read happened to SUCCEED
     * for another operation's evidence (e.g. a complete .recovery=B)
     * while the snapshot's own read of the same channel had FAILED,
     * the obtained fact never reached namedOps / the refusal judgement
     * — the restriction for A was published over B's evidence. Judging
     * from the snapshot makes the snapshot authoritative: a channel
     * whose snapshot read FAILED counts as "not gone" here, so the
     * tombstone's operation stays in namedOps and the refusal stands —
     * the same outcome the re-read evidence would have produced, with
     * no second read whose results can be dropped.
     */
    private fun evidenceGoneFromSnapshot(
        committed: ReadResult<String>,
        recovery: ReadResult<PendingApproval>,
        marker: FailedMarker,
        operationId: String,
    ): Boolean {
        if (committed is ReadResult.Ok && committed.value == operationId) return false
        if (committed is ReadResult.Failed) return false
        when (recovery) {
            is ReadResult.Ok -> if (recovery.value.operationId == operationId) return false
            ReadResult.Failed -> return false
            ReadResult.Absent -> Unit
        }
        return when (marker) {
            is FailedMarker.Uncommitted -> marker.record.operationId != operationId
            is FailedMarker.Committed -> marker.operationId != operationId
            is FailedMarker.Settled -> marker.operationId != operationId
            FailedMarker.ReadFailed -> false
            FailedMarker.Absent, FailedMarker.Corrupt -> true
        }
    }

    /**
     * Round 22 (mandatory 5): while [loadInternal] runs, every
     * operation id actually OBTAINED from an evidence channel is
     * collected here (the read helpers below report into it). The
     * public load() publishes the collected set as
     * [loadObservedOpsSampledByLoad], and save() merges it into its
     * carriedOps: evidence the pre-classification obtained — a
     * restricted temp B, a `.committed=B` — must reach save()'s
     * retention set whatever channel it arrived on, instead of being
     * lost when the classification's final result names only its own
     * operation and the arbitration re-reads then fail.
     */
    private var observedCollector: MutableSet<String>? = null
    private var loadObservedOpsSampledByLoad: Set<String> = emptySet()

    private fun readRestrictedResult(jobId: String): ReadResult<PendingApproval> {
        val f = restrictedFile(jobId)
        return when (val raw = readRaw(f)) {
            ReadResult.Absent -> ReadResult.Absent
            ReadResult.Failed -> ReadResult.Failed
            is ReadResult.Ok -> try {
                val decoded = PendingApprovalRecord.decode(raw.value, jobId)
                    .copy(stateCheckOnly = true)
                observedCollector?.add(decoded.operationId)
                // Round 26 (mandatory 5): an operation actually
                // obtained from this (non-commit) channel is a fact
                // for the whole save unit — see
                // otherChannelObtainedOps.
                otherChannelObtainedOps += decoded.operationId
                ReadResult.Ok(decoded)
            } catch (_: Exception) { ReadResult.Failed }
        }
    }

    private fun readClearedResult(jobId: String): ReadResult<String> {
        val f = clearedFile(jobId)
        return when (val raw = readRaw(f)) {
            ReadResult.Absent -> ReadResult.Absent
            ReadResult.Failed -> ReadResult.Failed
            is ReadResult.Ok -> try {
                val op = raw.value.decodeToString(throwOnInvalidSequence = true)
                // A blank marker is a partially written one: its operation is
                // unknown, which is a failure to confirm — not an absence.
                if (op.isBlank()) ReadResult.Failed else {
                    observedCollector?.add(op)
                    ReadResult.Ok(op)
                }
            } catch (_: Exception) { ReadResult.Failed }
        }
    }

    private fun writeClearedMarker(jobId: String, operationId: String): Boolean =
        writeMarkerBytes(clearedFile(jobId), operationId.toByteArray(Charsets.UTF_8))

    /**
     * Round 13 (mandatory 22): EVERY write to the single-slot .cleared
     * tombstone — not only explicit deletions — must honour the
     * operation the slot currently names. Overwriting .cleared=X with
     * operation A while X's resurrection evidence (.committed/.recovery)
     * still stands destroys X's only settled evidence: X then either
     * resurrects as Present (recovery surviving) or strands as
     * permanently Unreadable (lone .committed). So a write for a
     * DIFFERENT operation is permitted only once the named operation's
     * resurrection evidence is confirmed gone (the same condition
     * [deleteClearedIfSafe] applies to deletions); an unreadable slot
     * is never overwritten blindly either. The caller's own settled
     * evidence is carried by the S: marker channel instead (the
     * existing fallback in clear()).
     */
    private fun writeClearedMarkerGuarded(jobId: String, operationId: String): Boolean {
        return when (val existing = readClearedResult(jobId)) {
            is ReadResult.Ok -> {
                if (existing.value == operationId) {
                    writeClearedMarker(jobId, operationId)
                } else if (evidenceGone(jobId, existing.value)) {
                    writeClearedMarker(jobId, operationId)
                } else false
            }
            // Round 20 (mandatories 13/21): a FAILED read of the slot is
            // not yet a reason to refuse the write — the failure may be
            // a TRANSIENT fault on the read of the previous content
            // (e.g. a lone .cleared=X whose resurrection evidence is
            // already gone), while the write channel itself is healthy.
            // Rounds 13–19 refused on the first Failed read, and the
            // failure-side chain then treated that refusal as the
            // accepted identification limit and deleted the body/marker
            // anyway, leaving the surviving .committed + .recovery pair
            // free to restore the failed save as Present. So the read
            // is retried ONCE: only a slot that is STILL unreadable
            // after the retry is refused (an unreadable slot is never
            // overwritten blindly — mandatory 22 stands).
            ReadResult.Failed -> when (val retry = readClearedResult(jobId)) {
                is ReadResult.Ok -> {
                    if (retry.value == operationId) {
                        writeClearedMarker(jobId, operationId)
                    } else if (evidenceGone(jobId, retry.value)) {
                        writeClearedMarker(jobId, operationId)
                    } else false
                }
                ReadResult.Absent -> writeClearedMarker(jobId, operationId)
                ReadResult.Failed -> false
            }
            ReadResult.Absent -> writeClearedMarker(jobId, operationId)
        }
    }

    // ---- Failed-save marker (mandatory 5 + 11) ----
    // save() writes this marker BEFORE publishing the record (temp+rename):
    // at that point storage is still healthy in every failure scenario that
    // matters, so the marker does not depend on any post-publish cleanup
    // succeeding. While the marker says "uncommitted" for an operation, a
    // load of that exact record is FailedUnsent — never Present (sendable).
    // Once the save's commit point has passed, the marker is rewritten to
    // the committed token and stops shadowing the record. Marker I/O uses
    // plain java.io directly (not the readOp seam, which exists to fault
    // the record/sidecar reads).
    private sealed interface FailedMarker {
        data object Absent : FailedMarker
        data class Uncommitted(val record: PendingApproval) : FailedMarker
        data class Committed(val operationId: String) : FailedMarker
        /** "S:<op>": durable settled evidence (mandatory 9-1 fallback when
         *  both the main deletion and the tombstone write fail). */
        data class Settled(val operationId: String) : FailedMarker
        data object Corrupt : FailedMarker
        /**
         * The marker EXISTS but could not be read at all (mandatory 5,
         * round 6): a transient read failure is a different fact from a
         * partially written (corrupt) marker. ReadFailed evidence must
         * never be overwritten or deleted on the assumption that it is
         * stale — its operation is simply unknown right now.
         */
        data object ReadFailed : FailedMarker
    }

    /**
     * Mandatory 11 (round 13): is [token] a COMPLETE operation id? A
     * canonical UUID is complete. A token containing characters outside
     * the UUID alphabet (hex digits and dashes) is an opaque id and is
     * taken at face value. A token inside the UUID alphabet that is not
     * a canonical UUID is necessarily a truncated/partial publication
     * of a real (UUID) id: it names NO operation.
     */
    private fun isCompleteOperationId(token: String): Boolean {
        if (token.isBlank()) return false
        val uuidShaped = token.all {
            it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' || it == '-'
        }
        if (!uuidShaped) return true
        return try {
            java.util.UUID.fromString(token).toString()
                .equals(token, ignoreCase = true)
        } catch (_: Exception) { false }
    }

    private fun readFailedMarker(jobId: String): FailedMarker {
        val f = failedFile(jobId)
        val bytes = when (val raw = readRaw(f)) {
            ReadResult.Absent -> {
                // Round 26 (mandatory 18): an actually-obtained
                // ABSENCE is actual content too — no healthy S:
                // stands in this channel any more, so any remembered
                // healthy-settled fact for this job is revoked.
                forgetHealthySettled(jobId)
                return FailedMarker.Absent
            }
            ReadResult.Failed -> return FailedMarker.ReadFailed
            is ReadResult.Ok -> raw.value
        }
        val parsed = try {
            val text = bytes.decodeToString(throwOnInvalidSequence = true)
            when {
                // Mandatory 11 (round 12): a marker whose operation_id
                // is blank (a truncated "C:" alone) names NO operation:
                // it is corrupt scratch, not commit/settled evidence for
                // the empty id. Treating it as Committed("") made an
                // unsent save suppress the job forever.
                // Mandatory 11 (round 13): the same holds for a TRUNCATED
                // UUID fragment ("C:12"): production operation ids are
                // canonical UUIDs (BoardHolder generates them with
                // UUID.randomUUID()), so a token made only of hex digits
                // and dashes that is NOT a canonical UUID can only be a
                // partially published id — it names no operation and is
                // corrupt scratch, never commit/settled evidence. (Tokens
                // containing other characters are opaque legacy ids and
                // keep their meaning.)
                text.startsWith("C:") && isCompleteOperationId(text.substring(2)) ->
                    FailedMarker.Committed(text.substring(2))
                text.startsWith("S:") && isCompleteOperationId(text.substring(2)) ->
                    FailedMarker.Settled(text.substring(2))
                text.startsWith("F:") -> FailedMarker.Uncommitted(
                    PendingApprovalRecord.decode(text.substring(2).toByteArray(Charsets.UTF_8), jobId))
                else -> FailedMarker.Corrupt
            }
        } catch (_: Exception) { FailedMarker.Corrupt }
        // Round 22 (mandatory 5): report the obtained id to the
        // load-time collector (see observedCollector).
        when (parsed) {
            is FailedMarker.Uncommitted -> observedCollector?.add(parsed.record.operationId)
            is FailedMarker.Committed -> observedCollector?.add(parsed.operationId)
            is FailedMarker.Settled -> observedCollector?.add(parsed.operationId)
            else -> Unit
        }
        // Round 26 (mandatories 18/13/21): EVERY successful marker
        // acquisition feeds the shared healthy-settled fact, whatever
        // read path obtained it (the end-state evaluation, a guarded
        // deletion's pre-read, a direct write's pre-read, a load).
        // A complete S:<op> actually read here is remembered; actual
        // content that DIFFERS from a remembered healthy S: (a
        // complete F:/C: for any operation, or corrupt bytes) revokes
        // that memory — round 25 remembered an UNVERIFIED S:
        // publication and never revoked it when a later acquisition
        // obtained the different content that actually stood, so the
        // direct repair was skipped on the strength of a marker that
        // did not stand. A ReadFailed acquisition (handled above)
        // neither confirms nor revokes: its content is unknown.
        when (parsed) {
            is FailedMarker.Settled -> {
                val settledKey = healthySettledKey(jobId, parsed.operationId)
                healthySettledMarkerSeen.removeAll {
                    it.startsWith(failedFile(jobId).path + "\n") && it != settledKey
                }
                healthySettledMarkerSeen += settledKey
            }
            is FailedMarker.Uncommitted, is FailedMarker.Committed,
            FailedMarker.Corrupt -> forgetHealthySettled(jobId)
            else -> Unit
        }
        // Round 27 (mandatories 13/18/21): the same revocation
        // discipline for the UNSENT proof. A proof established
        // earlier in this chain stands on the marker content that
        // grounded it (a complete F:<op>, or an S:<op>, standing
        // while the commit files were confirmed gone). Content
        // ACTUALLY OBTAINED here that is not that grounding content
        // — a C:<op> replacement, another operation's marker, or
        // corrupt bytes — revokes the proof: round 26 kept the
        // proof after the marker had been replaced by an unverified
        // "C:<op>" publication, and the proof-based final cleanup
        // then deleted the tombstone and left body + C: standing
        // as an unrestricted Present. A ReadFailed acquisition
        // (handled above) obtains nothing and revokes nothing, and
        // an obtained ABSENCE is not obtained content either: the
        // marker channel's own deletions are part of the cleanup
        // the proof authorises.
        val proofOp = chainUnsentProofOp
        if (proofOp != null) {
            val proofStillGrounded = when (parsed) {
                is FailedMarker.Uncommitted ->
                    parsed.record.operationId == proofOp
                is FailedMarker.Settled ->
                    parsed.operationId == proofOp
                else -> false
            }
            if (!proofStillGrounded) chainUnsentProofOp = null
        }
        // Round 27 (mandatory 11-1): the recorded obtained-marker
        // proof candidate is revoked by the same rule — a different
        // content actually obtained here ends its basis.
        val recordedOp = chainObtainedMarkerProofOp
        if (recordedOp != null) {
            val recordingStillGrounded = when (parsed) {
                is FailedMarker.Uncommitted ->
                    parsed.record.operationId == recordedOp
                is FailedMarker.Settled ->
                    parsed.operationId == recordedOp
                else -> false
            }
            if (!recordingStillGrounded) chainObtainedMarkerProofOp = null
        }
        return parsed
    }

    /**
     * Outcome of a marker/evidence write (mandatory 13). Two distinct
     * verifications are involved and must not be conflated (round 14,
     * optional 1): the PRE-publish verification of the temp file's
     * bytes, and the POST-rename read-back of the published file.
     * [Verified] means both happened: the temp bytes were verified
     * before the rename AND the published bytes were read back and
     * match. [PublishedUnverified] means the rename DID publish the
     * (pre-publish verified) temp bytes, but the post-rename read-back
     * itself FAILED — the published bytes were never confirmed after
     * publication. The evidence is on disk, so the write is a commit,
     * exactly like the main record's rename commit point (mandatory
     * 5). Reporting it as a failure would let save() claim "never
     * sent" for an operation a later load restores as sendable.
     * [Failed] means nothing (usable) was published: either the
     * write never landed, or the mismatched bytes it landed were removed
     * again. [PublishedMismatch] (mandatory 13, round 7) means bytes that
     * DIFFER from the intended ones are on disk and could not be removed:
     * the previous marker must NOT be assumed intact, and callers must
     * re-establish a consistent state before reporting failure.
     */
    private enum class MarkerWriteResult {
        Verified, PublishedUnverified, Failed, PublishedMismatch,
        /**
         * Round 8 (mandatory 13): mismatched bytes WERE published (the
         * rename landed) and were then removed again, AND the previous
         * content could not be restored. Unlike a plain pre-publish
         * [Failed], the previous content of the target file is GONE —
         * e.g. an F: -> C: rewrite that published a mismatch and deleted
         * it has destroyed the F: unsent evidence, so the caller must
         * re-establish it instead of citing it as intact. Round 9: when
         * the previous bytes ARE restored byte-for-byte, the result is
         * plain [Failed] instead (see restorePreviousMarkerBytes).
         */
        MismatchRemoved,
    }

    /**
     * Writes marker/evidence bytes WITHOUT ever truncating the target in
     * place (mandatory 12): the production path writes a sibling temp file,
     * verifies it, and renames it over the target, so a failed rewrite
     * leaves the previous marker byte-for-byte intact. The result is
     * always reported to the caller — never swallowed as best effort.
     */
    /**
     * Round 9 (mandatory 13): restores the bytes [file] held before a
     * write that published a mismatch. A mismatch publication destroys
     * the previous content (e.g. the F: unsent evidence under an F: -> C:
     * rewrite); when the previous bytes can be put back, the write is a
     * plain [MarkerWriteResult.Failed] with the previous evidence INTACT,
     * so the caller's unsent state no longer depends on a post-hoc
     * marker re-creation (or a body deletion) succeeding afterwards.
     */
    private fun restorePreviousMarkerBytes(
        file: File, previous: ByteArray, injected: ((File, ByteArray) -> Boolean)?,
    ): Boolean {
        if (injected != null) {
            val ok = try { injected(file, previous) } catch (_: Exception) { false }
            if (!ok) return false
            return try { markerReadBackOp(file).contentEquals(previous) }
            catch (_: Exception) { false }
        }
        return try {
            val tmp = File(file.path + ".tmp")
            tmp.writeBytes(previous)
            if (!tmp.readBytes().contentEquals(previous)) { tmp.delete(); return false }
            if (!tmp.renameTo(file)) { tmp.delete(); return false }
            try { markerReadBackOp(file).contentEquals(previous) } catch (_: Exception) { false }
        } catch (_: Exception) { false }
    }

    /**
     * Round 24 (mandatories 5/18): [onPreviousRead] is invoked with
     * the bytes this write's OWN pre-write acquisition (the readRaw
     * below) obtained — the complete previous content, or null when
     * that acquisition failed or confirmed absence. Returning false
     * aborts the write BEFORE anything is published (the previous
     * content stays byte-for-byte intact). Callers use it to act on
     * a fact obtained at this exact acquisition — another
     * operation's complete commit evidence (mandatory 5), a healthy
     * S: marker (mandatory 18) — instead of dropping the fact and
     * re-reading later, when a fresh fault could hide it again.
     */
    private fun writeMarkerBytesEx(
        file: File, bytes: ByteArray,
        onPreviousRead: ((ByteArray?) -> Boolean)? = null,
    ): MarkerWriteResult {
        if (onPreviousRead == null) return writeMarkerBytesExInternal(file, bytes)
        return writeMarkerBytesExInternal(file, bytes) { raw ->
            onPreviousRead((raw as? ReadResult.Ok)?.value)
        }
    }

    private fun writeMarkerBytesExInternal(
        file: File, bytes: ByteArray,
        previousHook: ((ReadResult<ByteArray>) -> Boolean)? = null,
    ): MarkerWriteResult {
        // Snapshot the previous content BEFORE publishing anything: a
        // mismatched publication can then be undone byte-for-byte
        // (mandatory 13, round 9 — see restorePreviousMarkerBytes).
        // Round 11 (mandatory 13): the snapshot is TRI-STATE. A read
        // failure is NOT absence — the previous bytes may well exist
        // (e.g. the F: unsent evidence) and must not be treated as
        // "nothing to lose": with [previousFailed] set, a mismatched
        // publication is never deleted via gone() either, because that
        // deletion would be authorised by a state we failed to read.
        var previous: ByteArray? = null
        var previousFailed = false
        val previousRaw = readRaw(file)
        when (previousRaw) {
            is ReadResult.Ok -> previous = previousRaw.value
            ReadResult.Failed -> previousFailed = true
            ReadResult.Absent -> Unit
        }
        // Round 24 (mandatories 5/18): the caller's hook judges THIS
        // acquisition; a refusal aborts before any publication, so
        // the previous content survives byte-for-byte.
        if (previousHook != null && !previousHook(previousRaw)) {
            return MarkerWriteResult.Failed
        }
        // Round 10 (mandatory 13): a mismatched publication is NEVER
        // deleted first and rewritten afterwards — that order leaves a
        // window (and a process-death point) in which the body stands
        // alone with no marker at all. The previous bytes are restored
        // by an atomic rename OVER the mismatched bytes; only when
        // there was no previous content at all may the mismatched file
        // be removed (removal then restores the exact prior state). If
        // neither works, the mismatched bytes stay on disk as
        // PublishedMismatch: load() classifies them Unreadable, never
        // sendable, so the unsent state does not depend on any further
        // write or on the body deletion succeeding.
        fun mismatchRemoved(): MarkerWriteResult =
            when {
                previousFailed -> MarkerWriteResult.PublishedMismatch
                previous != null &&
                    restorePreviousMarkerBytes(file, previous, markerWriteOp) ->
                    MarkerWriteResult.Failed
                previous == null && gone(file) -> MarkerWriteResult.Failed
                else -> MarkerWriteResult.PublishedMismatch
            }
        val injected = markerWriteOp
        if (injected != null) {
            val ok = try { injected(file, bytes) } catch (_: Exception) { false }
            if (!ok) return MarkerWriteResult.Failed
            // A seam that claims success but left different bytes behind
            // (e.g. a truncated write) published a mismatch: try to remove
            // it. Removed (or never really there) is a plain failure; a
            // mismatch that cannot be removed is PublishedMismatch, and
            // the caller must not assume the previous bytes survived
            // (mandatory 13, round 7). A verification read that throws
            // after the seam published the bytes is PublishedUnverified,
            // as on the production path.
            return try {
                if (markerReadBackOp(file).contentEquals(bytes)) MarkerWriteResult.Verified
                else mismatchRemoved()
            } catch (_: Exception) { MarkerWriteResult.PublishedUnverified }
        }
        return try {
            val tmp = File(file.path + ".tmp")
            tmp.writeBytes(bytes)
            if (!tmp.readBytes().contentEquals(bytes)) { tmp.delete(); return MarkerWriteResult.Failed }
            if (!tmp.renameTo(file)) { tmp.delete(); return MarkerWriteResult.Failed }
            // The rename published the verified temp bytes. A read-back
            // EXCEPTION here does not un-publish them (mandatory 13).
            // Read-back bytes that actively DIFFER mean the published
            // content is not what was verified: rewrite once from a fresh
            // verified temp; if the mismatch persists, try to remove the
            // file, and only a mismatch that survives removal is
            // PublishedMismatch (mandatory 13, round 7).
            try {
                if (markerReadBackOp(file).contentEquals(bytes)) MarkerWriteResult.Verified
                else {
                    // A mismatch is now CONFIRMED. Round 9 (mandatory
                    // 13): an exception during the rewrite below must NOT
                    // be reported PublishedUnverified (counted as a
                    // commit) — the confirmed-mismatched bytes are what
                    // is on disk, so the outcome is removal/restoration
                    // of those bytes, never "published but unverified".
                    // PublishedUnverified remains reserved for a
                    // read-back exception AFTER a rewrite rename has
                    // published verified temp bytes.
                    val rewritten = try {
                        tmp.writeBytes(bytes)
                        tmp.readBytes().contentEquals(bytes) && tmp.renameTo(file)
                    } catch (_: Exception) { false }
                    if (rewritten) {
                        try {
                            if (markerReadBackOp(file).contentEquals(bytes))
                                MarkerWriteResult.Verified
                            else mismatchRemoved()
                        } catch (_: Exception) { MarkerWriteResult.PublishedUnverified }
                    } else {
                        tmp.delete()
                        mismatchRemoved()
                    }
                }
            } catch (_: Exception) { MarkerWriteResult.PublishedUnverified }
        } catch (_: Exception) { MarkerWriteResult.Failed }
    }

    // Boolean callers treat Verified and PublishedUnverified as success
    // (the evidence IS published) but Failed and PublishedMismatch as
    // failure (nothing usable / unknown content on disk).
    private fun writeMarkerBytes(file: File, bytes: ByteArray): Boolean =
        when (writeMarkerBytesEx(file, bytes)) {
            MarkerWriteResult.Verified, MarkerWriteResult.PublishedUnverified -> true
            MarkerWriteResult.Failed, MarkerWriteResult.PublishedMismatch,
            MarkerWriteResult.MismatchRemoved -> false
        }

    private fun writeFailedMarker(record: PendingApproval): Boolean {
        forgetHealthySettled(record.jobId)
        return writeMarkerBytes(failedFile(record.jobId),
            ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray(Charsets.UTF_8))
    }

    /**
     * Last-resort F: re-establishment (mandatory 13, round 9): a plain
     * direct write through the writeOp channel, bypassing the atomic
     * marker channel. Used only when the marker's previous content is
     * already gone or corrupt (a mismatched publication destroyed it),
     * so truncating in place loses nothing — and it keeps the unsent
     * state from depending on the atomic marker write OR the body
     * deletion succeeding after a commit failure.
     */
    private fun writeFailedMarkerDirect(record: PendingApproval): Boolean {
        // Round 23 (mandatory 18): a direct write is an IN-PLACE
        // overwrite (writeBytes truncates first), so it must never
        // be re-attempted over content that already stands healthy.
        // Round 22's fail-closed marker-read judgement made the
        // chain retry this write in states where a complete F: for
        // this operation — or an S: settling it — was already on
        // disk behind a transient read fault; a mid-write failure
        // then truncated the healthy evidence into a corrupt
        // marker. The pre-write snapshot decides: content that
        // already establishes this operation's unsent (or settled)
        // state is left byte-for-byte intact and counts as written.
        when (val existing = readFailedMarker(record.jobId)) {
            is FailedMarker.Uncommitted ->
                if (existing.record.operationId == record.operationId) return true
            is FailedMarker.Settled ->
                if (existing.operationId == record.operationId) return true
            else -> Unit
        }
        val bytes = ("F:" + PendingApprovalRecord.encode(record).decodeToString())
            .toByteArray(Charsets.UTF_8)
        forgetHealthySettled(record.jobId)
        if (!writeOp(failedFile(record.jobId), bytes)) return false
        return try { readOp(failedFile(record.jobId)).contentEquals(bytes) }
        catch (_: Exception) { false }
    }

    /** F: -> C: transition. Returns the write outcome (mandatory 13). */
    private fun commitFailedMarker(record: PendingApproval): MarkerWriteResult {
        forgetHealthySettled(record.jobId)
        return writeMarkerBytesEx(failedFile(record.jobId),
            ("C:" + record.operationId).toByteArray(Charsets.UTF_8))
    }

    /**
     * Second, independent committed-evidence channel (mandatory 12): a
     * plain file holding only the operation_id. save() may only report
     * success when at least one of this channel and the C: marker rewrite
     * is durable, so a possibly-sent record can always be restored as
     * such after a restart even if one channel's write failed.
     */
    /**
     * Round 24 (mandatory 5): the operation whose COMPLETE commit
     * evidence this write's own pre-write acquisition obtained in
     * the `.committed` channel instead of this record's operation.
     * Set by [writeCommittedEvidence] (which then aborts the
     * replacement); read by saveInternal, which must honour the
     * obtained fact in its outcome instead of dropping it.
     */
    private var foreignCommitEvidenceOp: String? = null

    /**
     * Round 24 (mandatory 5, regression guard): is the foreign
     * commit evidence [writeCommittedEvidence] obtained already
     * SETTLED evidence for its operation — a `.cleared` tombstone
     * naming it, an S: marker for it, or a confirmed-gone entry in
     * this save unit? A settled operation's leftover `.committed`
     * is remnant cleanup material (the settled-remnant paths
     * overwrite or delete it as a matter of course), not live
     * evidence: the obtained-fact refusal applies only to evidence
     * whose operation is not already settled.
     */
    private fun foreignCommitEvidenceSettled(jobId: String, foreignOp: String): Boolean =
        foreignOp in confirmedGoneOps ||
            (readClearedResult(jobId) as? ReadResult.Ok)?.value == foreignOp ||
            (readFailedMarker(jobId) as? FailedMarker.Settled)?.operationId == foreignOp

    private fun writeCommittedEvidence(record: PendingApproval): MarkerWriteResult {
        foreignCommitEvidenceOp = null
        return writeMarkerBytesEx(committedFile(record.jobId),
            record.operationId.toByteArray(Charsets.UTF_8),
            onPreviousRead = { previous ->
                if (previous == null) {
                    true
                } else {
                    val existingOp = try {
                        previous.decodeToString(throwOnInvalidSequence = true)
                    } catch (_: Exception) { null }
                    when {
                        existingOp == null -> true
                        existingOp == record.operationId -> true
                        // Partial scratch names no operation (the
                        // readCommittedResult completeness judgement):
                        // replacing it destroys no evidence.
                        !isCompleteOperationId(existingOp) -> true
                        // Round 25 (mandatory 5): a foreign operation
                        // whose evidence is already SETTLED (a .cleared
                        // tombstone or an S: marker names it, or this
                        // save unit confirmed it gone) is remnant
                        // cleanup material, not live evidence — the
                        // replacement is allowed at THIS stage too.
                        // Round 24 applied the settled exception only
                        // to save()'s post-hoc refusal judgement, after
                        // this write had already aborted, so a new
                        // operation whose C: rewrite had failed lost
                        // the independent .committed channel that the
                        // baseline could still save through, and a
                        // successful save left the settled leftover
                        // behind to block later restriction saves.
                        foreignCommitEvidenceSettled(record.jobId, existingOp) -> true
                        else -> {
                            // A complete DIFFERENT operation's commit
                            // evidence was actually obtained at this
                            // write's pre-write acquisition: abort the
                            // replacement and keep the fact for the
                            // caller's refusal judgement — never
                            // overwrite evidence in hand.
                            foreignCommitEvidenceOp = existingOp
                            observedCollector?.add(existingOp)
                            false
                        }
                    }
                }
            })
    }

    private fun readCommittedResult(jobId: String): ReadResult<String> {
        val f = committedFile(jobId)
        return when (val raw = readRaw(f)) {
            ReadResult.Absent -> ReadResult.Absent
            ReadResult.Failed -> ReadResult.Failed
            is ReadResult.Ok -> try {
                val op = raw.value.decodeToString(throwOnInvalidSequence = true)
                when {
                    op.isBlank() -> ReadResult.Failed
                    // Mandatory 11-2 (round 14): the same completeness
                    // judgement the C:/S: marker tokens get. A truncated
                    // UUID fragment in this channel names NO operation —
                    // it is partial-publication scratch, not commit
                    // evidence — so the channel reads as absent instead
                    // of stranding the job as permanently Unreadable
                    // once the unsent operation it belonged to is
                    // cleaned up.
                    !isCompleteOperationId(op) -> ReadResult.Absent
                    else -> {
                        observedCollector?.add(op)
                        ReadResult.Ok(op)
                    }
                }
            } catch (_: Exception) { ReadResult.Failed }
        }
    }

    private fun readFailedSaveResult(jobId: String): ReadResult<String> {
        val f = failedSaveFile(jobId)
        return when (val raw = readRaw(f)) {
            ReadResult.Absent -> ReadResult.Absent
            ReadResult.Failed -> ReadResult.Failed
            is ReadResult.Ok -> {
                val verdict = failedSaveVerdict(raw.value)
                if (verdict is ReadResult.Ok) observedCollector?.add(verdict.value)
                verdict
            }
        }
    }

    /**
     * Round 21 (mandatory 11): the completeness judgement of
     * [readFailedSaveResult], factored out so a caller holding the
     * tombstone's ACTUAL BYTES (one single acquisition) can judge
     * THOSE bytes — rounds 15–20 judged a first read and then
     * re-read the file for the content, so the two judgements could
     * disagree (see sanitizeIncompleteFailedSaveTombstone).
     */
    private fun failedSaveVerdict(bytes: ByteArray): ReadResult<String> {
        return try {
                val text = bytes.decodeToString(throwOnInvalidSequence = true)
                // Round 15 (mandatory 13): the tombstone is ARMED before
                // a normal save publishes anything and DISARMED only as
                // the save's final step, once every success condition is
                // durable — primarily by RENAMING the file aside to
                // ".disarmed" (round 16: with a verified "C:<op>"
                // content rewrite as fallback; the "C:" content form
                // itself is the legacy shape). A disarmed tombstone
                // names no failed save. The bare "<op>" form is the
                // round-14 shape (written by the failure-side chain) and
                // still counts as armed; "F:<op>" is accepted as the
                // same armed form.
                when {
                    // Round 19 (mandatories 13/21-2): the disarmed "C:"
                    // form gets the SAME completeness judgement as the
                    // .failed marker's C:/S: tokens (readFailedMarker).
                    // A truncated disarm publication ("C:" alone, or
                    // "C:12" — the head of a UUID) names no confirmed
                    // disarm: the disarm was never verified, so the
                    // content is UNKNOWN and reads Failed (fail-closed),
                    // never Absent. Rounds 15–18 read ANY "C:" prefix
                    // as disarmed, so a partial second-channel disarm
                    // publication that could not be restored was taken
                    // as a confirmed disarm and the failed save could be
                    // treated as a successful one.
                    text.startsWith("C:") -> {
                        val op = text.substring(2)
                        if (op.isBlank() || !isCompleteOperationId(op)) ReadResult.Failed
                        else ReadResult.Absent
                    }
                    text.startsWith("F:") -> {
                        val op = text.substring(2)
                        // Round 18 (mandatories 13/21): a tombstone file
                        // that EXISTS but whose content is neither the
                        // disarmed "C:" form nor a complete armed id is
                        // UNKNOWN content — e.g. the mismatched bytes a
                        // failed disarm publication left behind. Rounds
                        // 15–17 read it as Absent (no tombstone), which
                        // let a later load restore the failed save as
                        // Present once reads recovered. Unknown content
                        // is Failed: every load path treats it
                        // fail-closed, so the mismatched content itself
                        // acts as unsent-side evidence.
                        if (op.isBlank() || !isCompleteOperationId(op)) ReadResult.Failed
                        else ReadResult.Ok(op)
                    }
                    text.isBlank() || !isCompleteOperationId(text) -> ReadResult.Failed
                    else -> ReadResult.Ok(text)
                }
        } catch (_: Exception) { ReadResult.Failed }
    }

    /**
     * Round 15 (mandatory 13): disarms the failed-save tombstone
     * PRIMARILY by RENAMING it aside — the same atomic-replace
     * primitive the marker channel itself uses, and NOT a deletion
     * (a deletion can fail while the armed form stays on disk). A
     * rename either happened or it did not: when it happened, the
     * tombstone channel no longer reads the armed form and the save
     * may report success. Round 16 added a second channel for when
     * the rename fails but a fresh read CONFIRMS the armed form
     * still stands: the verified "C:<op>" content rewrite through
     * the marker channel, judged by that channel's own verified
     * publication result (round 17 — see
     * [disarmFailedSaveTombstoneResult]). When neither channel
     * confirms the disarm, the save MUST report failure (nothing has
     * been sent yet, so FailedUnsent is true). The renamed-aside
     * file is deleted best-effort; a leftover is inert because
     * load() only ever reads the exact tombstone path.
     */
    /**
     * Round 16 (mandatories 12/21): the disarm judgement is TRI-STATE.
     * [Disarmed] means a fresh read CONFIRMS the armed form no longer
     * names [operationId] (renamed aside, absent, disarmed "C:" form, or
     * another operation's armed form). [ArmedRemains] means a fresh read
     * confirms the armed form still names this operation. [Unknown]
     * means the confirming read FAILED — the armed form may well still
     * be on disk. Rounds 13–15 collapsed Unknown into Disarmed via
     * `(read as? Ok)?.value != operationId` (a Failed read casts to
     * null, and null != operationId), so a save whose disarm rename
     * failed during a read fault reported SUCCESS, the holder sent the
     * POST, and a later load classified the actually-sent operation
     * FailedUnsent — whose cleanup then deleted its commit/recovery
     * evidence. Only [Disarmed] may ever authorise a success report.
     */
    private enum class DisarmResult { Disarmed, ArmedRemains, Unknown }

    private fun disarmFailedSaveTombstoneResult(
        jobId: String, operationId: String,
    ): DisarmResult {
        val f = failedSaveFile(jobId)
        val aside = File(f.path + ".disarmed")
        // Round 17 (optional 1): the disarm rename goes through the
        // renameOp seam like every other rename in this store — round
        // 16 called File.renameTo directly, so a test injecting a
        // rename failure never actually reached this stage.
        if (renameOp(f, aside)) {
            deleteOp(aside)
            return DisarmResult.Disarmed
        }
        // The rename failed: judge ONLY by a fresh confirming read.
        when (val now = readFailedSaveResult(jobId)) {
            is ReadResult.Ok -> {
                if (now.value != operationId) return DisarmResult.Disarmed
                // ArmedRemains is CONFIRMED: a second channel may try
                // to disarm — the verified "C:<op>" content rewrite
                // (readFailedSaveResult treats "C:" as disarmed).
                // Round 17 (mandatories 13/21): the judgement trusts
                // the WRITE side's own verified publication result
                // instead of a further confirming re-read. The marker
                // channel verifies the temp bytes before its rename
                // and reports Verified only when the published bytes
                // were read back equal (PublishedUnverified: the rename
                // published the pre-verified temp bytes and only the
                // post-rename read-back failed). In both cases the
                // "C:<op>" form IS on disk, so an additional read that
                // happens to fail must not downgrade the outcome to
                // Unknown — round 16 did exactly that, so save()
                // reported failure for an operation whose tombstone
                // was already disarmed, and a later load restored it
                // as sendable Present. A PublishedMismatch, by
                // contrast, means unknown bytes are on disk: the
                // current state is re-read and judged from it (a
                // failed re-read is Unknown, never ArmedRemains —
                // the pre-rewrite armed confirmation says nothing
                // about the state after a mismatched publication).
                // A plain Failed published nothing (or restored the
                // previous armed bytes byte-for-byte), so the armed
                // form stands unless a re-read proves otherwise.
                return when (writeMarkerBytesEx(f,
                    ("C:" + operationId).toByteArray(Charsets.UTF_8))) {
                    MarkerWriteResult.Verified,
                    MarkerWriteResult.PublishedUnverified -> DisarmResult.Disarmed
                    MarkerWriteResult.PublishedMismatch ->
                        when (val verify = readFailedSaveResult(jobId)) {
                            ReadResult.Absent -> DisarmResult.Disarmed
                            is ReadResult.Ok ->
                                if (verify.value == operationId) DisarmResult.ArmedRemains
                                else DisarmResult.Disarmed
                            // Round 18 (mandatories 13/21): the
                            // mismatched publication destroyed the armed
                            // form and the confirming re-read FAILED, so
                            // nothing on disk currently guarantees the
                            // failed save stays unsent — round 17
                            // returned Unknown and save() reported a
                            // handled failure, after which a recovered
                            // load restored Present and the approval the
                            // user was told was never sent could be
                            // auto-sent. Re-establish the armed tombstone
                            // BEFORE reporting the failure: if the
                            // re-arm verifies, the tombstone names this
                            // operation again (ArmedRemains — the save
                            // still fails, and every later load reads
                            // FailedUnsent). If even the re-arm cannot
                            // be established, the result stays Unknown
                            // and saveInternal runs the full failure-side
                            // chain (whose end state is judged and
                            // remedied by exhaustChainEndRemedies). A load-side rule cannot cover
                            // the state beyond that: a tombstone holding
                            // a complete foreign id is, by the round-17
                            // judgement, exactly the disk state of a
                            // SUCCESSFUL disarm, so the guarantee is
                            // carried by these failure-side
                            // re-establishments — plus, for mismatched
                            // content that is not even a complete id,
                            // by readFailedSaveResult reading such
                            // unknown content as Failed (fail-closed).
                            ReadResult.Failed ->
                                if (writeFailedSaveTombstone(jobId, operationId)) {
                                    DisarmResult.ArmedRemains
                                } else DisarmResult.Unknown
                        }
                    MarkerWriteResult.Failed, MarkerWriteResult.MismatchRemoved ->
                        when (val verify = readFailedSaveResult(jobId)) {
                            ReadResult.Absent -> DisarmResult.Disarmed
                            is ReadResult.Ok ->
                                if (verify.value == operationId) DisarmResult.ArmedRemains
                                else DisarmResult.Disarmed
                            ReadResult.Failed -> DisarmResult.ArmedRemains
                        }
                }
            }
            ReadResult.Absent -> return DisarmResult.Disarmed
            // The confirming read FAILED: the disarm is Unknown. No
            // blind DISARM rewrite is attempted here — a write whose
            // result cannot be confirmed could disarm the tombstone on
            // disk while this save reports failure, manufacturing
            // exactly the "told unsent, restored sendable"
            // contradiction this tri-state exists to prevent.
            // Round 18 (mandatories 13/21): re-ARMING is the opposite
            // direction and is safe to attempt — it can only restore
            // the unsent guarantee this save needs before reporting
            // failure. If the re-arm verifies, the outcome is
            // ArmedRemains; only when even that cannot be established
            // does the result stay Unknown (and saveInternal then runs
            // the full failure-side chain before reporting failure).
            ReadResult.Failed -> return if (writeFailedSaveTombstone(jobId, operationId)) {
                DisarmResult.ArmedRemains
            } else DisarmResult.Unknown
        }
    }

    private fun disarmFailedSaveTombstone(jobId: String, operationId: String): Boolean =
        disarmFailedSaveTombstoneResult(jobId, operationId) == DisarmResult.Disarmed

    /**
     * Persists the failed-save tombstone through BOTH write channels
     * (atomic marker write, then the sibling temp + verify + rename
     * fallback — round 19, see below): it is the
     * last-resort evidence of [ensureFailedSaveNeverSendable], invoked
     * exactly when other channels have already failed, so it must not
     * depend on a single one of them working.
     */
    private fun writeFailedSaveTombstone(jobId: String, operationId: String): Boolean {
        val bytes = operationId.toByteArray(Charsets.UTF_8)
        val target = failedSaveFile(jobId)
        if (writeMarkerBytes(target, bytes)) return true
        // Round 19 (mandatory 11-3): the fallback must NOT write the
        // target in place. Rounds 15–18 fell back to a plain direct
        // write (File.writeBytes), which TRUNCATES the existing file
        // before writing: when that write failed midway, a previously
        // HEALTHY armed tombstone (e.g. the original arm whose disarm
        // rename had merely failed, leaving the armed form intact) was
        // left as an empty/partial id — content no later recovery can
        // repair, stranding the operation as permanently Unreadable
        // even though the re-arm was only ever meant to RESTORE that
        // very evidence. The fallback now publishes through a sibling
        // temp file + rename, exactly like the marker channel: the
        // temp is written and verified first, and the rename replaces
        // the target atomically, so a failed fallback leaves the
        // previous tombstone byte-for-byte intact.
        val tmp = File(target.path + ".tmp")
        if (!writeOp(tmp, bytes)) { deleteOp(tmp); return false }
        val tmpVerified = try { readOp(tmp).contentEquals(bytes) }
        catch (_: Exception) { false }
        if (!tmpVerified) { deleteOp(tmp); return false }
        if (!renameOp(tmp, target)) { deleteOp(tmp); return false }
        return try { readOp(target).contentEquals(bytes) }
        catch (_: Exception) { false }
    }

    private fun deleteFailedSaveTombstone(jobId: String, operationId: String) {
        if ((readFailedSaveResult(jobId) as? ReadResult.Ok)?.value == operationId) {
            deleteOp(failedSaveFile(jobId))
        }
    }

    /**
     * Round 20 (mandatory 11): called by the failure-side chain at the
     * points where it is about to end on PROVEN-unsent evidence (the
     * F: marker re-established and this operation's commit evidence
     * confirmed gone). In that state the failed-save tombstone must
     * not be left holding INCOMPLETE content (e.g. a partial
     * second-channel disarm publication "C:12"): such content reads
     * Failed forever — its shape cannot heal when storage recovers —
     * and every later load classifies the job Unreadable and
     * clearFailedUnsent() refuses on it, so a job whose operation is
     * PROVEN unsent would stay permanently suppressed. The read-side
     * judgement is unchanged (incomplete content still reads Failed,
     * fail-closed); this is the WRITE side refusing to manufacture
     * that unrecoverable remnant: content that can be READ but is
     * neither a complete armed id nor a complete disarm form is
     * replaced with this operation's armed form, or — when even that
     * write fails — deleted outright (the F: marker and the revoked
     * commit evidence already carry the unsent proof at this point,
     * so the tombstone is redundant here). A slot that cannot be
     * READ at all (transient fault) is left untouched: its content is
     * unknown, not proven incomplete. A complete armed form (any
     * operation) and a complete disarm form are valid content and
     * are left exactly as they are.
     */
    private fun sanitizeIncompleteFailedSaveTombstone(jobId: String, operationId: String) {
        // Round 21 (mandatory 11): the judgement is made from ONE
        // acquisition — the raw bytes actually read — never from two
        // reads that can disagree. Rounds 15–20 first asked
        // readFailedSaveResult (Failed covers BOTH a transient read
        // failure AND incomplete content) and then asked readRaw
        // whether bytes were obtainable: when the first read failed
        // transiently and the second obtained a COMPLETE, healthy
        // tombstone, the sanitizer still proceeded to rewrite it, and
        // a failed rewrite then DELETED healthy evidence. Now: bytes
        // that cannot be read at all are left untouched (content
        // unknown), bytes whose OWN verdict is a complete armed form
        // (Ok) or a complete disarm form (Absent) are valid content
        // and are left exactly as they are, and only bytes whose own
        // verdict is Failed — content PROVEN incomplete by the very
        // bytes in hand — are sanitized.
        val raw = readRaw(failedSaveFile(jobId))
        if (raw !is ReadResult.Ok) return
        // Round 27 (mandatory 11-1): a transient failure of THIS
        // single acquisition does not discard an established proof —
        // the proof is a chain-scoped fact held by the caller, and
        // ensureFailedSaveNeverSendable attempts this cleanup a
        // second time at the very end of the ending sequence, so a
        // cleanup whose first read failed transiently is completed
        // there instead of stranding the proven-unsent operation as
        // permanently Unreadable. (An in-place retry here was tried
        // first and rejected: it consumed read faults staged for the
        // end-state evaluation and changed the chain's acquisition
        // choreography — see the round-27 CI diagnosis.)
        if (failedSaveVerdict(raw.value) !is ReadResult.Failed) return
        // Replace with this operation's armed form, or — when even
        // that write fails — delete outright (the F: marker and the
        // revoked commit evidence already carry the unsent proof at
        // this point, so the tombstone is redundant here). Round 21:
        // the RESULT is verified — the slot is re-read and judged
        // from its new bytes; while proven-incomplete content still
        // stands, the other remedy is tried as well, so a failed
        // rewrite followed by a failed deletion does not silently
        // leave the permanent-Unreadable remnant behind.
        // (writeFailedSaveTombstone's own return value IS a verified
        // result — both of its channels verify the published bytes —
        // so a successful rewrite needs no further confirmation and
        // must not be second-guessed by a re-read that could itself
        // fail transiently.)
        if (writeFailedSaveTombstone(jobId, operationId)) return
        deleteOp(failedSaveFile(jobId))
        val afterDelete = readRaw(failedSaveFile(jobId))
        if (afterDelete is ReadResult.Ok &&
            failedSaveVerdict(afterDelete.value) is ReadResult.Failed) {
            // The deletion did not take effect either and incomplete
            // content is still proven on disk: one last rewrite
            // attempt through the tombstone's own channels.
            writeFailedSaveTombstone(jobId, operationId)
        }
    }

    /**
     * Returns true when a deletion in this pass actually SUCCEEDED
     * (round 24, mandatories 13/21: a deletion's own success is a
     * progress fact in its own right — see runChainEndRemedyRound).
     */
    private fun deleteCommittedEvidence(
        jobId: String, operationId: String,
        observed: MutableSet<String>? = null,
    ): Boolean {
        var deleted = false
        val committedNow = readCommittedResult(jobId)
        if (committedNow is ReadResult.Ok) {
            // Round 19 (mandatory 5): report what this deletion pass
            // actually read, like evidenceGone's [observed] collector.
            observed?.add(committedNow.value)
            if (committedNow.value == operationId) {
                if (deleteOp(committedFile(jobId))) deleted = true
            }
        }
        // Mandatory 21: the recovery copy of THIS operation goes with its
        // commit evidence — leaving it behind would resurrect a settled
        // (or erased) operation as Present.
        val recoveryNow = readRecoveryResult(jobId)
        if (recoveryNow is ReadResult.Ok) {
            observed?.add(recoveryNow.value.operationId)
            if (recoveryNow.value.operationId == operationId) {
                if (deleteOp(recoveryFile(jobId))) deleted = true
            }
        }
        return deleted
    }

    /**
     * Round 12 (mandatory 18/22): true only when the commit channels
     * (.committed and .recovery) are CONFIRMED not to name [operationId]
     * any more — a deletion that was attempted but failed, or a channel
     * that cannot be read, is NOT gone.
     */
    /**
     * Round 26 (mandatory 11-1): commit-files-gone confirmations
     * ESTABLISHED during the current failed-save chain, keyed like
     * [healthySettledMarkerSeen]. A confirmation once obtained
     * stands for the rest of the chain until a later acquisition
     * actually OBTAINS surviving commit evidence for the operation
     * again: round 25's end-state proof re-ran [commitFilesGone]
     * and discarded a confirmation the chain tail had already
     * established (before the body deletion) when the re-check's
     * read failed transiently (an existence judgement of Unknown
     * collapses to a read failure here). Reset at the start of
     * every [ensureFailedSaveNeverSendable] run.
     */
    private val commitFilesGoneConfirmed = mutableSetOf<String>()
    private fun commitFilesGoneKey(jobId: String, operationId: String) =
        committedFile(jobId).path + "\n" + operationId

    /** The two file channels (.committed / .recovery) only. */
    private fun commitFilesGone(jobId: String, operationId: String): Boolean {
        when (val c = readCommittedResult(jobId)) {
            is ReadResult.Ok -> if (c.value == operationId) {
                // Surviving evidence actually obtained: any
                // remembered confirmation is revoked.
                commitFilesGoneConfirmed -= commitFilesGoneKey(jobId, operationId)
                return false
            }
            ReadResult.Failed -> return false
            ReadResult.Absent -> Unit
        }
        when (val r = readRecoveryResult(jobId)) {
            is ReadResult.Ok -> if (r.value.operationId == operationId) {
                commitFilesGoneConfirmed -= commitFilesGoneKey(jobId, operationId)
                return false
            }
            ReadResult.Failed -> return false
            ReadResult.Absent -> Unit
        }
        commitFilesGoneConfirmed += commitFilesGoneKey(jobId, operationId)
        return true
    }

    /**
     * Round 26 (mandatory 11-1): the fresh [commitFilesGone] result
     * OR a confirmation established earlier in this chain that no
     * later acquisition has revoked with actually-obtained
     * surviving evidence.
     */
    private fun commitFilesGoneEstablished(jobId: String, operationId: String): Boolean =
        commitFilesGone(jobId, operationId) ||
            commitFilesGoneKey(jobId, operationId) in commitFilesGoneConfirmed

    private fun commitChannelsGone(jobId: String, operationId: String): Boolean =
        commitChannelsGoneWithMarker(jobId, operationId).first

    /**
     * Round 22 (mandatory 11, residual 1): [commitChannelsGone] with
     * the marker it obtained RETURNED to the caller. The marker read
     * inside the gone check can itself be the acquisition that
     * completes an unsent proof (a complete F:<op> standing while
     * both commit files are confirmed gone); rounds 15–21 returned
     * only the Boolean, so the proof was lost when the caller's very
     * next marker re-read failed transiently, and the incomplete
     * tombstone cleanup that the proof authorises was never reached.
     * The second component is the marker obtained during THIS call
     * (null when the commit files were not gone and no marker read
     * was needed).
     */
    private fun commitChannelsGoneWithMarker(
        jobId: String, operationId: String,
    ): Pair<Boolean, FailedMarker?> {
        if (!commitFilesGone(jobId, operationId)) return false to null
        // Mandatory 13-3 (round 14): the C: marker is a commit channel
        // too. Round 13 checked only .committed/.recovery, so a
        // surviving complete C:<op> passed as "gone" and the caller
        // stopped before the settled escalation while the body still
        // restored the failed save as Present. A marker that cannot be
        // read is not gone either. (An F: record is the unsent evidence
        // itself, and an S: marker is settled evidence — neither is a
        // live commit channel.)
        val m = readFailedMarker(jobId)
        return when (m) {
            is FailedMarker.Committed ->
                (m.operationId != operationId) to m
            FailedMarker.ReadFailed -> false to m
            else -> true to m
        }
    }

    /**
     * Round 12 (mandatory 22): the single-slot .cleared tombstone is
     * dropped ONLY when the operation IT names (read fresh, never the
     * caller's operation) has no resurrection evidence left. Deleting
     * another operation's tombstone on the strength of the caller's own
     * evidence being gone resurrected / permanently suppressed that
     * other operation (its .committed/.recovery outlived its only
     * settled evidence).
     */
    private fun deleteClearedIfSafe(jobId: String) {
        val op = (readClearedResult(jobId) as? ReadResult.Ok)?.value ?: return
        if (evidenceGone(jobId, op)) deleteOp(clearedFile(jobId))
    }

    /**
     * Round 16 (mandatory 6): completes the settlement of an operation
     * whose settled pair is CONFIRMED on disk — the .cleared tombstone
     * names it AND a commit channel (.committed file or C: marker)
     * names the same operation (the mandatory-18/23 commitSettledOp
     * shape). The cleanup follows the settled order used everywhere
     * else: resurrection channels first (commit evidence, then the
     * marker channel guarded for settled), the tombstone last and only
     * once the evidence is confirmed gone. [SettleOutcome.targetEvidenceGone]
     * is true only when the operation's evidence is confirmed gone
     * afterwards; while any channel still names it (or cannot be read),
     * the pair stands and callers must keep honouring it. This is NOT
     * an unconditional refusal lift: an operation with only a
     * tombstone, or only commit evidence, is not settled by this
     * helper and nothing is deleted.
     *
     * Round 19 (mandatory 5): the outcome also carries
     * [SettleOutcome.observedOps] — every operation id this settlement
     * actually READ from an evidence channel while working (its
     * evidenceGone fallback, its commit-channel reads, the standing
     * body's id, its deletion pass). Rounds 16–18 returned only the
     * Boolean, and both callers ignored even that: when the
     * settlement's own re-reads happened to OBTAIN another operation's
     * evidence (e.g. evidenceGone(X) reading a complete .recovery=B
     * after the caller's .cleared re-confirmation failed) while the
     * caller's own snapshot reads of the same channels then FAILED,
     * the obtained fact never reached the caller's refusal judgement
     * and the restriction for A was published over B's evidence.
     * Callers now merge observedOps into their refusal judgements:
     * an observed operation other than the settled one refuses
     * outright, and the settled operation itself refuses unless
     * [SettleOutcome.targetEvidenceGone] confirms its evidence is
     * gone — the same condition the callers' .cleared exception
     * applies, now backed by the settlement's own reads as well.
     */
    private data class SettleOutcome(
        val targetEvidenceGone: Boolean,
        val observedOps: Set<String>,
        /**
         * Round 25 (mandatories 5/6): the settled pair was CONFIRMED
         * by this settlement's own acquisitions (the .cleared
         * tombstone names the operation AND a commit channel names
         * the same operation) and the standing body — if any — was
         * confirmed to belong to a DIFFERENT operation, so the
         * settlement proceeded to its deletion stage. When the
         * deletions then fail, the leftover commit evidence is
         * settled REMNANT, not live evidence: the arbitrations use
         * this flag (with their own snapshots confirming no other
         * channel names the operation) to keep it from refusing the
         * current operation's restriction save forever.
         */
        val pairConfirmed: Boolean = false,
    )

    private fun settleConfirmedPair(jobId: String, operationId: String): SettleOutcome {
        val observed = mutableSetOf<String>()
        val clearedOk = (readClearedResult(jobId) as? ReadResult.Ok)?.value == operationId
        if (!clearedOk) {
            return SettleOutcome(
                evidenceGone(jobId, operationId, observed), observed)
        }
        val committedNow = readCommittedResult(jobId)
        if (committedNow is ReadResult.Ok) observed += committedNow.value
        var commitNames = committedNow is ReadResult.Ok &&
            committedNow.value == operationId
        if (!commitNames) {
            val markerNow = readFailedMarker(jobId)
            // Round 20 (mandatory 5): collect the complete operation id
            // from EVERY marker form, not only Committed. The regular
            // arbitration (restrictionRefusedForOtherOperation /
            // markRestrictedDetailed) treats an Uncommitted or Settled
            // marker naming another operation as that operation's
            // evidence too; when this settlement was the only place
            // that actually OBTAINED such a marker (the callers' own
            // marker snapshots then failed to read), the id was lost
            // and the restriction for A was published over B's
            // evidence — the same obtained-fact loss the round-19
            // .recovery fix addressed, one channel over. Only the C:
            // form counts as a commit channel for the pair judgement
            // itself (commitNames), exactly as before.
            when (markerNow) {
                is FailedMarker.Uncommitted ->
                    observed += markerNow.record.operationId
                is FailedMarker.Committed -> {
                    observed += markerNow.operationId
                    commitNames = markerNow.operationId == operationId
                }
                is FailedMarker.Settled ->
                    observed += markerNow.operationId
                else -> Unit
            }
        }
        if (!commitNames) return SettleOutcome(false, observed)
        // Round 17 (mandatories 6/9): the settlement must not delete
        // the settled evidence while the settled operation's BODY
        // still stands. evidenceGone() does not look at the body, so
        // round 16 completed the settlement for a confirmed pair whose
        // body deletion had failed — and the surviving body then
        // restored the settled operation as Present with no settled
        // evidence left. The pair may only be settled once the body
        // is CONFIRMED gone, or the body now standing is CONFIRMED to
        // belong to a DIFFERENT operation. A body that cannot be read
        // or decoded confirms neither, so the pair stands.
        when (val bodySnap = readRaw(fileFor(jobId))) {
            ReadResult.Absent -> Unit
            is ReadResult.Ok -> {
                val bodyOp = try {
                    PendingApprovalRecord.decode(bodySnap.value, jobId).operationId
                } catch (_: Exception) { return SettleOutcome(false, observed) }
                observed += bodyOp
                noteBodyObtained(jobId, bodyOp)
                if (bodyOp == operationId) return SettleOutcome(false, observed)
            }
            ReadResult.Failed -> return SettleOutcome(false, observed)
        }
        deleteCommittedEvidence(jobId, operationId, observed)
        deleteFailedMarkerGuardingSettled(jobId, operationId)
        // Round 25 (mandatory 6): a gone confirmation OBTAINED by
        // this settlement is a fact for the whole settlement — the
        // old shape returned a FRESH evidenceGone() call's result,
        // so a transient fault on that last re-check discarded the
        // confirmation the first call had already obtained, the
        // settled operation stayed in the callers' settleNamedOps,
        // and the restriction save was refused. The first obtained
        // confirmation now stands unless the re-check actually
        // OBTAINS surviving evidence for the operation again (its
        // id in the re-check's own observed set): a read FAILURE is
        // not surviving evidence, exactly as in
        // carriedOpsStillRefusing.
        val goneFirst = evidenceGone(jobId, operationId, observed)
        if (goneFirst) {
            deleteClearedIfSafe(jobId)
        }
        val recheckObserved = mutableSetOf<String>()
        val goneRecheck = evidenceGone(jobId, operationId, recheckObserved)
        observed += recheckObserved
        val gone = goneRecheck ||
            (goneFirst && operationId !in recheckObserved)
        // Round 26 (mandatory 6): the pair confirmation is a fact
        // for the whole save unit, not only for this settlement's
        // caller — see confirmedSettledRemnantOps.
        confirmedSettledRemnantOps += operationId
        // Round 27 (mandatory 5): evidenceGone does not look at the
        // temp / sidecar channels, so its gone confirmation cannot
        // settle an operation this save unit has ACTUALLY OBTAINED
        // from one of those channels (a restricted .new=X obtained
        // by the pre-classification). While such an obtain stands,
        // the target is NOT evidence-gone for exclusion purposes —
        // the same guard carriedOpsStillRefusing applies to the
        // confirmed-gone exclusions — or the current save proceeds
        // to replace that temp and the restriction evidence is lost
        // on the strength of the commit file's deletion alone.
        return SettleOutcome(
            gone && operationId !in otherChannelObtainedOps,
            observed, pairConfirmed = true)
    }

    /**
     * Round 12 (mandatory 18): an S: marker is settled evidence — it is
     * deleted only once this operation's commit channels are confirmed
     * gone. Other marker forms (F:/C:) are the evidence being cleaned
     * itself and are deleted as before.
     */
    /**
     * Returns true when the deletion actually SUCCEEDED (round 24,
     * mandatories 13/21: deletion success is progress in its own
     * right — see runChainEndRemedyRound).
     */
    private fun deleteFailedMarkerGuardingSettled(jobId: String, operationId: String): Boolean {
        // Mandatory 18-1 (round 13): the guard judgement and the deletion
        // use ONE AND THE SAME read. The old shape re-read the marker
        // inside deleteFailedMarker(), so a read fault that existed ONLY
        // at judgement time (marker looked non-Settled) was bypassed when
        // the second read recovered and deleted the S: settled evidence
        // while commit evidence still stood. A marker that cannot be
        // read (ReadFailed) is never deleted on this path (fail-closed).
        val marker = readFailedMarker(jobId)
        // Round 26 (mandatory 18): a complete healthy S: obtained by
        // THIS deletion pre-read joins the same shared protection as
        // every other read path (readFailedMarker records it
        // centrally): round 25 recorded only the direct write's own
        // confirming read, so an S: confirmed here was lost to the
        // later direct write of the same sequence, whose in-place
        // rewrite could then truncate the healthy marker it had
        // already protected once.
        // Round 27 (optional 1): the registration itself is NOT
        // repeated here — readFailedMarker records a healthy S:
        // centrally for every read path, so this call site (and
        // writeSettledMarkerDirect's) no longer duplicates it; the
        // memory has exactly one registrar and one revocation
        // discipline.
        if (marker is FailedMarker.Settled && marker.operationId == operationId &&
            !commitChannelsGone(jobId, operationId)) return false
        var deleted = false
        when (marker) {
            is FailedMarker.Uncommitted ->
                if (marker.record.operationId == operationId) deleted = deleteOp(failedFile(jobId))
            is FailedMarker.Committed ->
                if (marker.operationId == operationId) deleted = deleteOp(failedFile(jobId))
            is FailedMarker.Settled ->
                if (marker.operationId == operationId) deleted = deleteOp(failedFile(jobId))
            else -> Unit
        }
        if (deleted) forgetHealthySettled(jobId)
        return deleted
    }

    private fun readRecoveryResult(jobId: String): ReadResult<PendingApproval> {
        val f = recoveryFile(jobId)
        return when (val raw = readRaw(f)) {
            ReadResult.Absent -> ReadResult.Absent
            ReadResult.Failed -> ReadResult.Failed
            is ReadResult.Ok -> try {
                val decoded = PendingApprovalRecord.decode(raw.value, jobId)
                observedCollector?.add(decoded.operationId)
                // Round 26 (mandatory 5): see otherChannelObtainedOps.
                otherChannelObtainedOps += decoded.operationId
                ReadResult.Ok(decoded)
            } catch (_: Exception) { ReadResult.Failed }
        }
    }

    /**
     * Write of the recovery copy (mandatory 21). Whether its result is
     * part of the caller's success condition depends on the save kind —
     * see the SAVE SUCCESS CONDITIONS note at [saveInternal]: for a
     * NORMAL save it is mandatory (round 12), for a RESTRICTION update
     * its failure only keeps the restricted F: marker instead of the C:
     * rewrite. This helper itself just reports the outcome.
     */
    private fun writeRecoveryEvidence(record: PendingApproval): Boolean =
        writeMarkerBytes(recoveryFile(record.jobId), PendingApprovalRecord.encode(record))

    /**
     * Round 24 (mandatory 18): "a healthy S:<op> stands on disk" as
     * obtained by an atomic settled write's OWN pre-write
     * acquisition, keyed by marker file path + operation. The atomic
     * write and the direct write that may follow it are separate
     * acquisitions; round 23 judged each independently, so a healthy
     * S: obtained by the atomic attempt was lost when the direct
     * attempt's own pre-write read then failed transiently, and the
     * direct in-place rewrite destroyed the healthy marker. The
     * fact is shared across the whole write sequence instead: once
     * obtained, [writeSettledMarkerDirect] is skipped. The entry is
     * forgotten whenever the marker channel is verifiably replaced
     * (F:/C: write, direct F: write) or deleted. Round 25
     * (mandatories 18/13/21): it is ALSO revoked when a write in
     * the sequence destroys the obtained content — an atomic
     * rewrite that publishes a mismatch whose previous content
     * cannot be restored, or a failed in-place direct write — so a
     * later attempt never skips its repair on the strength of a
     * marker that no longer stands.
     */
    private val healthySettledMarkerSeen = mutableSetOf<String>()
    private fun healthySettledKey(jobId: String, operationId: String) =
        failedFile(jobId).path + "\n" + operationId
    private fun forgetHealthySettled(jobId: String) {
        val prefix = failedFile(jobId).path + "\n"
        healthySettledMarkerSeen.removeAll { it.startsWith(prefix) }
    }

    /**
     * Round 27 (mandatories 13/18/21): the raw outcome of the most
     * recent atomic settled write. [writeSettledMarker]'s Boolean
     * collapses Verified and PublishedUnverified into "published",
     * but the two are not interchangeable for the REPAIR decision:
     * a PublishedUnverified publication's actual content was never
     * confirmed, so callers that would otherwise skip the direct
     * repair on a Boolean success must run it whenever the atomic
     * outcome was not Verified.
     */
    private var lastAtomicSettledWriteResult: MarkerWriteResult? = null

    private fun writeSettledMarker(jobId: String, operationId: String): Boolean {
        val bytes = ("S:" + operationId).toByteArray(Charsets.UTF_8)
        val key = healthySettledKey(jobId, operationId)
        val atomicResult = writeMarkerBytesEx(failedFile(jobId), bytes,
            onPreviousRead = { previous ->
                // This write's own pre-write acquisition obtained the
                // marker's previous content: a complete healthy S:
                // for this operation is a fact for the WHOLE write
                // sequence (mandatory 18), not only for this attempt.
                if (previous != null) {
                    val text = try {
                        previous.decodeToString(throwOnInvalidSequence = true)
                    } catch (_: Exception) { null }
                    if (text == "S:" + operationId &&
                        isCompleteOperationId(operationId)) {
                        healthySettledMarkerSeen += key
                    } else {
                        // Round 26 (mandatories 18/13/21): this
                        // acquisition actually obtained content that
                        // is NOT the healthy S: — a remembered
                        // healthy-settled fact for this operation
                        // (from an earlier, since-replaced state) is
                        // revoked by the differing content in hand.
                        healthySettledMarkerSeen -= key
                    }
                    // Round 27 (mandatory 11-1): a complete F:/S:
                    // marker obtained by THIS pre-write acquisition
                    // must not be used only for the healthy-settled
                    // memory. Round 26 used the F: obtained here
                    // (e.g. at the chain tail's atomic S attempt)
                    // for nothing, so the proof was lost when every
                    // later marker acquisition failed. The obtained
                    // operation is recorded in
                    // chainObtainedMarkerProofOp; the exhaust exit
                    // probe later combines the recording with an
                    // established commit-files-gone confirmation to
                    // establish the unsent proof.
                    val obtainedOp = when {
                        text == null -> null
                        text.startsWith("F:") -> try {
                            PendingApprovalRecord.decode(
                                text.substring(2).toByteArray(Charsets.UTF_8),
                                jobId).operationId
                        } catch (_: Exception) { null }
                        text.startsWith("S:") -> text.substring(2)
                            .takeIf { isCompleteOperationId(it) }
                        else -> null
                    }
                    // The acquisition is RECORDED, not turned into
                    // the proof directly: the proof is established
                    // at the chain's judgement points (the exhaust
                    // exit probe combines this recording with an
                    // established commit-files-gone confirmation).
                    // Establishing it here would short-circuit the
                    // exit probe and its gone re-check — the round-27
                    // first CI run showed exactly that regression
                    // (the staged re-check faults of the round-24/25
                    // tests never fired). Content actually obtained
                    // that is NOT a complete F:/S: revokes both the
                    // recording and a standing proof, exactly as in
                    // readFailedMarker.
                    if (obtainedOp != null) {
                        chainObtainedMarkerProofOp = obtainedOp
                    } else if (text != null || previous.isNotEmpty()) {
                        chainObtainedMarkerProofOp = null
                    }
                    val hookProofOp = chainUnsentProofOp
                    if (hookProofOp != null && obtainedOp != hookProofOp) {
                        chainUnsentProofOp = null
                    }
                }
                true
            })
        lastAtomicSettledWriteResult = atomicResult
        return when (atomicResult) {
            // Round 26 (mandatories 18/13/21): only a VERIFIED
            // publication is a "content confirmed" fact that may be
            // remembered as a healthy S:. Round 25 also remembered
            // PublishedUnverified — a publication whose post-rename
            // read-back FAILED, so its content was never confirmed —
            // and the direct repair that followed was then skipped
            // even when the bytes that actually stood were a
            // different marker (e.g. C:<op>) obtained by later
            // acquisitions. PublishedUnverified still counts as a
            // commit for the write's own result (the rename did
            // publish the verified temp bytes — the existing
            // judgement is unchanged); it is simply not a basis for
            // skipping a later repair.
            MarkerWriteResult.Verified -> {
                healthySettledMarkerSeen += key
                true
            }
            MarkerWriteResult.PublishedUnverified -> {
                healthySettledMarkerSeen -= key
                true
            }
            // Round 25 (mandatories 18/13/21): a mismatched
            // publication whose previous content could NOT be
            // restored (PublishedMismatch), or whose mismatch was
            // removed at the cost of the previous content
            // (MismatchRemoved), means the healthy S: this attempt's
            // pre-write acquisition obtained is GONE. The remembered
            // fact is revoked with it — round 24 kept it, so the
            // direct write that followed skipped its repair on the
            // strength of a marker that no longer stood, and the
            // chain ended on a corrupt marker (permanent
            // suppression) or on a sendable commit state (an
            // unrestricted Present restoration).
            MarkerWriteResult.PublishedMismatch,
            MarkerWriteResult.MismatchRemoved -> {
                healthySettledMarkerSeen -= key
                false
            }
            // A plain pre-publish failure never touched the previous
            // content: when this attempt's own acquisition obtained
            // the healthy S:, the marker still stands healthy and
            // the write sequence's goal is already met.
            MarkerWriteResult.Failed -> key in healthySettledMarkerSeen
        }
    }

    /**
     * Round 23 (mandatory 11): returns the marker this deletion pass
     * actually READ, so a caller can judge facts from THAT
     * acquisition instead of a fresh re-read that may fail
     * transiently (the same discipline as
     * [commitChannelsGoneWithMarker]).
     */
    private fun deleteFailedMarker(jobId: String, operationId: String): FailedMarker {
        val marker = readFailedMarker(jobId)
        var deleted = false
        when (marker) {
            is FailedMarker.Uncommitted ->
                if (marker.record.operationId == operationId) deleted = deleteOp(failedFile(jobId))
            is FailedMarker.Committed ->
                if (marker.operationId == operationId) deleted = deleteOp(failedFile(jobId))
            is FailedMarker.Settled ->
                if (marker.operationId == operationId) deleted = deleteOp(failedFile(jobId))
            else -> Unit
        }
        if (deleted) forgetHealthySettled(jobId)
        return marker
    }

    /**
     * The [FailedMarker.Uncommitted] record, whatever its kind. Callers
     * must distinguish: a non-restricted record is a never-sent save
     * (FailedUnsent), while a state-check-only record was by definition
     * already sent (the restriction is a reaction to a response) and is
     * restriction evidence to restore from (mandatory 6), never unsent.
     */
    private fun FailedMarker.uncommittedRecord(): PendingApproval? =
        (this as? FailedMarker.Uncommitted)?.record

    /**
     * Round 19 (mandatory 19): the temp state [loadInternal] sampled
     * for ITS classification of the most recent load() call.
     * loadInternal samples the temp exactly once, up front, and every
     * judgement in that call uses that one sample; the public load()
     * below completes its FailedUnsent-vs-Unreadable judgement from
     * the SAME sample instead of re-reading the temp. (loadInternal
     * has no nested load() calls, so the sample cannot be overwritten
     * mid-classification.)
     */
    private var tempStateSampledByLoad: TempState? = null

    /**
     * Round 21 (mandatory 19): the operation [loadInternal] confirmed
     * SETTLED during the most recent load() call (the settled pair,
     * settled marker, settled sidecar/body/recovery it cleaned up).
     * The public load() wrapper uses it for its None blocking
     * judgement: a restricted temp of the settled operation itself is
     * that operation's own remnant, but a restricted temp of any
     * OTHER operation must block a None release exactly as it blocks
     * FailedUnsent. Reset at the start of every loadInternal call and
     * set by the settled exits as they are reached.
     */
    private var settledOpSampledByLoad: String? = null

    override fun load(jobId: String): PendingApprovalLoad {
        val result = loadInternal(jobId)
        // Round 22 (mandatory 5): publish the evidence this
        // classification obtained (all channels) for save()'s
        // carriedOps — see observedCollector. The collector is
        // closed here so no later helper call can leak into it.
        loadObservedOpsSampledByLoad = observedCollector?.toSet() ?: emptySet()
        observedCollector = null
        // Round 18 (mandatory 19): a KNOWN-UNSENT classification for one
        // operation must not release the sheet's suppression while a
        // RESTRICTED temp of a DIFFERENT operation stands beside it.
        // That temp is an interrupted restriction update of an
        // already-sent operation whose outcome is still undetermined —
        // a restricted temp ALONE already classifies Unreadable
        // (mandatory 17), so the same evidence must not lose its
        // suppression effect merely because an unrelated unsent marker
        // is present too. Rounds 13–17 returned FailedUnsent here, the
        // holder's unsent cleanup (correctly) refused to delete the
        // restricted temp, the re-classification still read
        // FailedUnsent, and the sheet freed for a competing rejection
        // POST while the other operation's outcome was undetermined.
        // The unsent operation's own proof is unaffected: once the
        // restricted temp is resolved, the classification returns to
        // FailedUnsent and the normal cleanup path applies.
        // Round 19 (mandatory 19): the judgement uses the temp state
        // loadInternal ALREADY sampled for this very classification —
        // round 18 re-read the temp here, and when that RE-read failed
        // (the temp itself still standing, perfectly readable on every
        // other read of the same classification sequence) the
        // restricted-temp fact obtained moments earlier was thrown
        // away and FailedUnsent released the suppression after all.
        // One sample now drives both the classification and this
        // blocking judgement.
        if (result is PendingApprovalLoad.FailedUnsent) {
            val temp = tempStateSampledByLoad
            if (temp is TempState.Known && temp.record.stateCheckOnly &&
                temp.record.operationId != result.record.operationId) {
                return PendingApprovalLoad.Unreadable
            }
        }
        // Round 21 (mandatory 19): the same blocking for a None
        // release. Rounds 18–20 applied it inside loadInternal only
        // to the settled exits they happened to enumerate (the
        // marker-settled and commit-settled cleanups); the OTHER
        // settled exits — the post-cleanup `uncommitted ==
        // commitSettledOp` returns, the S: remnant cleanup, the
        // settled sidecar / body / recovery exits — still returned
        // None over a KNOWN restricted temp of a different operation
        // (in the S: case with no fault at all), freeing the sheet
        // for a competing rejection while that operation's outcome
        // was undetermined. The judgement is therefore ALSO made
        // here, at the single exit every loadInternal result passes
        // through, from the same single temp sample: a None stands
        // only when the sampled temp is not a restricted record of
        // an operation other than the one this load confirmed
        // settled. (The in-loadInternal checks stay: they govern the
        // fall-through judgements inside the classification itself.)
        if (result is PendingApprovalLoad.None) {
            val temp = tempStateSampledByLoad
            if (temp is TempState.Known && temp.record.stateCheckOnly &&
                temp.record.operationId != settledOpSampledByLoad) {
                return PendingApprovalLoad.Unreadable
            }
            // Round 22 (mandatory 19, residual): a temp whose READ
            // failed is NOT exempt from the None block. Rounds 18–21
            // blocked only a KNOWN restricted temp, so when the temp
            // read failed transiently, the settled body/sidecar exits
            // (which have no ReadFailed guard of their own) returned
            // None over an existing temp that may be another
            // operation's restricted record, and the sheet freed for
            // a competing rejection. Judged centrally here — for
            // EVERY None exit, including the branches loadInternal
            // guards individually and the ones it does not — an
            // EXISTING but unreadable temp blocks the release
            // (fail-closed: the restricted temp may still stand).
            // Round 23 (mandatory 19, residual): the block must NOT
            // depend on a second existence confirmation. ReadFailed
            // is what readRaw returns exactly when absence was NOT
            // confirmed — the file may exist, or the existence check
            // itself came back Unknown. Rounds 22's shape re-ran the
            // existence oracle beside the temp sample and collapsed
            // its answer to a Boolean, so an Unknown answer (the
            // oracle failing on the very file whose read just
            // failed) silently lifted the block and released the
            // suppression over a standing restricted temp. A
            // confirmed-absent temp reads Absent, never ReadFailed,
            // so ReadFailed alone is the blocking fact.
            if (temp is TempState.ReadFailed) {
                return PendingApprovalLoad.Unreadable
            }
        }
        return result
    }

    private fun loadInternal(jobId: String): PendingApprovalLoad {
        tempStateSampledByLoad = null
        settledOpSampledByLoad = null
        // Round 22 (mandatory 5): collect every operation id this
        // classification obtains, from every channel (see
        // observedCollector).
        observedCollector = mutableSetOf()
        val path = fileFor(jobId)
        // Round 12 (mandatory 12-2b): these are vars because the settled
        // cleanup below MUTATES the evidence — every judgement after
        // that cleanup re-reads the post-cleanup state instead of
        // reusing the pre-cleanup snapshot that resurrected settled X.
        var marker = readFailedMarker(jobId)
        val restricted = readRestrictedResult(jobId)
        var cleared = readClearedResult(jobId)
        var committed = readCommittedResult(jobId)
        var uncommitted = marker.uncommittedRecord()
        // Round 14 (mandatories 13-2/19): two facts are sampled ONCE,
        // up front, so EVERY restoration exit below — body present or
        // absent — is judged against the same evidence.
        //  - The failed-save tombstone: a save that reported failure
        //    left this as its last-resort "never sent" proof; an
        //    operation it names must never be restored as Present,
        //    whatever commit remnants survived.
        //  - The temp state: round 13 sampled it only on the
        //    body-absent path, so a restricted .new beside a surviving
        //    body was never consulted and the old unrestricted body
        //    came back sendable (mandatory 19-1), and once its read
        //    recovered to a readable restricted record the F:+committed
        //    exit still ignored it (mandatory 19-2).
        // Round 23 (mandatory 11): the tombstone is sampled as RAW
        // BYTES once, and both the verdict and the mangled-content
        // fact below are judged from those same bytes.
        // readFailedSaveResult collapses two different facts into
        // ReadResult.Failed — a transient READ failure (content
        // unknown) and PROVEN-INCOMPLETE content (bytes in hand
        // whose own verdict is Failed) — and the lone-committed
        // cleanup further down must tell them apart: only content
        // proven incomplete by the bytes themselves is a mangled
        // publication remnant. (The collector reporting mirrors
        // readFailedSaveResult: a complete armed id is reported.)
        val failedSaveRaw = readRaw(failedSaveFile(jobId))
        val failedSave: ReadResult<String> = when (failedSaveRaw) {
            ReadResult.Absent -> ReadResult.Absent
            ReadResult.Failed -> ReadResult.Failed
            is ReadResult.Ok -> {
                val verdict = failedSaveVerdict(failedSaveRaw.value)
                if (verdict is ReadResult.Ok) observedCollector?.add(verdict.value)
                verdict
            }
        }
        val failedSaveOp = (failedSave as? ReadResult.Ok)?.value
        val failedSaveContentProvenIncomplete =
            failedSaveRaw is ReadResult.Ok && failedSave is ReadResult.Failed
        val initialTempState = tempState(jobId)
        // Round 19 (mandatory 19): publish this call's single temp
        // sample for the public load() wrapper's blocking judgement
        // (see tempStateSampledByLoad) — the wrapper must not re-read
        // the temp and lose this fact to a transient re-read fault.
        tempStateSampledByLoad = initialTempState
        val committedFor: (String) -> Boolean = { op ->
            val c = committed
            c is ReadResult.Ok && c.value == op
        }
        // Mandatory 9 (round 7): settled evidence for the marker record's
        // operation — a matching tombstone (.cleared) or settled marker
        // (S:) — outranks EVERY resurrection channel, regardless of
        // whether the body is present, absent, or unreadable. A settled
        // operation must never come back Present through the committed
        // channel.
        val markerOpSettled: Boolean = uncommitted != null &&
            ((cleared is ReadResult.Ok && cleared.value == uncommitted.operationId) ||
                (marker is FailedMarker.Settled &&
                    marker.operationId == uncommitted.operationId))
        // Mandatory 18 (round 10): settled evidence outranks commit
        // evidence for the SAME operation even when no F: record remains
        // — a tombstone (.cleared) naming the operation that a commit
        // channel (C: marker or .committed) still names settles that
        // operation. Round 9 only recognised the F:-record form, so a
        // fully committed operation whose first clear died after the
        // body deletion (C: + .committed + .cleared left behind) read
        // as Unreadable forever despite clear() having succeeded.
        val clearedOp = (cleared as? ReadResult.Ok)?.value
        val commitSettledOp: String? = clearedOp?.takeIf { op ->
            (marker is FailedMarker.Committed && marker.operationId == op) ||
                (committed is ReadResult.Ok && committed.value == op)
        }
        // Round 21 (mandatory 19): the settled operations this
        // classification has already confirmed from its opening
        // snapshot, for the public load() wrapper's None blocking
        // judgement. The settled exits below add their own operation
        // as they are reached (sidecar / body / recovery forms).
        settledOpSampledByLoad = commitSettledOp
            ?: (marker as? FailedMarker.Settled)?.operationId
            ?: if (markerOpSettled) uncommitted?.operationId else null
        val bodyRaw = readRaw(path)
        if (bodyRaw is ReadResult.Absent) {
            when (restricted) {
                is ReadResult.Ok -> {
                    val sidecar = restricted.value
                    // A tombstone for the sidecar's own operation settles it:
                    // drop the tombstone only once the sidecar is gone.
                    if (cleared is ReadResult.Ok && cleared.value == sidecar.operationId) {
                        // Drop the resurrection channels before the
                        // tombstone itself (mandatory 9, round 8).
                        // Round 11 (mandatory 18): commit evidence is
                        // dropped BEFORE the marker channel, which may
                        // hold the S: settled evidence — deleting S:
                        // first and dying would strand the commit
                        // evidence with no settled evidence at all.
                        deleteCommittedEvidence(jobId, sidecar.operationId)
                        deleteFailedMarkerGuardingSettled(jobId, sidecar.operationId)
                        if (gone(restrictedFile(jobId)) &&
                            evidenceGone(jobId, sidecar.operationId)) {
                            deleteClearedIfSafe(jobId)
                        }
                        // Round 21 (mandatory 19): record the settled
                        // operation for the load() wrapper's None
                        // blocking judgement (a restricted temp of a
                        // DIFFERENT operation must still block it).
                        settledOpSampledByLoad = sidecar.operationId
                        return PendingApprovalLoad.None
                    }
                    if (marker is FailedMarker.Settled &&
                        marker.operationId == sidecar.operationId) {
                        settledOpSampledByLoad = sidecar.operationId
                        return PendingApprovalLoad.None
                    }
                    // A restriction sidecar is a full copy of the restricted
                    // record: the sent record is not lost when the main file
                    // is gone (mandatory 6), and it can only ever come back
                    // restricted.
                    return PendingApprovalLoad.Present(sidecar)
                }
                // Mandatory 6-1: a sidecar that EXISTS but cannot be read is
                // not "no restriction" — never fall back to sendable/None.
                ReadResult.Failed -> return PendingApprovalLoad.Unreadable
                ReadResult.Absent -> Unit
            }
            // Mandatory 19 (round 12; completed round 13): a temp whose
            // READ failed has unknown content — it may be the restricted
            // record of an already-sent operation. That fact guards
            // EVERY exit that would RELEASE suppression or RESURRECT a
            // record as sendable: the settled cleanups' None returns,
            // the .recovery restoration below, AND (round 13) the
            // F: + .committed restoration exit, which round 12 left
            // unguarded and which restored an UNRESTRICTED record over
            // an unreadable restricted temp. Unreadable itself is not
            // overridden. FailedUnsent from a readable F: record is
            // also not overridden, but for the precise reason documented
            // on [PendingApprovalLoad.FailedUnsent]: that classification
            // is only reached when the F: record's own operation is
            // known AND no commit channel names it (a readable F: plus
            // commit evidence takes the guarded exit above, not this
            // one) — i.e. "never sent" is actually proven for that
            // operation, and its cleanup still refuses to delete a
            // read-failed temp (deleteTempFor).
            val earlyTempState = initialTempState
            // Mandatory 9 (round 7): settled evidence settles the marker
            // record even with no body left — BEFORE the committed channel
            // can resurrect it as Present. Remnants are dropped best
            // effort; the settled reading does not depend on that.
            if (markerOpSettled) {
                // Mandatory 9 (round 8): the tombstone is dropped ONLY
                // once the resendable combination (F: + .committed) is
                // confirmed gone. Deleting .cleared first and dying
                // before the other deletions would resurrect the settled
                // operation as Present on the next load.
                deleteCommittedEvidence(jobId, uncommitted!!.operationId)
                deleteFailedMarkerGuardingSettled(jobId, uncommitted.operationId)
                if (evidenceGone(jobId, uncommitted.operationId) &&
                    cleared is ReadResult.Ok) {
                    deleteClearedIfSafe(jobId)
                }
                // Same partial-temp disposal as the commit-evidence
                // form below (mandatory 11/19, round 10).
                // Round 20 (mandatory 19): judged from THIS call's
                // single temp sample — rounds 19/20's predecessor
                // re-read the temp here, and a re-read failure (or a
                // re-read success that quietly disposed differently)
                // detached the disposal and the None judgement below
                // from the temp fact the classification had obtained.
                if (earlyTempState is TempState.DecodeFailed) {
                    gone(File(path.path + ".new"))
                }
                if (earlyTempState is TempState.ReadFailed) {
                    return PendingApprovalLoad.Unreadable
                }
                // Round 20 (mandatory 19): the None release is blocked
                // while a KNOWN RESTRICTED temp of a DIFFERENT
                // operation stands — the same blocking the public
                // load() applies to FailedUnsent, extended to None.
                // That temp is an interrupted restriction update of an
                // already-sent operation whose outcome is undetermined;
                // a restricted temp alone classifies Unreadable
                // (mandatory 17), and cleaning up THIS operation's
                // settled remnants must not dilute it into a release.
                val settledBlockingTemp = earlyTempState as? TempState.Known
                if (settledBlockingTemp != null &&
                    settledBlockingTemp.record.stateCheckOnly &&
                    settledBlockingTemp.record.operationId != uncommitted.operationId) {
                    return PendingApprovalLoad.Unreadable
                }
                return PendingApprovalLoad.None
            }
            // Mandatory 18 (round 10): the tombstone + commit-evidence
            // combination is settled, exactly like the F:-record form
            // above. Remnants are dropped best effort (channels first,
            // tombstone last, only once confirmed gone), and the settled
            // reading does not depend on the cleanup succeeding — a
            // later load retries it after storage recovers.
            if (commitSettledOp != null) {
                deleteCommittedEvidence(jobId, commitSettledOp)
                deleteFailedMarkerGuardingSettled(jobId, commitSettledOp)
                if (evidenceGone(jobId, commitSettledOp)) {
                    deleteClearedIfSafe(jobId)
                }
                // Mandatory 12-2b (round 12): re-read the evidence AFTER
                // the cleanup. The pre-cleanup snapshot still names the
                // settled X in .committed, and pairing it with a
                // surviving .recovery=X restored the settled X as
                // Present below.
                marker = readFailedMarker(jobId)
                cleared = readClearedResult(jobId)
                committed = readCommittedResult(jobId)
                uncommitted = marker.uncommittedRecord()
                // Mandatory 11 (round 10): a partially written temp
                // beside the settled remnants is pre-publish scratch of
                // a later, never-sent save — dispose of it together
                // with the remnants instead of leaving it behind for
                // the next load. A temp that cannot be READ is not
                // touched (mandatory 19); if this disposal fails, the
                // next load's temp branch keeps suppression until it
                // succeeds.
                // Round 20 (mandatory 19): judged from THIS call's
                // single temp sample (earlyTempState), not a re-read —
                // the re-read could fail (round 19's staging: the
                // second .new read fails during this very cleanup) or
                // succeed, and either way the None judgement below
                // ignored the RESTRICTED temp of another operation the
                // classification had already obtained, releasing the
                // suppression while that operation's outcome was still
                // undetermined.
                if (earlyTempState is TempState.DecodeFailed) {
                    gone(File(path.path + ".new"))
                }
                // Mandatory 12-2 (round 11): settled evidence settles
                // ONLY its own operation. If evidence for a DIFFERENT
                // operation survives the cleanup above (e.g. a newer
                // operation's C: marker that could not replace the old
                // .committed/.cleared pair), that evidence must still
                // be evaluated below — returning None here released the
                // newer operation's suppression without any termination
                // evidence for it.
                // Round 12 (mandatory 12-2a): evidence whose content
                // could NOT be obtained (a marker that failed to read,
                // a committed channel that failed to read) is also
                // "other evidence" — it must fall through to the
                // fail-closed judgements below, never release the
                // suppression as None.
                // Round 13 (mandatory 12-2a): a CORRUPT marker and a
                // recovery copy naming a DIFFERENT operation are also
                // "other evidence". Round 12 counted neither, so a
                // damaged marker (A's C: reduced to scratch) beside a
                // complete .recovery=A released the suppression as None
                // even though a possibly-sent A's record survived.
                val recoveryAfterCleanup = readRecoveryResult(jobId)
                val otherEvidence = (marker is FailedMarker.Committed &&
                    marker.operationId != commitSettledOp) ||
                    (marker is FailedMarker.Settled &&
                        marker.operationId != commitSettledOp) ||
                    (marker is FailedMarker.ReadFailed) ||
                    (marker is FailedMarker.Corrupt) ||
                    (recoveryAfterCleanup is ReadResult.Ok &&
                        recoveryAfterCleanup.value.operationId != commitSettledOp) ||
                    (recoveryAfterCleanup is ReadResult.Failed) ||
                    (committed is ReadResult.Ok && committed.value != commitSettledOp) ||
                    (committed is ReadResult.Failed) ||
                    (uncommitted != null && uncommitted.operationId != commitSettledOp) ||
                    // Round 20 (mandatory 19): a KNOWN RESTRICTED temp
                    // of a DIFFERENT operation, sampled once at
                    // classification time, is "other evidence" too —
                    // the blocking FailedUnsent gets in the public
                    // load(), extended to this None release. Rounds
                    // 13–19 counted only a ReadFailed temp here, so a
                    // settled X cleanup beside an interrupted
                    // restricted .new=B released the suppression as
                    // None (whether the temp re-read during cleanup
                    // succeeded or failed), and a competing rejection
                    // became possible while B's outcome was
                    // undetermined. With B counted here, the load falls
                    // through to the temp judgements below, which keep
                    // it Unreadable for as long as B's temp stands.
                    (earlyTempState is TempState.Known &&
                        earlyTempState.record.stateCheckOnly &&
                        earlyTempState.record.operationId != commitSettledOp)
                if (!otherEvidence) {
                    if (earlyTempState is TempState.ReadFailed) {
                        return PendingApprovalLoad.Unreadable
                    }
                    return PendingApprovalLoad.None
                }
            }
            if (marker is FailedMarker.Settled) {
                // Retry the remnant cleanup on every load (mandatory
                // 18): the settled reading itself never depended on it.
                // Round 11: commit evidence first — the S: marker IS
                // the settled evidence and goes last of the channels.
                // Round 12: "last" is enforced, not just ordered — if
                // the commit deletion FAILED, S: stays, so the settled
                // operation can neither resurrect as Present (via a
                // surviving .recovery) nor strand as lone .committed.
                deleteCommittedEvidence(jobId, marker.operationId)
                deleteFailedMarkerGuardingSettled(jobId, marker.operationId)
                if (earlyTempState is TempState.ReadFailed) {
                    return PendingApprovalLoad.Unreadable
                }
                // Round 21 (mandatory 19): a KNOWN restricted temp of
                // a DIFFERENT operation blocks this None release too —
                // rounds 12–20 checked only a ReadFailed temp here, so
                // S:X beside a readable restricted .new=B released the
                // suppression with no fault involved at all. (The
                // public load() wrapper applies the same blocking as
                // a safety net over every None exit.)
                val settledTempBlock = earlyTempState as? TempState.Known
                if (settledTempBlock != null &&
                    settledTempBlock.record.stateCheckOnly &&
                    settledTempBlock.record.operationId != marker.operationId) {
                    return PendingApprovalLoad.Unreadable
                }
                settledOpSampledByLoad = marker.operationId
                return PendingApprovalLoad.None
            }
            // Mandatory 5 (round 6/7): a marker that cannot be READ is not a
            // partially written marker — its operation is unknown (it may
            // hold restriction or settled evidence), so the load stays
            // suppressed instead of guessing.
            if (marker is FailedMarker.ReadFailed) return PendingApprovalLoad.Unreadable
            // Mandatory 9 (round 7): an unreadable tombstone is not an
            // absent tombstone — but only when some record evidence
            // remains for it to settle. A tombstone remnant ALONE (no
            // body, no marker record, no committed evidence) settles
            // nothing and must not suppress a job that was never saved.
            if (cleared is ReadResult.Failed &&
                (uncommitted != null || committed is ReadResult.Ok ||
                    committed is ReadResult.Failed ||
                    marker is FailedMarker.Committed ||
                    marker is FailedMarker.Settled)) {
                return PendingApprovalLoad.Unreadable
            }
            // Mandatory 6: restriction evidence saved in the marker channel
            // restores the (already sent) record as state-check-only even
            // when the sidecar could not be created and the main file was
            // never published.
            if (uncommitted != null && uncommitted.stateCheckOnly) {
                // Round 15 (mandatories 12-2b/21-2): the settled
                // exclusion applies to EVERY restoration exit, this one
                // included. Rounds 13/14 applied it only to the
                // unrestricted exits, so a restricted F:X whose reads
                // recovered only after this load's settled cleanup was
                // restored as Present(X) by the very load that had
                // already confirmed X settled.
                if (uncommitted.operationId == commitSettledOp) {
                    return PendingApprovalLoad.None
                }
                return PendingApprovalLoad.Present(uncommitted)
            }
            // Mandatory 12: committed evidence that EXISTS but cannot be
            // read right now proves nothing either way — the marker record
            // must not be classified known-unsent on it.
            if (uncommitted != null && committed is ReadResult.Failed) {
                return PendingApprovalLoad.Unreadable
            }
            // Mandatory 12: the marker still holds the full record of a
            // save whose committed evidence IS durable — that record may
            // have been sent, so it comes back Present (resendable with
            // the same operation_id), never as known-unsent.
            // Round 13 (mandatories 6/19): this exit is guarded by the
            // SAME evidence as every other restoration exit.
            //  - Mandatory 19: a temp whose READ failed has unknown
            //    content (it may be this operation's restricted update),
            //    so no unrestricted restoration happens over it.
            //  - Mandatory 6: a restricted .recovery naming this
            //    operation outranks the unrestricted F: record — the
            //    record comes back restricted, never unrestricted.
            //  - A recovery channel that cannot be READ is fail-closed
            //    (Unreadable), never a downgrade to sendable.
            // (Mandatory 13 is NOT decided here: F: + commit evidence is
            // also the shape of a legitimately committed save, so load()
            // cannot distinguish it from a failed save — that guarantee
            // is made on the save side, where ensureFailedSaveNeverSendable
            // revokes/neutralises the commit evidence before save()
            // reports failure.)
            if (uncommitted != null && committedFor(uncommitted.operationId)) {
                // Mandatory 12-2b (round 14): an operation THIS load
                // already confirmed settled (the commitSettledOp
                // snapshot) is excluded from EVERY restoration exit,
                // including this one — round 13 applied the exclusion
                // only to the .recovery exit, so a post-cleanup
                // recovery of the .recovery read resurrected settled X
                // from its surviving F:+.committed pair here.
                if (uncommitted.operationId == commitSettledOp) {
                    return PendingApprovalLoad.None
                }
                // Round 17 (mandatory 19-1): the fail-closed guards
                // are judged BEFORE the failed-save classification.
                // Round 16 returned FailedUnsent here as soon as the
                // tombstone named the operation, even when the temp
                // channel's read had FAILED — its content (possibly
                // this operation's restricted update) was unknown, so
                // "never sent" was not proven and the holder must not
                // release the sheet's suppression on it. Same for a
                // failed tombstone read.
                if (failedSave is ReadResult.Failed) {
                    return PendingApprovalLoad.Unreadable
                }
                if (earlyTempState is TempState.ReadFailed) {
                    return PendingApprovalLoad.Unreadable
                }
                // Mandatory 13-2 (round 14): the failed-save tombstone
                // outranks the commit pair — this operation's save
                // reported failure and was never sent.
                if (uncommitted.operationId == failedSaveOp) {
                    return PendingApprovalLoad.FailedUnsent(uncommitted)
                }
                // Mandatory 19-2 (round 14): a readable RESTRICTED temp
                // for this operation outranks the unrestricted F:
                // record — the restriction update it belongs to was
                // interrupted before the rename, and the restricted
                // record is the newest durable state of the operation.
                val tempRec = (earlyTempState as? TempState.Known)?.record
                if (tempRec != null && tempRec.stateCheckOnly &&
                    tempRec.operationId == uncommitted.operationId) {
                    return PendingApprovalLoad.Present(tempRec)
                }
                when (val rec = readRecoveryResult(jobId)) {
                    is ReadResult.Ok -> {
                        if (rec.value.operationId == uncommitted.operationId &&
                            rec.value.stateCheckOnly) {
                            return PendingApprovalLoad.Present(rec.value)
                        }
                    }
                    ReadResult.Failed -> return PendingApprovalLoad.Unreadable
                    ReadResult.Absent -> Unit
                }
                return PendingApprovalLoad.Present(uncommitted)
            }
            // A failed save whose record never got published (mandatory 11).
            if (uncommitted != null) {
                // Mandatory 12-2b (round 14): settled in this load stays
                // settled — never reclassified as erasable-unsent.
                if (uncommitted.operationId == commitSettledOp) {
                    return PendingApprovalLoad.None
                }
                // Round 15 (mandatory 19-2): a readable RESTRICTED temp
                // for this operation outranks the unrestricted F:
                // record on this exit too. Rounds 13/14 consulted the
                // temp only on the F:+committed exit, so with the commit
                // evidence lost, an interrupted restriction update's
                // complete restricted record was classified
                // FailedUnsent — and the unsent cleanup then deleted
                // the restricted temp itself (now also refused in
                // eraseUnsent), erasing a possibly-sent operation's
                // newest durable state.
                val tempRec19 = (earlyTempState as? TempState.Known)?.record
                if (tempRec19 != null && tempRec19.stateCheckOnly &&
                    tempRec19.operationId == uncommitted.operationId) {
                    return PendingApprovalLoad.Present(tempRec19)
                }
                // Round 16 (mandatory 11-3): an ARMED failed-save
                // tombstone naming this operation outranks the
                // .recovery remnant on the body-absent path too.
                // Round 15's save order writes .recovery BEFORE the
                // commit channels, so F:A + .recovery=A + .failedsave=A
                // with NO commit channel is a normal mid-failure shape
                // of a save that reported failure — never sent. The
                // body-present path already honoured the tombstone
                // first; without the same priority here the state read
                // Unreadable forever and clearFailedUnsent could never
                // reach the cleanup. (A tombstone READ failure stays
                // fail-closed below via the recovery/Failed checks and
                // the plain FailedUnsent exit's own guards.)
                if (failedSaveOp != null && failedSaveOp == uncommitted.operationId) {
                    // A readable RESTRICTED temp was already honoured
                    // above; a read-failed temp stays fail-closed.
                    if (earlyTempState is TempState.ReadFailed) {
                        return PendingApprovalLoad.Unreadable
                    }
                    return PendingApprovalLoad.FailedUnsent(uncommitted)
                }
                // Mandatory 12-3 (round 14): a surviving .recovery for
                // the SAME operation is proof its save reached the
                // commit point (the recovery copy is only written
                // there), so "never sent" is NOT proven even when the
                // commit channels themselves were later lost — the
                // operation must not be classified unsent or erased as
                // unsent. An unreadable recovery channel proves
                // nothing either way and is fail-closed the same way.
                when (val rec = readRecoveryResult(jobId)) {
                    is ReadResult.Ok ->
                        if (rec.value.operationId == uncommitted.operationId) {
                            return PendingApprovalLoad.Unreadable
                        }
                    ReadResult.Failed -> return PendingApprovalLoad.Unreadable
                    ReadResult.Absent -> Unit
                }
                // Round 16 (mandatory 19): a read-failed temp has
                // unknown content (it may be this operation's
                // restricted update) — never classify known-unsent
                // over it on this exit either.
                if (earlyTempState is TempState.ReadFailed) {
                    return PendingApprovalLoad.Unreadable
                }
                if (failedSave is ReadResult.Failed) {
                    return PendingApprovalLoad.Unreadable
                }
                return PendingApprovalLoad.FailedUnsent(uncommitted)
            }
            // Mandatory 11 (round 8): a leftover temp whose record can
            // be decoded, with NO marker record and NO committed evidence
            // naming it, is a save that died before its rename commit
            // point (the F: marker write and the temp deletion both
            // failed during save()). The temp was never published, so
            // nothing was ever sent for it: classify it known-unsent so
            // the normal cleanup path can dispose of it once storage
            // recovers, instead of suppressing the job forever on a
            // marker-less `.new`. Unverifiable channels stay suppressed.
            val tempState = earlyTempState
            val tempRecord = (tempState as? TempState.Known)?.record
            if (tempRecord != null && uncommitted == null &&
                marker !is FailedMarker.ReadFailed) {
                // Mandatory 12-3 (round 14): the same recovery-channel
                // condition as the F:-record exit above — a surviving
                // (or unreadable) .recovery for this operation means
                // "never sent" is unproven for it.
                val tempRecoveryBlocks = when (val r = readRecoveryResult(jobId)) {
                    is ReadResult.Ok -> r.value.operationId == tempRecord.operationId
                    ReadResult.Failed -> true
                    ReadResult.Absent -> false
                }
                return when {
                    tempRecoveryBlocks -> PendingApprovalLoad.Unreadable
                    committed is ReadResult.Failed -> PendingApprovalLoad.Unreadable
                    committed is ReadResult.Ok &&
                        committed.value == tempRecord.operationId ->
                        PendingApprovalLoad.Unreadable
                    // Mandatory 17 (round 9): a temp holding a
                    // state-check-only record is a post-send RESTRICTION
                    // update, not a first save — by the same distinction
                    // the marker channel already applies (a state-check-
                    // only record was by definition already sent), it
                    // must never be classified known-unsent or erased as
                    // such. The same holds when a C: committed marker
                    // names this temp's operation: commit evidence for
                    // the operation exists, so "never sent" is unproven.
                    tempRecord.stateCheckOnly -> PendingApprovalLoad.Unreadable
                    marker is FailedMarker.Committed &&
                        marker.operationId == tempRecord.operationId ->
                        PendingApprovalLoad.Unreadable
                    else -> PendingApprovalLoad.FailedUnsent(tempRecord)
                }
            }
            // Mandatory 11 (round 9): a leftover temp that cannot even be
            // DECODED (empty / partially written), with no body, no
            // marker record, no committed evidence and no sidecar, can
            // only be a pre-publish scratch file of a save that died
            // before its rename commit point — nothing was ever sent for
            // it and no evidence names it. Dispose of it here so the job
            // recovers instead of staying Unreadable forever; if the
            // disposal itself fails, suppression stays until it succeeds.
            val tempFile = File(path.path + ".new")
            // Mandatory 19 (round 10): only a temp whose bytes were
            // actually READ and failed to DECODE is known scratch. A
            // temp whose READ failed has unknown content — it may be
            // the complete restricted record of an already-sent
            // operation — so it is never disposed of here; suppression
            // stays and a later load re-classifies it once reads
            // recover. Mandatory 11 (round 10): a settled remnant pair
            // (.cleared=X + .committed=X, X's own settled evidence
            // agreeing on X) no longer blocks this disposal either —
            // the remnants are cleaned together with the temp.
            val settledRemnantOp = (committed as? ReadResult.Ok)?.value?.takeIf { op ->
                cleared is ReadResult.Ok && cleared.value == op
            }
            // Round 15 (mandatory 12-2a): this disposal must consult the
            // recovery channel before returning None. A recovery copy
            // that cannot be READ, or that names an operation other
            // than the settled remnant being cleaned, is surviving
            // evidence of a possibly-sent operation — disposing of the
            // temp and returning None on its strength released that
            // operation's suppression.
            if (tempState is TempState.DecodeFailed &&
                marker is FailedMarker.Absent &&
                restricted is ReadResult.Absent &&
                (committed is ReadResult.Absent || settledRemnantOp != null)) {
                // Round 16 (mandatory 11-4): the settled remnant may
                // also be the .cleared=X + .recovery=X pair (mandatory
                // 23's shape) with NO .committed channel left — a
                // corrupt temp beside it must not strand that pair as
                // permanently Unreadable by failing the "recovery
                // names a different operation than the (null) remnant"
                // check below. A recovery copy named by the .cleared
                // tombstone IS the settled remnant being cleaned.
                var effectiveSettledOp = settledRemnantOp
                when (val recForDisposal = readRecoveryResult(jobId)) {
                    is ReadResult.Ok -> {
                        val recOp = recForDisposal.value.operationId
                        val clearedPair = cleared is ReadResult.Ok &&
                            cleared.value == recOp
                        if (recOp != settledRemnantOp && !clearedPair) {
                            return PendingApprovalLoad.Unreadable
                        }
                        if (clearedPair) effectiveSettledOp = recOp
                    }
                    ReadResult.Failed -> return PendingApprovalLoad.Unreadable
                    ReadResult.Absent -> Unit
                }
                return if (gone(tempFile)) {
                    if (effectiveSettledOp != null) {
                        deleteCommittedEvidence(jobId, effectiveSettledOp)
                        if (evidenceGone(jobId, effectiveSettledOp)) {
                            deleteClearedIfSafe(jobId)
                        }
                    }
                    PendingApprovalLoad.None
                } else PendingApprovalLoad.Unreadable
            }
            // Mandatory 12 (round 10): the commit-evidence judgement
            // must MATCH the save-success judgement. save() reports
            // success on ONE durable channel (C: marker OR .committed —
            // an OR), so a single readable commit channel naming an
            // operation is already proof that the operation was saved
            // as possibly-sent; requiring BOTH channels (the round-9
            // AND) released suppression for operations that may have
            // been sent whenever the other channel's write had failed
            // or its read now fails. Its body can no longer be
            // restored, but that is not a reason to release suppression
            // automatically — only settled evidence for the same
            // operation (handled above) releases it.
            // Mandatory 21 (round 11): a lone commit channel proves the
            // operation was saved as possibly-sent, but by itself it
            // cannot be resent (it carries no target / restriction
            // state). The recovery channel written at the commit point
            // holds the full record: when it names the SAME operation
            // as a surviving commit channel, the record is restored as
            // Present so the §5 same-ID resend — and with it the
            // termination outcomes (a)–(d) — is reachable again from a
            // fresh process. Settled evidence for that operation was
            // already honoured above, and restriction evidence (sidecar
            // / restricted F:) outranks this branch, so a restored
            // record can never come back less restricted than it was.
            if (earlyTempState is TempState.ReadFailed) {
                return PendingApprovalLoad.Unreadable
            }
            val recovery = readRecoveryResult(jobId)
            // Round 15 (mandatory 12-2a): a recovery channel that
            // EXISTS but cannot be read is surviving evidence with
            // unknown content — the tail must not fall through to None
            // over it (the lone-.recovery form of the round-14 bug,
            // with and without a settled cleanup earlier in the load).
            if (recovery is ReadResult.Failed) return PendingApprovalLoad.Unreadable
            if (recovery is ReadResult.Ok) {
                val commitNamesRecovery =
                    (marker is FailedMarker.Committed &&
                        marker.operationId == recovery.value.operationId) ||
                        (committed is ReadResult.Ok &&
                            committed.value == recovery.value.operationId)
                // Round 15 (mandatory 23): a tombstone naming the
                // recovery operation SETTLES it — this is the
                // settlement path for a settled operation whose only
                // remnant is its .recovery copy (clear() deleted the
                // body and the commit evidence, the .recovery deletion
                // failed once, and no commit channel survived for the
                // commitSettledOp form to recognise). The recovery copy
                // is dropped first and the tombstone only once its
                // evidence is confirmed gone (the round-18/22 order),
                // and the settled reading does not depend on the
                // cleanup succeeding. Without this, the round-14
                // lone-.recovery suppression stranded a SETTLED
                // operation as permanently Unreadable. A commit channel
                // naming the operation takes the commitSettledOp path
                // above instead, so this fires only when none does.
                val settledRecoveryAlone = !commitNamesRecovery &&
                    cleared is ReadResult.Ok &&
                    cleared.value == recovery.value.operationId &&
                    marker is FailedMarker.Absent &&
                    committed is ReadResult.Absent &&
                    (uncommitted == null ||
                        uncommitted.operationId == recovery.value.operationId) &&
                    restricted is ReadResult.Absent
                if (settledRecoveryAlone) {
                    deleteCommittedEvidence(jobId, recovery.value.operationId)
                    if (evidenceGone(jobId, recovery.value.operationId)) {
                        deleteClearedIfSafe(jobId)
                    }
                    // Round 21 (mandatory 19): settled operation for
                    // the load() wrapper's None blocking judgement.
                    settledOpSampledByLoad = recovery.value.operationId
                    return PendingApprovalLoad.None
                }
                // Mandatory 6 (round 12): a CORRUPT marker may have held
                // this operation's restriction (a damaged restricted
                // F:) — the unrestricted recovery copy must not bypass
                // it while the body is gone. And a tombstone naming the
                // recovery operation settles it even when the snapshot
                // above was taken before a cleanup.
                // Round 13 (mandatories 12-2b/21-2): the tombstone check
                // uses THIS load's own snapshot ([cleared], refreshed
                // after the settled cleanup above), never a fresh
                // re-read: round 12 re-read .cleared here and treated a
                // read FAILURE as absence (null), resurrecting an
                // operation this very load had already confirmed
                // settled. An operation confirmed settled anywhere in
                // this load (the [commitSettledOp] cleanup, or a
                // tombstone snapshot that names it) stays excluded from
                // restoration for the rest of this load, and a snapshot
                // that FAILED to read blocks restoration fail-closed.
                val blockedByCorruptMarker = marker is FailedMarker.Corrupt &&
                    !recovery.value.stateCheckOnly
                val blockedByTombstone = when (val c = cleared) {
                    is ReadResult.Ok -> c.value == recovery.value.operationId
                    ReadResult.Failed -> true
                    ReadResult.Absent -> false
                } || recovery.value.operationId == commitSettledOp
                // Mandatory 13-2 (round 14): a failed-save tombstone
                // for the recovery operation defeats the restoration —
                // its save reported failure and was never sent.
                if (recovery.value.operationId == failedSaveOp) {
                    return PendingApprovalLoad.FailedUnsent(recovery.value)
                }
                if (failedSave is ReadResult.Failed) {
                    return PendingApprovalLoad.Unreadable
                }
                // (Round 15, optional 1: the round-14 restricted-temp
                // check that stood here was unreachable — a Known temp
                // is always judged by the temp branch above before this
                // exit — so it was removed rather than left as dead
                // code suggesting a protection that never fires. The
                // live restricted-temp judgements are the F:-record
                // exit and the temp branch.)
                if (commitNamesRecovery && !blockedByCorruptMarker && !blockedByTombstone) {
                    return PendingApprovalLoad.Present(recovery.value)
                }
                if (commitNamesRecovery && blockedByCorruptMarker) {
                    return PendingApprovalLoad.Unreadable
                }
            }
            // Mandatory 12-2a (round 14): a complete recovery copy that
            // survives WITHOUT a commit channel pairing must still keep
            // the suppression. Round 13 fixed the Corrupt-marker form of
            // this, but when the marker was simply ABSENT the tail fell
            // through to None and released a possibly-sent operation
            // whose only termination evidence never existed. "A lone
            // .recovery is not auto-sent" and "a lone .recovery
            // releases the job for a new operation" are different
            // judgements — the first stays true, the second is refused.
            if (recovery is ReadResult.Ok) {
                return PendingApprovalLoad.Unreadable
            }
            if (marker is FailedMarker.Committed) {
                // Mandatory 11-1 (round 14): a lone complete C: whose
                // operation carries a failed-save tombstone is the
                // residue of a FAILED save whose marker deletion kept
                // failing — never a sent operation. Drop what can be
                // dropped and release the job; without the tombstone a
                // lone C: stays suppressed (a committed save whose
                // other channels were lost cannot be distinguished).
                // Round 18 (mandatory 11): the same cleanup must also
                // be reachable when the .committed channel naming the
                // SAME operation survived alongside the C: marker —
                // the normal save establishes both channels before the
                // disarm, so a partial retireUnsent() (body and
                // .recovery deleted, C: and .committed deletions
                // failed) leaves exactly this pair. Rounds 14–17
                // required .committed to be ABSENT here, and
                // clearFailedUnsent() likewise required the marker to
                // be absent, so the shape stranded as permanently
                // Unreadable even though the armed tombstone proves
                // the operation was never sent. The pair form deletes
                // the commit evidence first and drops the tombstone
                // only once the resurrection evidence is confirmed
                // gone, exactly like the other unsent cleanups.
                val committedPair = committed is ReadResult.Ok &&
                    committed.value == failedSaveOp
                if (failedSaveOp != null && marker.operationId == failedSaveOp &&
                    (committed is ReadResult.Absent || committedPair)) {
                    if (committedPair) {
                        deleteCommittedEvidence(jobId, marker.operationId)
                    }
                    deleteFailedMarker(jobId, marker.operationId)
                    // Round 15 (mandatory 11-2): the tombstone is
                    // dropped only once a fresh read confirms the
                    // marker no longer names the operation — deleting
                    // it on the strength of the deletion ATTEMPT left
                    // a complete lone C:<op> behind when the marker
                    // deletion failed, stranding the operation as
                    // permanently Unreadable.
                    // Round 16 (mandatory 11-2): the confirming read is
                    // tri-state — a ReadFailed marker is treated as
                    // STILL NAMING the operation (the old cast to
                    // Committed collapsed Failed to null and dropped
                    // the tombstone, leaving a lone C:A that then read
                    // Unreadable forever once reads recovered).
                    val markerStillNames = when (val m2 = readFailedMarker(jobId)) {
                        is FailedMarker.Committed -> m2.operationId == marker.operationId
                        is FailedMarker.Uncommitted ->
                            m2.record.operationId == marker.operationId
                        is FailedMarker.Settled -> m2.operationId == marker.operationId
                        FailedMarker.ReadFailed -> true
                        FailedMarker.Absent, FailedMarker.Corrupt -> false
                    }
                    if (markerStillNames) return PendingApprovalLoad.Unreadable
                    // Round 18 (mandatory 11): in the pair form, the
                    // tombstone is dropped only once the resurrection
                    // evidence (.committed / .recovery / marker) is
                    // CONFIRMED gone — dropping it over a surviving
                    // .committed would strand a lone commit channel.
                    if (committedPair && !evidenceGone(jobId, marker.operationId)) {
                        return PendingApprovalLoad.Unreadable
                    }
                    deleteFailedSaveTombstone(jobId, marker.operationId)
                    return PendingApprovalLoad.None
                }
                return PendingApprovalLoad.Unreadable
            }
            if (committed is ReadResult.Ok) {
                // Round 17 (mandatory 11): a lone .committed paired
                // with an ARMED failed-save tombstone naming the SAME
                // operation, and nothing else — no body, no marker, no
                // recovery copy, no restriction sidecar, no settled
                // tombstone, no readable temp. This is the partial-
                // success remnant of retireUnsent()/eraseUnsent()
                // (body, marker and .recovery deletions succeeded,
                // only the .committed deletion failed): the tombstone
                // proves the operation was never sent, but with the
                // record itself gone there is nothing to classify
                // FailedUnsent, and rounds 12–16 left the shape
                // Unreadable forever with clearFailedUnsent unable to
                // reach it. Complete the cleanup here, in the usual
                // order (resurrection evidence first, tombstone last
                // and only once the evidence is confirmed gone); if
                // any step cannot be confirmed, the shape stays
                // Unreadable and a later load retries.
                val loneOp = committed.value
                // Round 18 (mandatory 11): a leftover .cleared naming a
                // DIFFERENT operation whose resurrection evidence is
                // all confirmed gone (a lone settled tombstone remnant)
                // must not block this cleanup either — rounds 15–17
                // required .cleared to be absent, so an old settled
                // operation's undeletable tombstone remnant stranded
                // the unsent operation's remnant shape forever. A
                // .cleared whose operation still has live evidence
                // (evidenceGone false, including on a read failure)
                // keeps blocking, exactly as before.
                val clearedRemnantHarmless = when (val c = cleared) {
                    ReadResult.Absent -> true
                    is ReadResult.Ok ->
                        c.value != loneOp && evidenceGone(jobId, c.value)
                    ReadResult.Failed -> false
                }
                // Round 23 (mandatory 11): the tombstone half of the
                // shape is satisfied by EITHER the armed form naming
                // this operation (the round-17 form above) OR content
                // PROVEN INCOMPLETE by its own bytes
                // (failedSaveContentProvenIncomplete — e.g. a "C:12"
                // partial disarm publication). A mangled tombstone
                // cannot be the residue of a SUCCESSFUL save: success
                // requires a CONFIRMED disarm (renamed aside, absent,
                // a complete "C:<op>", or a complete foreign armed
                // id — every one of those reads Absent/Ok, never
                // Failed), so a lone .committed beside one is the
                // residue of a save that reported failure, exactly
                // like the armed form. A tombstone whose READ failed
                // (content unknown) does NOT qualify — it may be a
                // complete disarm — and neither does a complete
                // FOREIGN armed id (e.g. "opMismatch"), which under
                // the round-17 disarm semantics is indistinguishable
                // from a successful disarm; that shape's cleanup
                // route is clear()'s settled route, not this one.
                val loneShape = (failedSaveOp != null && failedSaveOp == loneOp ||
                    failedSaveContentProvenIncomplete) &&
                    marker is FailedMarker.Absent &&
                    recovery is ReadResult.Absent &&
                    restricted is ReadResult.Absent &&
                    clearedRemnantHarmless &&
                    (earlyTempState is TempState.Absent ||
                        earlyTempState is TempState.DecodeFailed)
                if (loneShape) {
                    if (earlyTempState is TempState.DecodeFailed) {
                        gone(File(path.path + ".new"))
                    }
                    deleteCommittedEvidence(jobId, loneOp)
                    if (evidenceGone(jobId, loneOp)) {
                        deleteFailedSaveTombstone(jobId, loneOp)
                        // Round 23 (mandatory 11): proven-incomplete
                        // tombstone content is mangled scratch — it
                        // names no operation and confirms no disarm —
                        // so it is dropped directly here (the helper
                        // above only drops a tombstone naming the
                        // operation).
                        if (failedSaveContentProvenIncomplete) {
                            deleteOp(failedSaveFile(jobId))
                        }
                        // The harmless settled remnant goes too, now
                        // that its evidence is confirmed gone.
                        deleteClearedIfSafe(jobId)
                        return PendingApprovalLoad.None
                    }
                }
                return PendingApprovalLoad.Unreadable
            }
            // Mandatory 12-1 (round 11): a lone .committed whose READ
            // failed is still commit evidence that exists — the old
            // final check only looked at readable channels and at the
            // temp file, so this shape fell through to None and the
            // suppression lifted exactly while the read fault lasted.
            if (committed is ReadResult.Failed) {
                return PendingApprovalLoad.Unreadable
            }
            if (marker is FailedMarker.Corrupt) {
                // Mandatory 11: a partially written marker ALONE (no main
                // file, no temp file, no committed evidence) can only come
                // from a save that was aborted before publishing — nothing
                // was ever sent for it, so it must not suppress forever.
                // Any other combination stays suppressed. Round 9: a
                // partially written TEMP beside it is the same shape —
                // try to dispose of the temp; only a temp that cannot be
                // removed keeps the suppression. Round 10 (mandatory
                // 19): a temp that could not be READ is not disposable
                // scratch either — its content is unknown.
                // Round 13 (mandatory 12-2a): a surviving recovery copy
                // is evidence too — "marker alone" requires that no
                // complete record of a possibly-sent operation remains
                // in the recovery channel either.
                return if (committed is ReadResult.Absent &&
                    recovery is ReadResult.Absent &&
                    (tempState is TempState.Absent ||
                        (tempState is TempState.DecodeFailed && gone(tempFile))))
                    PendingApprovalLoad.None
                else PendingApprovalLoad.Unreadable
            }
            // A leftover temp file means a write was interrupted mid-save:
            // a record may exist that we cannot read, so suppression stays.
            // Mandatory 19 (round 11): a temp whose READ failed keeps
            // that fact to the final judgement — the old check re-asked
            // the existence oracle and downgraded ReadFailed to None
            // whenever the oracle ALSO failed (Unknown), releasing the
            // suppression and letting a later save overwrite the very
            // .new whose content was never confirmed.
            if (tempState is TempState.ReadFailed) return PendingApprovalLoad.Unreadable
            return if (existenceOf(File(path.path + ".new")) == Existence.Present)
                PendingApprovalLoad.Unreadable
            else PendingApprovalLoad.None
        }
        val record = if (bodyRaw is ReadResult.Ok) {
            try {
                val decoded = PendingApprovalRecord.decode(bodyRaw.value, jobId)
                observedCollector?.add(decoded.operationId)
                noteBodyObtained(jobId, decoded.operationId)
                decoded
            } catch (_: Exception) { null }
        } else null
        // Mandatory 6-2/9-2 (round 8): the body file EXISTS but could not
        // be READ (as opposed to read-but-undecodable). Its content —
        // possibly the restricted version of the record, possibly a
        // settled one — is unknown, so NO channel may restore an
        // unrestricted record over it, and an unreadable tombstone must
        // be honoured before any restoration.
        if (record == null) {
            // The body exists but cannot be read or decoded right now.
            // Mandatory 6-3: a corrupted/lost main file must not hide a valid
            // restriction sidecar for the same job — the sidecar is a full
            // copy of the (restricted) record and keeps state reconciliation
            // possible. A tombstone for the sidecar's operation settles it.
            if (restricted is ReadResult.Ok) {
                if (cleared is ReadResult.Ok && cleared.value == restricted.value.operationId) {
                    // Round 21 (mandatory 19): settled operation for
                    // the load() wrapper's None blocking judgement.
                    settledOpSampledByLoad = restricted.value.operationId
                    return PendingApprovalLoad.None
                }
                // Mandatory 9-2 (round 8): an unreadable tombstone
                // outranks the restoration paths below.
                if (cleared is ReadResult.Failed) return PendingApprovalLoad.Unreadable
                return PendingApprovalLoad.Present(restricted.value)
            }
            // Mandatory 9: settled evidence for the marker record's
            // operation settles it even while the BODY cannot be read.
            if (markerOpSettled) {
                // Round 21 (mandatory 19): the settled operation is
                // already recorded for the wrapper (opening snapshot).
                return PendingApprovalLoad.None
            }
            if (cleared is ReadResult.Failed) return PendingApprovalLoad.Unreadable
            // Mandatory 6/9 (round 7): an unreadable restriction sidecar or
            // an unreadable marker (which may hold S: settled evidence or
            // a restriction) means the state is unknown — the committed
            // channel must not bypass either.
            if (restricted is ReadResult.Failed) return PendingApprovalLoad.Unreadable
            if (marker is FailedMarker.ReadFailed) return PendingApprovalLoad.Unreadable
            // Mandatory 6: restriction evidence in the marker channel is
            // used even when the main file cannot be read.
            if (uncommitted != null && uncommitted.stateCheckOnly) {
                return PendingApprovalLoad.Present(uncommitted)
            }
            // Mandatory 6-2 (round 8; extended round 9): while the
            // EXISTING body's restriction state cannot be confirmed —
            // whether its bytes cannot be READ (round 8) or they read
            // but cannot be DECODED (round 9) — the old unrestricted
            // marker + committed pair must not restore an unrestricted
            // record: the unconfirmable body may be exactly the
            // restricted version that pair predates. This branch is
            // only reached with a body present but no record decoded,
            // so both failure shapes are covered here.
            // Mandatory 12: unreadable committed evidence is not proof of
            // "never sent".
            if (uncommitted != null && committed is ReadResult.Failed) {
                return PendingApprovalLoad.Unreadable
            }
            // (The unrestricted restoration via the marker + committed
            // pair that used to sit here is gone — see mandatory 6-2
            // above: while the existing body is unconfirmable, that pair
            // proves nothing about the body's restriction state. The
            // pair together proves the operation may have been sent, so
            // it is not known-unsent either: it stays suppressed, and
            // eraseUnsent's committed re-check independently refuses to
            // erase it as unsent.)
            if (uncommitted != null && committedFor(uncommitted.operationId)) {
                return PendingApprovalLoad.Unreadable
            }
            // Round 15 (mandatory 19-1): the temp protection applies on
            // this path too — a temp whose READ failed has unknown
            // content (it may be this operation's restricted update),
            // and a readable restricted temp for this operation is its
            // newest durable state. Neither may be bypassed into a
            // known-unsent classification.
            if (initialTempState is TempState.ReadFailed) {
                return PendingApprovalLoad.Unreadable
            }
            val unreadableBodyTempRec = (initialTempState as? TempState.Known)?.record
            if (uncommitted != null && unreadableBodyTempRec != null &&
                unreadableBodyTempRec.stateCheckOnly &&
                unreadableBodyTempRec.operationId == uncommitted.operationId) {
                return PendingApprovalLoad.Present(unreadableBodyTempRec)
            }
            // Round 15 (mandatory 12-3): a surviving .recovery for this
            // operation proves its save reached the commit point, so
            // "never sent" is NOT proven even though the body cannot be
            // read and the commit channels were lost — the same
            // condition the body-absent and body-readable paths already
            // apply. An unreadable recovery channel is fail-closed the
            // same way. (Rounds 13/14 left this exit unchecked, and the
            // misclassification also fed mandatory 5-2: retireUnsent
            // then deleted the surviving recovery copy.)
            if (uncommitted != null) {
                when (val rec = readRecoveryResult(jobId)) {
                    is ReadResult.Ok ->
                        if (rec.value.operationId == uncommitted.operationId) {
                            return PendingApprovalLoad.Unreadable
                        }
                    ReadResult.Failed -> return PendingApprovalLoad.Unreadable
                    ReadResult.Absent -> Unit
                }
            }
            // The main file may be exactly the record whose save failed
            // before any send (mandatory 11).
            if (uncommitted != null) return PendingApprovalLoad.FailedUnsent(uncommitted)
            return PendingApprovalLoad.Unreadable
        }
        // Mandatory 9: a tombstone (or the settled-marker fallback, 9-1)
        // for THIS operation_id means the outcome was already settled and
        // the deletion merely lagged behind. The record must never
        // resurface as unconfirmed. The evidence itself is deleted ONLY
        // once the main file's deletion is confirmed — otherwise a later
        // load (this one returning None is not enough) would find the
        // record with no evidence and resurrect it.
        val settledEvidence = (cleared is ReadResult.Ok && cleared.value == record.operationId) ||
            (marker is FailedMarker.Settled && marker.operationId == record.operationId)
        if (settledEvidence) {
            if (gone(path)) {
                // The sidecar is dropped only when it belongs to THIS
                // operation; a different operation's sidecar is not ours
                // to erase (review follow-up on tombstone side effects).
                if (restricted is ReadResult.Ok &&
                    restricted.value.operationId == record.operationId) {
                    deleteOp(restrictedFile(jobId))
                }
                // Mandatory 9 (round 8): resurrection channels first,
                // the tombstone itself LAST — and only once the channels
                // are confirmed gone. Round 11 (mandatory 18): within
                // the channels, commit evidence goes before the marker
                // channel, which may hold the S: settled evidence.
                deleteCommittedEvidence(jobId, record.operationId)
                deleteFailedMarkerGuardingSettled(jobId, record.operationId)
                if (evidenceGone(jobId, record.operationId)) {
                    deleteClearedIfSafe(jobId)
                }
            }
            // Round 21 (mandatory 19): settled operation for the
            // load() wrapper's None blocking judgement.
            settledOpSampledByLoad = record.operationId
            return PendingApprovalLoad.None
        }
        // Mandatory 9: a tombstone that EXISTS but cannot be read right
        // now is not an absent tombstone. Returning the record as
        // resendable could resurrect a settled operation, so stay
        // suppressed — and this check must precede every Present return
        // below, including the committed-evidence one.
        if (cleared is ReadResult.Failed) return PendingApprovalLoad.Unreadable
        // Mandatory 6 (round 7): a marker that cannot be READ may hold
        // restriction evidence (F:) or settled evidence (S:) for this
        // operation — the committed channel must not bypass it with an
        // unrestricted Present. (Positive restriction evidence below is
        // evaluated first only when it is actually readable.)
        if (marker is FailedMarker.ReadFailed) return PendingApprovalLoad.Unreadable
        // Mandatory 6: ALL readable restriction evidence for this
        // operation is evaluated BEFORE any unrestricted Present return.
        // A durable sidecar for this operation, or restriction evidence
        // in the marker channel, upgrades the record to state-check-only.
        if (restricted is ReadResult.Ok && restricted.value.operationId == record.operationId) {
            return PendingApprovalLoad.Present(restricted.value)
        }
        if (uncommitted != null && uncommitted.stateCheckOnly &&
            uncommitted.operationId == record.operationId) {
            return PendingApprovalLoad.Present(uncommitted)
        }
        // A sidecar that exists but cannot be read means the restriction
        // state is UNKNOWN — the committed channel's early return must
        // not bypass the sidecar judgement. (Positive restriction
        // evidence above outranks this: it is not unknown.)
        if (restricted is ReadResult.Failed) return PendingApprovalLoad.Unreadable
        // Round 17 (mandatory 19-1): the fail-closed guards come
        // first on this path too — a tombstone read that FAILED and a
        // temp whose READ failed both leave the state unknown, so the
        // failed-save classification below must not be reached over
        // them (round 16 judged the tombstone first here as well).
        if (failedSave is ReadResult.Failed) return PendingApprovalLoad.Unreadable
        // Mandatory 19-1/19-2 (round 14): the temp channel is consulted
        // on the body-present path too. A temp whose READ failed has
        // unknown content (it may be this operation's restricted
        // update) and blocks every unrestricted return below; a
        // readable RESTRICTED temp for this operation is the newest
        // restriction evidence and outranks the unrestricted body.
        if (initialTempState is TempState.ReadFailed) {
            return PendingApprovalLoad.Unreadable
        }
        // Mandatory 13-2 (round 14): the failed-save tombstone names
        // THIS body as a failed save — it was never sent, whatever
        // commit remnants stand beside it.
        if (failedSaveOp != null && failedSaveOp == record.operationId) {
            return PendingApprovalLoad.FailedUnsent(record)
        }
        val bodyTempRec = (initialTempState as? TempState.Known)?.record
        if (bodyTempRec != null && bodyTempRec.stateCheckOnly &&
            bodyTempRec.operationId == record.operationId) {
            return PendingApprovalLoad.Present(bodyTempRec)
        }
        // Mandatory 6-1/6-2 (round 14): the .recovery channel is
        // consulted on the body-present path too — round 13 consulted
        // it only in the Uncommitted-marker branch, so a Committed
        // marker bypassed a restricted recovery copy entirely, and a
        // recovery READ failure fell into the unrestricted return.
        // A restricted recovery copy for this operation upgrades the
        // record to restricted; an unreadable one is fail-closed.
        var recoveryNamesRecord = false
        when (val rec = readRecoveryResult(jobId)) {
            is ReadResult.Ok -> {
                if (rec.value.operationId == record.operationId) {
                    recoveryNamesRecord = true
                    if (rec.value.stateCheckOnly) {
                        return PendingApprovalLoad.Present(rec.value)
                    }
                }
            }
            ReadResult.Failed -> return PendingApprovalLoad.Unreadable
            ReadResult.Absent -> Unit
        }
        // Mandatory 5/11/12: this exact record's save reported failure
        // before any send — UNLESS durable committed evidence says the
        // save did commit, in which case the record may have been sent
        // and must come back Present for same-ID recovery. Mandatory 12:
        // committed evidence that cannot be READ is not a basis for the
        // known-unsent classification either.
        if (uncommitted != null && uncommitted.operationId == record.operationId) {
            return when {
                // Round 13 (mandatory 6): a RESTRICTED recovery copy
                // naming this operation outranks the unrestricted body —
                // the record comes back restricted. (Mandatory 13 is
                // guaranteed on the save side: a save that reports
                // failure has already revoked/neutralised its commit
                // evidence, so this pair is a committed save's shape.)
                committedFor(record.operationId) -> {
                    // Round 15 (optional 2): judged from the SINGLE
                    // recovery read above — a restricted copy for this
                    // operation already returned Present there, and an
                    // unreadable one already returned Unreadable, so no
                    // second read is consulted here (rounds 13/14
                    // re-read the channel and let a fresh read failure
                    // fall through to the unrestricted return).
                    PendingApprovalLoad.Present(record)
                }
                committed is ReadResult.Failed -> PendingApprovalLoad.Unreadable
                // Mandatory 12-3 (round 14): a surviving .recovery for
                // this operation proves its save reached the commit
                // point, so with the commit channels lost it is NOT
                // known-unsent — it stays suppressed, never erased as
                // unsent and never sent from this classification.
                recoveryNamesRecord -> PendingApprovalLoad.Unreadable
                else -> PendingApprovalLoad.FailedUnsent(record)
            }
        }
        // Mandatory 15 (round 7): the marker holds an UNCOMMITTED record
        // for a DIFFERENT operation than the body — a handover/crash
        // window combination. The body may only come back Present when
        // its own committed evidence proves it may have been sent (the
        // legitimate recovery of the earlier operation); otherwise the
        // combination is indeterminate and stays suppressed, never
        // sendable.
        if (uncommitted != null) {
            return if (committedFor(record.operationId)) PendingApprovalLoad.Present(record)
            else PendingApprovalLoad.Unreadable
        }
        if (marker is FailedMarker.Corrupt) {
            // Mandatory 6 (round 10): a marker that exists but cannot be
            // decoded may have held RESTRICTION information (a restricted
            // F: record whose bytes were damaged after it was persisted)
            // — that possibility cannot be excluded from the marker's
            // remains, so the unrestricted body + committed evidence
            // alone must not restore a resendable record. (Round 9 let
            // exactly this combination resurrect an operation whose
            // restriction had been persisted only in the marker.) The
            // committed channel still proves the operation may have been
            // sent, so it is not known-unsent either: it stays
            // suppressed.
            return PendingApprovalLoad.Unreadable
        }
        // Mandatory 13 (round 7): committed-marker evidence naming a
        // DIFFERENT operation does not vouch for this body (a truncated
        // "C:<partial>" publication is exactly this shape). Only the
        // dedicated committed channel for THIS operation can.
        if (marker is FailedMarker.Committed && marker.operationId != record.operationId) {
            return if (committedFor(record.operationId)) PendingApprovalLoad.Present(record)
            else PendingApprovalLoad.Unreadable
        }
        return PendingApprovalLoad.Present(record)
    }

    /**
     * Round 14 (mandatory 5): would [markRestricted]'s snapshot check
     * refuse [record] BECAUSE a readable channel names a DIFFERENT
     * operation? That specific refusal must abort the whole restriction
     * save in [saveInternal]: round 13 fixed the check inside
     * markRestricted, but its caller carried on, published the
     * restricted body, and then refreshed .recovery — replacing the
     * other operation's recovery copy the check had just identified.
     * Fault-based refusals (unreadable channels) are NOT reported here;
     * they are handled by the caller never refreshing .recovery on a
     * failed markRestricted.
     */
    private fun restrictionRefusedForOtherOperation(
        record: PendingApproval,
        carriedOps: Set<String> = emptySet(),
    ): Boolean {
        // Round 16 (mandatory 6): before judging, try to COMPLETE the
        // settlement of a confirmed settled pair for a DIFFERENT
        // operation (e.g. .cleared=X + .committed=X left behind while
        // X's other channels were deleted). Rounds 13–15 refused the
        // current operation's restriction save on that pair forever —
        // even after storage recovered — so the restriction was never
        // persisted and a restart restored the current operation
        // UNRESTRICTED. Settling X first (channels first, tombstone
        // last, only once confirmed gone) removes the refusal reason
        // without ever lifting it unconditionally: if X's evidence
        // cannot be confirmed gone, the checks below still see it and
        // still refuse.
        val clearedForSettle = (readClearedResult(record.jobId) as? ReadResult.Ok)?.value
        // Round 19 (mandatory 5): the settlement's own observations
        // are carried into this judgement (see settleConfirmedPair) —
        // evidence the settlement actually read must refuse this save
        // even when every read THIS function makes afterwards fails.
        var settleObservedOps: Set<String> = emptySet()
        var settleTargetGone = false
        var settlePairConfirmed = false
        if (clearedForSettle != null && clearedForSettle != record.operationId) {
            val settleOutcome = settleConfirmedPair(record.jobId, clearedForSettle)
            settleTargetGone = settleOutcome.targetEvidenceGone
            settlePairConfirmed = settleOutcome.pairConfirmed
            settleObservedOps = settleOutcome.observedOps
            // Round 23 (mandatory 6): a settlement THIS arbitration
            // completed is a confirmed-gone fact for the whole save
            // unit, whether or not the settled operation happens to
            // sit in this call's carried set.
            if (settleTargetGone) confirmedGoneOps += clearedForSettle
        }
        val markerSnap = readFailedMarker(record.jobId)
        // Round 26 (mandatory 5): the snapshot reads also record
        // whether each channel was ACTUALLY READ — the remnant
        // judgement below may only treat a channel as "not naming
        // the settled operation" when its read SUCCEEDED and
        // obtained different (or no) content; a failed read
        // collapsing to null is not that confirmation.
        val bodyRawSnap = readRaw(fileFor(record.jobId))
        val bodyOp = when (bodyRawSnap) {
            is ReadResult.Ok -> try {
                PendingApprovalRecord.decode(bodyRawSnap.value, record.jobId).operationId
            } catch (_: Exception) { null }
            else -> null
        }
        val bodyDecoded = bodyRawSnap is ReadResult.Ok && bodyOp != null
        if (bodyDecoded) noteBodyObtained(record.jobId, bodyOp!!)
        val tempSnapState = tempState(record.jobId)
        val tempOp = (tempSnapState as? TempState.Known)?.record?.operationId
        // Round 18 (mandatory 5): the committed / recovery channels
        // are read ONCE here and shared between namedOps and the
        // tombstone exception below — the same snapshot discipline as
        // markRestrictedDetailed (see evidenceGoneFromSnapshot).
        val committedSnap = readCommittedResult(record.jobId)
        val recoverySnap = readRecoveryResult(record.jobId)
        val sidecarSnap = readRestrictedResult(record.jobId)
        val sidecarOp =
            (sidecarSnap as? ReadResult.Ok)?.value?.operationId
        val namedOps = listOfNotNull(
            sidecarOp,
            bodyOp,
            tempOp,
            markerSnap.uncommittedRecord()?.operationId
                ?: (markerSnap as? FailedMarker.Committed)?.operationId
                ?: (markerSnap as? FailedMarker.Settled)?.operationId,
            (committedSnap as? ReadResult.Ok)?.value,
            // Round 15 (mandatory 6-3): a .cleared tombstone naming a
            // DIFFERENT operation blocks this restriction save only
            // while that operation still has live resurrection
            // evidence. A lone tombstone whose operation's commit /
            // recovery / marker evidence is all confirmed gone settles
            // nothing any more — the settled operation cannot
            // resurrect, so the tombstone must not permanently block
            // the CURRENT operation's restriction from being
            // persisted. "Do not hide the old operation's evidence" and
            // "let the current operation save" are both honoured:
            // whenever any channel still names the old operation, the
            // evidence is not gone and the refusal stands.
            // Round 18 (mandatory 5): the gone judgement is made from
            // the snapshots taken above (evidenceGoneFromSnapshot),
            // not by re-reading the channels mid-judgement.
            (readClearedResult(record.jobId) as? ReadResult.Ok)?.value
                ?.takeIf {
                    // Round 24 (mandatory 6): the confirmed-gone
                    // exclusion applies on the namedOps side too
                    // (clearedOpRefusesFromSnapshot).
                    clearedOpRefusesFromSnapshot(
                        it, committedSnap, recoverySnap, markerSnap)
                },
            (recoverySnap as? ReadResult.Ok)?.value?.operationId,
        )
        // Round 19 (mandatory 5): operations the pre-check settlement
        // OBSERVED while working (see settleConfirmedPair). Another
        // operation's evidence, once actually read during this save,
        // refuses it outright — a later read fault in this function
        // must not drop the fact. The settled operation itself is
        // carried only while its evidence is NOT confirmed gone,
        // mirroring the .cleared exception above.
        // Round 27 (mandatory 5): the confirmed-gone exclusion does
        // not apply to an operation obtained from a non-commit
        // channel during this save unit (otherChannelObtainedOps) —
        // evidenceGone never looked at those channels.
        val settleNamedOps = settleObservedOps.filter { op ->
            op != clearedForSettle || !settleTargetGone ||
                op in otherChannelObtainedOps
        }
        // Round 21 (mandatory 5): operation ids save() itself
        // obtained BEFORE the settlement stage (its initial marker,
        // its marker snapshot, its settled re-checks) are carried
        // into this judgement by the caller — evidence once obtained
        // inside one save is a fact for the whole save, and a read
        // fault striking only the arbitration reads must not drop it.
        // Round 22 (mandatory 6, reopened): EXCEPT an operation whose
        // evidence is CONFIRMED gone — by THIS judgement's own
        // settlement (settleTargetGone for the settled pair's
        // operation) or by a fresh all-channels gone check
        // (carriedOpEvidenceGone). Rounds 19–21 excluded the settled
        // operation from settleNamedOps but kept it in carriedOps,
        // so a settled pair the settlement itself had just cleaned
        // (C:X + .cleared=X, targetEvidenceGone=true) still refused
        // the current restriction save from the carried set. The
        // retention exclusion and the settlement exclusion are the
        // same condition — confirmed-gone evidence refuses nothing.
        // (A later arbitration whose own settlement no longer runs —
        // the pair is already cleaned — reaches the same exclusion
        // through the all-channels check, which is fail-closed: any
        // channel that cannot be read keeps the refusal.)
        // Round 23 (mandatories 5/6): the filter is shared with
        // markRestrictedDetailed (carriedOpsStillRefusing) — the
        // gone checks' own observations join the refusal judgement,
        // and a confirmed-gone exclusion survives into this save's
        // later arbitrations instead of dying with this call.
        // Round 25 (mandatories 5/6): a CONFIRMED settled pair
        // whose deletions failed leaves settled REMNANT behind
        // (.committed + .cleared naming the settled operation).
        // Round 24 let that remnant refuse the current operation's
        // restriction save forever — the settled operation has no
        // body, recovery copy or marker of its own in this snapshot
        // (the settlement confirmed the body is another operation's
        // before reaching its deletion stage), so it cannot
        // resurrect as Present, and the current save's own commit
        // refresh may replace the leftover .committed (the settled
        // exception in writeCommittedEvidence). The exclusion is
        // judged from THIS arbitration's snapshots: if any channel
        // other than .committed/.cleared names the settled
        // operation here, the refusal stands unchanged. An UNSETTLED
        // foreign operation is never excluded by this rule (its
        // pair was never confirmed).
        val markerSnapOp = markerSnap.uncommittedRecord()?.operationId
            ?: (markerSnap as? FailedMarker.Committed)?.operationId
            ?: (markerSnap as? FailedMarker.Settled)?.operationId
        // Round 26 (mandatories 5/6): the remnant exclusion now
        // requires, per channel, a SUCCESSFUL read that does not
        // name the settled operation (round 25 compared ids against
        // null, so a FAILED read of another channel also counted as
        // "not naming it" and excluded evidence this very save had
        // already obtained from that channel — e.g. a restricted
        // temp read by the pre-classification). It also stands on
        // a pair confirmation remembered from an EARLIER
        // arbitration of this save unit (confirmedSettledRemnantOps)
        // when this arbitration's own settlement could not re-read,
        // and it never applies to an operation obtained during this
        // save unit from a non-commit channel
        // (otherChannelObtainedOps). Surviving evidence actually
        // obtained by THIS snapshot revokes the remembered
        // confirmation.
        // Round 27 (mandatory 6): the remnant CANDIDATE no longer
        // depends on this arbitration's own fresh .cleared read.
        // Round 26 keyed the exclusion on clearedForSettle — the
        // value THIS call happened to re-read at its start — so
        // when exactly that read failed (null), a pair confirmation
        // the save unit had already established (and remembered in
        // confirmedSettledRemnantOps) was never consulted, the
        // remnant stayed a refusal reason, and the restriction save
        // was refused even though the arbitration's own snapshot
        // then re-obtained .cleared=X. A pair confirmation
        // remembered for the save unit supplies the candidate when
        // the fresh read fails; a fresh read that succeeds still
        // governs (and a different fresh value supersedes memory).
        val remnantCandidateOp = clearedForSettle
            ?: confirmedSettledRemnantOps.singleOrNull()
        if (remnantCandidateOp != null &&
            (markerSnapOp == remnantCandidateOp ||
                (recoverySnap as? ReadResult.Ok)?.value?.operationId == remnantCandidateOp ||
                bodyOp == remnantCandidateOp || tempOp == remnantCandidateOp ||
                sidecarOp == remnantCandidateOp)) {
            confirmedSettledRemnantOps -= remnantCandidateOp
        }
        val remnantOp = remnantCandidateOp?.takeIf {
            (settlePairConfirmed || it in confirmedSettledRemnantOps) &&
                !settleTargetGone &&
                it !in otherChannelObtainedOps &&
                (markerSnap is FailedMarker.Absent ||
                    (markerSnapOp != null && markerSnapOp != it)) &&
                // Round 27 (mandatory 5): the .recovery and
                // .restricted comparisons now follow the same
                // successful-read discipline as the marker / temp
                // channels — round 26 still compared the cast-to-Ok
                // id against the remnant op, so a FAILED read of
                // either channel (null id) counted as "does not
                // name it" and the exclusion passed over evidence
                // that may well stand in that channel. Only an
                // actually-read Absent, or an Ok naming a different
                // operation, confirms "not naming".
                (recoverySnap is ReadResult.Absent ||
                    (recoverySnap is ReadResult.Ok &&
                        recoverySnap.value.operationId != it)) &&
                (bodyRawSnap is ReadResult.Absent ||
                    (bodyDecoded && bodyOp != it) ||
                    (bodyObtainedOpByJob[record.jobId] != null &&
                        bodyObtainedOpByJob[record.jobId] != it)) &&
                (tempSnapState is TempState.Absent ||
                    (tempSnapState is TempState.Known && tempOp != it)) &&
                (sidecarSnap is ReadResult.Absent ||
                    (sidecarSnap is ReadResult.Ok &&
                        sidecarSnap.value.operationId != it))
        }
        val goneCheckObservedOps = mutableSetOf<String>()
        val goneCheckNonCommitObservedOps = mutableSetOf<String>()
        val effectiveCarriedOps = carriedOpsStillRefusing(
            record.jobId,
            if (remnantOp != null) carriedOps - remnantOp else carriedOps,
            settleTargetGone, clearedForSettle,
            goneCheckObservedOps, goneCheckNonCommitObservedOps)
        val judgedNamedOps =
            if (remnantOp != null) namedOps.filter { it != remnantOp } else namedOps
        val judgedSettleNamedOps =
            if (remnantOp != null) settleNamedOps.filter { it != remnantOp }
            else settleNamedOps
        // Round 27 (mandatory 5): evidence the gone checks run
        // AFTER the remnant decision obtain from a NON-PAIR channel
        // (recovery / marker / temp / sidecar / body) overturns the
        // exclusion — round 26 filtered the remnant op out of
        // goneCheckObservedOps unconditionally, so an X the
        // post-arbitration gone confirmation had just actually
        // obtained from .recovery stayed excluded and its
        // .committed could still be replaced. Obtains from the
        // pair's own .committed channel do not overturn: the
        // remnant premise is exactly that the pair's leftover
        // stands.
        val judgedGoneObservedOps = when {
            remnantOp == null -> goneCheckObservedOps
            remnantOp in goneCheckNonCommitObservedOps -> goneCheckObservedOps
            else -> goneCheckObservedOps.filter { it != remnantOp }
        }
        return (judgedNamedOps + judgedSettleNamedOps + judgedGoneObservedOps)
            .any { it != record.operationId } ||
            effectiveCarriedOps.any { it != record.operationId }
    }

    /**
     * Round 22 (mandatory 6): is [operationId]'s evidence CONFIRMED
     * gone from EVERY channel — commit files, recovery, marker,
     * temp, restriction sidecar and body? Any channel that still
     * names it, or that cannot be read right now, answers NO
     * (fail-closed), so evidence obtained earlier in a save keeps
     * refusing while there is any doubt; only a fully-read,
     * fully-absent state lifts a carried refusal. Used to align the
     * carriedOps retention exclusion with the settlement exclusion
     * in the restriction arbitrations.
     */
    private fun carriedOpEvidenceGone(
        jobId: String, operationId: String,
        observed: MutableSet<String>? = null,
        nonCommitObserved: MutableSet<String>? = null,
    ): Boolean {
        // Round 23 (mandatory 5): the [observed] collector is
        // propagated into EVERY channel this check reads — the
        // evidenceGone core (commit / recovery / marker, which
        // report through its own observed parameter) and the temp /
        // sidecar / body checks below. Round 22 called evidenceGone
        // WITHOUT a collector, so when this gone check was the one
        // acquisition that happened to succeed for ANOTHER
        // operation's evidence (e.g. it read .committed=B while
        // judging A), that fact was dropped on the floor and A's
        // restriction was published over B's evidence. An operation
        // id actually READ by this check is a fact for the whole
        // arbitration, exactly like the pre-classification's.
        // Round 27 (mandatory 5): [nonCommitObserved] is propagated
        // the same way — the temp / sidecar / body channels below
        // are not pair channels either, so operations obtained from
        // them join the same overturn set as evidenceGone's
        // recovery / marker obtains.
        if (!evidenceGone(jobId, operationId, observed, nonCommitObserved)) {
            return false
        }
        when (val t = tempState(jobId)) {
            is TempState.Known -> {
                observed?.add(t.record.operationId)
                nonCommitObserved?.add(t.record.operationId)
                if (t.record.operationId == operationId) return false
            }
            TempState.ReadFailed -> return false
            else -> Unit
        }
        when (val r = readRestrictedResult(jobId)) {
            is ReadResult.Ok -> {
                observed?.add(r.value.operationId)
                nonCommitObserved?.add(r.value.operationId)
                if (r.value.operationId == operationId) return false
            }
            ReadResult.Failed -> return false
            ReadResult.Absent -> Unit
        }
        when (val raw = readRaw(fileFor(jobId))) {
            is ReadResult.Ok -> {
                val bodyOp = try {
                    PendingApprovalRecord.decode(raw.value, jobId).operationId
                } catch (_: Exception) { return false }
                observed?.add(bodyOp)
                nonCommitObserved?.add(bodyOp)
                if (bodyOp == operationId) return false
            }
            ReadResult.Failed -> return false
            ReadResult.Absent -> Unit
        }
        return true
    }

    /**
     * Round 26 (mandatory 5): operations ACTUALLY OBTAINED during
     * the current save unit from a channel OTHER than the commit
     * pair channels (.committed / .cleared) — the temp channel
     * ([tempState]), the recovery channel ([readRecoveryResult])
     * and the restriction sidecar ([readRestrictedResult]) report
     * into it on every successful read. The settled-remnant
     * exclusion (round 25) must never exclude an operation in this
     * set: round 25's exclusion subtracted the remnant operation
     * from every carried set regardless of source, so evidence a
     * pre-classification had actually obtained from the temp
     * channel (e.g. a restricted `.new=X`) was excluded together
     * with the remnant and the current save then replaced that
     * temp, destroying the other operation's restriction evidence.
     * Reset at the start of each save() (the save unit), like
     * [confirmedGoneOps]; a markRestricted() fallback after the
     * save reuses it.
     */
    private val otherChannelObtainedOps = mutableSetOf<String>()

    /**
     * Round 26 (mandatory 6): operations whose SETTLED PAIR a
     * settlement in the current save unit has CONFIRMED
     * ([SettleOutcome.pairConfirmed]), remembered across the
     * arbitrations of the save unit exactly like [confirmedGoneOps].
     * Round 25 kept the confirmation in each arbitration's LOCAL
     * settlePairConfirmed variable: when the pre-check arbitration
     * confirmed the pair (but its deletions failed, so the leftover
     * is settled remnant) and the internal arbitration's own
     * settlement then failed to re-read (a body read fault), the
     * confirmation was lost and the remnant refused the restriction
     * save again. The remembered confirmation is revoked only when
     * a later arbitration's snapshot actually OBTAINS surviving
     * evidence for the operation from another channel (the remnant
     * judgement's channel checks failing on obtained content, not
     * on a read fault).
     */
    private val confirmedSettledRemnantOps = mutableSetOf<String>()

    /**
     * Round 26 (mandatory 6): the operation the BODY channel was
     * actually obtained as, per job, during the current save unit.
     * The remnant judgement's body check may stand on this fact
     * when the current snapshot's body read fails: the pre-check
     * arbitration's settlement and snapshot both obtained body=A
     * before the internal arbitration's body reads failed, and a
     * read failure is not evidence that the body changed. Reset
     * at the start of each save(), like the other save-unit facts.
     */
    private val bodyObtainedOpByJob = mutableMapOf<String, String>()
    private fun noteBodyObtained(jobId: String, operationId: String) {
        bodyObtainedOpByJob[jobId] = operationId
    }

    /**
     * Round 23 (mandatory 6): operations whose evidence a gone check
     * in the CURRENT save unit has CONFIRMED gone. Round 22 kept the
     * exclusion in each arbitration's local effectiveCarriedOps, so
     * a settlement completed in the pre-check (pair cleaned,
     * targetEvidenceGone=true) was forgotten by the internal and
     * post arbitrations: the .cleared tombstone was already deleted,
     * their fresh gone check could no longer reproduce the
     * settlement, and one transient body-read fault revived the
     * settled operation as a refusal reason. The set is reset at
     * the start of each save() (the save unit) and shared by every
     * arbitration that save runs — including a markRestricted()
     * fallback the holder runs right after a refused save() on the
     * same store. It is an EXCLUSION memory only: the moment a
     * later check actually READS surviving evidence for the
     * operation again, that fresh fact wins and the operation is
     * removed from the set (see [carriedOpsStillRefusing]).
     */
    private val confirmedGoneOps = mutableSetOf<String>()

    /**
     * Round 23 (mandatories 5/6): the carried-operations filter
     * shared by both restriction arbitrations. An operation is
     * filtered OUT (it refuses nothing) when its evidence is
     * confirmed gone — by this arbitration's own settlement, by a
     * fresh all-channels gone check, or by an EARLIER arbitration
     * of the same save unit ([confirmedGoneOps]) whose confirmation
     * a later check merely fails to reproduce (a read fault is not
     * surviving evidence). It is kept IN when the fresh gone check
     * actually OBTAINED surviving evidence for it (its id appears
     * in the check's own observed set): newly obtained evidence
     * outranks the remembered exclusion. Every operation id the
     * gone checks obtain — for ANY operation — is merged into
     * [observedOut], so evidence a gone check read reaches the
     * caller's refusal judgement (round 23, mandatory 5).
     */
    private fun carriedOpsStillRefusing(
        jobId: String,
        carriedOps: Set<String>,
        settleTargetGone: Boolean,
        clearedForSettle: String?,
        observedOut: MutableSet<String>,
        nonCommitObservedOut: MutableSet<String>? = null,
    ): List<String> = carriedOps.filter { op ->
        // Round 27 (mandatory 5): neither the settlement's
        // target-gone exclusion nor a remembered confirmed-gone
        // exclusion applies to an operation this save unit has
        // ACTUALLY OBTAINED from a non-commit channel (a restricted
        // temp or sidecar — see otherChannelObtainedOps). Round 26
        // applied otherChannelObtainedOps only to the remnant
        // judgement, so when a settled X's .committed deletion
        // SUCCEEDED, evidenceGone(X) confirmed it gone and this
        // filter excluded X unconditionally — while the restricted
        // temp of X the pre-classification had obtained was then
        // replaced by the current save and lost. evidenceGone does
        // not look at the temp / sidecar channels, so its
        // confirmation cannot speak for evidence held there.
        if (settleTargetGone && op == clearedForSettle &&
            op !in otherChannelObtainedOps) {
            confirmedGoneOps += op
            return@filter false
        }
        val goneObserved = mutableSetOf<String>()
        val goneNonCommitObserved = mutableSetOf<String>()
        val goneNow = carriedOpEvidenceGone(
            jobId, op, goneObserved, goneNonCommitObserved)
        observedOut += goneObserved
        nonCommitObservedOut?.let { it += goneNonCommitObserved }
        when {
            goneNow -> {
                confirmedGoneOps += op
                false
            }
            goneObserved.contains(op) -> {
                // Fresh surviving evidence for this operation was
                // actually read: it refuses again, and the remembered
                // exclusion is revoked.
                confirmedGoneOps -= op
                true
            }
            op in confirmedGoneOps && op !in otherChannelObtainedOps -> false
            else -> true
        }
    }

    /**
     * Round 24 (mandatory 6): does the `.cleared` tombstone's
     * operation refuse from the namedOps side, judged from ONE
     * arbitration snapshot? Rounds 15–23 applied the
     * confirmed-gone exclusion only to the carriedOps side
     * ([carriedOpsStillRefusing]): when the tombstone's own
     * deletion had failed, the snapshot judgement
     * ([evidenceGoneFromSnapshot]) re-added the operation to
     * namedOps whenever a snapshot channel merely FAILED to read
     * (e.g. the recovery copy) — even though this same save unit
     * had already CONFIRMED the operation's evidence gone
     * ([confirmedGoneOps]) and the snapshot obtained no surviving
     * evidence for it at all. The distinction is the same one
     * carriedOpsStillRefusing makes: a read FAILURE is not
     * surviving evidence, and only evidence actually OBTAINED in
     * this snapshot (a channel that reads as the operation) revives
     * the refusal — and revokes the remembered exclusion.
     */
    private fun clearedOpRefusesFromSnapshot(
        clearedOp: String,
        committedSnap: ReadResult<String>,
        recoverySnap: ReadResult<PendingApproval>,
        markerSnap: FailedMarker,
    ): Boolean {
        if (markerSnap is FailedMarker.Corrupt ||
            markerSnap is FailedMarker.ReadFailed) return false
        if (evidenceGoneFromSnapshot(
                committedSnap, recoverySnap, markerSnap, clearedOp)) return false
        if (clearedOp in confirmedGoneOps) {
            val freshSurvivingEvidence =
                (committedSnap is ReadResult.Ok && committedSnap.value == clearedOp) ||
                    (recoverySnap is ReadResult.Ok &&
                        recoverySnap.value.operationId == clearedOp) ||
                    (markerSnap.uncommittedRecord()?.operationId == clearedOp) ||
                    ((markerSnap as? FailedMarker.Committed)?.operationId == clearedOp) ||
                    ((markerSnap as? FailedMarker.Settled)?.operationId == clearedOp)
            if (!freshSurvivingEvidence) return false
            // Surviving evidence for this operation was actually
            // obtained again: the remembered exclusion is revoked.
            confirmedGoneOps -= clearedOp
        }
        return true
    }

    /**
     * Round 16 (mandatory 5): the outcome of a restriction persist is
     * TRI-STATE for internal callers. [RefusedOtherOperation] means the
     * snapshot check CONFIRMED another operation's evidence — a fact
     * the caller (saveInternal) must carry for the rest of THAT save:
     * rounds 13–15 reported it only as `false` and the caller then
     * re-derived the refusal from a fresh restrictionRefused… read,
     * so when that re-read failed the refusal was overturned and the
     * restricted record was published over the other operation's
     * evidence anyway. A refusal confirmed once inside one save is
     * final for that save, independent of any later re-read.
     */
    private enum class MarkRestrictedOutcome { Durable, RefusedOtherOperation, Failed }

    override fun markRestricted(record: PendingApproval): Boolean =
        markRestrictedDetailed(record) == MarkRestrictedOutcome.Durable

    private fun markRestrictedDetailed(
        record: PendingApproval,
        carriedOps: Set<String> = emptySet(),
    ): MarkRestrictedOutcome {
        if (record.jobId.isBlank() || record.operationId.isBlank()) {
            return MarkRestrictedOutcome.Failed
        }
        // Round 16 (mandatory 6): a confirmed settled pair for another
        // operation gets its settlement completed first, exactly as in
        // restrictionRefusedForOtherOperation — otherwise that pair
        // would refuse this restriction forever.
        // Round 19 (mandatory 5): the settlement's observations are
        // merged into the snapshot judgement below, exactly as in
        // restrictionRefusedForOtherOperation — evidence the
        // settlement actually read (e.g. its evidenceGone fallback
        // obtaining .recovery=B after the .cleared re-confirmation
        // failed) must refuse this save even when the snapshot reads
        // below then fail on the same channels.
        val clearedForSettle = (readClearedResult(record.jobId) as? ReadResult.Ok)?.value
        var settleObservedOps: Set<String> = emptySet()
        var settleTargetGone = false
        var settlePairConfirmed = false
        if (clearedForSettle != null && clearedForSettle != record.operationId) {
            val settleOutcome = settleConfirmedPair(record.jobId, clearedForSettle)
            settleTargetGone = settleOutcome.targetEvidenceGone
            settlePairConfirmed = settleOutcome.pairConfirmed
            settleObservedOps = settleOutcome.observedOps
            // Round 23 (mandatory 6): a settlement THIS arbitration
            // completed is a confirmed-gone fact for the whole save
            // unit, whether or not the settled operation happens to
            // sit in this call's carried set.
            if (settleTargetGone) confirmedGoneOps += clearedForSettle
        }
        // Mandatory 5-1 (round 11): this is the FALLBACK path taken after
        // save() refused a restriction update — it must uphold the same
        // guarantee. The sidecar is replaced by rename BEFORE any ID
        // check in the code below, so the check has to happen FIRST:
        // if ANY readable evidence channel names a DIFFERENT operation,
        // writing this restriction would hide that operation's evidence
        // (its body may be unreadable or already lost, in which case
        // load() would return this restriction instead of its record).
        // An unreadable sidecar is likewise never overwritten blindly.
        run {
            // Mandatory 5 (round 13): the pre-check reads every channel
            // EXACTLY ONCE and completes BOTH the fault judgement and
            // the operation-id judgement from that single snapshot per
            // channel. Rounds 11/12 read each channel twice (once for
            // the fault check, once for id collection), so a read that
            // failed ONLY during id collection silently dropped that
            // channel's evidence out of namedOps and the check passed
            // over another operation's faulted evidence. Explicit
            // refusal conditions now also include a body that reads but
            // does not DECODE, and a Corrupt marker (whose operation is
            // unknowable). Nothing is published — neither the sidecar
            // nor the .recovery replacement below — until this snapshot
            // check has passed completely.
            // Round 17 (mandatory 5): every channel is read exactly
            // once and BOTH judgements are completed from the full
            // snapshot — a channel's read FAULT no longer returns
            // Failed on the spot. Rounds 13–16 judged the faults
            // first and the operation ids last, so evidence that WAS
            // obtained (e.g. .recovery=B read successfully) was
            // thrown away when a LATER channel's read failed (e.g.
            // the body): the outcome degraded to a plain Failed, and
            // the caller's post-check re-read — failing again on
            // .recovery — then published the restricted F:A over B's
            // evidence. Obtained evidence of another operation is a
            // fact for the rest of this save: if any channel that was
            // actually read names a different operation, the outcome
            // is RefusedOtherOperation regardless of other channels'
            // faults; only when no such evidence was obtained does a
            // fault make the outcome a plain Failed.
            var snapshotFault = false
            val existingSidecar = readRestrictedResult(record.jobId)
            if (existingSidecar is ReadResult.Failed) snapshotFault = true
            val markerSnap = readFailedMarker(record.jobId)
            if (markerSnap is FailedMarker.ReadFailed) snapshotFault = true
            if (markerSnap is FailedMarker.Corrupt) snapshotFault = true
            val committedSnap = readCommittedResult(record.jobId)
            if (committedSnap is ReadResult.Failed) snapshotFault = true
            val clearedSnap = readClearedResult(record.jobId)
            if (clearedSnap is ReadResult.Failed) snapshotFault = true
            val recoverySnap = readRecoveryResult(record.jobId)
            if (recoverySnap is ReadResult.Failed) snapshotFault = true
            val bodySnap = readRaw(fileFor(record.jobId))
            if (bodySnap is ReadResult.Failed) snapshotFault = true
            val bodyOp = when (bodySnap) {
                is ReadResult.Ok -> try {
                    PendingApprovalRecord.decode(bodySnap.value, record.jobId).operationId
                } catch (_: Exception) { snapshotFault = true; null }
                else -> null
            }
            if (bodyOp != null) noteBodyObtained(record.jobId, bodyOp)
            var tempOtherOp = false
            var tempSnapOp: String? = null
            // Round 26 (mandatory 5): whether the temp channel was
            // ACTUALLY READ (Known or Absent) — a ReadFailed /
            // DecodeFailed temp does not confirm "not naming" for
            // the remnant judgement below.
            var tempSnapConfirmed = false
            when (val ts = tempState(record.jobId)) {
                TempState.ReadFailed, TempState.DecodeFailed -> snapshotFault = true
                is TempState.Known -> {
                    tempSnapConfirmed = true
                    tempSnapOp = ts.record.operationId
                    if (ts.record.operationId != record.operationId) tempOtherOp = true
                }
                TempState.Absent -> tempSnapConfirmed = true
            }
            val namedOps = listOfNotNull(
                (existingSidecar as? ReadResult.Ok)?.value?.operationId,
                bodyOp,
                markerSnap.uncommittedRecord()?.operationId
                    ?: (markerSnap as? FailedMarker.Committed)?.operationId
                    ?: (markerSnap as? FailedMarker.Settled)?.operationId,
                (committedSnap as? ReadResult.Ok)?.value,
                // Round 15 (mandatory 6-3): same tombstone exception as
                // restrictionRefusedForOtherOperation — a .cleared whose
                // operation has no resurrection evidence left does not
                // refuse the current operation's restriction.
                // Round 18 (mandatory 5): judged from THIS snapshot
                // (evidenceGoneFromSnapshot), never by re-reading the
                // channels mid-judgement — a re-read that recovered
                // another operation's evidence used to drop that fact
                // on the floor (the Boolean only answered for the
                // tombstone's own operation), so the refusal was lost.
                (clearedSnap as? ReadResult.Ok)?.value
                    ?.takeIf {
                        // Round 24 (mandatory 6): the confirmed-gone
                        // exclusion applies on the namedOps side too
                        // (clearedOpRefusesFromSnapshot) — a snapshot
                        // read failure alone must not revive a
                        // settled operation whose .cleared deletion
                        // merely failed.
                        clearedOpRefusesFromSnapshot(
                            it, committedSnap, recoverySnap, markerSnap)
                    },
                (recoverySnap as? ReadResult.Ok)?.value?.operationId,
            )
            // Round 19 (mandatory 5): the pre-check settlement's
            // observations join the refusal judgement (see
            // settleConfirmedPair) — another operation's evidence the
            // settlement actually read refuses this save even when
            // the snapshot above failed on the same channels; the
            // settled operation itself counts only while its evidence
            // is not confirmed gone.
            // Round 27 (mandatory 5): the confirmed-gone exclusion
            // does not apply to an operation obtained from a
            // non-commit channel during this save unit
            // (otherChannelObtainedOps).
            val settleNamedOps = settleObservedOps.filter { op ->
                op != clearedForSettle || !settleTargetGone ||
                    op in otherChannelObtainedOps
            }
            // Round 21 (mandatory 5): evidence save() obtained
            // before this call (carriedOps) refuses here too, as a
            // confirmed other-operation refusal — not a plain fault —
            // so the caller carries it for the rest of the save.
            // Round 22 (mandatory 6, reopened): the same
            // confirmed-gone exclusion as
            // restrictionRefusedForOtherOperation — an operation
            // whose evidence is confirmed gone (by this call's
            // settlement, or by the fail-closed all-channels check)
            // does not refuse from carriedOps either.
            // Round 23 (mandatories 5/6): shared filter, as in
            // restrictionRefusedForOtherOperation — the gone checks'
            // observations refuse here too, and confirmed-gone
            // exclusions are remembered for the rest of the save.
            // Round 25 (mandatories 5/6): the settled-remnant
            // exclusion, judged from THIS snapshot exactly as in
            // restrictionRefusedForOtherOperation — a confirmed
            // settled pair whose deletions failed does not refuse
            // here either, while any other channel naming the
            // settled operation in this snapshot keeps the refusal.
            val markerSnapOp = markerSnap.uncommittedRecord()?.operationId
                ?: (markerSnap as? FailedMarker.Committed)?.operationId
                ?: (markerSnap as? FailedMarker.Settled)?.operationId
            // Round 26 (mandatories 5/6): the same channel-success
            // discipline and save-unit memories as in
            // restrictionRefusedForOtherOperation — a failed read
            // (null id) is not a "does not name it" confirmation, a
            // pair confirmation from an earlier arbitration of this
            // save unit stands, and an operation obtained from a
            // non-commit channel during this save unit is never
            // excluded. Obtained surviving evidence revokes the
            // remembered confirmation.
            // Round 27 (mandatory 6): the remnant candidate comes
            // from the save unit's remembered pair confirmations
            // when this call's own fresh .cleared read failed, as
            // in restrictionRefusedForOtherOperation.
            // Round 27 (mandatory 5): the .recovery / .restricted
            // comparisons require a successful read, as there.
            val remnantCandidateOp = clearedForSettle
                ?: confirmedSettledRemnantOps.singleOrNull()
            if (remnantCandidateOp != null &&
                (markerSnapOp == remnantCandidateOp ||
                    (recoverySnap as? ReadResult.Ok)?.value?.operationId == remnantCandidateOp ||
                    bodyOp == remnantCandidateOp || tempSnapOp == remnantCandidateOp ||
                    (existingSidecar as? ReadResult.Ok)?.value?.operationId == remnantCandidateOp)) {
                confirmedSettledRemnantOps -= remnantCandidateOp
            }
            val remnantOp = remnantCandidateOp?.takeIf {
                (settlePairConfirmed || it in confirmedSettledRemnantOps) &&
                    !settleTargetGone &&
                    it !in otherChannelObtainedOps &&
                    (markerSnap is FailedMarker.Absent ||
                        (markerSnapOp != null && markerSnapOp != it)) &&
                    (recoverySnap is ReadResult.Absent ||
                        (recoverySnap is ReadResult.Ok &&
                            recoverySnap.value.operationId != it)) &&
                    (bodySnap is ReadResult.Absent ||
                        (bodyOp != null && bodyOp != it) ||
                        (bodyObtainedOpByJob[record.jobId] != null &&
                            bodyObtainedOpByJob[record.jobId] != it)) &&
                    (tempSnapConfirmed && tempSnapOp != it) &&
                    (existingSidecar is ReadResult.Absent ||
                        (existingSidecar is ReadResult.Ok &&
                            existingSidecar.value.operationId != it))
            }
            val goneCheckObservedOps = mutableSetOf<String>()
            val goneCheckNonCommitObservedOps = mutableSetOf<String>()
            val effectiveCarriedOps = carriedOpsStillRefusing(
                record.jobId,
                if (remnantOp != null) carriedOps - remnantOp else carriedOps,
                settleTargetGone, clearedForSettle,
                goneCheckObservedOps, goneCheckNonCommitObservedOps)
            val judgedNamedOps =
                if (remnantOp != null) namedOps.filter { it != remnantOp } else namedOps
            val judgedSettleNamedOps =
                if (remnantOp != null) settleNamedOps.filter { it != remnantOp }
                else settleNamedOps
            // Round 27 (mandatory 5): non-pair-channel evidence the
            // gone checks obtained after the remnant decision
            // overturns the exclusion, as in
            // restrictionRefusedForOtherOperation.
            val judgedGoneObservedOps = when {
                remnantOp == null -> goneCheckObservedOps
                remnantOp in goneCheckNonCommitObservedOps -> goneCheckObservedOps
                else -> goneCheckObservedOps.filter { it != remnantOp }
            }
            val refusingOps = (
                judgedNamedOps + judgedSettleNamedOps + judgedGoneObservedOps +
                    effectiveCarriedOps +
                    listOfNotNull(tempSnapOp.takeIf {
                        tempOtherOp && tempSnapOp != remnantOp }))
                .filter { it != record.operationId }
            if (refusingOps.isNotEmpty()) {
                // Round 27 (mandatory 6, regression): when this
                // arbitration's own MARKER acquisition failed
                // (ReadFailed) and the ONLY refusal reasons are
                // settled-remnant operations whose pair this save
                // unit has already confirmed, the refusal is not
                // confirmed either — the marker fault prevented the
                // remnant judgement from completing, exactly the
                // shape the baseline treated as a plain Failed and
                // let the post-arbitration re-judge on recovered
                // reads. Round 26 turned that shape into an
                // immediate RefusedOtherOperation (the settled op
                // re-entered through the carried set), so the
                // post-arbitration was never reached. A refusal
                // backed by evidence actually OBTAINED in this
                // snapshot (any refusing op that is not such a
                // remnant candidate) still refuses outright, and
                // newly obtained surviving evidence still revokes
                // the remembered confirmation above.
                if (markerSnap is FailedMarker.ReadFailed &&
                    refusingOps.all {
                        it == clearedForSettle || it == remnantCandidateOp ||
                            it in confirmedSettledRemnantOps
                    }) {
                    return MarkRestrictedOutcome.Failed
                }
                return MarkRestrictedOutcome.RefusedOtherOperation
            }
            if (snapshotFault) return MarkRestrictedOutcome.Failed
        }
        val restricted = record.copy(stateCheckOnly = true)
        // Best effort: keep the recovery copy restricted too, so a stale
        // unrestricted .recovery can never outlive this restriction if
        // the sidecar is later lost (mandatory 6, round 12).
        writeRecoveryEvidence(restricted)
        val bytes = PendingApprovalRecord.encode(restricted)
        val file = restrictedFile(record.jobId)
        val durable = try {
            // Atomic replace first (temp + verify + rename): replacing an
            // already-persisted sidecar can then never truncate it
            // (mandatory 6-2 — a re-write during a fault must not lose a
            // restriction that was already durable).
            val temp = File(file.path + ".new")
            if (!writeOp(temp, bytes)) {
                deleteOp(temp)
                return MarkRestrictedOutcome.Failed
            }
            val verified = try { readOp(temp).contentEquals(bytes) } catch (_: Exception) { false }
            if (verified && renameOp(temp, file)) {
                val now = readRestrictedResult(record.jobId)
                return if (now is ReadResult.Ok && now.value.operationId == record.operationId)
                    MarkRestrictedOutcome.Durable else MarkRestrictedOutcome.Failed
            }
            deleteOp(temp)
            when (val existing = readRestrictedResult(record.jobId)) {
                // Already durable for this operation: do not touch it.
                is ReadResult.Ok -> existing.value.operationId == record.operationId
                // Nothing to lose: fall back to a plain direct write (the
                // channel that works even when the rename path is broken).
                ReadResult.Absent -> {
                    if (!writeOp(file, bytes)) return MarkRestrictedOutcome.Failed
                    val now = readRestrictedResult(record.jobId)
                    now is ReadResult.Ok && now.value.operationId == record.operationId
                }
                // A sidecar exists but is unreadable: overwriting it could
                // destroy the only copy of a restriction. Fail closed.
                ReadResult.Failed -> false
            }
        } catch (_: Exception) { false }
        return if (durable) MarkRestrictedOutcome.Durable else MarkRestrictedOutcome.Failed
    }

    /**
     * Removes a provably-unsent prior operation's evidence in an order
     * whose EVERY intermediate state is safe (mandatory 15, round 7): the
     * BODY is deleted first, while the F: marker still classifies it as
     * known-unsent; only once the body is verified gone is the marker
     * dropped. There is no snapshot/restore step whose failure could pair
     * an unsent body with another operation's marker — if the body cannot
     * be deleted, the handover aborts with the prior evidence untouched.
     * A marker deletion that fails after the body is gone is harmless:
     * the new save's own marker write replaces it atomically, and every
     * state before that write is still FailedUnsent(prior) or None.
     */
    private fun retireUnsent(jobId: String, operationId: String): Boolean {
        val path = fileFor(jobId)
        // Round 15 (mandatory 5-2): re-verify the commit and recovery
        // channels at retirement time, exactly as eraseUnsent does.
        // deleteCommittedEvidence below deletes this operation's
        // .recovery copy along with its .committed file; if the
        // classification that brought us here was taken while the body
        // could not be read (the mandatory 12-3 shape), a surviving
        // .recovery proves the operation may have been sent, and
        // retiring it here would destroy that proof BEFORE a
        // restriction save's own other-operation check ever runs.
        // The failed-save tombstone exception is the same as in
        // eraseUnsent: a tombstone naming this operation proves its
        // save failed (round 15 writes the recovery copy BEFORE the
        // commit channels, so a failed save legitimately leaves one),
        // and its remnants are residue to delete, not proof of a send.
        val retireProof =
            (readFailedSaveResult(jobId) as? ReadResult.Ok)?.value == operationId
        when (val c = readCommittedResult(jobId)) {
            is ReadResult.Ok -> if (c.value == operationId && !retireProof) return false
            ReadResult.Failed -> return false
            ReadResult.Absent -> Unit
        }
        when (val r = readRecoveryResult(jobId)) {
            is ReadResult.Ok -> if (r.value.operationId == operationId && !retireProof) return false
            ReadResult.Failed -> return false
            ReadResult.Absent -> Unit
        }
        // Mandatory 15 (round 8): the marker is dropped ONLY after the
        // body is confirmed gone. An open fault on the body is Failed —
        // never Absent — so a transient fault can no longer skip the
        // deletion and strip the unsent marker off a surviving body.
        if (readRaw(path) !is ReadResult.Absent) {
            if (!gone(path)) return false
        }
        // Mandatory 11 (round 9): the temp's disposal result is checked
        // BEFORE the unsent marker is dropped. Deleting the marker first
        // and leaving a (possibly partial) temp behind would strand the
        // temp with no evidence pointing at it — exactly the permanent
        // suppression / lost-evidence window the round-8 shape had.
        if (!deleteTempFor(jobId, operationId)) return false
        // Round 16 (mandatories 13/21): the failed-save tombstone is
        // dropped ONLY once the resurrection evidence (.committed,
        // .recovery, and the C: marker channel) is CONFIRMED gone by a
        // fresh read. Rounds 13–15 deleted the tombstone on the
        // strength of the deletion ATTEMPTS (deleteCommittedEvidence
        // returns nothing), so when both evidence deletions failed but
        // the tombstone deletion succeeded, the failed save's remnants
        // (.committed + .recovery, no tombstone) reclassified as
        // Present on the next load and an operation the user was told
        // was never sent could be auto-sent. If the evidence is not
        // confirmed gone — including when a confirming read FAILS —
        // the retirement aborts with the tombstone intact.
        deleteCommittedEvidence(jobId, operationId)
        deleteFailedMarker(jobId, operationId)
        if (!evidenceGone(jobId, operationId)) return false
        deleteFailedSaveTombstone(jobId, operationId)
        val sidecar = readRestrictedResult(jobId)
        if (sidecar is ReadResult.Ok && sidecar.value.operationId == operationId) {
            deleteOp(restrictedFile(jobId))
        }
        deleteClearedIfSafe(jobId)
        return true
    }

    /**
     * Mandatory 14 (round 7): an S: settled marker protects a settled
     * operation's leftover body. When a NEW operation's save arrives,
     * first try to COMPLETE that cleanup with the (possibly recovered)
     * storage: if the body can be deleted and verified gone, the settled
     * evidence is dropped and the new operation may proceed. While the
     * body remains, the save is refused and the S: protection stands.
     * Returns false only when the save must be refused.
     */
    private fun clearSettledRemnant(jobId: String, settledOp: String, newOp: String): Boolean {
        if (settledOp == newOp) return true
        val path = fileFor(jobId)
        val bodyRaw = readRaw(path)
        if (bodyRaw is ReadResult.Absent) {
            // Mandatory 18 (round 12): same principle as the body-present
            // path — commit evidence first, the S: settled evidence only
            // once that is confirmed gone, .cleared only for its own
            // operation once its evidence is gone.
            deleteCommittedEvidence(jobId, settledOp)
            deleteFailedMarkerGuardingSettled(jobId, settledOp)
            deleteClearedIfSafe(jobId)
            return true
        }
        val bodyOp = if (bodyRaw is ReadResult.Ok) {
            try { PendingApprovalRecord.decode(bodyRaw.value, jobId).operationId }
            catch (_: Exception) { null }
        } else null
        // A body belonging to a different operation is not the settled
        // remnant; the S: marker is stale for it and load() arbitrates.
        if (bodyOp != null && bodyOp != settledOp) return true
        // Mandatory 14 (round 8): "gone" means deleted or CONFIRMED
        // absent via the existence oracle — an open fault on the body
        // (Failed) with a failed deletion keeps the S: protection.
        if (gone(path)) {
            deleteCommittedEvidence(jobId, settledOp)
            deleteFailedMarkerGuardingSettled(jobId, settledOp)
            deleteClearedIfSafe(jobId)
            val sidecar = readRestrictedResult(jobId)
            if (sidecar is ReadResult.Ok && sidecar.value.operationId == settledOp) {
                deleteOp(restrictedFile(jobId))
            }
            return true
        }
        return false
    }

    override fun save(record: PendingApproval): Boolean {
        if (record.jobId.isBlank() || record.operationId.isBlank()) return false
        // Round 23 (mandatory 6): a new save is a new save unit —
        // confirmed-gone exclusions remembered from a previous save
        // do not carry into it. (A markRestricted() fallback after
        // THIS save reuses the set; see confirmedGoneOps.)
        confirmedGoneOps.clear()
        // Round 26 (mandatories 5/6): the same save-unit reset for
        // the settled-pair confirmations and the other-channel
        // obtained facts.
        confirmedSettledRemnantOps.clear()
        otherChannelObtainedOps.clear()
        bodyObtainedOpByJob.clear()
        // Mandatory 14 (round 7): S:-protected settled remnant — complete
        // its cleanup if storage allows, refuse while the body remains.
        val initialMarker = readFailedMarker(record.jobId)
        // Round 21 (mandatory 5): SAVE-SCOPED evidence retention.
        // Every operation id THIS save obtains from an evidence
        // channel — starting with the initial marker here, the marker
        // snapshot below, and the settled re-checks further down — is
        // collected into [carriedOps] and handed to saveInternal,
        // whose arbitrations (pre-check / internal / post-check) must
        // honour it in their refusal judgements. Rounds 19/20 carried
        // only the SETTLEMENT stage's observations; evidence obtained
        // before that stage (a complete restricted F:B read at the
        // very start of the save) was lost when a read fault struck
        // exactly the arbitration reads (the review's reads #6–#11),
        // and the restriction for A was published over B's evidence.
        // An id is removed again only when this save itself PROVES
        // the evidence gone (a successful retireUnsent below, whose
        // own re-verifications confirm the channels no longer name
        // it) — a mere failure to re-read it never removes it.
        val carriedOps = mutableSetOf<String>()
        // Round 22 (mandatory 5): evidence obtained by the
        // pre-classification load() is kept in its OWN set: the
        // marker-channel retainAll below may drop marker evidence a
        // successful final marker read proves gone, but it must not
        // drop evidence load() obtained from OTHER channels (temp /
        // committed / recovery) — those channels are exactly the ones
        // whose arbitration re-reads may fail.
        val loadCarriedOps = mutableSetOf<String>()
        fun collectMarkerEvidence(marker: FailedMarker) {
            when (marker) {
                is FailedMarker.Uncommitted -> carriedOps += marker.record.operationId
                is FailedMarker.Committed -> carriedOps += marker.operationId
                is FailedMarker.Settled -> carriedOps += marker.operationId
                else -> Unit
            }
        }
        collectMarkerEvidence(initialMarker)
        if (initialMarker is FailedMarker.Settled &&
            !clearSettledRemnant(record.jobId, initialMarker.operationId, record.operationId)) {
            return false
        }
        // Mandatory 5/6/9 (round 7): classify the prior state through
        // load() itself before touching anything. Anything indeterminate
        // (Unreadable — e.g. the prior marker AND body both unreadable,
        // or restriction/settled evidence that cannot be read) refuses
        // the new save untouched: prior evidence is never overwritten on
        // a guess.
        // Snapshot ONLY the prior marker bytes (a single file, replaced
        // atomically by the marker channel), taken BEFORE any retirement
        // below. If the new save fails before its commit point, restoring
        // this one file re-establishes the prior classification for
        // whatever body the atomic rename left in place — the body
        // itself is never rewritten by hand, so no mismatched
        // body/marker pair can be manufactured here (mandatory 15).
        // Restriction saves are exempt from the restore: their marker
        // evidence IS the restriction and must stay (mandatory 6).
        val markerSnapshot = when (val raw = readRaw(failedFile(record.jobId))) {
            is ReadResult.Ok -> raw.value
            else -> null
        }
        // Round 21 (mandatory 5): the snapshot's bytes are evidence
        // this save has obtained too — collect the operation they
        // name (any complete marker form) into the carried set.
        if (markerSnapshot != null) {
            val snapshotText = try {
                markerSnapshot.decodeToString(throwOnInvalidSequence = true)
            } catch (_: Exception) { null }
            when {
                snapshotText == null -> Unit
                snapshotText.startsWith("F:") -> try {
                    carriedOps += PendingApprovalRecord.decode(
                        snapshotText.substring(2).toByteArray(Charsets.UTF_8),
                        record.jobId).operationId
                } catch (_: Exception) { Unit }
                snapshotText.startsWith("C:") || snapshotText.startsWith("S:") -> {
                    val token = snapshotText.substring(2)
                    if (isCompleteOperationId(token)) carriedOps += token
                }
                else -> Unit
            }
        }
        // Mandatory 20 (round 11): the .cleared tombstone beside the
        // snapshot. If the snapshot's marker is one half of a SETTLED
        // pair (C:X + .cleared=X) and this save's own load() cleanup
        // removes the pair, the snapshot must not be restored on a
        // pre-publish failure — restoring C:X alone would manufacture
        // a lone commit channel that suppresses the job forever for an
        // operation that is already settled.
        // Round 12 (mandatory 20): the snapshot is TRI-STATE. Round 11
        // collapsed a read failure to null — the same value as absence —
        // so a settled pair cleaned during this save's load() was
        // "forgotten" and its C: marker restored alone on failure.
        val clearedSnapshot = readClearedResult(record.jobId)
        // Round 15 (mandatory 13): the failed-save tombstone snapshot,
        // taken beside the marker snapshot. saveInternal ARMS the
        // tombstone for the new operation before publishing; if the
        // save then fails BEFORE publishing (FailedUnpublished), the
        // prior tombstone state must be restored exactly like the
        // prior marker — otherwise a rename failure on a same-operation
        // re-save would leave the PRIOR (committed) operation's record
        // classified as a failed save. A snapshot that could not be
        // read is never restored (fail-closed: the armed form stays).
        val failedSaveSnapshot = readRaw(failedSaveFile(record.jobId))
        var priorLoad = load(record.jobId)
        // Round 22 (mandatory 5): EVERY operation the pre-classification
        // obtained — from ANY channel (temp / committed / recovery /
        // marker / body / sidecar), not only the operation its final
        // result names — joins the carried set. Round 21 collected
        // only marker-channel evidence in save() itself, so a
        // restricted temp B or a .committed=B that loadInternal had
        // actually read during classification was dropped, and the
        // arbitrations' re-read faults then let A's restriction be
        // published over B's evidence.
        loadCarriedOps += loadObservedOpsSampledByLoad
        if (priorLoad is PendingApprovalLoad.Unreadable) {
            // Mandatory 5 (round 8): the prior state could not be
            // classified — never save on a guess. Re-classify the WHOLE
            // prior record once: if the fault has (partially) recovered,
            // the fresh classification governs the handover below
            // (including retiring a now-provable FailedUnsent prior, and
            // honouring .committed evidence, whose read failure is one
            // of the Unreadable causes). Still Unreadable means refuse —
            // with ONE legacy exception: every evidence channel readable
            // and the prior operation's identity confirmed by committed
            // evidence (C: marker and/or .committed naming the same
            // operation), where only the BODY bytes are unreadable. The
            // atomic rename replaces that body and post-rename
            // verification arbitrates, exactly as before (mandatory 5,
            // round 5 regression).
            val reloaded = load(record.jobId)
            // Round 22 (mandatory 5): the re-classification's obtained
            // evidence joins the carried set too.
            loadCarriedOps += loadObservedOpsSampledByLoad
            if (reloaded is PendingApprovalLoad.Unreadable) {
                val markerNow = readFailedMarker(record.jobId)
                collectMarkerEvidence(markerNow)
                val committedNow = readCommittedResult(record.jobId)
                // Mandatory 5 (round 9): both exceptions below are
                // narrowed to evidence that AGREES on one operation.
                // Every operation named by a READABLE evidence channel
                // (F: record, C: marker, .committed) is collected; any
                // disagreement between channels refuses the save. The
                // round-8 shape let a readable .committed naming a
                // DIFFERENT (older) operation "confirm" the identity of
                // an unreadable body, and let a restriction save proceed
                // on mere non-failure of the other channels — both let
                // one operation's evidence authorise overwriting
                // another's.
                // Round 10 (mandatory 5-1): EVERY readable evidence
                // channel contributes the operation it names — the body
                // itself, the S: settled marker, the restriction
                // sidecar and the .cleared tombstone included. Round 9
                // collected only F:/C:/.committed, so a channel naming a
                // different operation (e.g. a readable body or sidecar
                // for the newer operation) could not veto an exception.
                val bodyOpNow = when (val raw = readRaw(fileFor(record.jobId))) {
                    is ReadResult.Ok -> try {
                        PendingApprovalRecord.decode(raw.value, record.jobId).operationId
                    } catch (_: Exception) { null }
                    else -> null
                }
                val namedOps = listOfNotNull(
                    bodyOpNow,
                    markerNow.uncommittedRecord()?.operationId,
                    (markerNow as? FailedMarker.Committed)?.operationId,
                    (markerNow as? FailedMarker.Settled)?.operationId,
                    (committedNow as? ReadResult.Ok)?.value,
                    (readRestrictedResult(record.jobId) as? ReadResult.Ok)?.value?.operationId,
                    (readClearedResult(record.jobId) as? ReadResult.Ok)?.value,
                )
                val committedEvidencePresent =
                    markerNow is FailedMarker.Committed || committedNow is ReadResult.Ok
                // Exception (a): the prior operation's identity is
                // confirmed by committed evidence, every readable
                // channel names that SAME operation, and only the BODY
                // bytes are unconfirmable. The atomic rename replaces
                // that body and post-rename verification arbitrates,
                // exactly as before (mandatory 5, round 5 regression).
                // Round 11 (mandatory 5-2): exception (a) additionally
                // requires the BODY to actually EXIST with only its
                // READ failing. Round 10 let (a) fire when the body was
                // simply GONE (only a lone .committed remained): the
                // channels then "agreed" on A vacuously, and a different
                // operation's save replaced A even though load() itself
                // classified the lone commit evidence Unreadable. A
                // missing body is not an unreadable body.
                val bodyExistsUnreadable =
                    existenceOf(fileFor(record.jobId)) == Existence.Present &&
                        readRaw(fileFor(record.jobId)) is ReadResult.Failed
                val identityConfirmed = committedEvidencePresent &&
                    bodyExistsUnreadable &&
                    namedOps.isNotEmpty() && namedOps.distinct().size == 1
                val channelsReadable = markerNow !is FailedMarker.ReadFailed &&
                    committedNow !is ReadResult.Failed &&
                    readRestrictedResult(record.jobId) !is ReadResult.Failed &&
                    readClearedResult(record.jobId) !is ReadResult.Failed
                // Exception (b): a RESTRICTION save — the exception for
                // the sidecar channel, because the unreadability may be
                // exactly the unreadable sidecar and this save
                // re-persists the restriction evidence through the
                // marker channel (which load() evaluates before the
                // sidecar judgement). Round 9: it additionally requires
                // that the restriction target IS the operation the
                // readable evidence names — every named operation must
                // be this record's own, and at least one channel must
                // name it. A delayed restriction update for an OLD
                // operation must never overwrite a NEWER operation's
                // evidence on the strength of negative checks alone.
                val restrictionSave = record.stateCheckOnly &&
                    markerNow !is FailedMarker.ReadFailed &&
                    committedNow !is ReadResult.Failed &&
                    readClearedResult(record.jobId) !is ReadResult.Failed &&
                    namedOps.isNotEmpty() &&
                    namedOps.all { it == record.operationId }
                // Round 10 (mandatory 5-1): exception (a) must never
                // authorise a RESTRICTION update for a different
                // operation. (a) confirms the identity of a committed
                // prior operation whose body the atomic rename will
                // replace — it says nothing about whose restriction may
                // overwrite whose evidence. A restriction save passes
                // this gate ONLY through exception (b): every readable
                // channel naming the restriction's own operation.
                if (record.stateCheckOnly) {
                    if (!restrictionSave) return false
                } else if (!restrictionSave && !(channelsReadable && identityConfirmed)) {
                    return false
                }
            } else {
                priorLoad = reloaded
            }
        }
        // Mandatory 5-2 (round 10): an unconfirmed (possibly-sent)
        // record that load() could classify as Present must never be
        // replaced by a DIFFERENT operation's save — not even when the
        // holder-side suppression was bypassed by a race (a reopened
        // sheet whose post-409 refetch applied a detail without
        // restoring the pending state). Same-operation saves (the
        // restriction update) and the provably-unsent retirement below
        // are the only ways past a prior record.
        if (priorLoad is PendingApprovalLoad.Present &&
            priorLoad.record.operationId != record.operationId) {
            return false
        }
        if (priorLoad is PendingApprovalLoad.Present) {
            carriedOps += priorLoad.record.operationId
        }
        if (priorLoad is PendingApprovalLoad.FailedUnsent) {
            carriedOps += priorLoad.record.operationId
        }
        if (priorLoad is PendingApprovalLoad.FailedUnsent &&
            priorLoad.record.operationId != record.operationId) {
            // Mandatory 14/15: a provably-unsent prior is retired (body
            // first, verified) before the new save starts.
            if (!retireUnsent(record.jobId, priorLoad.record.operationId)) {
                return false
            }
            // Round 21 (mandatory 5): retireUnsent's own
            // re-verifications CONFIRMED this operation's evidence
            // gone (it refuses while any channel still names it), so
            // its id leaves the carried set — the retention guards
            // evidence that still stands, not evidence this save has
            // provably removed.
            carriedOps -= priorLoad.record.operationId
            loadCarriedOps -= priorLoad.record.operationId
        }
        // Mandatory 14 (round 9): an S: marker that only became readable
        // DURING the classification above (the initial marker read at
        // the top of save() hit a transient fault) gets the same
        // protection as one read up front. load() returning None for a
        // settled remnant does NOT distinguish "body deletion
        // completed" from "settled evidence suppresses restoration
        // while the body remains" — so before any new marker is
        // published, the settled remnant's cleanup must be completed
        // (body confirmed gone) or the save is refused. This re-check
        // runs on every save, not only when the initial read saw S:.
        val settledNow = readFailedMarker(record.jobId)
        collectMarkerEvidence(settledNow)
        if (settledNow is FailedMarker.Settled &&
            settledNow.operationId != record.operationId &&
            !clearSettledRemnant(record.jobId, settledNow.operationId, record.operationId)) {
            return false
        }
        // Mandatory 18-2 (round 13): even when clearSettledRemnant above
        // "completes" (it returns true once the body is gone), the S:
        // marker may have been KEPT because the settled operation's
        // commit evidence could not be confirmed gone. Publishing this
        // save's F: marker would REPLACE that S: — the settled
        // operation's only remaining settled evidence — and strand its
        // lone .committed as permanent Unreadable (or worse). While a
        // different operation's settled evidence still has live commit
        // channels, the new save is refused BEFORE any marker is
        // published; the S: is never overwritten by a newer save.
        val settledAfterCleanup = readFailedMarker(record.jobId)
        collectMarkerEvidence(settledAfterCleanup)
        if (settledAfterCleanup is FailedMarker.Absent) {
            // Round 21 (mandatory 5): the FINAL marker read before
            // saveInternal PROVES the marker channel now stands empty
            // (a successful read, not a fault): marker evidence
            // collected earlier in this save no longer stands there,
            // and every other channel is re-read by the arbitrations
            // themselves, so the carried set keeps only this record's
            // own operation. (A ReadFailed final read proves nothing
            // and drops nothing — see the mandatory-18-2 check below.)
            carriedOps.retainAll(setOf(record.operationId))
        }
        // Round 16 (mandatory 14, reopened): when the FINAL marker read
        // recovered to S:<other>, the settled remnant's BODY must also
        // be confirmed gone before this save publishes its marker —
        // commitChannelsGone alone does not look at the body, so
        // F:<new> could replace S:<settled> while the settled body
        // still stood, destroying its only settled evidence.
        // clearSettledRemnant is re-run against THIS final read (it
        // completes the body deletion if storage now allows, and
        // refuses while the settled body remains). This is not a
        // revival of the old settledNow-based refusal (mandatory 18):
        // only the final read's own S: is acted on, and a final read
        // that recovered to a healthy C:/F: is unaffected.
        if (settledAfterCleanup is FailedMarker.Settled &&
            settledAfterCleanup.operationId != record.operationId &&
            !clearSettledRemnant(record.jobId, settledAfterCleanup.operationId,
                record.operationId)) {
            return false
        }
        if (settledAfterCleanup is FailedMarker.Settled &&
            settledAfterCleanup.operationId != record.operationId &&
            !commitChannelsGone(record.jobId, settledAfterCleanup.operationId)) {
            return false
        }
        // Mandatory 18-2 (round 14): the final re-check is judged by
        // the LAST marker read ALONE. Round 13 fell through to the
        // older settledNow read when THIS read failed, so a transient
        // fault on exactly the settledAfterCleanup read let a healthy
        // older S: reading authorise publishing F:B over the surviving
        // S:A. A ReadFailed here refuses the save — the settled
        // remnant's state simply cannot be confirmed right now.
        if (settledAfterCleanup is FailedMarker.ReadFailed) {
            return false
        }
        // Round 15 (mandatory 18): the final re-check is judged by the
        // LAST marker read (settledAfterCleanup) ALONE. Rounds 10–14
        // ALSO consulted the older settledNow read here: when that
        // read had failed transiently but the final read recovered
        // (e.g. to a healthy C:), the stale failure still refused the
        // save — a new explicit approval was reported as a save
        // failure on evidence that no longer existed. The mandatory-14
        // protection is fully carried by the settledAfterCleanup
        // ReadFailed check above (an unreadable FINAL read refuses,
        // whatever the body state), so no older read is consulted
        // here any more.
        val outcome = saveInternal(record, (carriedOps + loadCarriedOps).toSet())
        val ok = outcome == SaveOutcome.Success
        if (!ok && !record.stateCheckOnly && outcome == SaveOutcome.FailedPublished) {
            // Mandatory 15-2/16 (round 8; rooted round 9): THIS save's
            // rename DID publish the new body — a fact saveInternal
            // reports from its own control flow, not from a post-hoc
            // re-read. A re-read fault must never roll the judgement
            // back to the pre-publish state: the prior marker (an S:
            // remnant, or F:A) must NEVER be restored over the new body,
            // because that would either resurrect the new unsent
            // operation as sendable or bury it under another operation's
            // evidence as permanently Unreadable.
            // Round 14 (mandatory 13-1): rounds 8–13 re-created THIS
            // record's F: marker right here whenever the marker read
            // Absent/Corrupt. That was itself a resurrection path: when
            // ensureFailedSaveNeverSendable (inside saveInternal) had
            // already reached a safe state — e.g. body and F: deleted,
            // only .committed surviving — the re-created F: paired
            // with that .committed and the failed save came back
            // Present. The outer handling now re-runs the verified
            // chain instead of writing any marker directly: it
            // re-establishes F: ONLY together with revoking this
            // operation's commit evidence, and escalates to S: / the
            // failed-save tombstone when a commit channel survives, so
            // the state save() leaves behind can never classify as
            // Present for the failed operation.
            ensureFailedSaveNeverSendable(record)
        }
        if (!ok && !record.stateCheckOnly && outcome == SaveOutcome.FailedUnpublished) {
            // Round 15 (mandatory 13): restore the tombstone snapshot
            // (see failedSaveSnapshot above). Previously absent: move
            // the armed file aside (the disarm rename — deletion is
            // not required). Previously present: put its bytes back.
            // Unreadable snapshot: leave the armed form in place.
            when (failedSaveSnapshot) {
                is ReadResult.Ok -> {
                    val currentFs = readRaw(failedSaveFile(record.jobId))
                    if (currentFs !is ReadResult.Ok ||
                        !currentFs.value.contentEquals(failedSaveSnapshot.value)) {
                        writeMarkerBytes(failedSaveFile(record.jobId), failedSaveSnapshot.value)
                    }
                }
                ReadResult.Absent ->
                    disarmFailedSaveTombstone(record.jobId, record.operationId)
                ReadResult.Failed -> Unit
            }
        }
        if (!ok && !record.stateCheckOnly && outcome == SaveOutcome.FailedUnpublished &&
            markerSnapshot != null) {
            // The new body was never published, so the body in place is
            // still the prior one (or none): restoring the prior marker
            // snapshot is exact, as before (mandatory 15, round 8).
            // Mandatory 20 (round 11): EXCEPT a snapshot that was one
            // half of a settled pair (C:X + .cleared=X) which THIS
            // save's classification cleanup has since removed — that
            // commit evidence is excluded from the restore set, or the
            // restore would resurrect it as a lone C:X.
            val snapshotText = try {
                markerSnapshot.decodeToString(throwOnInvalidSequence = true)
            } catch (_: Exception) { null }
            val snapshotOp = snapshotText?.takeIf { it.startsWith("C:") }?.substring(2)
            val settledPairCleaned = snapshotOp != null &&
                clearedSnapshot is ReadResult.Ok &&
                snapshotOp == clearedSnapshot.value &&
                (readClearedResult(record.jobId) as? ReadResult.Ok)?.value != clearedSnapshot.value
            // Mandatory 20 (round 12): when the snapshot read FAILED,
            // whether the snapshot was half of a settled pair is
            // unknown — restoring a C: marker is not permitted
            // (fail-closed); a non-C: snapshot is unaffected.
            val snapshotClearedUnknown = snapshotOp != null &&
                clearedSnapshot is ReadResult.Failed
            if (!settledPairCleaned && !snapshotClearedUnknown) {
                val current = when (val raw = readRaw(failedFile(record.jobId))) {
                    is ReadResult.Ok -> raw.value
                    else -> null
                }
                if (current == null || !current.contentEquals(markerSnapshot)) {
                    writeMarkerBytes(failedFile(record.jobId), markerSnapshot)
                }
            }
        }
        return ok
    }

    /**
     * Mandatory 11 (round 7): when a pre-publish failure leaves the temp
     * file behind because its deletion ALSO failed, leave the failed-save
     * marker as recoverable evidence for this exact record. Without it the
     * temp is a marker-less `.new` that every later load can only read as
     * Unreadable — permanent suppression for an operation never sent.
     * With it, load() classifies the record FailedUnsent and the normal
     * cleanup path removes temp and marker together once storage recovers.
     */
    private fun ensureUnsentEvidence(record: PendingApproval, temp: File) {
        if (existenceOf(temp) != Existence.Present) return
        val marker = readFailedMarker(record.jobId)
        if (marker.uncommittedRecord()?.operationId == record.operationId) return
        writeFailedMarker(record)
    }

    /**
     * Round 13 (mandatory 13/21-3): the failure-side counterpart of the
     * round-12 save-success condition. When a save must report FAILURE
     * after some commit evidence already landed (e.g. C:/.committed
     * durable but the .recovery write failed), the state left behind
     * must not classify as Present in ANY later load — otherwise the
     * holder has told the user "not sent" and a reopen auto-sends it.
     * Merely TRYING to delete .committed is not enough (the deletion
     * itself can fail), so this helper works through a fallback chain
     * and VERIFIES the resulting state before returning:
     *  1. Re-establish the F: unsent marker (atomic, then direct) and
     *     revoke this operation's commit evidence (.committed/.recovery).
     *  2. If the commit channels are CONFIRMED gone and the F: marker
     *     stands (its write verified, or a re-read confirms it), the
     *     record classifies FailedUnsent — done.
     *  3. If a commit channel still names the operation, write the S:
     *     settled marker for it: every load path honours S: as settled
     *     (None), never Present, regardless of which commit remnants
     *     survive.
     *  4. Round 14 (mandatory 13-2): if even the S: write fails, write
     *     the failed-save tombstone (.failedsave) through both write
     *     channels: load() classifies a tombstoned operation as a
     *     failed save (FailedUnsent / suppressed), never Present,
     *     however much commit evidence survives.
     *  5. Round 19 (mandatories 13/21-1): if the tombstone write also
     *     fails, evaluate the recovery channel before touching the
     *     body: while the .committed + .recovery pair still names
     *     the operation, deleting the body and the marker would
     *     leave the pair free to restore the failed save as Present
     *     on the body-absent path. Settled-side evidence (the
     *     .cleared tombstone for this operation) is therefore
     *     established first, and the body/marker deletions run only
     *     once it stands.
     *  6. Otherwise (no commit channel names the operation), if the
     *     body can be confirmed gone, drop this operation's marker
     *     too. A lone .committed WITHOUT its recovery pair classifies
     *     Unreadable/None, never Present; the pair case is step 5.
     *     Round 20 (mandatories 13/21): while a commit channel DOES
     *     still name the operation and neither the .cleared
     *     tombstone nor the armed failed-save tombstone could be
     *     established against it, the chain does NOT complete the
     *     body/marker deletions — see the tail of this function.
     *
     * Round 14 (mandatory 13-1): this chain is the ONLY failure-side
     * marker handling for a published body. save() used to re-create
     * the F: marker itself after saveInternal returned FailedPublished
     * (whenever the marker read Absent/Corrupt at that moment) — which
     * re-paired a surviving .committed with a fresh F: and resurrected
     * the failed save as Present. save() now re-runs THIS chain
     * instead, so no path out of save() can manufacture a sendable
     * combination for an operation whose save has failed.
     * Verification is anchored on the writes' own verified results, not
     * on separate re-reads: a transient re-read fault after a verified
     * write must not escalate the chain into destroying evidence that
     * is actually in place.
     */
    /**
     * Round 22 (mandatory 11): the operation whose UNSENT proof the
     * current [ensureFailedSaveNeverSendable] run has established
     * (a complete F: marker standing with this operation's commit
     * evidence confirmed gone — by a verified write, by a
     * re-acquisition, or by the marker [commitChannelsGoneWithMarker]
     * obtained). While it is set, the incomplete-tombstone cleanup
     * is owed: it is attempted on the chain exit itself AND once
     * more at the very end of the end-state remedies, so a cleanup
     * read that fails transiently does not strand the tombstone when
     * a later read in the same ending sequence (e.g. the end-state
     * evaluation) obtains the incomplete content successfully.
     */
    private var chainUnsentProofOp: String? = null

    /** Round 27 (mandatory 11-1): the operation of a complete F:/S:
     *  marker ACTUALLY OBTAINED by a marker acquisition inside this
     *  chain (e.g. an atomic settled write's pre-write read), recorded
     *  for the end-state judgement. The proof itself is established
     *  only at the chain's judgement points (the exhaust exit probe),
     *  combined with an established commit-files-gone confirmation —
     *  recording alone does not change the chain's flow, so the
     *  acquisition choreography of earlier rounds is preserved. The
     *  recording is revoked the moment a different marker content is
     *  actually obtained (see readFailedMarker and the pre-write
     *  acquisition in writeSettledMarker). */
    private var chainObtainedMarkerProofOp: String? = null

    /**
     * Round 25 (mandatory 11-1): the operation whose complete F:/S:
     * marker the most recent [failedSavePresentRisk] evaluation's
     * OWN marker acquisition obtained. The evaluation exit of
     * [exhaustChainEndRemedies] records the unsent proof from THIS
     * acquisition (plus a commit-files-gone confirmation, which
     * reads only the .committed/.recovery channels) instead of
     * depending on a fresh marker re-read: round 24's probe re-read
     * the marker after the evaluation, so a transient fault on
     * exactly that re-read discarded a proof the evaluation itself
     * had already completed, and the incomplete tombstone was never
     * cleaned.
     */
    private var lastEvaluationProofOp: String? = null

    /** Round 23 (mandatories 13/21): remedy-cycle bounds for
     *  [exhaustChainEndRemedies] — the base rounds always run while
     *  risk remains (rounds 21/22's 3 rounds + final round), and
     *  beyond them only a round that made progress continues the
     *  cycle. The max is a pathological-loop backstop only. */
    private companion object {
        const val CHAIN_END_BASE_ROUNDS = 4
        const val CHAIN_END_MAX_ROUNDS = 40
    }

    private fun ensureFailedSaveNeverSendable(record: PendingApproval) {
        chainUnsentProofOp = null
        chainObtainedMarkerProofOp = null
        // Round 26 (mandatory 11-1): a new chain is a new unit for
        // the established commit-files-gone confirmations.
        commitFilesGoneConfirmed.clear()
        ensureFailedSaveNeverSendableChain(record)
        // Round 21 (mandatories 13/21): the chain's exits are NOT the
        // guarantee — the END STATE is. Rounds 19/20 ended the chain
        // whenever its last establishments were refused, without
        // judging what the surviving files would classify as once
        // reads recovered: when the guarded .cleared write was refused
        // on a CONTINUING slot-read fault (and the re-arm failed too),
        // the chain returned with body + F: + .committed + .recovery
        // all standing, which a healthy load() restores as an
        // unrestricted Present — and when only the .recovery deletion
        // had succeeded, the round-20 deletion stop newly PRESERVED
        // that sendable combination (body + F: + .committed) where
        // round 19's deletions had left an Unreadable. So the end
        // state is now evaluated against the same combinations
        // load() restores from, and while a sendable combination for
        // this operation survives, every remedy still available at
        // that point is exhausted before the chain is allowed to end.
        exhaustChainEndRemedies(record)
        // Round 22 (mandatory 11, residual 2): one last cleanup
        // attempt at the very end of the ending sequence. The
        // chain-exit cleanup may have failed its single read
        // transiently while the end-state evaluation afterwards
        // obtained the incomplete tombstone content successfully —
        // the proof established earlier in this run authorises
        // returning to the cleanup now that reads may have recovered.
        // Round 24 (optional 1): the guarantee scope, stated
        // precisely — the "last action is an evaluation" property
        // belongs to exhaustChainEndRemedies ITSELF; what follows
        // here is not another remedy round but the incomplete-
        // tombstone cleanup, which runs ONLY on an unsent proof
        // established during this run (chainUnsentProofOp) and can
        // therefore never manufacture a sendable state.
        if (chainUnsentProofOp == record.operationId) {
            sanitizeIncompleteFailedSaveTombstone(record.jobId, record.operationId)
            // Round 27 (mandatory 11-1): a SECOND cleanup attempt at
            // the very end of the ending sequence. The first
            // attempt's single tombstone acquisition may have failed
            // transiently (the cleanup then leaves the slot
            // untouched by design); the established proof is held
            // until here, so the retry completes the cleanup instead
            // of discarding the proof with the failed attempt. When
            // the first attempt already completed, this is a no-op
            // (the slot reads Absent or a valid form and is left
            // exactly as it is).
            sanitizeIncompleteFailedSaveTombstone(record.jobId, record.operationId)
            // Round 27 (mandatories 13/18/21): sendability is
            // RE-EVALUATED after this final cleanup — in the precise
            // shape the cleanup itself can create. The cleanup may
            // delete the incomplete tombstone that was the last
            // thing standing against a sendable combination; that
            // resurrection requires the marker to stand COMMITTED
            // for this operation over a present body (body +
            // "C:<op>" is what load() restores as Present once the
            // tombstone no longer classifies it incomplete). If the
            // marker actually obtained now is exactly that, the
            // remedies run once more against the new state. The
            // worst-case evaluation is deliberately NOT reused
            // here: it also fires on acquisition artefacts (an
            // existence-Uncertain commit channel reads as "could
            // name the operation") that the cleanup did not create
            // and that must not convert a proven F:-marked unsent
            // state into a settled one — the round-27 first CI run
            // showed that regression on the round-26
            // evaluation-proof tests. (The proof itself is also
            // revoked the moment a different marker content is
            // actually obtained — see readFailedMarker — so this
            // re-evaluation is the second, independent line.)
            val markerAfterCleanup = readFailedMarker(record.jobId)
            if (markerAfterCleanup is FailedMarker.Committed &&
                markerAfterCleanup.operationId == record.operationId) {
                exhaustChainEndRemedies(record)
                if (chainUnsentProofOp == record.operationId) {
                    sanitizeIncompleteFailedSaveTombstone(
                        record.jobId, record.operationId)
                }
            }
        }
        chainUnsentProofOp = null
        chainObtainedMarkerProofOp = null
    }

    /**
     * Round 21 (mandatories 13/21): would a healthy load() restore
     * [record]'s operation as an UNRESTRICTED Present from the state
     * on disk right now? Judged on the combinations load() itself
     * uses (see the loadInternal exits):
     *  - body present (unrestricted, this operation) restored via the
     *    F:+committed pair, via a C: marker, or via the body-present
     *    fall-through (marker absent / settled-for-another / a
     *    committed channel naming the body), unless settled evidence,
     *    an armed failed-save tombstone, proven-incomplete tombstone
     *    content (which reads Failed forever), or readable
     *    restriction evidence for this operation blocks it;
     *  - body absent: the .recovery + commit-channel pair, and the
     *    F: + .committed pair.
     * A channel whose read FAILS right now is judged worst-case (it
     * does not block): the question is what the state classifies as
     * once reads recover, not what it classifies as mid-fault.
     *
     * Round 22 (mandatories 13/21): the fail-closed judgement now
     * covers EVERY channel symmetrically. Round 21 treated a FAILED
     * read of an EVIDENCE channel as "evidence not established"
     * (committedNames collapsed to false), so three sendable
     * combinations were missed whenever exactly the evaluation's own
     * read of that channel failed: body + F: + .committed, body-less
     * F: + .committed (with the marker read failing too), and
     * body-less .committed + .recovery (with the recovery read
     * failing). A read failure now means "this channel COULD name
     * the operation" for every evidence channel (committed /
     * recovery / marker), exactly as it already meant "does not
     * block" for every blocking channel (settled / cleared /
     * tombstone / restriction). Risk-free may only be concluded
     * when every channel was read successfully and the combination
     * is confirmed not to hold.
     */
    private fun failedSavePresentRisk(record: PendingApproval): Boolean {
        val jobId = record.jobId
        val op = record.operationId
        lastEvaluationProofOp = null
        val marker = readFailedMarker(jobId)
        // Round 25 (mandatory 11-1): THIS acquisition is a proof
        // candidate in its own right — a complete F: record or an
        // S: marker for this operation, obtained by the evaluation
        // itself (see lastEvaluationProofOp).
        when (marker) {
            is FailedMarker.Uncommitted ->
                if (marker.record.operationId == op) lastEvaluationProofOp = op
            is FailedMarker.Settled ->
                if (marker.operationId == op) lastEvaluationProofOp = op
            else -> Unit
        }
        if (marker is FailedMarker.Settled && marker.operationId == op) return false
        if ((readClearedResult(jobId) as? ReadResult.Ok)?.value == op) return false
        when (val fsRaw = readRaw(failedSaveFile(jobId))) {
            is ReadResult.Ok -> when (val verdict = failedSaveVerdict(fsRaw.value)) {
                is ReadResult.Ok -> if (verdict.value == op) return false
                ReadResult.Failed -> return false // proven-incomplete: fail-closed forever
                ReadResult.Absent -> Unit
            }
            ReadResult.Failed -> Unit // transient: worst-case, does not block
            ReadResult.Absent -> Unit
        }
        // Evidence channels, fail-closed: a FAILED read could name
        // this operation once reads recover.
        val committedResult = readCommittedResult(jobId)
        val committedNames = committedResult is ReadResult.Ok &&
            committedResult.value == op
        val committedCouldName = committedResult is ReadResult.Failed ||
            committedNames ||
            (marker is FailedMarker.Committed && marker.operationId == op) ||
            marker is FailedMarker.ReadFailed
        val recovery = readRecoveryResult(jobId)
        // Readable restriction evidence for THIS operation downgrades
        // every restoration of it to state-check-only — never the
        // unrestricted Present this judgement is about.
        if ((readRestrictedResult(jobId) as? ReadResult.Ok)?.value?.operationId == op) {
            return false
        }
        if (recovery is ReadResult.Ok && recovery.value.operationId == op &&
            recovery.value.stateCheckOnly) return false
        val uncommitted = marker.uncommittedRecord()
        if (uncommitted != null && uncommitted.operationId == op &&
            uncommitted.stateCheckOnly) return false
        val bodyRaw = readRaw(fileFor(jobId))
        val bodyRecord: PendingApproval? = when (bodyRaw) {
            is ReadResult.Ok -> try {
                PendingApprovalRecord.decode(bodyRaw.value, jobId)
            } catch (_: Exception) { return false } // undecodable body: never Present
            ReadResult.Failed -> record // this save's own verified body
            ReadResult.Absent -> null
        }
        if (bodyRecord != null) {
            if (bodyRecord.operationId != op || bodyRecord.stateCheckOnly) return false
            return when (marker) {
                FailedMarker.Corrupt -> false
                is FailedMarker.Committed ->
                    marker.operationId == op || committedCouldName
                is FailedMarker.Uncommitted -> committedCouldName
                is FailedMarker.Settled -> true // another operation's S: does not settle this body
                FailedMarker.Absent, FailedMarker.ReadFailed -> true
            }
        }
        // Body absent: the two restoration pairs, fail-closed on
        // every channel.
        val recoveryCouldRestore = when (recovery) {
            is ReadResult.Ok -> recovery.value.operationId == op &&
                !recovery.value.stateCheckOnly
            ReadResult.Failed -> true // could be the complete unrestricted copy
            ReadResult.Absent -> false
        }
        if (recoveryCouldRestore && marker !is FailedMarker.Corrupt &&
            committedCouldName) {
            return true
        }
        val uncommittedCouldStand = when {
            uncommitted != null -> uncommitted.operationId == op &&
                !uncommitted.stateCheckOnly
            // The marker could not be read: it could be the complete
            // unrestricted F: record of this operation.
            marker is FailedMarker.ReadFailed -> true
            else -> false
        }
        if (uncommittedCouldStand && committedCouldName) return true
        return false
    }

    /** Direct S: publication through the plain write channel (the
     *  settled counterpart of [writeFailedMarkerDirect]): used only
     *  as a chain-end remedy when the atomic marker channel has
     *  already failed for this file. A truncated result is a corrupt
     *  marker, which load() reads fail-closed — never Present. */
    private fun writeSettledMarkerDirect(jobId: String, operationId: String): Boolean {
        // Round 24 (mandatory 18): the shared obtained fact comes
        // FIRST — when an earlier attempt of this same write
        // sequence (the atomic writeSettledMarker) already obtained
        // a healthy S:<op> at its pre-write acquisition, that fact
        // stands for the whole sequence and the direct write is
        // skipped entirely, without a second acquisition whose
        // transient failure could re-expose the healthy marker to
        // an in-place rewrite.
        if (healthySettledKey(jobId, operationId) in healthySettledMarkerSeen) {
            return true
        }
        // Round 23 (mandatory 18): same pre-write snapshot guard as
        // writeFailedMarkerDirect — a healthy S:<op> that a previous
        // attempt already published (its confirming read-back alone
        // failed) must not be exposed to a second in-place write
        // whose mid-write failure would truncate it into a corrupt
        // marker while .committed still names the operation.
        val existing = readFailedMarker(jobId)
        if (existing is FailedMarker.Settled &&
            existing.operationId == operationId) {
            // Round 27 (optional 1): readFailedMarker has already
            // registered this healthy S: centrally — no duplicate
            // registration at this call site.
            return true
        }
        val bytes = ("S:" + operationId).toByteArray(Charsets.UTF_8)
        // Round 25 (mandatories 18/13/21, optional 1): this write is
        // IN-PLACE — a failed or truncated attempt can destroy a
        // healthy marker an earlier attempt of this sequence
        // obtained, so a failure revokes the remembered fact; a
        // CONFIRMED healthy result joins the remembered facts, so
        // later attempts of the sequence are skipped consistently
        // whichever channel established the marker.
        val key = healthySettledKey(jobId, operationId)
        if (!writeOp(failedFile(jobId), bytes)) {
            healthySettledMarkerSeen -= key
            return false
        }
        val confirmed = try { readOp(failedFile(jobId)).contentEquals(bytes) }
        catch (_: Exception) { false }
        if (confirmed) healthySettledMarkerSeen += key
        else healthySettledMarkerSeen -= key
        return confirmed
    }

    /**
     * Round 21 (mandatories 13/21): while [failedSavePresentRisk]
     * says the chain's end state would restore the failed save as
     * sendable, exhaust the remedies still available at that point —
     * settled evidence through BOTH marker channels, the armed
     * tombstone re-establishment, the guarded .cleared establishment
     * (with the body/marker deletions it then permits), and finally
     * breaking the sendable combinations themselves (body deletion,
     * this operation's marker deletion, commit-evidence deletion
     * retries). The loop is bounded; it ends only when the risk is
     * gone or a full round of remedies made no progress — i.e. every
     * durable state change for the relevant files has actually
     * failed, which is the identification limit the earlier rounds
     * accepted, now reached by exhaustion rather than assumed.
     */
    /**
     * Round 23 (mandatories 13/21): the remedies are now a true
     * evaluate → remedy → re-evaluate CYCLE, replacing rounds
     * 21/22's fixed rounds plus a final remedy block. Round 22's
     * final block could itself change the state — most importantly
     * a body deletion that succeeded for the first time there made
     * the guarded marker deletion newly possible — and then ended
     * without ever judging the changed state, so F:<op> +
     * .committed=<op> survived into a Present restoration. In the
     * cycle, EVERY remedy round is followed by a fresh evaluation
     * (the loop head), and the LAST action before any return is
     * always an evaluation: the function returns only from the loop
     * head, never from inside a remedy. The cycle continues while
     * the evaluation still sees risk AND the previous round made
     * progress; a base number of rounds always runs while risk
     * remains (a remedy whose earlier attempts keep failing may
     * still succeed on a later round — the round-22 final block's
     * first-time body deletion is exactly that shape, now just
     * another cycle round), and beyond the base rounds only
     * progress keeps the cycle alive. A round that changes nothing
     * after the base rounds is the identification limit — every
     * durable state change for the relevant files has actually
     * failed — reached by exhaustion rather than assumed. The
     * absolute cap only guards against a pathological
     * progress-without-risk-resolution loop; the evaluation at the
     * loop head still runs last.
     */
    private fun exhaustChainEndRemedies(record: PendingApproval) {
        var rounds = 0
        var lastRoundProgressed = true
        while (true) {
            // Evaluation: the loop head, and the last action before
            // every return from this function.
            if (!failedSavePresentRisk(record)) {
                // Round 27 (mandatory 18): a no-risk evaluation is
                // not the end when the marker channel stands
                // CORRUPT for a committed operation. The evaluation
                // judges corrupt content fail-closed (it can never
                // restore Present), so round 26 ended here even
                // when an unverified mismatched S: publication
                // ("S:12") had destroyed a healthy settled marker
                // and the direct repair was available: the failed
                // save was left permanently Unreadable despite its
                // commit evidence standing. When this evaluation's
                // own acquisitions confirm a commit channel names
                // the operation and the marker actually obtained is
                // corrupt, the direct settled repair is attempted
                // before returning — a repairable path is never
                // left untried on the strength of "no send risk".
                run {
                    val corruptMarker = readFailedMarker(record.jobId)
                    if (corruptMarker is FailedMarker.Corrupt &&
                        ((readCommittedResult(record.jobId) as? ReadResult.Ok)?.value ==
                            record.operationId ||
                            (readRecoveryResult(record.jobId) as? ReadResult.Ok)?.value
                                ?.operationId == record.operationId)) {
                        writeSettledMarker(record.jobId, record.operationId) ||
                            writeSettledMarkerDirect(record.jobId, record.operationId)
                    }
                }
                // Round 24 (mandatory 11-1): the end-state evaluation
                // itself can be the acquisition that completes the
                // unsent proof — e.g. the chain tail's deletion
                // pre-read failed transiently, and THIS evaluation
                // then obtained the complete F:<op> with both commit
                // files confirmed gone. Rounds 22/23 recorded the
                // proof only on the chain's own exits, so a proof
                // completed here never reached chainUnsentProofOp
                // and the incomplete-tombstone cleanup after this
                // function (in ensureFailedSaveNeverSendable) never
                // ran. Probe for the proof on this exit too, judged
                // from a fresh acquisition made for exactly that
                // purpose: a complete F:/S: marker for this
                // operation with the commit files confirmed gone.
                if (chainUnsentProofOp != record.operationId) {
                    // Round 27 (mandatory 11-1): first, a complete
                    // F:/S: marker obtained EARLIER in this chain by
                    // any acquisition route (recorded in
                    // chainObtainedMarkerProofOp — e.g. an atomic
                    // settled write's pre-write read at the chain
                    // tail) completes the proof together with an
                    // established commit-files-gone confirmation,
                    // even when every marker acquisition since then
                    // failed. The recording is revoked the moment a
                    // different content is actually obtained, so a
                    // standing recording is current evidence.
                    if (chainObtainedMarkerProofOp == record.operationId &&
                        commitFilesGoneEstablished(record.jobId, record.operationId)) {
                        chainUnsentProofOp = record.operationId
                    }
                    // Round 25 (mandatory 11-1): first, the proof
                    // THIS evaluation's own marker acquisition
                    // completed (lastEvaluationProofOp) — it stands
                    // on the evaluation's acquisition plus a
                    // commit-files-gone confirmation (which never
                    // re-reads the marker), so a transient fault on
                    // a subsequent marker re-read cannot discard it.
                    // Round 26 (mandatory 11-1): the gone
                    // confirmation may be the one ESTABLISHED
                    // earlier in this chain (e.g. by the chain tail
                    // before the body deletion) — a transient fault
                    // on this re-check (existence Unknown collapsing
                    // to a read failure) must not discard it; only
                    // surviving evidence actually obtained since
                    // revokes it (see commitFilesGoneEstablished).
                    if (lastEvaluationProofOp == record.operationId &&
                        commitFilesGoneEstablished(record.jobId, record.operationId)) {
                        chainUnsentProofOp = record.operationId
                    }
                    // The round-24 re-read probe still runs below,
                    // but it can only ADD a proof — a transient
                    // fault on it must not discard the proof the
                    // evaluation itself already completed.
                    val marker = readFailedMarker(record.jobId)
                    val proof = when (marker) {
                        is FailedMarker.Uncommitted ->
                            marker.record.operationId == record.operationId
                        is FailedMarker.Settled ->
                            marker.operationId == record.operationId
                        else -> false
                    }
                    if (proof && commitFilesGoneEstablished(
                            record.jobId, record.operationId)) {
                        chainUnsentProofOp = record.operationId
                    }
                }
                return
            }
            if (rounds >= CHAIN_END_BASE_ROUNDS && !lastRoundProgressed) return
            if (rounds >= CHAIN_END_MAX_ROUNDS) return
            lastRoundProgressed = runChainEndRemedyRound(record)
            rounds++
        }
    }

    /** Existence snapshot of the files a remedy round can change,
     *  for progress detection (existence only — no content reads,
     *  so it cannot consume a staged read fault). */
    private fun chainEndRemedyExistence(jobId: String): Set<String> =
        listOf(
            fileFor(jobId), failedFile(jobId), committedFile(jobId),
            recoveryFile(jobId), clearedFile(jobId), failedSaveFile(jobId),
        ).filter { existenceOf(it) == Existence.Present }
            .map { it.path }.toSet()

    /**
     * One remedy round of [exhaustChainEndRemedies]: the same
     * remedies, in the same order, as rounds 21/22 — settled
     * evidence through BOTH marker channels, the armed tombstone
     * re-establishment, the guarded .cleared establishment (with
     * the body/marker deletions it then permits), and finally
     * breaking the sendable combinations themselves. Returns
     * whether the round made PROGRESS: a remedy write succeeded,
     * or the existence of any relevant file changed.
     */
    private fun runChainEndRemedyRound(record: PendingApproval): Boolean {
        val jobId = record.jobId
        val op = record.operationId
        val existenceBefore = chainEndRemedyExistence(jobId)
        var progressed = false
        // Round 27 (mandatories 13/18/21): the direct repair is
        // skipped only on a VERIFIED atomic publication. Round 26
        // treated PublishedUnverified as a completed settled write
        // (its Boolean is true), so when the atomic publication's
        // actual content was a different marker (e.g. an unverified
        // "C:<op>") the direct repair never ran and the chain could
        // end sendable. The direct write is safe to run here: it
        // first re-reads the marker and leaves a healthy S: that
        // actually stands byte-for-byte intact.
        val atomicSettledOk = writeSettledMarker(jobId, op)
        val settledEstablished =
            (atomicSettledOk &&
                lastAtomicSettledWriteResult == MarkerWriteResult.Verified) ||
                writeSettledMarkerDirect(jobId, op)
        when {
            settledEstablished ->
                progressed = true
            writeFailedSaveTombstone(jobId, op) -> progressed = true
            writeClearedMarkerGuarded(jobId, op) -> {
                // Round 24 (mandatories 13/21): the body deletion's
                // own success is progress (see the else branch).
                val bodyDeleted = try { deleteOp(fileFor(jobId)) }
                    catch (_: Exception) { false }
                if (bodyDeleted) progressed = true
                if (bodyDeleted || confirmedAbsent(fileFor(jobId))) {
                    // Round 22 (mandatory 18): the guarded deletion —
                    // an S: marker is deleted only once this
                    // operation's commit evidence is confirmed gone.
                    if (deleteFailedMarkerGuardingSettled(jobId, op)) {
                        progressed = true
                    }
                }
                progressed = true
            }
            else -> {
                // Break the sendable combinations directly: the body
                // first (while the F: marker still classifies it),
                // then this operation's marker, then the commit
                // evidence. Round 22 (mandatory 18): EVERY marker
                // deletion on this path goes through the guarded
                // deletion — round 21 called deleteFailedMarker()
                // directly here, so a healthy S:<op> the direct
                // settled write had just established was deleted
                // again while .committed still named the operation,
                // destroying the settled evidence the existing
                // settledMarkerSurvivesWhenCommittedDeletionFails
                // guarantee protects.
                // Round 24 (mandatories 13/21): the deletions' OWN
                // success is progress, directly — round 23 inferred
                // progress only from the existence-set difference,
                // but a file whose existence read answered Unknown
                // at the round's start is in NEITHER set (before or
                // after), so a body deletion that actually succeeded
                // in exactly that round registered as no progress,
                // the cycle ended, and F:<op> + .committed=<op> was
                // restored as an unrestricted Present. The existence
                // difference remains as an auxiliary signal only.
                val bodyDeleted = try { deleteOp(fileFor(jobId)) }
                    catch (_: Exception) { false }
                if (bodyDeleted) progressed = true
                val bodyGone = bodyDeleted || confirmedAbsent(fileFor(jobId))
                if (bodyGone) {
                    if (deleteFailedMarkerGuardingSettled(jobId, op)) {
                        progressed = true
                    }
                }
                if (deleteCommittedEvidence(jobId, op)) progressed = true
            }
        }
        if (chainEndRemedyExistence(jobId) != existenceBefore) progressed = true
        return progressed
    }

    private fun ensureFailedSaveNeverSendableChain(record: PendingApproval) {
        val jobId = record.jobId
        val op = record.operationId
        // The write results are the primary verification. Verified
        // means the published bytes were read back and match;
        // PublishedUnverified means the verified temp bytes were
        // published by the rename but the post-rename read-back itself
        // failed, so the published bytes are NOT confirmed — either
        // way the intended bytes are the ones the rename put in place,
        // so the chain does not depend on a SEPARATE marker re-read
        // succeeding afterwards — a transient re-read fault must not
        // escalate the chain into destroying evidence that is actually
        // in place.
        val unsentWritten = writeFailedMarker(record) || writeFailedMarkerDirect(record)
        deleteCommittedEvidence(jobId, op)
        // Round 14 (mandatory 13, regression fix): a VERIFIED F:
        // publication is itself the proof that the marker now holds
        // the unsent record — a marker RE-READ that fails afterwards
        // (or still shows the pre-write C: through a stale read) must
        // not escalate the chain into overwriting that healthy F: with
        // S:. So when the F: write verified and the two file channels
        // are gone, the chain is done whatever the marker re-read says.
        // (The C:-inclusive commitChannelsGone below still governs the
        // cases where the F: write did NOT verify — mandatory 13-3.)
        if (unsentWritten && commitFilesGone(jobId, op)) {
            // Round 20 (mandatory 11): the operation is proven unsent
            // and its commit evidence is gone — do not leave an
            // INCOMPLETE tombstone remnant behind on this exit (see
            // sanitizeIncompleteFailedSaveTombstone).
            chainUnsentProofOp = op
            sanitizeIncompleteFailedSaveTombstone(jobId, op)
            return
        }
        // Round 22 (mandatory 11, residual 1): the gone check's OWN
        // marker acquisition is used as proof when it obtained one —
        // the marker it read is judged HERE, not only by a fresh
        // re-read that may fail transiently right after.
        val (channelsGone, proofMarker) = commitChannelsGoneWithMarker(jobId, op)
        if (channelsGone) {
            if (unsentWritten) {
                chainUnsentProofOp = op
                sanitizeIncompleteFailedSaveTombstone(jobId, op)
                return
            }
            val proofFromGoneCheck = when (proofMarker) {
                is FailedMarker.Uncommitted ->
                    proofMarker.record.operationId == op
                is FailedMarker.Settled -> proofMarker.operationId == op
                else -> false
            }
            if (proofFromGoneCheck) {
                chainUnsentProofOp = op
                sanitizeIncompleteFailedSaveTombstone(jobId, op)
                return
            }
            when (val markerNow = readFailedMarker(jobId)) {
                is FailedMarker.Uncommitted ->
                    if (markerNow.record.operationId == op) {
                        // Round 21 (mandatory 11): unsent is proven by
                        // this RE-ACQUISITION just as surely as by the
                        // verified write above — the incomplete-remnant
                        // cleanup must run on this exit too. Rounds
                        // 15–20 returned here directly, so a direct F:
                        // write whose confirming read-back alone had
                        // failed (unsentWritten=false) left a "C:12"
                        // remnant standing and stranded the proven-
                        // unsent operation as permanently Unreadable.
                        chainUnsentProofOp = op
                        sanitizeIncompleteFailedSaveTombstone(jobId, op)
                        return
                    }
                is FailedMarker.Settled ->
                    if (markerNow.operationId == op) {
                        chainUnsentProofOp = op
                        sanitizeIncompleteFailedSaveTombstone(jobId, op)
                        return
                    }
                else -> Unit
            }
            // No live commit channel names this operation, and the
            // unsent marker could not be (re)established: remove the
            // body if possible. Whatever marker remains is not an F:
            // for this operation, so no load path restores the record
            // as sendable from it.
            // Round 23 (mandatory 11): the deletion's own read is
            // the last acquisition on this exit too — if IT obtains
            // the complete F:<op> (the re-read just above failed or
            // read differently), the proof completed here is
            // recorded and the cleanup runs, exactly as on the
            // chain tail below.
            if (gone(fileFor(jobId))) {
                val markerAtDeletion = deleteFailedMarker(jobId, op)
                if (markerAtDeletion is FailedMarker.Uncommitted &&
                    markerAtDeletion.record.operationId == op ||
                    markerAtDeletion is FailedMarker.Settled &&
                    markerAtDeletion.operationId == op) {
                    chainUnsentProofOp = op
                    sanitizeIncompleteFailedSaveTombstone(jobId, op)
                }
            }
            return
        }
        // A commit channel STILL names this operation: an F: marker
        // alone would pair with it into Present, so escalate to the
        // settled marker (every load path honours S: as settled, never
        // Present).
        // Round 27 (mandatories 13/18/21): an atomic publication
        // that is only PublishedUnverified does NOT complete this
        // escalation — its actual content was never confirmed, and
        // round 26 returned on its Boolean, skipping the direct
        // repair even when the bytes that actually stood were a
        // different (sendable) marker. The direct repair runs
        // whenever the atomic outcome was PublishedUnverified; a
        // Verified publication, and a plain failure whose pre-write
        // acquisition obtained the healthy S: already standing,
        // complete the escalation as before.
        val chainAtomicSettledOk = writeSettledMarker(jobId, op)
        if (chainAtomicSettledOk &&
            lastAtomicSettledWriteResult != MarkerWriteResult.PublishedUnverified) {
            return
        }
        if (lastAtomicSettledWriteResult == MarkerWriteResult.PublishedUnverified &&
            writeSettledMarkerDirect(jobId, op)) {
            return
        }
        if (chainAtomicSettledOk) return
        // Round 14 (mandatory 13-2): even the S: escalation failed and
        // the commit evidence cannot be revoked. The last resort is
        // the failed-save tombstone: a dedicated channel that names
        // this operation as a FAILED save. load() honours it over
        // every resurrection channel, and its shape cannot collide
        // with a successful save (which never writes it), so the
        // failed operation stays unsendable even with F:/C: +
        // .committed + body all still on disk.
        if (writeFailedSaveTombstone(jobId, op)) return
        // Round 19 (mandatories 13/21-1): before the body/marker
        // deletions below, evaluate the RECOVERY channel — the one
        // channel that can restore this operation as Present after
        // the body is gone (.committed + .recovery naming the same
        // operation resurrect the full record on the body-absent
        // path). Rounds 14–18 ended the chain with the body deletion
        // and the marker deletion, which removed the last evidence
        // standing against that restoration while the pair itself
        // survived (its deletions — or the ownership reads preceding
        // them — had failed): the failed save then came back as an
        // unrestricted Present on the next healthy load and could be
        // auto-sent. So while the pair cannot be confirmed gone,
        // settled-side evidence is established FIRST — the .cleared
        // tombstone naming this operation, which every load path
        // honours over the commit pair (settled, never Present) —
        // and only once it stands are the body and the marker
        // dropped: the deletion order is strongest-evidence-last,
        // never weakest-first.
        // Round 20 (mandatories 13/21): the round-19 shape still
        // completed the body/marker deletions when the guarded
        // .cleared write was REFUSED — including a refusal caused by
        // a TRANSIENT read failure of the previous slot content
        // inside the guard, where the write channel itself was never
        // even tried. That is NOT the identification limit the
        // round-19 review accepted (which requires every durable
        // state change to fail): in that counterexample the F:
        // re-establishment and the body/marker deletions themselves
        // succeeded, and the surviving pair then restored the failed
        // save as an unrestricted Present. The chain therefore no
        // longer treats a guard refusal as permission to finish the
        // deletions while the pair survives:
        //  - the guard itself retries a failed slot read once, so a
        //    transient acquisition failure no longer refuses a write
        //    that would have been permitted (see
        //    writeClearedMarkerGuarded);
        //  - if the tombstone is still not established, the ARMED
        //    failed-save tombstone is (re)established instead: while
        //    it names this operation, every load path classifies the
        //    operation FailedUnsent — body present (the tombstone
        //    check precedes the committed restoration) and body
        //    absent (the recovery restoration checks it too) — so
        //    the chain can end with the body, the F: marker and the
        //    pair all standing, without any of them being sendable;
        //  - the guarded .cleared write is retried once more after
        //    that (the refusal may have cleared with the transient
        //    fault), and only once it stands do the deletions run;
        //  - if NONE of that evidence can be established, the chain
        //    ends WITHOUT the body/marker deletions: the F: marker
        //    re-established above and the body stay in place, so the
        //    deletions are not "completed" over a surviving pair
        //    with nothing standing against it. (Merely sparing the
        //    deletions would not by itself suffice — F: + .committed
        //    is itself a sendable restoration shape — which is why
        //    the tombstone/.cleared establishments above are tried
        //    first; this last resort is reached only when every one
        //    of those durable write channels has failed too.)
        if (!commitFilesGone(jobId, op)) {
            if (writeClearedMarkerGuarded(jobId, op)) {
                if (gone(fileFor(jobId))) {
                    deleteFailedMarker(jobId, op)
                }
                return
            }
            if (writeFailedSaveTombstone(jobId, op)) return
            if (writeClearedMarkerGuarded(jobId, op)) {
                if (gone(fileFor(jobId))) {
                    deleteFailedMarker(jobId, op)
                }
                return
            }
            return
        }
        if (gone(fileFor(jobId))) {
            // Round 23 (mandatory 11): the commit-files-gone
            // re-confirmation above has just established that no
            // commit channel names this operation, and the marker
            // acquisition inside this deletion can complete the
            // unsent proof (a complete F:<op> — or an S:<op> —
            // obtained HERE). Rounds 15–22 recorded the proof only
            // on the chain's earlier exits, so a proof completed on
            // this tail path never reached chainUnsentProofOp, the
            // end-of-chain cleanup never ran, and an incomplete
            // tombstone remnant stranded the proven-unsent operation
            // as permanently Unreadable. The proof is judged from
            // the deletion's OWN read (deleteFailedMarker returns
            // it), not from a further re-read.
            val markerAtDeletion = deleteFailedMarker(jobId, op)
            val proofFromTail = when (markerAtDeletion) {
                is FailedMarker.Uncommitted ->
                    markerAtDeletion.record.operationId == op
                is FailedMarker.Settled -> markerAtDeletion.operationId == op
                else -> false
            }
            if (proofFromTail) {
                chainUnsentProofOp = op
                sanitizeIncompleteFailedSaveTombstone(jobId, op)
            }
        }
    }

    /**
     * Outcome of [saveInternal] (mandatory 15/16, round 9): besides
     * success/failure, whether this save's rename DID publish the new
     * body. save() keys its marker handling on this fact — reported from
     * saveInternal's own control flow — instead of re-reading the body
     * afterwards, because a post-hoc re-read fault (or a misjudged
     * absence) must never roll the judgement back to the pre-publish
     * state and resurrect a prior operation's marker over the new body.
     */
    private enum class SaveOutcome {
        Success,
        /** Body published, failure, and the failure-side state is NOT
         *  yet arbitrated (the exception path): save() must run the
         *  verified chain before reporting failure. */
        FailedPublished,
        /** Round 14 (mandatory 11-3): body published, failure, and the
         *  pre-publish F: marker is verified INTACT with no durable
         *  commit evidence — the record already classifies
         *  FailedUnsent. save() must not touch the marker at all: any
         *  further write (in particular the direct-write fallback)
         *  could only damage the healthy evidence. */
        FailedPublishedMarkerIntact,
        /** Round 14 (mandatory 13): body published, failure, and
         *  [ensureFailedSaveNeverSendable] has ALREADY run inside
         *  saveInternal. save() must not run it again — re-writing F:
         *  over an S:/tombstone escalation the chain just achieved
         *  would undo it. */
        FailedPublishedHandled,
        FailedUnpublished,
    }

    // SAVE SUCCESS CONDITIONS (unified note, round 13 / optional 2).
    // The two save kinds have DIFFERENT success conditions; do not merge
    // them when editing the branches below.
    //  - NORMAL save (stateCheckOnly=false): success requires ALL of
    //    (a) the body published by the verified temp+rename commit point,
    //    (b) at least ONE durable commit channel (C: marker rewrite OR
    //    .committed — the mandatory-12 OR), (c) the .recovery copy
    //    durable (mandatory 21-3, round 12), and (d) the failed-save
    //    tombstone DISARMED (round 15, mandatory 13). The write order
    //    is what makes the failure side safe: the tombstone is armed
    //    before publishing, the recovery copy is written before the
    //    commit channels, and the disarm is last. (Round 19 comment
    //    correction, optional 2: the stronger round-13 claim that
    //    this holds "with no dependence on post-failure cleanup
    //    succeeding" was overstated — the failure shapes that destroy
    //    the armed form itself are carried by the re-arm inside the
    //    disarm judgement and by the failure-side chain, whose end
    //    condition includes the recovery channel; see the
    //    failedSaveFile and ensureFailedSaveNeverSendable notes.)
    //  - RESTRICTION update (stateCheckOnly=true): the operation was
    //    already sent by definition; success is the restriction being
    //    durable through the marker channel and/or the sidecar
    //    (sidecarOutcome). The commit/recovery refreshes in that branch
    //    are maintenance of already-committed evidence, NOT part of
    //    the success condition — except that a failed .recovery refresh
    //    keeps the restricted F: marker instead of rewriting it to C:.
    //    Round 14 (optional 2): the two failure positions are NOT
    //    symmetric. A failure BEFORE the body publish returns Success
    //    only via sidecarOutcome — the sidecar being durable — and a
    //    marker-channel-only success is not credited there. A failure
    //    AFTER the body publish, by contrast, still returns Success
    //    even when both the marker and the sidecar writes failed,
    //    because the published body IS the restricted record: the
    //    restriction is durable through the body itself. When reading
    //    a restriction save's result, "which channel carries the
    //    restriction" therefore depends on where the failure occurred.
    private fun saveInternal(
        record: PendingApproval,
        carriedOps: Set<String> = emptySet(),
    ): SaveOutcome {
        val path = fileFor(record.jobId)
        var published = false
        var sidecarDurable = false
        fun failed() = if (published) SaveOutcome.FailedPublished
            else SaveOutcome.FailedUnpublished
        fun sidecarOutcome() = if (sidecarDurable && record.stateCheckOnly)
            SaveOutcome.Success else failed()
        // Mandatory 6: for a restriction update, persist the restriction
        // evidence FIRST, through every channel available: the marker
        // channel (a full copy of the restricted record, which load()
        // restores from) and the sidecar. If the main write below then
        // fails, load() still returns the record as state-check-only in
        // every future holder/process.
        if (record.stateCheckOnly) {
            // Mandatory 5 (round 14): a markRestricted refusal CAUSED
            // BY another operation's evidence aborts the WHOLE
            // restriction save — before the marker write, before the
            // body publish, and before any .recovery refresh could
            // replace that other operation's evidence. The check runs
            // again after markRestricted in case the evidence changed
            // while the sidecar was being written.
            if (restrictionRefusedForOtherOperation(record, carriedOps)) {
                return SaveOutcome.FailedUnpublished
            }
            // Round 15 (mandatory 5-1): the restricted F: marker is
            // written only AFTER markRestricted has made its decision.
            // Rounds 13/14 wrote F: first, so when the other operation's
            // evidence became readable only INSIDE markRestricted (which
            // then correctly refused), the restricted F:A was already
            // published and was never revoked — the refusal did not
            // actually leave all evidence unchanged. markRestricted
            // itself publishes nothing when it refuses (its snapshot
            // check runs first), so this order makes "refused" mean
            // "nothing of this save was published at all".
            // Round 16 (mandatory 5): the refusal is taken from
            // markRestricted's OWN outcome, not re-derived from a
            // post-hoc re-read. If markRestricted confirmed another
            // operation's evidence even once during THIS save, the
            // whole save aborts — a later re-read failing (and thus
            // dropping that evidence from the re-check) must never
            // overturn the refusal and publish the restricted record.
            val markOutcome = markRestrictedDetailed(record, carriedOps)
            if (markOutcome == MarkRestrictedOutcome.RefusedOtherOperation) {
                return SaveOutcome.FailedUnpublished
            }
            sidecarDurable = markOutcome == MarkRestrictedOutcome.Durable
            if (!sidecarDurable && restrictionRefusedForOtherOperation(record, carriedOps)) {
                return SaveOutcome.FailedUnpublished
            }
            writeFailedMarker(record)
        }
        return try {
            val bytes = PendingApprovalRecord.encode(record)
            val temp = File(path.path + ".new")
            if (!writeOp(temp, bytes)) {
                deleteOp(temp)
                ensureUnsentEvidence(record, temp)
                return sidecarOutcome()
            }
            // Verify the temp file before committing: a short/corrupt write
            // must never become the stored record. Mandatory 11 (round 6):
            // a read EXCEPTION during this verification is a failure stage
            // like any other — the temp file still gets its cleanup attempt
            // instead of being left behind as a marker-less `.new` that
            // every later load reads as Unreadable (permanent suppression
            // for an operation that was never sent).
            val tempVerified = try { readOp(temp).contentEquals(bytes) } catch (_: Exception) { false }
            if (!tempVerified) {
                deleteOp(temp)
                ensureUnsentEvidence(record, temp)
                return sidecarOutcome()
            }
            // Round 15 (mandatory 13): arm the failed-save tombstone
            // BEFORE publishing anything. From here on, EVERY failure
            // exit of this save leaves the armed tombstone in place, so
            // no later load can restore this operation as Present,
            // however many of the post-publish steps (recovery write,
            // commit channels, marker/body deletions in the failure
            // chain) also fail. If the tombstone cannot even be armed,
            // abort before publishing — the main file is still
            // untouched and this operation can never become sendable.
            if (!record.stateCheckOnly && !writeFailedSaveTombstone(record.jobId, record.operationId)) {
                if (!gone(temp)) ensureUnsentEvidence(record, temp)
                return SaveOutcome.FailedUnpublished
            }
            // Mandatory 5/11: establish the durable uncommitted marker
            // BEFORE publishing. If it cannot be established, abort here —
            // the main file is still untouched and this operation can never
            // become sendable later. Every failure AFTER this point is
            // classified by load() through the marker, so the guarantee
            // "a save that reports failure never leaves a sendable record"
            // does not depend on post-publish deletion/overwrite success.
            if (!record.stateCheckOnly && !writeFailedMarker(record)) {
                // Mandatory 11 (round 8): if the temp deletion ALSO
                // fails, the temp is this operation's only remaining
                // trace. Retry the marker as recoverable evidence; if
                // that still fails, load()'s temp-alone classification
                // (decodable temp + no marker record + no committed
                // evidence = never published) keeps the operation
                // recoverable instead of permanently Unreadable.
                if (!gone(temp)) ensureUnsentEvidence(record, temp)
                // A partially written marker left by the failed write must
                // not linger as a corrupt suppression source (mandatory 11).
                if (readFailedMarker(record.jobId) is FailedMarker.Corrupt) {
                    deleteOp(failedFile(record.jobId))
                }
                return SaveOutcome.FailedUnpublished
            }
            // rename is the atomic commit point. If it fails, any existing
            // record stays exactly as it was: never delete it to retry.
            if (!renameOp(temp, path)) {
                deleteOp(temp)
                ensureUnsentEvidence(record, temp)
                return sidecarOutcome()
            }
            published = true
            // The rename of the VERIFIED temp file is the commit point
            // (review follow-up, mandatory 5): the bytes on disk are exactly
            // the bytes that were verified in temp, so a transient read-back
            // failure right after the rename does not un-commit the save.
            // A read-back that succeeds but shows DIFFERENT bytes is not a
            // transient failure: this save FAILS. The record must never
            // become sendable — the uncommitted marker written above makes
            // load() classify it as FailedUnsent (mandatory 11), whether or
            // not the best-effort deletion here succeeds.
            val stored = try { readOp(path) } catch (_: Exception) { null }
            if (stored != null && !stored.contentEquals(bytes)) {
                deleteOp(path)
                // Round 14 (mandatory 11-3): no commit channel has been
                // attempted yet and the pre-publish F: marker is
                // intact — the record already classifies FailedUnsent,
                // so save() must not write the marker again.
                return SaveOutcome.FailedPublishedMarkerIntact
            }
            // Mandatory 12: the save may only report success — and the
            // caller may only start the POST — once the record is durable
            // as POSSIBLY SENT. That needs at least one committed-evidence
            // channel: the dedicated committed file, or the F: -> C:
            // marker rewrite. Both failures are reported (save returns
            // false and nothing is sent); the still-intact F: marker then
            // classifies the record as known-unsent, which is true,
            // because no POST was started.
            if (!record.stateCheckOnly) {
                // Round 15 (mandatory 13/21-3): the recovery copy is
                // written FIRST, before either commit channel. Rounds
                // 12–14 wrote it last, so its failure arrived with the
                // commit evidence already durable and the whole
                // guarantee depended on revoking that evidence
                // afterwards — a chain whose own last steps could fail
                // (round 15, mandatory 13-2). Written first, a recovery
                // failure is trivially safe: no commit channel has been
                // attempted, the pre-publish F: marker is intact, and
                // the armed failed-save tombstone stands, so the record
                // classifies FailedUnsent with no cleanup at all.
                if (!writeRecoveryEvidence(record)) {
                    return SaveOutcome.FailedPublishedMarkerIntact
                }
                // Mandatory 13: a channel whose rename published the
                // evidence but whose read-back failed (PublishedUnverified)
                // IS committed — the evidence is on disk and a later load
                // would restore the record as sendable, so reporting
                // failure here would create exactly the "told unsent, sent
                // later" contradiction. Only a channel that published
                // nothing counts as failed.
                val commitResult = commitFailedMarker(record)
                var evidenceResult = writeCommittedEvidence(record)
                // Round 26 (mandatory 5): the committed-evidence
                // write aborted its replacement because its OWN
                // pre-write settled check could not confirm the
                // foreign operation settled — that check's .cleared
                // read failed transiently. The abort must not be
                // final for this save unit: when the outcome
                // judgement NOW confirms the foreign operation
                // settled (its reads recovered), the independent
                // commit write is retried, so a usable commit
                // channel is not lost to a transient fault at the
                // write stage. An UNSETTLED foreign operation is
                // never retried over (the refusal below stands).
                if (evidenceResult == MarkerWriteResult.Failed &&
                    foreignCommitEvidenceOp != null &&
                    foreignCommitEvidenceOp != record.operationId &&
                    foreignCommitEvidenceSettled(
                        record.jobId, foreignCommitEvidenceOp!!)) {
                    evidenceResult = writeCommittedEvidence(record)
                }
                // Round 24 (mandatory 5): the committed-evidence
                // write's OWN pre-write acquisition obtained a
                // complete DIFFERENT operation's commit evidence and
                // aborted the replacement. That obtained fact is a
                // refusal for this save — it must not be dropped
                // while the save goes on to report success over the
                // other operation's evidence. The failure-side chain
                // arbitrates this save's own state before the failure
                // is reported (the other operation's evidence itself
                // is never touched by it: its deletions name only
                // this record's operation).
                // Round 27 (mandatory 5): the settled judgement here
                // is this save unit's FINAL evaluation of the
                // independent commit channel, and it is judged by
                // actually WRITING when it passes. Rounds 24–26
                // evaluated the channel only at the write stage and
                // at the one retry the write stage's outcome
                // triggered, so when the settled confirmation
                // recovered only at THIS final judgement (the
                // write-stage and retry-stage .cleared reads both
                // failed, the final read recovered), the save failed
                // with both commit channels down even though the
                // foreign operation stood confirmed settled and the
                // replacement was writable. The commit path's
                // success is therefore evaluated at the save unit's
                // final judgement: settled-confirmed and writable
                // means the write runs HERE, before the outcome is
                // fixed. An UNSETTLED foreign operation is never
                // written over — the refusal below stands unchanged.
                if (foreignCommitEvidenceOp != null &&
                    foreignCommitEvidenceOp != record.operationId) {
                    if (foreignCommitEvidenceSettled(
                            record.jobId, foreignCommitEvidenceOp!!)) {
                        if (evidenceResult != MarkerWriteResult.Verified &&
                            evidenceResult != MarkerWriteResult.PublishedUnverified) {
                            evidenceResult = writeCommittedEvidence(record)
                            // The retry's own pre-write acquisition
                            // may have obtained ANOTHER unsettled
                            // foreign operation: that obtained fact
                            // refuses this save exactly as the first
                            // one did.
                            if (foreignCommitEvidenceOp != null &&
                                foreignCommitEvidenceOp != record.operationId &&
                                !foreignCommitEvidenceSettled(
                                    record.jobId, foreignCommitEvidenceOp!!)) {
                                ensureFailedSaveNeverSendable(record)
                                return SaveOutcome.FailedPublishedHandled
                            }
                        }
                    } else {
                        ensureFailedSaveNeverSendable(record)
                        return SaveOutcome.FailedPublishedHandled
                    }
                }
                fun durable(r: MarkerWriteResult) =
                    r == MarkerWriteResult.Verified ||
                        r == MarkerWriteResult.PublishedUnverified
                val committedEvidence = durable(commitResult) || durable(evidenceResult)
                // Round 26 (mandatories 5/12/21): a C: marker write
                // that ended PublishedMismatch left CORRUPT bytes
                // (e.g. "C:12") in the marker channel, which load()
                // classifies Unreadable — the independent .committed
                // success alone therefore does NOT make this save
                // recoverable under the same operation id, and
                // round 25 reported success (and the holder started
                // the POST) on exactly that unrecoverable
                // combination. The marker channel must first be
                // repaired into a recoverable combination: a retry
                // of the C: rewrite that durably publishes the
                // complete marker, or the corrupt marker's removal
                // confirmed absent (the durable .committed channel
                // then vouches for the body on its own, as load()
                // already allows). Only when neither repair lands
                // does the save fail — through the failure-side
                // chain, exactly like the both-channels-mismatch
                // case below.
                if (commitResult == MarkerWriteResult.PublishedMismatch &&
                    durable(evidenceResult)) {
                    // Round 27 (mandatories 5/12/21): the repair
                    // RETRY is judged by a stricter rule than a
                    // first publication. This marker channel has
                    // already CONFIRMED a mismatch publication once
                    // in this save, so a retry that merely publishes
                    // unverified (PublishedUnverified) may well have
                    // put the same corrupt bytes back — round 26
                    // counted it repaired through the ordinary
                    // durable() rule, reported success, and left a
                    // corrupt marker that no same-id recovery can
                    // restore from. The retry therefore counts as
                    // repaired only when its content is CONFIRMED:
                    // a Verified publication, or a fresh acquisition
                    // that actually obtains the complete C: marker
                    // for this operation, or the corrupt marker's
                    // removal confirmed absent (below). The ordinary
                    // commit judgement for a FIRST publication is
                    // unchanged — PublishedUnverified still counts
                    // as committed there (the existing
                    // readBackFailureAfterCommittedRenameCountsAsCommitted
                    // guarantee).
                    var repaired = commitFailedMarker(record) ==
                        MarkerWriteResult.Verified
                    if (!repaired) {
                        val markerNow = readFailedMarker(record.jobId)
                        if (markerNow is FailedMarker.Committed &&
                            markerNow.operationId == record.operationId) {
                            repaired = true
                        } else if (markerNow is FailedMarker.Corrupt &&
                            deleteOp(failedFile(record.jobId)) &&
                            readFailedMarker(record.jobId) is FailedMarker.Absent) {
                            repaired = true
                        }
                    }
                    if (!repaired) {
                        deleteCommittedEvidence(record.jobId, record.operationId)
                        ensureFailedSaveNeverSendable(record)
                        return SaveOutcome.FailedPublishedHandled
                    }
                }
                if (!committedEvidence) {
                    // Mandatory 13 (round 7/8): a channel that published
                    // MISMATCHED bytes destroyed the previous F: marker —
                    // whether the mismatch is still on disk
                    // (PublishedMismatch) or was removed again
                    // (MismatchRemoved), it must not be cited as "the F:
                    // evidence stands". Round 13: the re-establishment is
                    // the shared verified chain — unsent marker, commit
                    // revocation, settled marker, body removal — so no
                    // branch of this failure can leave a sendable record.
                    // Mandatory 11-3 (round 14): when BOTH channels
                    // simply failed BEFORE publishing (plain Failed —
                    // the mismatch machinery restored or never touched
                    // the previous bytes), the intact F: marker already
                    // classifies the record FailedUnsent, exactly as at
                    // the faa55ef baseline. Round 13 routed this case
                    // through the chain too, whose direct-write fallback
                    // could TRUNCATE the healthy F: marker mid-write and
                    // turn a recoverable FailedUnsent into a corrupt,
                    // permanently Unreadable state. The chain now runs
                    // only when a mismatch actually destroyed the F:.
                    // Round 15: even in the mismatch case the armed
                    // tombstone stands behind the chain, so a chain
                    // whose own final steps fail still cannot leave a
                    // Present state behind.
                    if (commitResult == MarkerWriteResult.PublishedMismatch ||
                        commitResult == MarkerWriteResult.MismatchRemoved ||
                        evidenceResult == MarkerWriteResult.PublishedMismatch ||
                        evidenceResult == MarkerWriteResult.MismatchRemoved) {
                        // Round 15: this save's own recovery copy —
                        // written before the commit channels — is
                        // removed first, so the chain's channel-gone
                        // judgement sees the same state the round-14
                        // order produced (recovery written last, hence
                        // absent when the commit step failed). Deleting
                        // it is safe: this save has not succeeded, and
                        // the armed tombstone plus the F: handling in
                        // the chain classify the operation from here.
                        deleteCommittedEvidence(record.jobId, record.operationId)
                        ensureFailedSaveNeverSendable(record)
                        return SaveOutcome.FailedPublishedHandled
                    }
                    return SaveOutcome.FailedPublishedMarkerIntact
                }
            } else {
                // A restricted record is already sent by definition; still
                // refresh the committed channels on a best-effort basis.
                // Mandatory 6 (round 12): the recovery copy is refreshed
                // with the RESTRICTED record FIRST — round 11 refreshed
                // it only on normal saves, so a restriction update left
                // the old unrestricted .recovery behind, and a later
                // body loss restored the operation UNRESTRICTED from it
                // (the F: marker by then holds only "C:<id>"). If the
                // recovery refresh fails, the restricted F: marker is
                // kept instead of being rewritten to C:, so the
                // restriction evidence itself survives the body loss.
                // Mandatory 5 (round 14): the .recovery refresh is
                // skipped entirely when markRestricted did not make
                // the restriction durable — refreshing it anyway is
                // what replaced another operation's recovery copy
                // after a refusal in round 13.
                if (sidecarDurable && writeRecoveryEvidence(record)) {
                    commitFailedMarker(record)
                }
                writeCommittedEvidence(record)
                // Round 24 (mandatory 5): same obtained-fact rule on
                // the restriction branch — the final committed
                // refresh's pre-write acquisition obtained another
                // operation's complete commit evidence and aborted
                // the replacement, so this save must NOT report
                // success over it. The body is already published, so
                // the outcome is the published-failure one; the
                // holder's fallback (load() re-classification, then
                // markRestricted) re-arbitrates with the evidence
                // still standing.
                if (foreignCommitEvidenceOp != null &&
                    foreignCommitEvidenceOp != record.operationId &&
                    !foreignCommitEvidenceSettled(record.jobId, foreignCommitEvidenceOp!!)) {
                    return failed()
                }
            }
            // A successful save supersedes stale sidecars/markers for this
            // job. The sidecar is removed only when it is verifiably this
            // job's sidecar and not this record's own restriction channel.
            if (!record.stateCheckOnly) {
                // Round 15 (mandatory 13): the disarm is the save's
                // FINAL success condition. Every success ingredient
                // (body, recovery copy, a commit channel) is durable
                // at this point, but the armed tombstone still names
                // this operation as a failed save; reporting success
                // now would let the holder send an operation that
                // load() classifies FailedUnsent — and, worse, the
                // classification the user was told ("not sent") would
                // depend on a later deletion succeeding. If the disarm
                // rewrite cannot be published, the save FAILS instead:
                // nothing has been sent, and the armed tombstone keeps
                // every later load at FailedUnsent. (Round 19 comment
                // correction, optional 2: rounds 15–17 ran no
                // failure-side chain here, but round 18 split the two
                // failure shapes — ArmedRemains still needs none,
                // while Unknown DOES run the full chain below before
                // the failure is reported, because a mismatched disarm
                // publication may have destroyed the armed form.)
                // Round 16 (mandatories 12/21): only a CONFIRMED
                // disarm (DisarmResult.Disarmed) authorises success.
                // ArmedRemains and Unknown (the confirming read
                // failed) both fail the save — no POST may start from
                // a save whose armed tombstone might still be on disk.
                val disarmResult =
                    disarmFailedSaveTombstoneResult(record.jobId, record.operationId)
                if (disarmResult != DisarmResult.Disarmed) {
                    // Round 18 (mandatories 13/21): ArmedRemains is safe
                    // as-is — the armed tombstone verifiably names this
                    // operation, so every later load reads FailedUnsent.
                    // Unknown is NOT: a mismatched disarm publication
                    // may have destroyed the armed form and the re-arm
                    // inside the disarm judgement also failed, so no
                    // channel currently guarantees "never sent". Run
                    // the full failure-side chain (unsent marker,
                    // commit revocation, settled escalation, tombstone)
                    // before reporting the failure, exactly as for the
                    // commit-channel mismatch case above; the state is
                    // then arbitrated, so FailedPublishedHandled is
                    // accurate and save() must not run the chain twice.
                    if (disarmResult == DisarmResult.Unknown) {
                        ensureFailedSaveNeverSendable(record)
                    }
                    return SaveOutcome.FailedPublishedHandled
                }
                if (readRestrictedResult(record.jobId) is ReadResult.Ok) {
                    deleteOp(restrictedFile(record.jobId))
                }
                if (readClearedResult(record.jobId) is ReadResult.Ok) {
                    deleteClearedIfSafe(record.jobId)
                }
            }
            SaveOutcome.Success
        } catch (_: Exception) {
            // Mandatory 11: even on an unexpected exception the temp file
            // gets its cleanup attempt — and if that fails too, the
            // failed-save marker is left as evidence so a later load can
            // classify (and clean) the never-sent record instead of
            // suppressing the job forever on a marker-less `.new`.
            val temp = File(path.path + ".new")
            try { deleteOp(temp) } catch (_: Exception) { Unit }
            try { ensureUnsentEvidence(record, temp) } catch (_: Exception) { Unit }
            if (sidecarDurable && record.stateCheckOnly) SaveOutcome.Success else failed()
        }
    }

    /** Tri-state temp ownership (mandatory 11, round 6). */
    private sealed interface TempOp {
        data object Absent : TempOp
        data class Known(val operationId: String) : TempOp
        /** The temp exists but its operation cannot be determined right
         *  now (read exception or partial write). Unknown is NOT the same
         *  as "a different operation's temp". */
        data object Unknown : TempOp
        /** Mandatory 19 (round 10): the temp's READ failed — its content
         *  is unknown, which is a different fact from bytes that were
         *  read and failed to decode ([Unknown]). A read-failed temp is
         *  never deleted on another operation's behalf. */
        data object ReadFailed : TempOp
    }

    /**
     * Full temp classification (mandatory 19, round 10): absence, READ
     * failure, DECODE failure and a decoded record are four different
     * facts. Only [DecodeFailed] is known scratch; [ReadFailed] content
     * may be a complete restricted record of an already-sent operation.
     */
    private sealed interface TempState {
        data object Absent : TempState
        data object ReadFailed : TempState
        data object DecodeFailed : TempState
        data class Known(val record: PendingApproval) : TempState
    }

    private fun tempState(jobId: String): TempState {
        val temp = File(fileFor(jobId).path + ".new")
        return when (val raw = readRaw(temp)) {
            ReadResult.Absent -> TempState.Absent
            ReadResult.Failed -> TempState.ReadFailed
            is ReadResult.Ok -> try {
                val decoded = PendingApprovalRecord.decode(raw.value, jobId)
                observedCollector?.add(decoded.operationId)
                // Round 26 (mandatory 5): see otherChannelObtainedOps.
                otherChannelObtainedOps += decoded.operationId
                TempState.Known(decoded)
            } catch (_: Exception) { TempState.DecodeFailed }
        }
    }

    /**
     * Removes a leftover temp file that belongs to [operationId]
     * (mandatory 11: cleanup of a known-unsent / settled operation must
     * not leave a `.new` behind that the next load reads as Unreadable).
     * Returns true when no temp file for this operation remains. A temp
     * whose operation is KNOWN to be another operation's is left alone; a
     * temp whose operation is UNKNOWN is deleted on this operation's
     * behalf — and if that deletion fails, false is returned so the
     * caller does NOT go on to delete the unsent evidence marker first
     * (mandatory 11, round 6).
     */
    private fun deleteTempFor(jobId: String, operationId: String): Boolean {
        val temp = File(fileFor(jobId).path + ".new")
        // Round 16 (mandatory 19): a temp that reads (at deletion time)
        // as a RESTRICTED record is a post-send restriction update,
        // never unsent scratch — it is not deleted on any cleanup
        // path, whatever an earlier (possibly failed) pre-check read
        // said. Judgement and deletion use this same read.
        // The deletion decision below is made from THIS single read
        // (stateNow), not a second one: a read that recovers between
        // a pre-check and the deletion must not change what is
        // deleted (mandatory 19, round 16).
        val stateNow = tempState(jobId)
        if (stateNow is TempState.Known && stateNow.record.stateCheckOnly) return false
        return when (stateNow) {
            TempState.Absent -> true
            is TempState.Known ->
                if (stateNow.record.operationId != operationId) true // another op's temp
                else gone(temp)
            TempState.DecodeFailed -> gone(temp)
            // Mandatory 19 (round 10): a temp that cannot be READ right
            // now is never deleted on this operation's behalf — its
            // content is unknown (it may be a restriction update for an
            // already-sent operation). The cleanup aborts with the
            // caller's evidence intact and can be retried once reads
            // recover.
            TempState.ReadFailed -> false
        }
    }

    /**
     * Disposes of a temp file that is ANOTHER operation's only trace
     * (mandatory 11, round 7): a temp is pre-publish by construction (the
     * marker is written and the body renamed before any save can report
     * success), so when that operation has no body, no marker record and
     * no committed evidence left, it was never sent — its temp must not
     * outlive the cleanup of the operation that IS being erased and turn
     * every later load into permanent Unreadable suppression.
     */
    /**
     * Returns true when no orphan temp remains (or none was disposable).
     * Mandatory 11 (round 8): the deletion RESULT is part of the
     * caller's cleanup verdict — erasing the current operation's
     * evidence first and THEN failing to dispose of the orphan temp
     * would strand the temp with no cleanup path back to it.
     */
    private fun deleteOrphanTemp(jobId: String, erasedOperationId: String): Boolean {
        // Round 17 (mandatory 19-2): the orphan judgement uses the
        // FULL temp classification, not just the operation id. Round
        // 16 extracted only the id via tempRecordOperation() and threw
        // the restricted attribute (stateCheckOnly) away, so another
        // operation's RESTRICTED temp — possibly its only restriction
        // evidence — was deleted here as an "orphan" before
        // deleteTempFor()'s restricted guard could ever see it. A
        // restricted temp is never disposable on this path: the
        // cleanup aborts with the temp intact, exactly as
        // deleteTempFor() judges it.
        val orphanState = tempState(jobId)
        if (orphanState is TempState.Known && orphanState.record.stateCheckOnly &&
            orphanState.record.operationId != erasedOperationId) return false
        val op = when (orphanState) {
            is TempState.Known -> TempOp.Known(orphanState.record.operationId)
            TempState.Absent -> TempOp.Absent
            TempState.ReadFailed -> TempOp.ReadFailed
            TempState.DecodeFailed -> TempOp.Unknown
        }
        if (op !is TempOp.Known || op.operationId == erasedOperationId) return true
        when (val marker = readFailedMarker(jobId)) {
            is FailedMarker.Uncommitted ->
                if (marker.record.operationId == op.operationId) return true
            is FailedMarker.Committed ->
                if (marker.operationId == op.operationId) return true
            is FailedMarker.Settled ->
                if (marker.operationId == op.operationId) return true
            else -> Unit
        }
        if ((readCommittedResult(jobId) as? ReadResult.Ok)?.value == op.operationId) return true
        return gone(File(fileFor(jobId).path + ".new"))
    }

    /**
     * The known-unsent cleanup shared by clear() and clearFailedUnsent():
     * re-verifies the committed channel at deletion time, removes body,
     * temp, marker and side evidence together, and disposes of an orphan
     * temp left by a later failed save.
     */
    private fun eraseUnsent(jobId: String, operationId: String): Boolean {
        val path = fileFor(jobId)
        // Round 15 (mandatory 11-1): an ARMED failed-save tombstone for
        // this operation is durable proof that its save reported
        // failure and nothing was ever sent (round 15 made the arm /
        // disarm part of the save procedure itself). Commit / recovery
        // remnants of THAT operation are then known residue of the
        // failed save, not evidence of a possibly-sent operation: the
        // cleanup DELETES them and refuses only while a deletion
        // actually fails. Rounds 12–14 refused on their mere PRESENCE,
        // so once storage recovered the cleanup still never ran and
        // the job stayed unusable for a new explicit approval forever.
        // Without the tombstone proof, the round-12/12-3 refusals
        // below stand unchanged.
        val failedSaveProof =
            (readFailedSaveResult(jobId) as? ReadResult.Ok)?.value == operationId
        // Round 15 (mandatory 19): a KNOWN restricted temp for this
        // operation is a post-send restriction update's record, never
        // unsent scratch — the unsent cleanup must not dispose of it
        // (deleteTempFor is only reached once this is excluded).
        when (val ts = tempState(jobId)) {
            is TempState.Known ->
                if (ts.record.operationId == operationId && ts.record.stateCheckOnly) return false
            // Round 16 (mandatory 19): a temp whose pre-cleanup read
            // FAILED has unknown content — the cleanup refuses here
            // instead of proceeding to a later deleteTempFor whose
            // re-read may have recovered to a RESTRICTED record for
            // this operation (which the old shape then deleted).
            // Judgement and deletion must use the same fact: a failed
            // read is never a licence to delete.
            TempState.ReadFailed -> return false
            else -> Unit
        }
        // Mandatory 12: re-verify the committed channel at deletion time.
        // If it now proves this operation may have been sent — or cannot
        // be read at all — the record is NOT erased as known-unsent.
        // Round 16 (mandatories 11/13): the post-deletion re-check is
        // tri-state — a Failed re-read is NOT "gone" (the old cast to
        // Ok collapsed Failed to null and proceeded as if deleted).
        when (val committedNow = readCommittedResult(jobId)) {
            is ReadResult.Ok ->
                if (committedNow.value == operationId) {
                    if (!failedSaveProof) return false
                    deleteOp(committedFile(jobId))
                    when (val after = readCommittedResult(jobId)) {
                        is ReadResult.Ok -> if (after.value == operationId) return false
                        ReadResult.Failed -> return false
                        ReadResult.Absent -> Unit
                    }
                }
            ReadResult.Failed -> return false
            ReadResult.Absent -> Unit
        }
        // Mandatory 12-3 (round 14): the same re-verification for the
        // recovery channel. A surviving .recovery for this operation
        // proves its save reached the commit point, so even when the
        // classification momentarily read FailedUnsent (the commit
        // channels were lost in between), the record — including the
        // .recovery itself — is NOT erased as unsent. Round 15: the
        // failed-save tombstone exception applies here exactly as for
        // the committed channel — a tombstoned operation's recovery
        // copy is failed-save residue (the round-15 save writes it
        // before the commit channels, so a failed save can leave one).
        when (val recoveryNow = readRecoveryResult(jobId)) {
            is ReadResult.Ok ->
                if (recoveryNow.value.operationId == operationId) {
                    if (!failedSaveProof) return false
                    deleteOp(recoveryFile(jobId))
                    // Round 16: tri-state re-check, as for .committed
                    // above — a Failed re-read keeps the proof.
                    when (val after = readRecoveryResult(jobId)) {
                        is ReadResult.Ok ->
                            if (after.value.operationId == operationId) return false
                        ReadResult.Failed -> return false
                        ReadResult.Absent -> Unit
                    }
                }
            ReadResult.Failed -> return false
            ReadResult.Absent -> Unit
        }
        // Mandatory 11 (round 8): dispose of another operation's orphan
        // temp FIRST, while this operation's evidence still exists. If
        // the orphan cannot be removed, the cleanup reports failure with
        // the evidence intact, so a later retry can still reach it.
        if (!deleteOrphanTemp(jobId, operationId)) return false
        val mainGone = gone(path)
        val tempGone = deleteTempFor(jobId, operationId)
        if (mainGone && tempGone) {
            // Round 15 (mandatory 11-2): the evidence deletion order is
            // the round-18/22 principle applied to the failed-save
            // cleanup — an evidence file is dropped only once the
            // evidence it protects is confirmed gone. Commit evidence
            // first, then the marker, and the failed-save tombstone
            // LAST, only after a fresh read confirms the marker no
            // longer names this operation. Rounds 13/14 deleted the
            // tombstone unconditionally after the marker deletion
            // attempt, so a failed marker deletion left a complete
            // lone C:<op> behind — permanent Unreadable for an
            // operation that was never sent.
            deleteCommittedEvidence(jobId, operationId)
            deleteFailedMarker(jobId, operationId)
            val markerStillNames = when (val m = readFailedMarker(jobId)) {
                is FailedMarker.Uncommitted -> m.record.operationId == operationId
                is FailedMarker.Committed -> m.operationId == operationId
                is FailedMarker.Settled -> m.operationId == operationId
                FailedMarker.ReadFailed -> true
                FailedMarker.Absent, FailedMarker.Corrupt -> false
            }
            if (markerStillNames) return false
            // Round 16 (mandatories 11/13): the tombstone is dropped
            // only once the RESURRECTION evidence itself (.committed /
            // .recovery / C:) is confirmed gone by fresh reads —
            // evidenceGone returns false on any channel that still
            // names this operation AND on any channel whose read
            // FAILED. Rounds 13–15 checked only the marker here, so a
            // failed .committed/.recovery deletion followed by a
            // failed confirming read still lost the tombstone and
            // manufactured a sendable remnant combination.
            if (!evidenceGone(jobId, operationId)) return false
            deleteOp(restrictedFile(jobId))
            deleteFailedSaveTombstone(jobId, operationId)
        }
        return mainGone && tempGone
    }

    /**
     * Round 24 (mandatory 11-3): the writer-side cleanup for the
     * failed-save remnant shape. The caller is the side that KNOWS
     * this operation's save failed (and was therefore never sent) —
     * see the interface note. The shape is re-verified strictly
     * here: a lone `.committed` naming [operationId], a failed-save
     * tombstone whose obtained content is an armed form (any
     * operation — including the mismatched bytes of a failed disarm
     * publication, which verdict-wise read as a foreign armed form)
     * or proven-incomplete content, and NO body, marker, recovery
     * copy, sidecar or temp. A tombstone that reads as a complete
     * DISARM form, an absent tombstone, or any channel that cannot
     * be read right now refuses — those shapes keep load()'s
     * Unreadable (round 17 semantics are untouched). Erasure order:
     * the commit evidence first, the tombstone last, and success is
     * only reported once a fresh load reads None.
     */
    override fun clearFailedSaveRemnant(jobId: String, operationId: String): Boolean {
        val committed = readCommittedResult(jobId)
        if (committed !is ReadResult.Ok || committed.value != operationId) return false
        val tombstoneRaw = readRaw(failedSaveFile(jobId))
        if (tombstoneRaw !is ReadResult.Ok) return false
        // Ok = armed form (any operation); Failed = content proven
        // incomplete by its own bytes. Absent (a complete disarm
        // form) is NOT failed-save evidence and refuses.
        if (failedSaveVerdict(tombstoneRaw.value) is ReadResult.Absent) return false
        if (readRaw(fileFor(jobId)) !is ReadResult.Absent) return false
        if (readFailedMarker(jobId) !is FailedMarker.Absent) return false
        if (readRecoveryResult(jobId) !is ReadResult.Absent) return false
        if (readRestrictedResult(jobId) !is ReadResult.Absent) return false
        if (tempState(jobId) !is TempState.Absent) return false
        // Erasure: commit evidence first (a settled pair's leftover
        // .cleared for another operation is dropped only once that
        // operation's evidence is confirmed gone), tombstone last.
        if (!gone(committedFile(jobId))) return false
        if (readCommittedResult(jobId) !is ReadResult.Absent) return false
        deleteClearedIfSafe(jobId)
        if (!gone(failedSaveFile(jobId))) return false
        return load(jobId) is PendingApprovalLoad.None
    }

    override fun clearFailedUnsent(jobId: String, operationId: String): Boolean {
        // Round 17 (mandatory 11): the record-less remnant shape — a
        // lone .committed plus an ARMED failed-save tombstone naming
        // this operation, with no body, marker, recovery copy or
        // sidecar left — has no record load() could classify
        // FailedUnsent, so the re-classification below can never reach
        // its cleanup. The tombstone is the unsent proof; erase
        // exactly that shape through the shared erasure (whose own
        // re-verifications still apply) and confirm nothing remains.
        val loneRemnant = (readFailedSaveResult(jobId) as? ReadResult.Ok)?.value == operationId &&
            (readCommittedResult(jobId) as? ReadResult.Ok)?.value == operationId &&
            readRaw(fileFor(jobId)) is ReadResult.Absent &&
            readFailedMarker(jobId) is FailedMarker.Absent &&
            readRecoveryResult(jobId) is ReadResult.Absent &&
            readRestrictedResult(jobId) is ReadResult.Absent
        if (loneRemnant) {
            if (!eraseUnsent(jobId, operationId)) return false
            return load(jobId) is PendingApprovalLoad.None
        }
        // Mandatory 12 (round 7): the caller's PURPOSE is unsent cleanup.
        // Re-classify first: if the record now loads as Present (a
        // committed-evidence existence fault has cleared) or Unreadable,
        // erase NOTHING — the classification the cleanup was based on no
        // longer holds.
        val current = load(jobId)
        if (current !is PendingApprovalLoad.FailedUnsent ||
            current.record.operationId != operationId) return false
        if (!eraseUnsent(jobId, operationId)) return false
        // Erasure is only complete when nothing sendable/indeterminate
        // for this operation remains.
        return load(jobId) is PendingApprovalLoad.None
    }

    override fun clear(jobId: String, operationId: String): Boolean {
        // Only the exact operation that was recorded may end the record; a
        // stale screen must never clear a newer attempt's suppression.
        val path = fileFor(jobId)
        return when (val current = load(jobId)) {
            is PendingApprovalLoad.Present -> {
                if (current.record.operationId != operationId) return false
                // Mandatory 9 (round 9; generalised round 10): when
                // resurrection evidence for this operation is still on
                // disk, deleting the BODY first and dying before the
                // channel deletions would resurrect this settled
                // operation as Present on the next load. So on a FIRST
                // clear the settled evidence is made durable BEFORE the
                // body is touched: every intermediate state of the
                // erasure then still reads as settled. Round 9 applied
                // this only when the F:+.committed pair could be
                // RE-READ successfully at this exact moment and no
                // tombstone of any operation existed — a re-read fault
                // (mandatory 9-1) or another operation's leftover
                // tombstone (mandatory 9-2) silently skipped the
                // pre-persist, and the C:+.committed form (mandatory
                // 18) was never covered at all. Round 10: the
                // pre-persist depends only on settled evidence for THIS
                // operation not already being durable. An existing
                // tombstone for a DIFFERENT operation is not a
                // substitute — the S: channel carries this operation's
                // evidence instead, leaving the other tombstone intact.
                // If neither settled channel can be written, the
                // erasure does not start and the caller retries.
                val clearedNow = readClearedResult(jobId)
                val markerNowForClear = readFailedMarker(jobId)
                val settledAlreadyDurable =
                    (clearedNow is ReadResult.Ok && clearedNow.value == operationId) ||
                        (markerNowForClear is FailedMarker.Settled &&
                            markerNowForClear.operationId == operationId)
                if (!settledAlreadyDurable) {
                    val prePersisted = if (clearedNow is ReadResult.Ok) {
                        // .cleared is held by another operation: prefer
                        // the S: channel for this operation.
                        writeSettledMarker(jobId, operationId) ||
                            writeClearedMarkerGuarded(jobId, operationId)
                    } else {
                        writeClearedMarkerGuarded(jobId, operationId) ||
                            writeSettledMarker(jobId, operationId)
                    }
                    if (!prePersisted) return false
                }
                val mainGone = gone(path)
                if (mainGone) {
                    deleteTempFor(jobId, operationId)
                    deleteOp(restrictedFile(jobId))
                    // Mandatory 9 (round 8): the resurrection channels
                    // (F: marker, .committed) are deleted BEFORE the
                    // .cleared tombstone, and the tombstone is dropped
                    // only once those channels are confirmed gone —
                    // dying between the tombstone deletion and the
                    // channel deletions would resurrect the settled
                    // operation as Present.
                    // Mandatory 18 (round 11): when the settled evidence
                    // is the S: marker (pre-persisted because .cleared
                    // was unavailable or held by another operation), the
                    // SAME rule applies to it: S: is deleted only after
                    // this operation's commit evidence is gone. The old
                    // order deleted S: (inside deleteFailedMarker) before
                    // .committed, so dying in between stranded a lone
                    // .committed — permanent Unreadable for an operation
                    // already settled.
                    deleteCommittedEvidence(jobId, operationId)
                    deleteFailedMarkerGuardingSettled(jobId, operationId)
                    if (evidenceGone(jobId, operationId)) {
                        deleteClearedIfSafe(jobId)
                    }
                    // Mandatory 9 (round 7/8): erasure is complete only
                    // when no resendable evidence combination remains.
                    // A FailedUnsent remnant for THIS operation counts
                    // as complete only when the committed channel is
                    // CONFIRMED absent — an open fault on .committed
                    // must not let a still-resendable pair pass as
                    // erased (its re-classification after the fault
                    // clears would be Present again).
                    when (val after = load(jobId)) {
                        PendingApprovalLoad.None -> true
                        is PendingApprovalLoad.FailedUnsent ->
                            if (after.record.operationId != operationId) true
                            else if (readCommittedResult(jobId) is ReadResult.Absent) true
                            else writeClearedMarkerGuarded(jobId, operationId) ||
                                writeSettledMarker(jobId, operationId)
                        else -> if (after is PendingApprovalLoad.Present &&
                            after.record.operationId != operationId) true
                        else writeClearedMarkerGuarded(jobId, operationId) ||
                            writeSettledMarker(jobId, operationId)
                    }
                } else {
                    // Mandatory 9: the delete failed — leave a durable
                    // tombstone so the settled operation reads as settled
                    // once reads recover, instead of resurfacing as
                    // unconfirmed on the next refetch. load() keeps the
                    // tombstone until the main deletion is confirmed.
                    // Mandatory 9-1: if the tombstone write ALSO fails,
                    // fall back to the settled marker channel, and report
                    // failure only when no settled evidence is durable —
                    // the caller (holder) then retries the clear.
                    writeClearedMarkerGuarded(jobId, operationId) ||
                        writeSettledMarker(jobId, operationId)
                }
            }
            is PendingApprovalLoad.FailedUnsent -> {
                if (current.record.operationId != operationId) return false
                eraseUnsent(jobId, operationId)
            }
            PendingApprovalLoad.Unreadable -> {
                // Round 16 (mandatory 19): an Unreadable classification
                // can also be a KNOWN-UNSENT record whose only fault is
                // a read-failed temp (the round-16 load guard). When a
                // readable F: marker still names THIS operation as an
                // UNRESTRICTED uncommitted record, the operation is the
                // unsent kind, not a settled one: route it through the
                // unsent erasure (whose own re-verifications refuse
                // while the temp cannot be read, keeping the marker)
                // instead of writing settled evidence over it.
                // Round 17 (mandatories 9/12): an unrestricted F:
                // record ALONE does not prove "never sent" — a normal
                // save that committed only through .committed takes
                // exactly that shape (F:<record> + .committed + body +
                // .recovery), and such an operation may already have
                // been sent and settled. Round 16 routed it to
                // eraseUnsent on the F: record alone; eraseUnsent
                // refused (no unsent proof), clear() reported failure
                // on every retry, and NO settled evidence was ever
                // written — so once reads recovered, the settled
                // operation resurfaced as Present and could be resent.
                // The unsent route now additionally requires unsent
                // PROOF: an ARMED failed-save tombstone naming this
                // operation, or the total absence of commit evidence
                // for it (no .committed, no C: marker, no .recovery —
                // the shape whose only fault is the unreadable temp,
                // which load() would classify FailedUnsent the moment
                // the temp read recovers). A channel that cannot be
                // READ is not absence and proves nothing either way —
                // such shapes take the settled route. Without proof,
                // clear() keeps its confirmed-result purpose and
                // persists settled evidence, exactly as before round 16.
                val unreadableMarker = readFailedMarker(jobId)
                val unsentRecord = unreadableMarker.uncommittedRecord()
                val unsentProof =
                    (readFailedSaveResult(jobId) as? ReadResult.Ok)?.value == operationId ||
                        (readCommittedResult(jobId) is ReadResult.Absent &&
                            readRecoveryResult(jobId) is ReadResult.Absent &&
                            unreadableMarker !is FailedMarker.Committed &&
                            unreadableMarker !is FailedMarker.Settled)
                if (unsentRecord != null && unsentRecord.operationId == operationId &&
                    !unsentRecord.stateCheckOnly && unsentProof) {
                    eraseUnsent(jobId, operationId)
                } else {
                    // The record cannot be read right now (the mandatory-9
                    // scenario: the read fault that began at save time is still
                    // active at settle time). We cannot verify the operation
                    // from the file, so leave a tombstone keyed by operation_id:
                    // load() only honors it when the recovered record carries
                    // exactly this operation_id, so a different operation's
                    // record is never erased by it. Mandatory 9-1: the settled
                    // marker is the fallback channel when the tombstone write
                    // itself fails.
                    writeClearedMarkerGuarded(jobId, operationId) ||
                        writeSettledMarker(jobId, operationId)
                }
            }
            PendingApprovalLoad.None -> {
                // Mandatory 9 (round 11): load()==None does NOT prove
                // the body is physically gone — a settled reading (S:
                // evidence suppressing a body whose deletion keeps
                // failing) also returns None. On a clear() RETRY this
                // branch used to delete the S: marker anyway; dying
                // before the re-classification / settled-evidence
                // re-creation that follows in load() then resurrected
                // the settled operation as Present. While the body's
                // absence is unconfirmed, the sole settled evidence is
                // KEPT (load() retries its cleanup on every load) and
                // the clear reports success on the strength of the
                // settled reading itself.
                if (!confirmedAbsent(path)) return true
                // Nothing sendable remains; also drop a matching sidecar,
                // a stale failed marker and this operation's temp file.
                val sidecar = readRestrictedResult(jobId)
                if (sidecar is ReadResult.Ok && sidecar.value.operationId == operationId) {
                    deleteOp(restrictedFile(jobId))
                }
                deleteTempFor(jobId, operationId)
                deleteCommittedEvidence(jobId, operationId)
                deleteFailedMarkerGuardingSettled(jobId, operationId)
                deleteOrphanTemp(jobId, operationId)
                // Mandatory 9 (round 7): if a resendable combination for
                // this operation STILL remains (marker + committed whose
                // deletions failed), do not report a completed erasure.
                val after = load(jobId)
                if (after is PendingApprovalLoad.Present &&
                    after.record.operationId == operationId) {
                    writeClearedMarkerGuarded(jobId, operationId) ||
                        writeSettledMarker(jobId, operationId)
                } else true
            }
        }
    }

    internal fun fileFor(jobId: String): File {
        val key = Json.encodeToString(listOf(scope, jobId))
        val name = MessageDigest.getInstance("SHA-256").digest(key.toByteArray(Charsets.UTF_8))
            .joinToString("") { (it.toInt() and 255).toString(16).padStart(2, '0') }
        return File(dir, "pending-approval-v1-$name")
    }
}

/** Production wiring, installed from MainActivity like [dev.hedgetheapp.aichat.ui.draft.DeviceDrafts]. */
internal object DeviceApprovals {
    private var root: File? = null
    @Synchronized fun install(noBackupDirectory: File) { root = noBackupDirectory }

    fun store(services: AppServices): ApprovalPendingStore? {
        val dir = root ?: return null
        val principal = services.sessionHolder.state.value as? SessionState.SignedIn ?: return null
        val owner = principal.user.id.takeIf { it.isNotBlank() } ?: return null
        val scope = Json.encodeToString(listOf(BuildConfig.API_BASE_URL, owner))
        return FileApprovalPendingStore(dir, scope)
    }
}
