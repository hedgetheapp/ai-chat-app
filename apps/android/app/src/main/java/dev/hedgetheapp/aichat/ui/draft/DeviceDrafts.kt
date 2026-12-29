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
import kotlinx.serialization.Serializable
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

// Never fill in a missing recipient from another context. Quote is a local presentation
// snapshot; the conversation holder rechecks its ID against live same-conversation rows.
@Serializable
internal data class DraftData(
    val text: String = "", val recipient: String? = null, val quote: Message? = null,
)
internal data class DraftVersion(val id: String, val data: DraftData,
    val written: CompletableDeferred<Boolean>)

// One cell per live key. Old screen instances cannot clear a newer revision, even A→B→A.
// The single I/O executor serializes all writes. A queued intermediate value can be skipped
// only when its successor is already queued. No transport, backups or work scheduling.
internal class DraftCell(
    initial: DraftData, private val readable: Boolean, private val io: Executor,
    private val persist: (DraftData) -> Unit,
) {
    private val mutableFailure = MutableStateFlow(!readable)
    val failure = mutableFailure.asStateFlow()
    @Volatile var current = DraftVersion(UUID.randomUUID().toString(), initial,
        CompletableDeferred<Boolean>().also { it.complete(readable) })
        private set

    @Synchronized fun replace(expected: String, data: DraftData): DraftVersion? {
        if (!readable || current.id != expected) return null
        val next = DraftVersion(UUID.randomUUID().toString(), data, CompletableDeferred())
        current = next
        io.execute {
            if (current !== next) {
                next.written.complete(false)
            } else {
                val ok = try { persist(data); true } catch (_: Exception) { false }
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
    fun change(data: DraftData): Boolean {
        if (!live()) return false
        val next = cell.replace(version.id, data) ?: return false
        version = next
        return true
    }
    fun ownsSession(): Boolean = live()
    fun currentForSend(captured: DraftVersion): Boolean =
        live() && cell.current.id == captured.id
    fun clearAccepted(captured: DraftVersion): DraftVersion? =
        if (version.id != captured.id) null else cell.replace(captured.id, DraftData())?.also { version = it }
}

internal object DeviceDrafts {
    private var root: File? = null
    private val cells = mutableMapOf<File, WeakReference<DraftCell>>()
    private val io = Executors.newSingleThreadExecutor { r -> Thread(r, "local-draft-io") }
    private val json = Json { ignoreUnknownKeys = true }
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
        val key = json.encodeToString(listOf(environment, owner) + parts)
        val name = MessageDigest.getInstance("SHA-256").digest(key.toByteArray(Charsets.UTF_8))
            .joinToString("") { (it.toInt() and 255).toString(16).padStart(2, '0') }
        return File(dir, "composer-draft-v1-" + name)
    }

    internal fun openFile(path: File, io: Executor): DraftCell {
        val file = AtomicFile(path)
        // One cold read on opening a key; individual edits never fsync the UI thread.
        var readable = true
        val initial = try {
            file.openRead().bufferedReader(Charsets.UTF_8).use { json.decodeFromString<DraftData>(it.readText()) }
        } catch (_: FileNotFoundException) {
            readable = !path.exists() && !File(path.path + ".bak").exists()
            DraftData()
        } catch (_: Exception) {
            readable = false
            DraftData() // do not overwrite an unreadable record
        }
        return DraftCell(initial, readable, io) { value ->
            if (value == DraftData()) {
                file.delete()
                if (path.exists() || File(path.path + ".bak").exists() || File(path.path + ".new").exists()) throw IOException("draft not removed")
            } else {
                val bytes = json.encodeToString(value).toByteArray(Charsets.UTF_8)
                val stream = file.startWrite()
                try { stream.write(bytes); file.finishWrite(stream) }
                catch (t: Throwable) { file.failWrite(stream); throw t }
                if (!file.openRead().use { it.readBytes().contentEquals(bytes) }) throw IOException("draft not committed")
            }
        }
    }
}
