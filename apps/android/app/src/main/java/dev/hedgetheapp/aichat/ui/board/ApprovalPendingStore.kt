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
) : ApprovalPendingStore {
    private fun restrictedFile(jobId: String) = File(fileFor(jobId).path + ".restricted")
    private fun clearedFile(jobId: String) = File(fileFor(jobId).path + ".cleared")
    private fun failedFile(jobId: String) = File(fileFor(jobId).path + ".failed")
    private fun committedFile(jobId: String) = File(fileFor(jobId).path + ".committed")

    /** Tri-state read: absence and failure are different facts (mandatory 6/9). */
    private sealed interface ReadResult<out T> {
        data object Absent : ReadResult<Nothing>
        data class Ok<T>(val value: T) : ReadResult<T>
        data object Failed : ReadResult<Nothing>
    }

    /**
     * Raw tri-state read (mandatory 12, round 7): existence is established
     * by the read itself, never by File.exists() — on Android, exists()
     * is checkAccess(), which reports an I/O error (EIO) as "false", i.e.
     * it conflates "not there" with "cannot be confirmed". A read of a
     * missing file raises FileNotFoundException (Absent); any other
     * failure is Failed (present but unconfirmable).
     */
    private fun readRaw(f: File): ReadResult<ByteArray> = try {
        ReadResult.Ok(readOp(f))
    } catch (_: java.io.FileNotFoundException) { ReadResult.Absent }
    catch (_: Exception) { ReadResult.Failed }

    private fun readRestrictedResult(jobId: String): ReadResult<PendingApproval> {
        val f = restrictedFile(jobId)
        return when (val raw = readRaw(f)) {
            ReadResult.Absent -> ReadResult.Absent
            ReadResult.Failed -> ReadResult.Failed
            is ReadResult.Ok -> try {
                ReadResult.Ok(PendingApprovalRecord.decode(raw.value, jobId)
                    .copy(stateCheckOnly = true))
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
                if (op.isBlank()) ReadResult.Failed else ReadResult.Ok(op)
            } catch (_: Exception) { ReadResult.Failed }
        }
    }

    private fun writeClearedMarker(jobId: String, operationId: String): Boolean =
        writeMarkerBytes(clearedFile(jobId), operationId.toByteArray(Charsets.UTF_8))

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

    private fun readFailedMarker(jobId: String): FailedMarker {
        val f = failedFile(jobId)
        val bytes = when (val raw = readRaw(f)) {
            ReadResult.Absent -> return FailedMarker.Absent
            ReadResult.Failed -> return FailedMarker.ReadFailed
            is ReadResult.Ok -> raw.value
        }
        return try {
            val text = bytes.decodeToString(throwOnInvalidSequence = true)
            when {
                text.startsWith("C:") -> FailedMarker.Committed(text.substring(2))
                text.startsWith("S:") -> FailedMarker.Settled(text.substring(2))
                text.startsWith("F:") -> FailedMarker.Uncommitted(
                    PendingApprovalRecord.decode(text.substring(2).toByteArray(Charsets.UTF_8), jobId))
                else -> FailedMarker.Corrupt
            }
        } catch (_: Exception) { FailedMarker.Corrupt }
    }

    /**
     * Outcome of a marker/evidence write (mandatory 13): [Verified] means
     * the published bytes were read back and match. [PublishedUnverified]
     * means the rename DID publish the verified temp bytes but the
     * post-rename read-back itself failed — the evidence is on disk, so
     * the write is a commit, exactly like the main record's rename commit
     * point (mandatory 5). Reporting it as a failure would let save()
     * claim "never sent" for an operation a later load restores as
     * sendable. [Failed] means nothing (usable) was published: either the
     * write never landed, or the mismatched bytes it landed were removed
     * again. [PublishedMismatch] (mandatory 13, round 7) means bytes that
     * DIFFER from the intended ones are on disk and could not be removed:
     * the previous marker must NOT be assumed intact, and callers must
     * re-establish a consistent state before reporting failure.
     */
    private enum class MarkerWriteResult { Verified, PublishedUnverified, Failed, PublishedMismatch }

    /**
     * Writes marker/evidence bytes WITHOUT ever truncating the target in
     * place (mandatory 12): the production path writes a sibling temp file,
     * verifies it, and renames it over the target, so a failed rewrite
     * leaves the previous marker byte-for-byte intact. The result is
     * always reported to the caller — never swallowed as best effort.
     */
    private fun writeMarkerBytesEx(file: File, bytes: ByteArray): MarkerWriteResult {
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
                else if (deleteOp(file) || !file.exists()) MarkerWriteResult.Failed
                else MarkerWriteResult.PublishedMismatch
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
                    tmp.writeBytes(bytes)
                    if (tmp.readBytes().contentEquals(bytes) && tmp.renameTo(file)) {
                        try {
                            if (markerReadBackOp(file).contentEquals(bytes))
                                MarkerWriteResult.Verified
                            else if (deleteOp(file) || !file.exists()) MarkerWriteResult.Failed
                            else MarkerWriteResult.PublishedMismatch
                        } catch (_: Exception) { MarkerWriteResult.PublishedUnverified }
                    } else {
                        tmp.delete()
                        if (deleteOp(file) || !file.exists()) MarkerWriteResult.Failed
                        else MarkerWriteResult.PublishedMismatch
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
            MarkerWriteResult.Failed, MarkerWriteResult.PublishedMismatch -> false
        }

    private fun writeFailedMarker(record: PendingApproval): Boolean =
        writeMarkerBytes(failedFile(record.jobId),
            ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray(Charsets.UTF_8))

    /** F: -> C: transition. Returns the write outcome (mandatory 13). */
    private fun commitFailedMarker(record: PendingApproval): MarkerWriteResult =
        writeMarkerBytesEx(failedFile(record.jobId),
            ("C:" + record.operationId).toByteArray(Charsets.UTF_8))

    /**
     * Second, independent committed-evidence channel (mandatory 12): a
     * plain file holding only the operation_id. save() may only report
     * success when at least one of this channel and the C: marker rewrite
     * is durable, so a possibly-sent record can always be restored as
     * such after a restart even if one channel's write failed.
     */
    private fun writeCommittedEvidence(record: PendingApproval): MarkerWriteResult =
        writeMarkerBytesEx(committedFile(record.jobId),
            record.operationId.toByteArray(Charsets.UTF_8))

    private fun readCommittedResult(jobId: String): ReadResult<String> {
        val f = committedFile(jobId)
        return when (val raw = readRaw(f)) {
            ReadResult.Absent -> ReadResult.Absent
            ReadResult.Failed -> ReadResult.Failed
            is ReadResult.Ok -> try {
                val op = raw.value.decodeToString(throwOnInvalidSequence = true)
                if (op.isBlank()) ReadResult.Failed else ReadResult.Ok(op)
            } catch (_: Exception) { ReadResult.Failed }
        }
    }

    private fun deleteCommittedEvidence(jobId: String, operationId: String) {
        if ((readCommittedResult(jobId) as? ReadResult.Ok)?.value == operationId) {
            deleteOp(committedFile(jobId))
        }
    }

    private fun writeSettledMarker(jobId: String, operationId: String): Boolean =
        writeMarkerBytes(failedFile(jobId), ("S:" + operationId).toByteArray(Charsets.UTF_8))

    private fun deleteFailedMarker(jobId: String, operationId: String) {
        when (val marker = readFailedMarker(jobId)) {
            is FailedMarker.Uncommitted ->
                if (marker.record.operationId == operationId) deleteOp(failedFile(jobId))
            is FailedMarker.Committed ->
                if (marker.operationId == operationId) deleteOp(failedFile(jobId))
            is FailedMarker.Settled ->
                if (marker.operationId == operationId) deleteOp(failedFile(jobId))
            else -> Unit
        }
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

    override fun load(jobId: String): PendingApprovalLoad {
        val path = fileFor(jobId)
        val marker = readFailedMarker(jobId)
        val restricted = readRestrictedResult(jobId)
        val cleared = readClearedResult(jobId)
        val committed = readCommittedResult(jobId)
        val uncommitted = marker.uncommittedRecord()
        val committedFor: (String) -> Boolean = { op ->
            committed is ReadResult.Ok && committed.value == op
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
        val bodyRaw = readRaw(path)
        if (bodyRaw is ReadResult.Absent) {
            when (restricted) {
                is ReadResult.Ok -> {
                    val sidecar = restricted.value
                    // A tombstone for the sidecar's own operation settles it:
                    // drop the tombstone only once the sidecar is gone.
                    if (cleared is ReadResult.Ok && cleared.value == sidecar.operationId) {
                        if (deleteOp(restrictedFile(jobId)) || !restrictedFile(jobId).exists()) {
                            deleteOp(clearedFile(jobId))
                        }
                        return PendingApprovalLoad.None
                    }
                    if (marker is FailedMarker.Settled &&
                        marker.operationId == sidecar.operationId) {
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
            // Mandatory 9 (round 7): settled evidence settles the marker
            // record even with no body left — BEFORE the committed channel
            // can resurrect it as Present. Remnants are dropped best
            // effort; the settled reading does not depend on that.
            if (markerOpSettled) {
                deleteFailedMarker(jobId, uncommitted!!.operationId)
                deleteCommittedEvidence(jobId, uncommitted.operationId)
                if (cleared is ReadResult.Ok) deleteOp(clearedFile(jobId))
                return PendingApprovalLoad.None
            }
            if (marker is FailedMarker.Settled) return PendingApprovalLoad.None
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
                (uncommitted != null || committed is ReadResult.Ok)) {
                return PendingApprovalLoad.Unreadable
            }
            // Mandatory 6: restriction evidence saved in the marker channel
            // restores the (already sent) record as state-check-only even
            // when the sidecar could not be created and the main file was
            // never published.
            if (uncommitted != null && uncommitted.stateCheckOnly) {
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
            if (uncommitted != null && committedFor(uncommitted.operationId)) {
                return PendingApprovalLoad.Present(uncommitted)
            }
            // A failed save whose record never got published (mandatory 11).
            if (uncommitted != null) return PendingApprovalLoad.FailedUnsent(uncommitted)
            if (marker is FailedMarker.Corrupt) {
                // Mandatory 11: a partially written marker ALONE (no main
                // file, no temp file, no committed evidence) can only come
                // from a save that was aborted before publishing — nothing
                // was ever sent for it, so it must not suppress forever.
                // Any other combination stays suppressed.
                return if (committed is ReadResult.Absent &&
                    !File(path.path + ".new").exists()) PendingApprovalLoad.None
                else PendingApprovalLoad.Unreadable
            }
            // A leftover temp file means a write was interrupted mid-save:
            // a record may exist that we cannot read, so suppression stays.
            return if (File(path.path + ".new").exists()) PendingApprovalLoad.Unreadable
            else PendingApprovalLoad.None
        }
        val record = if (bodyRaw is ReadResult.Ok) {
            try { PendingApprovalRecord.decode(bodyRaw.value, jobId) } catch (_: Exception) { null }
        } else null
        if (record == null) {
            // The body exists but cannot be read or decoded right now.
            // Mandatory 6-3: a corrupted/lost main file must not hide a valid
            // restriction sidecar for the same job — the sidecar is a full
            // copy of the (restricted) record and keeps state reconciliation
            // possible. A tombstone for the sidecar's operation settles it.
            if (restricted is ReadResult.Ok) {
                if (cleared is ReadResult.Ok && cleared.value == restricted.value.operationId) {
                    return PendingApprovalLoad.None
                }
                return PendingApprovalLoad.Present(restricted.value)
            }
            // Mandatory 9: settled evidence for the marker record's
            // operation settles it even while the BODY cannot be read.
            if (markerOpSettled) return PendingApprovalLoad.None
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
            // Mandatory 12: unreadable committed evidence is not proof of
            // "never sent".
            if (uncommitted != null && committed is ReadResult.Failed) {
                return PendingApprovalLoad.Unreadable
            }
            if (uncommitted != null && committedFor(uncommitted.operationId)) {
                return PendingApprovalLoad.Present(uncommitted)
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
            if (deleteOp(path) || !path.exists()) {
                deleteOp(clearedFile(jobId))
                // The sidecar is dropped only when it belongs to THIS
                // operation; a different operation's sidecar is not ours
                // to erase (review follow-up on tombstone side effects).
                if (restricted is ReadResult.Ok &&
                    restricted.value.operationId == record.operationId) {
                    deleteOp(restrictedFile(jobId))
                }
                deleteFailedMarker(jobId, record.operationId)
                deleteCommittedEvidence(jobId, record.operationId)
            }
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
        // Mandatory 5/11/12: this exact record's save reported failure
        // before any send — UNLESS durable committed evidence says the
        // save did commit, in which case the record may have been sent
        // and must come back Present for same-ID recovery. Mandatory 12:
        // committed evidence that cannot be READ is not a basis for the
        // known-unsent classification either.
        if (uncommitted != null && uncommitted.operationId == record.operationId) {
            return when {
                committedFor(record.operationId) -> PendingApprovalLoad.Present(record)
                committed is ReadResult.Failed -> PendingApprovalLoad.Unreadable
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
            // Mandatory 12: committed evidence for exactly this record
            // proves it may have been sent; a damaged marker alone must
            // not bury a healthy record whose committed channel is intact.
            return if (committedFor(record.operationId)) PendingApprovalLoad.Present(record)
            else PendingApprovalLoad.Unreadable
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

    override fun markRestricted(record: PendingApproval): Boolean {
        if (record.jobId.isBlank() || record.operationId.isBlank()) return false
        val restricted = record.copy(stateCheckOnly = true)
        val bytes = PendingApprovalRecord.encode(restricted)
        val file = restrictedFile(record.jobId)
        return try {
            // Atomic replace first (temp + verify + rename): replacing an
            // already-persisted sidecar can then never truncate it
            // (mandatory 6-2 — a re-write during a fault must not lose a
            // restriction that was already durable).
            val temp = File(file.path + ".new")
            if (!writeOp(temp, bytes)) {
                deleteOp(temp)
                return false
            }
            val verified = try { readOp(temp).contentEquals(bytes) } catch (_: Exception) { false }
            if (verified && renameOp(temp, file)) {
                val now = readRestrictedResult(record.jobId)
                return now is ReadResult.Ok && now.value.operationId == record.operationId
            }
            deleteOp(temp)
            when (val existing = readRestrictedResult(record.jobId)) {
                // Already durable for this operation: do not touch it.
                is ReadResult.Ok -> existing.value.operationId == record.operationId
                // Nothing to lose: fall back to a plain direct write (the
                // channel that works even when the rename path is broken).
                ReadResult.Absent -> {
                    if (!writeOp(file, bytes)) return false
                    val now = readRestrictedResult(record.jobId)
                    now is ReadResult.Ok && now.value.operationId == record.operationId
                }
                // A sidecar exists but is unreadable: overwriting it could
                // destroy the only copy of a restriction. Fail closed.
                ReadResult.Failed -> false
            }
        } catch (_: Exception) { false }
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
        if (readRaw(path) !is ReadResult.Absent) {
            if (!(deleteOp(path) || !path.exists())) return false
        }
        deleteTempFor(jobId, operationId)
        deleteFailedMarker(jobId, operationId)
        deleteCommittedEvidence(jobId, operationId)
        val sidecar = readRestrictedResult(jobId)
        if (sidecar is ReadResult.Ok && sidecar.value.operationId == operationId) {
            deleteOp(restrictedFile(jobId))
        }
        if ((readClearedResult(jobId) as? ReadResult.Ok)?.value == operationId) {
            deleteOp(clearedFile(jobId))
        }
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
            deleteFailedMarker(jobId, settledOp)
            return true
        }
        val bodyOp = if (bodyRaw is ReadResult.Ok) {
            try { PendingApprovalRecord.decode(bodyRaw.value, jobId).operationId }
            catch (_: Exception) { null }
        } else null
        // A body belonging to a different operation is not the settled
        // remnant; the S: marker is stale for it and load() arbitrates.
        if (bodyOp != null && bodyOp != settledOp) return true
        if (deleteOp(path) || !path.exists()) {
            deleteFailedMarker(jobId, settledOp)
            deleteCommittedEvidence(jobId, settledOp)
            if ((readClearedResult(jobId) as? ReadResult.Ok)?.value == settledOp) {
                deleteOp(clearedFile(jobId))
            }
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
        // Mandatory 14 (round 7): S:-protected settled remnant — complete
        // its cleanup if storage allows, refuse while the body remains.
        val initialMarker = readFailedMarker(record.jobId)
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
        val priorLoad = load(record.jobId)
        if (priorLoad is PendingApprovalLoad.Unreadable) {
            // Mandatory 5/6/9 (round 7): refusal is required when the
            // unreadability comes from EVIDENCE AROUND the body — a
            // marker that cannot be read (it may hold F:/S: content), an
            // unreadable restriction sidecar, or an unreadable tombstone.
            // A body that alone cannot be read, with all evidence
            // channels readable, is the legacy transient case: the atomic
            // rename replaces the body and the post-rename verification
            // arbitrates, exactly as before.
            if (readFailedMarker(record.jobId) is FailedMarker.ReadFailed ||
                readRestrictedResult(record.jobId) is ReadResult.Failed ||
                readClearedResult(record.jobId) is ReadResult.Failed) {
                return false
            }
        }
        if (priorLoad is PendingApprovalLoad.FailedUnsent &&
            priorLoad.record.operationId != record.operationId &&
            !retireUnsent(record.jobId, priorLoad.record.operationId)) {
            // Mandatory 14/15: a provably-unsent prior is retired (body
            // first, verified) before the new save starts.
            return false
        }
        val ok = saveInternal(record)
        if (!ok && !record.stateCheckOnly && markerSnapshot != null) {
            val current = when (val raw = readRaw(failedFile(record.jobId))) {
                is ReadResult.Ok -> raw.value
                else -> null
            }
            if (current == null || !current.contentEquals(markerSnapshot)) {
                writeMarkerBytes(failedFile(record.jobId), markerSnapshot)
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
        if (!temp.exists()) return
        val marker = readFailedMarker(record.jobId)
        if (marker.uncommittedRecord()?.operationId == record.operationId) return
        writeFailedMarker(record)
    }

    private fun saveInternal(record: PendingApproval): Boolean {
        val path = fileFor(record.jobId)
        // Mandatory 6: for a restriction update, persist the restriction
        // evidence FIRST, through every channel available: the marker
        // channel (a full copy of the restricted record, which load()
        // restores from) and the sidecar. If the main write below then
        // fails, load() still returns the record as state-check-only in
        // every future holder/process.
        var sidecarDurable = false
        if (record.stateCheckOnly) {
            writeFailedMarker(record)
            sidecarDurable = markRestricted(record)
        }
        return try {
            val bytes = PendingApprovalRecord.encode(record)
            val temp = File(path.path + ".new")
            if (!writeOp(temp, bytes)) {
                deleteOp(temp)
                ensureUnsentEvidence(record, temp)
                return sidecarDurable && record.stateCheckOnly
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
                return sidecarDurable && record.stateCheckOnly
            }
            // Mandatory 5/11: establish the durable uncommitted marker
            // BEFORE publishing. If it cannot be established, abort here —
            // the main file is still untouched and this operation can never
            // become sendable later. Every failure AFTER this point is
            // classified by load() through the marker, so the guarantee
            // "a save that reports failure never leaves a sendable record"
            // does not depend on post-publish deletion/overwrite success.
            if (!record.stateCheckOnly && !writeFailedMarker(record)) {
                deleteOp(temp)
                // A partially written marker left by the failed write must
                // not linger as a corrupt suppression source (mandatory 11).
                if (readFailedMarker(record.jobId) is FailedMarker.Corrupt) {
                    deleteOp(failedFile(record.jobId))
                }
                return false
            }
            // rename is the atomic commit point. If it fails, any existing
            // record stays exactly as it was: never delete it to retry.
            if (!renameOp(temp, path)) {
                deleteOp(temp)
                ensureUnsentEvidence(record, temp)
                return sidecarDurable && record.stateCheckOnly
            }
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
                return false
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
                // Mandatory 13: a channel whose rename published the
                // evidence but whose read-back failed (PublishedUnverified)
                // IS committed — the evidence is on disk and a later load
                // would restore the record as sendable, so reporting
                // failure here would create exactly the "told unsent, sent
                // later" contradiction. Only a channel that published
                // nothing counts as failed.
                val commitResult = commitFailedMarker(record)
                val evidenceResult = writeCommittedEvidence(record)
                val committedEvidence =
                    commitResult != MarkerWriteResult.Failed &&
                        commitResult != MarkerWriteResult.PublishedMismatch ||
                        evidenceResult != MarkerWriteResult.Failed &&
                            evidenceResult != MarkerWriteResult.PublishedMismatch
                if (!committedEvidence) {
                    // Mandatory 13 (round 7): a channel that published
                    // MISMATCHED bytes destroyed the previous F: marker —
                    // it must not be cited as "the F: evidence stands".
                    // Re-establish the uncommitted marker; if even that
                    // fails, remove the body so the save=false report and
                    // the later load can never contradict each other.
                    if (commitResult == MarkerWriteResult.PublishedMismatch ||
                        evidenceResult == MarkerWriteResult.PublishedMismatch) {
                        if (!writeFailedMarker(record)) deleteOp(path)
                    }
                    return false
                }
            } else {
                // A restricted record is already sent by definition; still
                // refresh the committed channels on a best-effort basis.
                commitFailedMarker(record)
                writeCommittedEvidence(record)
            }
            // A successful save supersedes stale sidecars/markers for this
            // job. The sidecar is removed only when it is verifiably this
            // job's sidecar and not this record's own restriction channel.
            if (!record.stateCheckOnly) {
                if (readRestrictedResult(record.jobId) is ReadResult.Ok) {
                    deleteOp(restrictedFile(record.jobId))
                }
                if (readClearedResult(record.jobId) is ReadResult.Ok) {
                    deleteOp(clearedFile(record.jobId))
                }
            }
            true
        } catch (_: Exception) {
            // Mandatory 11: even on an unexpected exception the temp file
            // gets its cleanup attempt — and if that fails too, the
            // failed-save marker is left as evidence so a later load can
            // classify (and clean) the never-sent record instead of
            // suppressing the job forever on a marker-less `.new`.
            val temp = File(path.path + ".new")
            try { deleteOp(temp) } catch (_: Exception) { Unit }
            try { ensureUnsentEvidence(record, temp) } catch (_: Exception) { Unit }
            sidecarDurable && record.stateCheckOnly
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
    }

    private fun tempRecordOperation(jobId: String): TempOp {
        val temp = File(fileFor(jobId).path + ".new")
        return when (val raw = readRaw(temp)) {
            ReadResult.Absent -> TempOp.Absent
            ReadResult.Failed -> TempOp.Unknown
            is ReadResult.Ok -> try {
                TempOp.Known(PendingApprovalRecord.decode(raw.value, jobId).operationId)
            } catch (_: Exception) { TempOp.Unknown }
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
        return when (val op = tempRecordOperation(jobId)) {
            TempOp.Absent -> true
            is TempOp.Known -> if (op.operationId != operationId) true // another op's temp
                else deleteOp(temp) || !temp.exists()
            TempOp.Unknown -> deleteOp(temp) || !temp.exists()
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
    private fun deleteOrphanTemp(jobId: String, erasedOperationId: String) {
        val op = tempRecordOperation(jobId)
        if (op !is TempOp.Known || op.operationId == erasedOperationId) return
        when (val marker = readFailedMarker(jobId)) {
            is FailedMarker.Uncommitted ->
                if (marker.record.operationId == op.operationId) return
            is FailedMarker.Committed ->
                if (marker.operationId == op.operationId) return
            is FailedMarker.Settled ->
                if (marker.operationId == op.operationId) return
            else -> Unit
        }
        if ((readCommittedResult(jobId) as? ReadResult.Ok)?.value == op.operationId) return
        deleteOp(File(fileFor(jobId).path + ".new"))
    }

    /**
     * The known-unsent cleanup shared by clear() and clearFailedUnsent():
     * re-verifies the committed channel at deletion time, removes body,
     * temp, marker and side evidence together, and disposes of an orphan
     * temp left by a later failed save.
     */
    private fun eraseUnsent(jobId: String, operationId: String): Boolean {
        val path = fileFor(jobId)
        // Mandatory 12: re-verify the committed channel at deletion time.
        // If it now proves this operation may have been sent — or cannot
        // be read at all — the record is NOT erased as known-unsent.
        when (val committedNow = readCommittedResult(jobId)) {
            is ReadResult.Ok ->
                if (committedNow.value == operationId) return false
            ReadResult.Failed -> return false
            ReadResult.Absent -> Unit
        }
        val mainGone = deleteOp(path) || !path.exists()
        val tempGone = deleteTempFor(jobId, operationId)
        if (mainGone && tempGone) {
            deleteFailedMarker(jobId, operationId)
            deleteOp(restrictedFile(jobId))
            deleteCommittedEvidence(jobId, operationId)
            deleteOrphanTemp(jobId, operationId)
        }
        return mainGone && tempGone
    }

    override fun clearFailedUnsent(jobId: String, operationId: String): Boolean {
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
                val mainGone = deleteOp(path) || !path.exists()
                if (mainGone) {
                    deleteTempFor(jobId, operationId)
                    deleteOp(restrictedFile(jobId))
                    deleteOp(clearedFile(jobId))
                    deleteFailedMarker(jobId, operationId)
                    deleteCommittedEvidence(jobId, operationId)
                    // Mandatory 9 (round 7): erasure is complete only when
                    // no resendable evidence combination remains. If a
                    // remnant (e.g. F: + .committed) still resurrects the
                    // operation as Present, leave settled evidence behind
                    // instead of reporting a completed erasure — and
                    // report failure when even that cannot be made
                    // durable, so the caller retries.
                    when (val after = load(jobId)) {
                        PendingApprovalLoad.None,
                        is PendingApprovalLoad.FailedUnsent -> true
                        else -> if (after is PendingApprovalLoad.Present &&
                            after.record.operationId != operationId) true
                        else writeClearedMarker(jobId, operationId) ||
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
                    writeClearedMarker(jobId, operationId) ||
                        writeSettledMarker(jobId, operationId)
                }
            }
            is PendingApprovalLoad.FailedUnsent -> {
                if (current.record.operationId != operationId) return false
                eraseUnsent(jobId, operationId)
            }
            PendingApprovalLoad.Unreadable -> {
                // The record cannot be read right now (the mandatory-9
                // scenario: the read fault that began at save time is still
                // active at settle time). We cannot verify the operation
                // from the file, so leave a tombstone keyed by operation_id:
                // load() only honors it when the recovered record carries
                // exactly this operation_id, so a different operation's
                // record is never erased by it. Mandatory 9-1: the settled
                // marker is the fallback channel when the tombstone write
                // itself fails.
                writeClearedMarker(jobId, operationId) ||
                    writeSettledMarker(jobId, operationId)
            }
            PendingApprovalLoad.None -> {
                // Nothing sendable remains; also drop a matching sidecar,
                // a stale failed marker and this operation's temp file.
                val sidecar = readRestrictedResult(jobId)
                if (sidecar is ReadResult.Ok && sidecar.value.operationId == operationId) {
                    deleteOp(restrictedFile(jobId))
                }
                deleteTempFor(jobId, operationId)
                deleteFailedMarker(jobId, operationId)
                deleteCommittedEvidence(jobId, operationId)
                deleteOrphanTemp(jobId, operationId)
                // Mandatory 9 (round 7): if a resendable combination for
                // this operation STILL remains (marker + committed whose
                // deletions failed), do not report a completed erasure.
                val after = load(jobId)
                if (after is PendingApprovalLoad.Present &&
                    after.record.operationId == operationId) {
                    writeClearedMarker(jobId, operationId) ||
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
