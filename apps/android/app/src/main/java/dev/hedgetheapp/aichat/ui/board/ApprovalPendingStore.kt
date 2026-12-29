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

    private fun readRestricted(jobId: String): PendingApproval? = try {
        val f = restrictedFile(jobId)
        if (!f.exists()) null
        else PendingApprovalRecord.decode(readOp(f), jobId).copy(stateCheckOnly = true)
    } catch (_: Exception) { null }

    private fun readClearedOperation(jobId: String): String? = try {
        val f = clearedFile(jobId)
        if (!f.exists()) null else readOp(f).decodeToString().takeIf { it.isNotBlank() }
    } catch (_: Exception) { null }

    private fun writeClearedMarker(jobId: String, operationId: String): Boolean = try {
        clearedFile(jobId).writeBytes(operationId.toByteArray(Charsets.UTF_8))
        clearedFile(jobId).exists()
    } catch (_: Exception) { false }

    override fun load(jobId: String): PendingApprovalLoad {
        val path = fileFor(jobId)
        if (!path.exists()) {
            // A restriction sidecar is a full copy of the restricted record:
            // the sent record is not lost when the main file is gone
            // (mandatory 6), and it can only ever come back restricted.
            readRestricted(jobId)?.let { return PendingApprovalLoad.Present(it) }
            if (restrictedFile(jobId).exists()) return PendingApprovalLoad.Unreadable
            // A leftover temp file means a write was interrupted mid-save:
            // a record may exist that we cannot read, so suppression stays.
            return if (File(path.path + ".new").exists()) PendingApprovalLoad.Unreadable
            else PendingApprovalLoad.None
        }
        val bytes = try {
            readOp(path)
        } catch (_: Exception) {
            return PendingApprovalLoad.Unreadable
        }
        val record = try {
            PendingApprovalRecord.decode(bytes, jobId)
        } catch (_: Exception) {
            return PendingApprovalLoad.Unreadable
        }
        // Mandatory 9: a tombstone for THIS operation_id means the outcome
        // was already settled and the deletion merely lagged behind. The
        // record must never resurface as unconfirmed.
        if (readClearedOperation(jobId) == record.operationId) {
            deleteOp(path); deleteOp(clearedFile(jobId)); deleteOp(restrictedFile(jobId))
            return PendingApprovalLoad.None
        }
        // Mandatory 6: a durable restriction sidecar for this operation
        // upgrades the loaded record to state-check-only, whatever the main
        // file still says.
        readRestricted(jobId)?.takeIf { it.operationId == record.operationId }
            ?.let { return PendingApprovalLoad.Present(it) }
        return PendingApprovalLoad.Present(record)
    }

    override fun markRestricted(record: PendingApproval): Boolean {
        if (record.jobId.isBlank() || record.operationId.isBlank()) return false
        return try {
            // The sidecar carries the full restricted record, written with a
            // plain direct write (not the temp+rename path whose failure is
            // being compensated for).
            restrictedFile(record.jobId).writeBytes(
                PendingApprovalRecord.encode(record.copy(stateCheckOnly = true)))
            readRestricted(record.jobId)?.operationId == record.operationId
        } catch (_: Exception) { false }
    }

    override fun save(record: PendingApproval): Boolean {
        if (record.jobId.isBlank() || record.operationId.isBlank()) return false
        // Mandatory 6: for a restriction update, persist the sidecar FIRST.
        // If the main write below then fails, load() still returns the
        // record as state-check-only in every future holder/process.
        if (record.stateCheckOnly) markRestricted(record)
        return try {
            val bytes = PendingApprovalRecord.encode(record)
            val path = fileFor(record.jobId)
            val temp = File(path.path + ".new")
            temp.writeBytes(bytes)
            // Verify the temp file before committing: a short/corrupt write
            // must never become the stored record.
            if (!readOp(temp).contentEquals(bytes)) {
                deleteOp(temp)
                return false
            }
            // rename is the atomic commit point. If it fails, any existing
            // record stays exactly as it was: never delete it to retry.
            if (!renameOp(temp, path)) {
                deleteOp(temp)
                return false
            }
            // The rename of the VERIFIED temp file is the commit point
            // (review follow-up, mandatory 5): the bytes on disk are exactly
            // the bytes that were verified in temp, so a transient read-back
            // failure right after the rename does not un-commit the save.
            // The previous shape — delete the main file and report failure —
            // left a sendable record behind whenever that delete itself
            // failed, so a save reported as failed could later load as
            // Present and be auto-sent. A read-back that succeeds but shows
            // DIFFERENT bytes is not a transient failure: the file is not
            // the verified record, so the save fails and the file is
            // removed (best effort) instead of being treated as committed.
            val stored = try { readOp(path) } catch (_: Exception) { null }
            if (stored != null && !stored.contentEquals(bytes)) {
                // Mandatory 5: the save is reported FAILED, so the bytes now
                // on disk must never become sendable later. Deleting is the
                // first attempt; when the delete itself fails, neutralize
                // the file in place (a direct overwrite the delete failure
                // cannot block) so a later load reads Unreadable —
                // suppression without a sendable record — never Present.
                deleteOp(path)
                if (path.exists()) {
                    try { path.writeBytes(byteArrayOf(0)) } catch (_: Exception) {}
                    if (path.exists() && try { readOp(path).contentEquals(bytes) }
                        catch (_: Exception) { false }) {
                        // Last resort: replace via a verified tombstone temp.
                        try {
                            val tomb = File(path.path + ".new")
                            tomb.writeBytes(byteArrayOf(0))
                            renameOp(tomb, path)
                        } catch (_: Exception) {}
                    }
                }
                return false
            }
            // A successful save supersedes any earlier tombstone/sidecar for
            // a different operation of this job.
            if (!record.stateCheckOnly) deleteOp(restrictedFile(record.jobId))
            deleteOp(clearedFile(record.jobId))
            true
        } catch (_: Exception) {
            false
        }
    }

    override fun clear(jobId: String, operationId: String): Boolean {
        // Only the exact operation that was recorded may end the record; a
        // stale screen must never clear a newer attempt's suppression.
        val path = fileFor(jobId)
        return when (val current = load(jobId)) {
            is PendingApprovalLoad.Present -> {
                if (current.record.operationId != operationId) return false
                deleteOp(path); deleteOp(restrictedFile(jobId))
                if (!path.exists()) {
                    deleteOp(clearedFile(jobId))
                    true
                } else {
                    // Mandatory 9: the delete failed — leave a durable
                    // tombstone so the settled operation reads as settled
                    // once reads recover, instead of resurfacing as
                    // unconfirmed on the next refetch.
                    writeClearedMarker(jobId, operationId)
                }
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
                // Nothing sendable remains; also drop a matching sidecar.
                readRestricted(jobId)?.takeIf { it.operationId == operationId }
                    ?.let { deleteOp(restrictedFile(jobId)) }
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
