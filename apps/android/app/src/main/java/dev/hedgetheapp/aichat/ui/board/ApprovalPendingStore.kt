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
) : ApprovalPendingStore {
    private fun restrictedFile(jobId: String) = File(fileFor(jobId).path + ".restricted")
    private fun clearedFile(jobId: String) = File(fileFor(jobId).path + ".cleared")
    private fun failedFile(jobId: String) = File(fileFor(jobId).path + ".failed")

    /** Tri-state read: absence and failure are different facts (mandatory 6/9). */
    private sealed interface ReadResult<out T> {
        data object Absent : ReadResult<Nothing>
        data class Ok<T>(val value: T) : ReadResult<T>
        data object Failed : ReadResult<Nothing>
    }

    private fun readRestrictedResult(jobId: String): ReadResult<PendingApproval> {
        val f = restrictedFile(jobId)
        if (!f.exists()) return ReadResult.Absent
        return try {
            ReadResult.Ok(PendingApprovalRecord.decode(readOp(f), jobId).copy(stateCheckOnly = true))
        } catch (_: Exception) { ReadResult.Failed }
    }

    private fun readClearedResult(jobId: String): ReadResult<String> {
        val f = clearedFile(jobId)
        if (!f.exists()) return ReadResult.Absent
        return try {
            val op = readOp(f).decodeToString()
            // A blank marker is a partially written one: its operation is
            // unknown, which is a failure to confirm — not an absence.
            if (op.isBlank()) ReadResult.Failed else ReadResult.Ok(op)
        } catch (_: Exception) { ReadResult.Failed }
    }

    private fun writeClearedMarker(jobId: String, operationId: String): Boolean = try {
        clearedFile(jobId).writeBytes(operationId.toByteArray(Charsets.UTF_8))
        clearedFile(jobId).exists()
    } catch (_: Exception) { false }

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
        data object Corrupt : FailedMarker
    }

    private fun readFailedMarker(jobId: String): FailedMarker {
        val f = failedFile(jobId)
        if (!f.exists()) return FailedMarker.Absent
        return try {
            val text = f.readBytes().decodeToString(throwOnInvalidSequence = true)
            when {
                text.startsWith("C:") -> FailedMarker.Committed(text.substring(2))
                text.startsWith("F:") -> FailedMarker.Uncommitted(
                    PendingApprovalRecord.decode(text.substring(2).toByteArray(Charsets.UTF_8), jobId))
                else -> FailedMarker.Corrupt
            }
        } catch (_: Exception) { FailedMarker.Corrupt }
    }

    private fun writeFailedMarker(record: PendingApproval): Boolean = try {
        val bytes = ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray(Charsets.UTF_8)
        failedFile(record.jobId).writeBytes(bytes)
        failedFile(record.jobId).readBytes().contentEquals(bytes)
    } catch (_: Exception) { false }

    private fun commitFailedMarker(record: PendingApproval) {
        try {
            failedFile(record.jobId).writeBytes(
                ("C:" + record.operationId).toByteArray(Charsets.UTF_8))
        } catch (_: Exception) { /* best effort: the committed token is a cleanup, not the commit */ }
    }

    private fun deleteFailedMarker(jobId: String, operationId: String) {
        when (val marker = readFailedMarker(jobId)) {
            is FailedMarker.Uncommitted ->
                if (marker.record.operationId == operationId) deleteOp(failedFile(jobId))
            is FailedMarker.Committed ->
                if (marker.operationId == operationId) deleteOp(failedFile(jobId))
            else -> Unit
        }
    }

    /**
     * The [FailedMarker.Uncommitted] record, but only when it can describe a
     * never-sent save: a state-check-only record was by definition already
     * sent (the restriction is a reaction to a response), so a failed
     * RESTRICTED save must never reclassify it as unsent.
     */
    private fun FailedMarker.unsentRecord(): PendingApproval? =
        (this as? FailedMarker.Uncommitted)?.record?.takeIf { !it.stateCheckOnly }

    override fun load(jobId: String): PendingApprovalLoad {
        val path = fileFor(jobId)
        val marker = readFailedMarker(jobId)
        val restricted = readRestrictedResult(jobId)
        val cleared = readClearedResult(jobId)
        val unsent = marker.unsentRecord()
        if (!path.exists()) {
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
            // A failed save whose record never got published (mandatory 11).
            if (unsent != null) return PendingApprovalLoad.FailedUnsent(unsent)
            if (marker is FailedMarker.Corrupt) return PendingApprovalLoad.Unreadable
            // A leftover temp file means a write was interrupted mid-save:
            // a record may exist that we cannot read, so suppression stays.
            return if (File(path.path + ".new").exists()) PendingApprovalLoad.Unreadable
            else PendingApprovalLoad.None
        }
        val record = try {
            PendingApprovalRecord.decode(readOp(path), jobId)
        } catch (_: Exception) {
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
            // The main file may be exactly the record whose save failed
            // before any send (mandatory 11).
            if (unsent != null) return PendingApprovalLoad.FailedUnsent(unsent)
            return PendingApprovalLoad.Unreadable
        }
        // Mandatory 9: a tombstone for THIS operation_id means the outcome
        // was already settled and the deletion merely lagged behind. The
        // record must never resurface as unconfirmed. The tombstone itself
        // is deleted ONLY once the main file's deletion is confirmed —
        // otherwise a later load (this one returning None is not enough)
        // would find the record with no tombstone and resurrect it.
        if (cleared is ReadResult.Ok && cleared.value == record.operationId) {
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
            }
            return PendingApprovalLoad.None
        }
        // Mandatory 5/11: this exact record's save reported failure before
        // any send. It is known-unsent, never sendable.
        if (unsent != null && unsent.operationId == record.operationId) {
            return PendingApprovalLoad.FailedUnsent(record)
        }
        if (marker is FailedMarker.Corrupt) return PendingApprovalLoad.Unreadable
        // Mandatory 9: a tombstone that EXISTS but cannot be read right now
        // is not an absent tombstone. Returning the record as resendable
        // could resurrect a settled operation, so stay suppressed.
        if (cleared is ReadResult.Failed) return PendingApprovalLoad.Unreadable
        // Mandatory 6-1: a sidecar that exists but cannot be read means the
        // restriction state is UNKNOWN — the record must not come back as
        // resendable while that is unresolved.
        if (restricted is ReadResult.Failed) return PendingApprovalLoad.Unreadable
        // Mandatory 6: a durable restriction sidecar for this operation
        // upgrades the loaded record to state-check-only, whatever the main
        // file still says.
        if (restricted is ReadResult.Ok && restricted.value.operationId == record.operationId) {
            return PendingApprovalLoad.Present(restricted.value)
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
            temp.writeBytes(bytes)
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
                    file.writeBytes(bytes)
                    val now = readRestrictedResult(record.jobId)
                    now is ReadResult.Ok && now.value.operationId == record.operationId
                }
                // A sidecar exists but is unreadable: overwriting it could
                // destroy the only copy of a restriction. Fail closed.
                ReadResult.Failed -> false
            }
        } catch (_: Exception) { false }
    }

    override fun save(record: PendingApproval): Boolean {
        if (record.jobId.isBlank() || record.operationId.isBlank()) return false
        // Mandatory 6: for a restriction update, persist the sidecar FIRST.
        // If the main write below then fails, load() still returns the
        // record as state-check-only in every future holder/process. The
        // sidecar IS a full durable copy of the restricted record, so when
        // it persisted, the restricted record is durably stored even if the
        // main write cannot complete (save's contract is met via the
        // sidecar, and markRestricted is not re-attempted blindly).
        var sidecarDurable = false
        if (record.stateCheckOnly) sidecarDurable = markRestricted(record)
        return try {
            val bytes = PendingApprovalRecord.encode(record)
            val path = fileFor(record.jobId)
            val temp = File(path.path + ".new")
            temp.writeBytes(bytes)
            // Verify the temp file before committing: a short/corrupt write
            // must never become the stored record.
            if (!readOp(temp).contentEquals(bytes)) {
                deleteOp(temp)
                return sidecarDurable && record.stateCheckOnly
            }
            // Mandatory 5/11: establish the durable uncommitted marker
            // BEFORE publishing. If it cannot be established, abort here —
            // the main file is still untouched and this operation can never
            // become sendable later. Every failure AFTER this point is
            // classified by load() through the marker, so the guarantee
            // "a save that reports failure never leaves a sendable record"
            // does not depend on post-publish deletion/overwrite success.
            if (!writeFailedMarker(record)) {
                deleteOp(temp)
                return sidecarDurable && record.stateCheckOnly
            }
            // rename is the atomic commit point. If it fails, any existing
            // record stays exactly as it was: never delete it to retry.
            if (!renameOp(temp, path)) {
                deleteOp(temp)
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
            commitFailedMarker(record)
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
            sidecarDurable && record.stateCheckOnly
        }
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
                    deleteOp(restrictedFile(jobId))
                    deleteOp(clearedFile(jobId))
                    deleteFailedMarker(jobId, operationId)
                    true
                } else {
                    // Mandatory 9: the delete failed — leave a durable
                    // tombstone so the settled operation reads as settled
                    // once reads recover, instead of resurfacing as
                    // unconfirmed on the next refetch. load() keeps the
                    // tombstone until the main deletion is confirmed.
                    writeClearedMarker(jobId, operationId)
                }
            }
            is PendingApprovalLoad.FailedUnsent -> {
                // Known-unsent (mandatory 11): clearing it is pure cleanup;
                // the failed marker goes only once the main file is gone,
                // so the classification cannot flip back to Present.
                if (current.record.operationId != operationId) return false
                val mainGone = deleteOp(path) || !path.exists()
                if (mainGone) {
                    deleteFailedMarker(jobId, operationId)
                    deleteOp(restrictedFile(jobId))
                }
                mainGone
            }
            PendingApprovalLoad.Unreadable -> {
                // The record cannot be read right now (the mandatory-9
                // scenario: the read fault that began at save time is still
                // active at settle time). We cannot verify the operation
                // from the file, so leave a tombstone keyed by operation_id:
                // load() only honors it when the recovered record carries
                // exactly this operation_id, so a different operation's
                // record is never erased by it.
                writeClearedMarker(jobId, operationId)
            }
            PendingApprovalLoad.None -> {
                // Nothing sendable remains; also drop a matching sidecar
                // and a stale failed marker for this operation.
                val sidecar = readRestrictedResult(jobId)
                if (sidecar is ReadResult.Ok && sidecar.value.operationId == operationId) {
                    deleteOp(restrictedFile(jobId))
                }
                deleteFailedMarker(jobId, operationId)
                true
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
