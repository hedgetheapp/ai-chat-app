package dev.hedgetheapp.aichat.ui.draft

import android.util.AtomicFile
import dev.hedgetheapp.aichat.BuildConfig
import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.session.SessionState
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.lang.ref.WeakReference
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

// Never fill in missing recipients from another context. Quote is a local presentation
// snapshot; the conversation holder rechecks its ID against live same-conversation rows.
// A local UI value, not a generated wire model. DraftRecord owns the v1 envelope codec.
internal data class DraftData(
    val text: String = "", val recipients: List<String> = emptyList(), val quote: Message? = null,
    // An empty recipients list is ambiguous on its own: it is the thread composer's
    // initial origin default AND an explicit "all members" choice. Persist the
    // explicit-all choice so a thread draft restores as all, not as the origin.
    val allSelected: Boolean = false,
    // A saved explicit selection whose members have since disappeared (archived
    // or removed). Distinct from any valid selection: sending stays blocked
    // until the user picks recipients again. Never silently remap or shrink it.
    val recipientsInvalid: Boolean = false,
)
internal data class DraftVersion(val id: String, val data: DraftData,
    val written: CompletableDeferred<Boolean>,
    // Only a successful enqueue cleanup can publish this predecessor link.
    val acceptedFrom: String? = null,
)

// One cell per live key. Old screen instances cannot clear a newer revision, even A→B→A.
// The single I/O executor serializes all writes. A queued intermediate value can be skipped
// only when its successor is already queued. No transport, backups or work scheduling.
internal class DraftCell(
    initial: DraftData, private val readable: Boolean, private val io: Executor,
    private val persist: (DraftData) -> Unit,
) {
    private val mutableFailure = MutableStateFlow(!readable)
    val failure = mutableFailure.asStateFlow()
    private val mutableCurrent = MutableStateFlow(DraftVersion(UUID.randomUUID().toString(), initial,
        CompletableDeferred<Boolean>().also { it.complete(readable) }))
    val versions = mutableCurrent.asStateFlow()
    val current get() = mutableCurrent.value
    // Different holders can share the exact same restored generation. Only one of them
    // can begin the existing enqueue for that generation. A newer edit remains independent.
    private val sending = mutableSetOf<String>()

    @Synchronized fun beginSend(expected: String): Boolean =
        readable && current.id == expected && sending.add(expected)

    @Synchronized fun endSend(expected: String) {
        sending.remove(expected)
    }

    @Synchronized fun replace(expected: String, data: DraftData): DraftVersion? {
        val previous = current
        // Check ownership before value equality. A stale editor is never allowed
        // to join another generation simply because its values match (ABA).
        if (!readable || previous.id != expected) return null
        if (previous.data != data) return publish(expected, data, acceptedFrom = null)

        // A fully equal operation is not an edit. In particular, it cannot
        // escape an in-flight send reservation or cause its accepted clear to fail.
        // If this exact version's previous disk operation failed, retry that
        // write with the SAME identity and predecessor, not a new draft generation.
        if (previous.written.isCompleted && mutableFailure.value) {
            return queueWrite(previous.copy(written = CompletableDeferred()))
        }
        return previous
    }

    @Synchronized fun clearAccepted(expected: String): DraftVersion? =
        publish(expected, DraftData(), acceptedFrom = expected)

    private fun publish(expected: String, data: DraftData, acceptedFrom: String?): DraftVersion? {
        if (!readable || current.id != expected) return null
        val next = DraftVersion(UUID.randomUUID().toString(), data, CompletableDeferred(), acceptedFrom)
        return queueWrite(next)
    }

    private fun queueWrite(next: DraftVersion): DraftVersion {
        mutableCurrent.value = next
        // A reentrant observer may have already advanced the generation. The executor
        // checks current at execution, so an older queued value cannot win.
        io.execute {
            if (current !== next) {
                next.written.complete(false)
            } else {
                val ok = try { persist(next.data); true } catch (_: Exception) { false }
                synchronized(this) { if (current === next) mutableFailure.value = !ok }
                next.written.complete(ok)
            }
        }
        return next
    }
}

internal class DraftEditor(private val cell: DraftCell, private val live: () -> Boolean) {
    var version = cell.current
        private set
    val failure get() = cell.failure
    val versions get() = cell.versions
    // Adopt only the empty successor from acceptance of THIS exact observed generation.
    // Never rebase onto an ordinary edit, even if it is empty or the text matches (ABA).
    // This does not write anything and MUST precede reconstructing an explicit UI edit.
    fun adoptAcceptedClear(): Boolean {
        if (!live()) return false
        val next = cell.current
        if (next.acceptedFrom != version.id) return false
        version = next
        return true
    }

    fun change(data: DraftData): Boolean {
        if (!live()) return false
        val next = cell.replace(version.id, data) ?: return false
        version = next
        return true
    }
    fun isCurrent(captured: DraftVersion): Boolean = cell.current.id == captured.id
    fun ownsSession(): Boolean = live()
    fun currentForSend(captured: DraftVersion): Boolean =
        live() && cell.current.id == captured.id
    fun beginSend(captured: DraftVersion): Boolean =
        live() && version.id == captured.id && cell.beginSend(captured.id)
    fun endSend(captured: DraftVersion) = cell.endSend(captured.id)

    fun clearAccepted(captured: DraftVersion): DraftVersion? =
        if (version.id != captured.id) null else cell.clearAccepted(captured.id)?.also { version = it }
}

// The production AtomicFile reader and JVM real-byte test use the same opening path.
// v1 fields have defaults, so sparse records remain valid. Unknown keys are never
// interpreted as defaults: the malformed record is retained without writes.
internal object DraftRecord {
    private val json = Json { ignoreUnknownKeys = false }
    private val keys = setOf("text", "recipients", "recipient", "quote", "all", "recipients_invalid")

    private fun flag(obj: JsonObject, key: String): Boolean {
        val raw = obj[key] ?: return false
        val primitive = raw as? JsonPrimitive ?: throw SerializationException("v1 draft field $key must be a boolean")
        if (primitive.isString) throw SerializationException("v1 draft field $key must be a boolean")
        return primitive.booleanOrNull ?: throw SerializationException("v1 draft field $key must be a boolean")
    }

    private fun string(value: JsonElement, key: String): String =
        (value as? JsonPrimitive)?.takeIf { it.isString }?.content
            ?: throw SerializationException("v1 draft field $key must be a string")

    // Decode the local envelope explicitly. No serializer for the app's DraftData
    // is required; only the core DTO's own Message serializer handles a quote.
    // Absent fields use their defaults. Only quote is nullable in the current format.
    // Recipients are a list of strings; read the legacy nullable recipient only
    // when the recipients field is absent.
    fun decode(bytes: ByteArray): DraftData {
        val obj = json.parseToJsonElement(bytes.decodeToString(throwOnInvalidSequence = true)) as? JsonObject
            ?: throw SerializationException("v1 draft must be an object")
        if (obj.keys.any { it !in keys }) throw SerializationException("Unknown v1 draft field")
        val text = obj["text"]?.let { string(it, "text") } ?: ""
        val recipients = when (val raw = obj["recipients"]) {
            null -> when (val legacy = obj["recipient"]) {
                null, JsonNull -> emptyList()
                else -> listOf(string(legacy, "recipient"))
            }
            is JsonArray -> raw.map { string(it, "recipients") }
            else -> throw SerializationException("v1 draft field recipients must be an array of strings")
        }
        val quote = when (val raw = obj["quote"]) {
            null, JsonNull -> null
            is JsonObject -> json.decodeFromJsonElement(Message.serializer(), raw)
            else -> throw SerializationException("v1 draft field quote must be an object or null")
        }
        return DraftData(text, recipients, quote,
            allSelected = flag(obj, "all"), recipientsInvalid = flag(obj, "recipients_invalid"))
    }

    fun open(io: Executor, read: () -> ByteArray?, persist: (DraftData) -> Unit): DraftCell {
        var readable = true
        val initial = try {
            read()?.let(::decode) ?: DraftData()
        } catch (_: Exception) {
            readable = false
            DraftData()
        }
        return DraftCell(initial, readable, io, persist)
    }

    fun encode(data: DraftData): ByteArray {
        // Omit defaults and write only the recipients list, never the legacy recipient.
        val obj = buildJsonObject {
            if (data.text.isNotEmpty()) put("text", data.text)
            if (data.recipients.isNotEmpty()) {
                put("recipients", JsonArray(data.recipients.map { JsonPrimitive(it) }))
            }
            // Explicit-all has an empty recipients list, so it needs its own key;
            // omitting it would restore the draft as the thread origin default.
            if (data.allSelected) put("all", true)
            if (data.recipientsInvalid) put("recipients_invalid", true)
            data.quote?.let { put("quote", json.encodeToJsonElement(Message.serializer(), it)) }
        }
        return json.encodeToString(JsonObject.serializer(), obj).toByteArray(Charsets.UTF_8)
    }
}

internal object DeviceDrafts {
    private var root: File? = null
    private val cells = mutableMapOf<File, WeakReference<DraftCell>>()
    private val io = Executors.newSingleThreadExecutor { r -> Thread(r, "local-draft-io") }
    private val keyJson = Json
    @Synchronized fun install(noBackupDirectory: File) { root = noBackupDirectory }

    fun conversation(services: AppServices, id: String): DraftEditor? =
        open(services, listOf("conversation", id))
    fun thread(services: AppServices, parent: String, origin: String): DraftEditor? =
        open(services, listOf("thread", parent, origin))

    @Synchronized private fun open(services: AppServices, parts: List<String>): DraftEditor? {
        val principal = services.sessionHolder.state.value as? SessionState.SignedIn ?: return null
        val dir = root ?: return null // Hosts without the app's private directory stay memory-only.
        val owner = principal.user.id?.toString()?.takeIf { it.isNotBlank() } ?: return null
        if (parts.any { it.isBlank() }) return null
        val path = path(dir, BuildConfig.API_BASE_URL, owner, parts)
        cells.entries.removeAll { it.value.get() == null }
        val cell = cells[path]?.get() ?: openFile(path, io).also { cells[path] = WeakReference(it) }
        return DraftEditor(cell) { services.sessionHolder.state.value === principal }
    }

    internal fun path(dir: File, environment: String, owner: String, parts: List<String>): File {
        // A bounded, opaque filename, not authentication. JSON preserves tuple boundaries.
        val key = keyJson.encodeToString(listOf(environment, owner) + parts)
        val name = MessageDigest.getInstance("SHA-256").digest(key.toByteArray(Charsets.UTF_8))
            .joinToString("") { (it.toInt() and 255).toString(16).padStart(2, '0') }
        return File(dir, "composer-draft-v1-" + name)
    }

    internal fun openFile(path: File, io: Executor): DraftCell {
        val file = AtomicFile(path)
        // One cold read on opening a key; individual edits never fsync the UI thread.
        return DraftRecord.open(io, read = {
            try {
                file.openRead().use { it.readBytes() }
            } catch (missing: FileNotFoundException) {
                if (path.exists() || File(path.path + ".bak").exists() || File(path.path + ".new").exists()) throw missing
                null
            }
        }) { value ->
            if (value == DraftData()) {
                file.delete()
                if (path.exists() || File(path.path + ".bak").exists() || File(path.path + ".new").exists()) throw IOException("draft not removed")
            } else {
                val bytes = DraftRecord.encode(value)
                val stream = file.startWrite()
                try { stream.write(bytes); file.finishWrite(stream) }
                catch (t: Throwable) { file.failWrite(stream); throw t }
                if (!file.openRead().use { it.readBytes().contentEquals(bytes) }) throw IOException("draft not committed")
            }
        }
    }
}
