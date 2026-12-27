package dev.hedgetheapp.aichat.ui.conversation

import dev.hedgetheapp.aichat.core.model.JobSnapshot
import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.core.model.Sync
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.core.outbox.NewMessageDraft
import dev.hedgetheapp.aichat.ui.session.AppServices
import java.net.URLEncoder
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.*

internal data class OlderPage(val conversation_id: String, val messages: List<Message>, val has_more: Boolean)
private val pageWire = Json { ignoreUnknownKeys = true }
internal fun decodeOlderPage(value: JsonElement): OlderPage {
    val obj = value.jsonObject
    val key = obj.getValue("conversation_id").jsonPrimitive
    val more = obj.getValue("has_more").jsonPrimitive
    require(key.isString && !more.isString)
    return OlderPage(key.content,
        pageWire.decodeFromJsonElement<List<Message>>(obj.getValue("messages")), more.boolean)
}

internal interface ConversationPort {
    suspend fun sync(after: Long): ApiResult<Sync>
    suspend fun page(before: Long): ApiResult<OlderPage>
    suspend fun members(): ApiResult<List<Member>>
    suspend fun enqueue(text: String, id: String)
    fun listen(changed: () -> Unit): () -> Unit
}
internal class ConversationServices(private val services: AppServices, private val id: String) : ConversationPort {
    private val memberApi = MembersApi(services.apiClient)
    override suspend fun sync(after: Long) = services.conversationApi.sync(id, afterSeq = after)
    override suspend fun members() = memberApi.list()
    override suspend fun enqueue(text: String, id: String) {
        services.outboxEngine.enqueue(this.id, NewMessageDraft(contentMd = text, recipientMemberId = id))
    }
    override suspend fun page(before: Long): ApiResult<OlderPage> {
        require(id.isNotBlank() && id != "." && id != ".." && before >= 0)
        val segment = URLEncoder.encode(id, "UTF-8").replace("+", "%20")
        val path = "/api/v1/conversations/" + segment + "/messages?before_seq=" + before + "&limit=50"
        return when (val r = services.apiClient.getJson(path)) {
            is ApiResult.Err -> r
            is ApiResult.Ok -> try {
                ApiResult.Ok(decodeOlderPage(r.value), r.status)
            } catch (_: RuntimeException) { ApiResult.Err(HttpKind.UNKNOWN, r.status, null) }
        }
    }
    override fun listen(changed: () -> Unit): () -> Unit {
        val socket = services.webSyncClient
        val remove = socket.onChanged { if (it == id) changed() }
        socket.subscribe(id)
        return { remove(); socket.unsubscribe(id) }
    }
}

internal data class Timeline(
    val messages: List<Message> = emptyList(), val applied: Long = 0, val boundary: Long = 0,
    val jobs: List<JobSnapshot> = emptyList(), val replies: Map<String, Long> = emptyMap(),
    val canLoadOlder: Boolean = true
)
private fun merge(older: List<Message>, newer: List<Message>): List<Message> =
    (older + newer).associateBy { it.id }.values.sortedWith(compareBy<Message> { it.server_seq }.thenBy { it.id })

internal enum class Operation(val label: String) {
    SYNC("会話の更新"), PAGE("過去のメッセージ"), MEMBERS("宛先の取得"), SEND("送信箱への保存")
}
internal data class ConversationState(
    val timeline: Timeline = Timeline(), val recipients: List<Member> = emptyList(),
    val recipientId: String? = null, val text: String = "", val syncing: Boolean = false,
    val paging: Boolean = false, val sending: Boolean = false, val initialReady: Boolean = false,
    val failures: Map<Operation, String> = emptyMap()
)
internal class ConversationHolder(
    private val conversationId: String, private val port: ConversationPort, private val authExpired: () -> Unit
) {
    private val mutable = MutableStateFlow(ConversationState())
    val state = mutable.asStateFlow()
    // Both cursor-bearing reads share a lock: a delayed page can never repopulate a reset.
    private val timelineGate = Mutex()
    private val pageGate = Mutex()
    private val membersGate = Mutex()
    private val sendGate = Mutex()
    private var expired = false
    private fun clear(op: Operation) = mutable.update { it.copy(failures = it.failures - op) }
    private fun failed(op: Operation, status: Int? = null) = mutable.update {
        val detail = if (status != null && status > 0) " (HTTP " + status + ")" else ""
        it.copy(failures = it.failures + (op to (op.label + "に失敗しました" + detail)))
    }
    private fun <T> value(result: ApiResult<T>, op: Operation): T? = when (result) {
        is ApiResult.Ok -> result.value
        is ApiResult.Err -> {
            if (result.kind == HttpKind.AUTH_REQUIRED) {
                if (!expired) { expired = true; authExpired() }
            } else failed(op, result.status)
            null
        }
    }

    /** Called on the screen's main dispatcher; callbacks on F4's executor only signal the channel. */
    suspend fun watch() {
        val wake = Channel<Unit>(Channel.CONFLATED)
        val stop = port.listen { wake.trySend(Unit) }
        try {
            wake.trySend(Unit)
            for (unused in wake) if (!expired) refresh()
        } finally { stop(); wake.close() }
    }
    suspend fun refresh() = timelineGate.withLock {
        if (expired) return@withLock
        mutable.update { it.copy(syncing = true) }
        clear(Operation.SYNC)
        try {
            var resetOnce = false
            while (true) {
                val cursor = mutable.value.timeline.applied
                val s = value(port.sync(cursor), Operation.SYNC) ?: break
                require(s.conversation_id == conversationId)
                if (s.reset_required) {
                    mutable.update { it.copy(timeline = Timeline(), initialReady = false,
                        failures = it.failures - Operation.PAGE) }
                    require(!resetOnce)
                    resetOnce = true
                    continue
                }
                require(s.messages.all { it.conversation_id == conversationId })
                val next = s.applied_last_seq ?: cursor
                require(next >= cursor && (!s.has_more || next > cursor))
                val counts = s.thread_reply_counts.mapNotNull { item ->
                    item.root_message_id?.let { it to item.reply_count }
                }.toMap()
                mutable.update { state ->
                    val old = state.timeline
                    state.copy(initialReady = !s.has_more,
                        timeline = old.copy(messages = merge(old.messages, s.messages), applied = next,
                            boundary = s.boundary_seq, jobs = s.job_snapshot, replies = counts))
                }
                if (!s.has_more) break
            }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { failed(Operation.SYNC) }
        finally { mutable.update { it.copy(syncing = false) } }
    }
    suspend fun older() {
        if (expired || !pageGate.tryLock()) return
        try { timelineGate.withLock {
            val t = mutable.value.timeline
            val before = t.messages.firstOrNull()?.server_seq ?: return@withLock
            if (!mutable.value.initialReady || !t.canLoadOlder) return@withLock
            mutable.update { it.copy(paging = true) }; clear(Operation.PAGE)
            val page = value(port.page(before), Operation.PAGE) ?: return@withLock
            require(page.conversation_id == conversationId && page.messages.all { it.conversation_id == conversationId })
            // Overlap is harmless; the next cursor must progress if another page exists.
            val joined = merge(page.messages, t.messages)
            require(!page.has_more || joined.first().server_seq < before)
            mutable.update { it.copy(timeline = t.copy(messages = joined, canLoadOlder = page.has_more)) }
        } } catch (e: CancellationException) { throw e }
        catch (_: Exception) { failed(Operation.PAGE) }
        finally { mutable.update { it.copy(paging = false) }; pageGate.unlock() }
    }
    suspend fun loadMembers() {
        if (expired || !membersGate.tryLock()) return
        try {
            clear(Operation.MEMBERS)
            val members = value(port.members(), Operation.MEMBERS) ?: return
            val active = members.filterNot { it.is_archived }.distinctBy { it.id }
            mutable.update { s -> s.copy(recipients = active,
                recipientId = active.firstOrNull { it.id == s.recipientId }?.id ?: active.firstOrNull()?.id) }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { failed(Operation.MEMBERS) }
        finally { membersGate.unlock() }
    }
    fun select(id: String) = mutable.update { s ->
        if (!s.sending && s.recipients.any { it.id == id }) s.copy(recipientId = id) else s
    }
    fun edit(text: String) = mutable.update { if (it.sending) it else it.copy(text = text) }
    suspend fun send() {
        if (expired || !sendGate.tryLock()) return
        try {
            val s = mutable.value
            val target = s.recipients.firstOrNull { it.id == s.recipientId } ?: return
            if (s.text.isBlank()) return
            mutable.update { it.copy(sending = true) }; clear(Operation.SEND)
            port.enqueue(s.text, target.id)
            mutable.update { it.copy(text = "") }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { failed(Operation.SEND) }
        finally { mutable.update { it.copy(sending = false) }; sendGate.unlock() }
    }
    suspend fun retry(op: Operation) = when (op) {
        Operation.SYNC -> refresh()
        Operation.PAGE -> older()
        Operation.MEMBERS -> loadMembers()
        Operation.SEND -> send()
    }
}
