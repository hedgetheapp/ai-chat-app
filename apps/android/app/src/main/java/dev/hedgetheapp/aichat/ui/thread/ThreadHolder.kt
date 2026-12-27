package dev.hedgetheapp.aichat.ui.thread

import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.core.outbox.NewMessageDraft
import dev.hedgetheapp.aichat.core.sync.WebSyncHealth
import dev.hedgetheapp.aichat.ui.session.AppServices
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

internal object ThreadRules {
    fun recipient(rootSender: String?, members: List<ThreadMember>): String? =
        members.firstOrNull { !it.archived && it.id == rootSender }?.id
            ?: members.firstOrNull { !it.archived }?.id

    fun merge(id: String, old: List<Message>, incoming: List<Message>): List<Message> {
        val rows = LinkedHashMap<String, Message>()
        for (m in old + incoming) {
            require(m.conversation_id == id && m.id.isNotBlank() && m.server_seq > 0)
            rows[m.id] = m
        }
        return rows.values.sortedWith(compareBy<Message> { it.server_seq }.thenBy { it.id })
    }
}

internal data class ThreadState(
    val root: Message? = null, val replies: List<Message> = emptyList(),
    val threadId: String? = null, val members: List<ThreadMember> = emptyList(),
    val recipient: String? = null, val draft: String = "", val busy: Boolean = false,
    val ready: Boolean = false, val archived: Boolean = false, val more: Boolean = false,
    val paging: Boolean = false, val sending: Boolean = false, val failure: String? = null,
    val sendNotice: String? = null,
) {
    val canSend: Boolean get() = ready && !archived && threadId != null &&
        !sending && draft.isNotBlank() && members.any { it.id == recipient && !it.archived }
}

private class ReadFailure(val auth: Boolean, val contextLabel: String) : Exception()
private suspend fun <T> ApiResult<T>.need(label: String): T {
    currentCoroutineContext().ensureActive()
    return when (this) {
        is ApiResult.Ok -> value
        is ApiResult.Err -> throw ReadFailure(kind == HttpKind.AUTH_REQUIRED, label)
    }
}

// Mutable state and ownership transitions run on the Compose/main dispatcher. F4 listeners
// only offer a wake to their own channel; an old listener cannot touch a new screen.
internal class ThreadHolder(
    private val services: AppServices, private val parentId: String, private val rootId: String,
    private val screenScope: CoroutineScope, private val onAuthExpired: () -> Unit,
) {
    private val api = ThreadApi(services.apiClient)
    private val mutable = MutableStateFlow(ThreadState())
    val state = mutable.asStateFlow()
    private val s get() = mutable.value
    private var run: CoroutineScope? = null
    private var unlisten: (() -> Unit)? = null
    private var health: (() -> Unit)? = null
    private var subscribed: String? = null
    private var cursor = 0L
    private var authLost = false
    private val reads = Mutex()

    fun start() {
        if (run != null || authLost) return
        val active = CoroutineScope(screenScope.coroutineContext + SupervisorJob(screenScope.coroutineContext[Job]))
        run = active
        val preferred = s.recipient
        mutable.value = s.copy(busy = true, ready = false, threadId = null, failure = null, paging = false)
        active.launch {
            val signal = Channel<Unit>(Channel.CONFLATED)
            try {
                val root = services.conversationApi.message(parentId, rootId).need("起点を取得できません")
                mutable.value = s.copy(root = root)
                val thread = api.open(parentId, rootId).need("スレッドを特定できないため送信できません")
                val members = api.members().need("宛先を取得できません")
                val selected = members.firstOrNull { !it.archived && it.id == preferred }?.id
                    ?: ThreadRules.recipient(root.sender_member_id, members)
                mutable.value = s.copy(threadId = thread.id, members = members, recipient = selected,
                    archived = thread.is_archived != 0 || thread.project_is_archived == true ||
                        thread.project_status == "archived", replies = emptyList(), more = false)
                cursor = 0
                unlisten = services.webSyncClient.onChanged { if (it == thread.id) signal.trySend(Unit) }
                health = services.webSyncClient.onHealth { id, status ->
                    if (id == thread.id && status == WebSyncHealth.HEALTHY) signal.trySend(Unit)
                }
                subscribed = thread.id
                services.webSyncClient.subscribe(thread.id)
                signal.trySend(Unit)
                for (ignored in signal) {
                    try {
                        reads.withLock { sync(thread.id) }
                        mutable.value = s.copy(busy = false, ready = true)
                    } catch (e: CancellationException) { throw e }
                    catch (e: Exception) {
                        showFailure(e, "返信を同期できません")
                        break  // explicit retry restarts from the verified parent/root
                    }
                }
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) { showFailure(e, "スレッドを読み込めません") }
            finally { signal.close() }
        }
    }

    private fun showFailure(e: Exception, fallback: String) {
        if (e is ReadFailure && e.auth) {
            if (!authLost) {
                authLost = true
                stop()
                onAuthExpired()
            }
        } else {
            // Release subscription and cancel concurrent reads before exposing retry.
            stop()
            mutable.value = s.copy(ready = false, busy = false, paging = false,
                failure = (e as? ReadFailure)?.contextLabel ?: fallback)
        }
    }

    fun stop() {
        val active = run ?: return
        run = null
        active.cancel()
        unlisten?.invoke(); unlisten = null
        health?.invoke(); health = null
        subscribed?.let { services.webSyncClient.unsubscribe(it) }; subscribed = null
        mutable.value = s.copy(ready = false, busy = false, paging = false)
    }

    fun retry() { if (!authLost) { stop(); start() } }

    private suspend fun sync(id: String) {
        var resetSeen = false
        do {
            val result = services.conversationApi.sync(id, afterSeq = cursor).need("返信を同期できません")
            require(result.conversation_id == id && result.boundary_seq >= 0)
            if (result.reset_required) {
                require(!resetSeen)
                resetSeen = true
                val page = api.page(id).need("返信を取り直せません")
                val rows = ThreadRules.merge(id, emptyList(), page.messages)
                cursor = rows.lastOrNull()?.server_seq ?: 0L
                mutable.value = s.copy(replies = rows, more = page.has_more ?: (rows.isNotEmpty() && rows.first().server_seq > 1))
                continue
            }
            val rows = ThreadRules.merge(id, s.replies, result.messages)
            val next = result.applied_last_seq ?: (result.messages.maxOfOrNull { it.server_seq } ?: cursor)
            require(next >= cursor && (!result.has_more || next > cursor))
            val firstBatch = s.replies.isEmpty()
            cursor = next
            mutable.value = s.copy(replies = rows,
                more = if (firstBatch) (rows.firstOrNull()?.server_seq ?: 0L) > 1 else s.more)
            if (!result.has_more) return
        } while (true)
    }

    fun older() {
        val active = run ?: return
        val id = s.threadId ?: return
        if (!s.ready || !s.more || s.paging) return
        mutable.value = s.copy(paging = true)
        active.launch {
            try {
                reads.withLock {
                    val before = s.replies.firstOrNull()?.server_seq ?: return@withLock
                    val page = api.page(id, before).need("過去の返信を取得できません")
                    // Older snapshots never overwrite newer live versions with the same ID.
                    val rows = ThreadRules.merge(id, page.messages, s.replies)
                    mutable.value = s.copy(replies = rows, more = rows.first().server_seq < before &&
                        (page.has_more ?: (rows.first().server_seq > 1)))
                }
                mutable.value = s.copy(paging = false)
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) { showFailure(e, "過去の返信を取得できません") }
        }
    }

    fun edit(text: String) { mutable.value = s.copy(draft = text, sendNotice = null) }
    fun choose(id: String) {
        if (s.members.any { it.id == id && !it.archived }) mutable.value = s.copy(recipient = id)
    }

    fun send() {
        val snap = s
        if (run == null || !snap.canSend) return
        val id = snap.threadId ?: return
        val recipient = snap.recipient ?: return
        mutable.value = s.copy(sending = true, sendNotice = null)
        // A lifecycle STOP must not cancel a local insert then resend an already accepted draft.
        screenScope.launch {
            try {
                services.outboxEngine.enqueue(id, NewMessageDraft(contentMd = snap.draft, recipientMemberId = recipient))
                mutable.value = s.copy(sending = false, draft = if (s.draft == snap.draft && s.recipient == recipient) "" else s.draft,
                    sendNotice = "送信箱に追加しました")
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) {
                mutable.value = s.copy(sending = false, sendNotice = "送信箱に追加できません。送信ボタンで再試行してください")
            }
        }
    }
}
