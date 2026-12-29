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
    /** Removes the record only when it still carries [operationId]. */
    fun clear(jobId: String, operationId: String)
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
    @Synchronized override fun clear(jobId: String, operationId: String) {
        if (records[jobId]?.operationId == operationId) records.remove(jobId)
    }
}

/** Strict v1 codec: unknown keys or wrong types are unreadable, never defaults. */
internal object PendingApprovalRecord {
    private val json = Json { ignoreUnknownKeys = false }
    private val keys = setOf("job_id", "operation_id", "source", "document_id", "revision")
    const val SOURCE = "job_detail"

    fun encode(record: PendingApproval): ByteArray {
        val obj = buildJsonObject {
            put("job_id", record.jobId)
            put("operation_id", record.operationId)
            put("source", SOURCE)
            record.documentId?.let { put("document_id", it) }
            record.revision?.let { put("revision", it) }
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
        val operationId = string("operation_id")
        if (operationId.isBlank()) throw SerializationException("operation_id blank")
        return PendingApproval(jobId, operationId, documentId, revision)
    }
}

// Plain java.io write-to-temp + rename instead of android.util.AtomicFile:
// the same atomic-replace semantics on device, and the store stays usable
// from JVM unit tests where the Android stub jar cannot run AtomicFile.
internal class FileApprovalPendingStore(private val dir: File, private val scope: String) :
    ApprovalPendingStore {
    override fun load(jobId: String): PendingApprovalLoad {
        val path = fileFor(jobId)
        if (!path.exists()) {
            // A leftover temp file means a write was interrupted mid-save:
            // a record may exist that we cannot read, so suppression stays.
            return if (File(path.path + ".new").exists()) PendingApprovalLoad.Unreadable
            else PendingApprovalLoad.None
        }
        val bytes = try {
            path.readBytes()
        } catch (_: Exception) {
            return PendingApprovalLoad.Unreadable
        }
        return try {
            PendingApprovalLoad.Present(PendingApprovalRecord.decode(bytes, jobId))
        } catch (_: Exception) {
            PendingApprovalLoad.Unreadable
        }
    }

    override fun save(record: PendingApproval): Boolean {
        if (record.jobId.isBlank() || record.operationId.isBlank()) return false
        return try {
            val bytes = PendingApprovalRecord.encode(record)
            val path = fileFor(record.jobId)
            val temp = File(path.path + ".new")
            temp.writeBytes(bytes)
            if (!temp.renameTo(path)) {
                path.delete()
                if (!temp.renameTo(path)) return false
            }
            path.readBytes().contentEquals(bytes)
        } catch (_: Exception) {
            false
        }
    }

    override fun clear(jobId: String, operationId: String) {
        // Only the exact operation that was recorded may end the record; a
        // stale screen must never clear a newer attempt's suppression.
        val current = load(jobId) as? PendingApprovalLoad.Present ?: return
        if (current.record.operationId != operationId) return
        fileFor(jobId).delete()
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
