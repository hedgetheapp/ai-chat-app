package dev.hedgetheapp.aichat.ui.thread

import dev.hedgetheapp.aichat.core.model.JobSnapshot
import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.core.outbox.NewMessageDraft
import dev.hedgetheapp.aichat.core.sync.WebSyncHealth
import dev.hedgetheapp.aichat.ui.conversation.Member
import dev.hedgetheapp.aichat.ui.conversation.MembersApi
import dev.hedgetheapp.aichat.ui.draft.DeviceDrafts
import dev.hedgetheapp.aichat.ui.draft.DraftData
import dev.hedgetheapp.aichat.ui.draft.DraftEditor
import dev.hedgetheapp.aichat.ui.draft.DraftVersion
import dev.hedgetheapp.aichat.ui.session.AppServices
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

internal object ThreadRules {
    fun recipient(rootSender: String?, members: List<ThreadMember>): String? =
        rootSender?.takeIf { it.isNotBlank() }?.let { id ->
            members.firstOrNull { !it.archived && it.id == id }?.id
        }

    fun draftRecipient(origin: String?, saved: String?, eligible: (String) -> Boolean): String? =
        if (origin == null) null else if (saved == null) origin else saved.takeIf(eligible)

    fun rootSender(root: Message?): String? = root?.takeUnless { it.sender_type == "user" }?.sender_member_id

    fun mergeRelations(rows: List<Message>, old: Map<String, ReplyRelation>, incoming: List<Message>,
        relations: Map<String, ReplyRelation>): Map<String, ReplyRelation> {
        val updated = old.toMutableMap()
        // The newest version owns its own relation, even when that observation is UNKNOWN.
        for (message in incoming) updated[message.id] = relations[message.id] ?: ReplyRelation.UNKNOWN
        return rows.associate { it.id to (updated[it.id] ?: ReplyRelation.UNKNOWN) }
    }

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
    val syncCursor: Long = 0L, val historyEpoch: Long = 0L, val resetFor: String? = null,
    // Presentation only; never use these records as eligible send recipients.
    val displayMembers: Map<String, Member> = emptyMap(),
    val replyRelations: Map<String, ReplyRelation> = emptyMap(),
    // U-28 §5 (mandatory 4): the latest sync's job snapshot, so the thread
    // route can resume an unconfirmed approve for a job in this thread.
    val jobs: List<JobSnapshot> = emptyList(),
) {
    // A retry may re-open the same thread. Its reset obligation survives lifecycle restarts.
    fun emptyHistory(reset: String?) = copy(replies = emptyList(), replyRelations = emptyMap(), syncCursor = 0L,
        more = false, paging = false, ready = false, historyEpoch = historyEpoch + 1, resetFor = reset,
        jobs = emptyList())

    fun ownsOlder(id: String, epoch: Long) =
        threadId == id && historyEpoch == epoch && resetFor == null && ready && paging && more

    val rootRecipient: String? get() = ThreadRules.recipient(ThreadRules.rootSender(root), members)
    val canPick: Boolean get() = resetFor == null && ready && !archived && threadId != null && rootRecipient != null
    val canSend: Boolean get() = canPick && !sending && draft.isNotBlank() &&
        members.any { it.id == recipient && !it.archived }
}

// Used at the live holder entry points, not as a new navigation/read/transport path.
// Null means no direct accepted predecessor: do not adopt any other editor's contents.
internal fun ThreadState.adoptAcceptedDraft(editor: DraftEditor?): ThreadState? =
    if (editor?.adoptAcceptedClear() == true) copy(draft = "", sendNotice = null) else null

internal fun ThreadState.localDraftData(editor: DraftEditor?): DraftData =
    DraftData(draft, recipient ?: editor?.version?.data?.recipient)

internal fun ThreadState.pickDraftRecipient(id: String): ThreadState? =
    if (canPick && members.any { it.id == id && !it.archived }) copy(recipient = id) else null

// Used by the live holder and the local submission regression. Use the real
// saved version identity for successful edits, not merely a UI callback count.
// With no store (or after a rejected CAS) preserve real local edits too.
internal class ThreadDraftEdits {
    var count = 0L
        private set

    fun change(previous: ThreadState, next: ThreadState, editor: DraftEditor?): Boolean {
        val oldData = previous.localDraftData(editor)
        val newData = next.localDraftData(editor)
        val oldId = editor?.version?.id
        val ok = editor?.change(newData) != false
        val advanced = if (editor != null && ok) editor.version.id != oldId else newData != oldData
        if (advanced) count++
        return ok
    }
}

internal data class ThreadDraftAcceptance(val sameEdit: Boolean, val cleared: DraftVersion?)

// The local submission boundary, shared with the JVM regression. The caller's existing
// canSend/run/auth/thread-ID checks remain outside this function. Null means no enqueue
// took place because another holder owns this generation (or it is no longer current).
internal suspend fun ThreadState.enqueueDraft(
    editor: DraftEditor?, version: DraftVersion?, unchanged: () -> Boolean,
    enqueue: suspend (String, String) -> Unit,
): ThreadDraftAcceptance? {
    check(canSend)
    val recipient = requireNotNull(this.recipient)
    if (version != null && editor?.beginSend(version) != true) return null
    try {
        enqueue(draft, recipient)
        val same = unchanged()
        return ThreadDraftAcceptance(same, if (same && version != null) editor?.clearAccepted(version) else null)
    } finally {
        version?.let { editor?.endSend(it) }
    }
}

// Local view of the existing sync envelope; no new endpoint or transport contract.
internal data class ThreadDelta(
    val reset: Boolean, val rows: List<Message>, val applied: Long?, val hasMore: Boolean,
    val relations: Map<String, ReplyRelation> = emptyMap(),
    // U-28 §5 (mandatory 4): the sync envelope's job_snapshot, previously
    // dropped by ThreadApi, carried through for approval recovery.
    val jobs: List<JobSnapshot> = emptyList(),
)

// Called under the holder's read mutex on main. A pending replacement is private until the
// latest page AND all subsequent deltas succeed. Read callbacks check cancellation on return.
internal suspend fun syncThreadHistory(
    state: MutableStateFlow<ThreadState>, id: String,
    after: suspend (Long) -> ThreadDelta, latest: suspend () -> ThreadPage,
) {
    var rows = state.value.replies
    var relations = state.value.replyRelations
    var cursor = state.value.syncCursor
    var more = state.value.more
    // Mandatory 4: job_snapshot arrives per delta and is NOT cumulative on
    // the wire. Union every delta's snapshot (latest per job wins) and keep
    // the accumulated set across syncs, so a target job seen only on an
    // early page stays a recovery target. A reset clears it with the rest.
    var jobsAcc = state.value.jobs
    var needsPage = state.value.resetFor == id
    var rebuilding = needsPage
    while (true) {
        if (needsPage) {
            val page = latest()
            rows = ThreadRules.merge(id, emptyList(), page.messages)
            relations = ThreadRules.mergeRelations(rows, emptyMap(), page.messages, page.relations)
            cursor = rows.lastOrNull()?.server_seq ?: 0L
            more = page.has_more ?: ((rows.firstOrNull()?.server_seq ?: 0L) > 1L)
            needsPage = false
        }
        val delta = after(cursor)
        if (delta.reset) {
            // Invalidate BEFORE validating a repeated reset or suspending on the page.
            // Never publish delta.rows from a reset response.
            state.value = state.value.emptyHistory(id).copy(busy = true)
            rows = emptyList()
            relations = emptyMap()
            cursor = 0L
            more = false
            jobsAcc = emptyList()
            check(!rebuilding) { "Repeated thread history reset" }
            rebuilding = true
            needsPage = true
            continue
        }
        jobsAcc = (jobsAcc.associateBy { it.job_id } +
            delta.jobs.associateBy { it.job_id }).values.toList()
        val firstBatch = rows.isEmpty()
        rows = ThreadRules.merge(id, rows, delta.rows)
        relations = ThreadRules.mergeRelations(rows, relations, delta.rows, delta.relations)
        val next = delta.applied ?: (delta.rows.maxOfOrNull { it.server_seq } ?: cursor)
        require(next >= cursor && (!delta.hasMore || next > cursor))
        cursor = next
        if (firstBatch && !rebuilding) more = (rows.firstOrNull()?.server_seq ?: 0L) > 1
        if (!delta.hasMore) {
            state.value = state.value.copy(replies = rows, replyRelations = relations, syncCursor = cursor, more = more,
                resetFor = null, ready = true, busy = false, jobs = jobsAcc)
            return
        }
        // Preserve the existing incremental display for ordinary (non-reset) sync.
        if (!rebuilding) state.value = state.value.copy(replies = rows, replyRelations = relations, syncCursor = cursor, more = more,
            jobs = jobsAcc)
    }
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
    // U-28 §5 (mandatory 4): fired with the job snapshot after a thread sync
    // completes successfully (syncThreadHistory returned without throwing).
    private val onSyncSuccess: ((List<JobSnapshot>) -> Unit)? = null,
) {
    private val api = ThreadApi(services.apiClient)
    private val displayApi = MembersApi(services.apiClient)
    private val drafts = DeviceDrafts.thread(services, parentId, rootId)
    private val draftEdits = ThreadDraftEdits()
    private var conflict = false
    private val mutable = MutableStateFlow(ThreadState(draft = drafts?.version?.data?.text.orEmpty()))
    val state = mutable.asStateFlow()
    private val s get() = mutable.value
    private var run: CoroutineScope? = null
    private var unlisten: (() -> Unit)? = null
    private var health: (() -> Unit)? = null
    private var subscribed: String? = null
    private var authLost = false
    private val reads = Mutex()

    private fun acceptOtherScreenClear() {
        if (authLost) return
        val rebased = s.adoptAcceptedDraft(drafts) ?: return
        conflict = false
        mutable.value = rebased
    }

    fun start() {
        if (run != null || authLost) return
        acceptOtherScreenClear()
        val active = CoroutineScope(screenScope.coroutineContext + SupervisorJob(screenScope.coroutineContext[Job]))
        run = active
        // Empty composer starts at the origin. Only an actual saved draft can restore a target.
        mutable.value = s.copy(busy = true, ready = false, threadId = null, failure = null, paging = false,
            recipient = null, members = emptyList(), displayMembers = emptyMap())
        drafts?.let { editor ->
            active.launch { editor.versions.collect { if (run === active) acceptOtherScreenClear() } }
            active.launch {
                editor.failure.collect { failed -> if (failed && run === active) mutable.value = s.copy(
                    sendNotice = "下書きを端末に保存できません。送信前に確認してください")
                }
            }
        }
        active.launch {
            val signal = Channel<Unit>(Channel.CONFLATED)
            try {
                val root = requireNotNull(services.conversationApi.message(parentId, rootId).need("起点を取得できません"))
                require(root.id == rootId && root.conversation_id == parentId)
                mutable.value = s.copy(root = root)
                val thread = api.open(parentId, rootId).need("スレッドを特定できないため送信できません")
                val members = api.members().need("宛先を取得できません")
                acceptOtherScreenClear()
                val origin = ThreadRules.recipient(ThreadRules.rootSender(root), members)
                val saved = drafts?.version?.data?.recipient
                val selected = ThreadRules.draftRecipient(origin, saved) { target ->
                    members.any { it.id == target && !it.archived }
                }
                mutable.value = s.emptyHistory(s.resetFor?.takeIf { it == thread.id }).copy(
                    threadId = thread.id, members = members, recipient = selected,
                    archived = thread.is_archived != 0 || thread.project_is_archived == true ||
                        thread.project_status == "archived")
                unlisten = services.webSyncClient.onChanged { if (it == thread.id) signal.trySend(Unit) }
                health = services.webSyncClient.onHealth { id, status ->
                    if (id == thread.id && status == WebSyncHealth.HEALTHY) signal.trySend(Unit)
                }
                subscribed = thread.id
                services.webSyncClient.subscribe(thread.id)
                signal.trySend(Unit)
                // Separate child: never wait on color/role enrichment before reading replies.
                active.launch { loadDisplayMembers(active) }
                for (ignored in signal) {
                    try {
                        reads.withLock { sync(thread.id) }
                    } catch (e: CancellationException) { throw e }
                    catch (e: Exception) {
                        showFailure(active, e, "返信を同期できません")
                        break  // explicit retry restarts from the verified parent/root
                    }
                }
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) { showFailure(active, e, "スレッドを読み込めません") }
            finally { signal.close() }
        }
    }

    private suspend fun loadDisplayMembers(owner: CoroutineScope) {
        val result = try {
            displayApi.list()
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { return } // Keep neutral styling; do not disable the thread.
        currentCoroutineContext().ensureActive()
        if (run !== owner) return
        when (result) {
            is ApiResult.Ok -> mutable.value = s.copy(displayMembers = result.value.associateBy { it.id })
            is ApiResult.Err -> if (result.kind == HttpKind.AUTH_REQUIRED) {
                // Only an explicit auth error takes the existing, once-only expiry path.
                showFailure(owner, ReadFailure(true, "認証が期限切れです"), "認証が期限切れです")
            }
        }
    }

    private fun showFailure(owner: CoroutineScope, e: Exception, fallback: String) {
        // Some transports throw directly on cancellation, before an ApiResult reaches need().
        if (run !== owner) return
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
        syncThreadHistory(mutable, id,
            after = { cursor -> api.sync(id, cursor).need("返信を同期できません") },
            latest = { api.page(id).need("返信を取り直せません") },
        )
        // Only a completed sync reaches here; a failed one throws out of
        // syncThreadHistory and must not fire approval recovery.
        onSyncSuccess?.invoke(s.jobs)
    }

    fun older() {
        val active = run ?: return
        val id = s.threadId ?: return
        if (!s.ready || !s.more || s.paging) return
        val epoch = s.historyEpoch
        mutable.value = s.copy(paging = true)
        active.launch {
            try {
                reads.withLock {
                    if (run !== active || !s.ownsOlder(id, epoch)) return@withLock
                    val before = s.replies.firstOrNull()?.server_seq ?: return@withLock
                    val page = api.page(id, before).need("過去の返信を取得できません")
                    if (run !== active || !s.ownsOlder(id, epoch)) return@withLock
                    // Older snapshots never overwrite newer live versions with the same ID.
                    val rows = ThreadRules.merge(id, page.messages, s.replies)
                    val relations = ThreadRules.mergeRelations(rows,
                        ThreadRules.mergeRelations(page.messages, emptyMap(), page.messages, page.relations),
                        s.replies, s.replyRelations)
                    mutable.value = s.copy(replies = rows, replyRelations = relations,
                        more = rows.first().server_seq < before &&
                        (page.has_more ?: (rows.first().server_seq > 1)))
                }
                if (run === active && s.historyEpoch == epoch) mutable.value = s.copy(paging = false)
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) { if (s.historyEpoch == epoch) showFailure(active, e, "過去の返信を取得できません") }
        }
    }

    private fun editDraft(next: ThreadState) {
        if (authLost) return
        conflict = !draftEdits.change(s, next, drafts)
        mutable.value = next.copy(sendNotice = if (conflict) "下書きを保存できません。画面を開き直してください" else null)
    }
    fun edit(text: String) {
        val before = s.draft
        acceptOtherScreenClear()
        if (text != before) editDraft(s.copy(draft = text))
    }
    fun choose(id: String) {
        acceptOtherScreenClear()
        if (run != null) s.pickDraftRecipient(id)?.let(::editDraft)
    }

    fun send() {
        acceptOtherScreenClear()
        val snap = s
        if (run == null || !snap.canSend) return
        val id = snap.threadId ?: return
        if (snap.recipient == null) return
        val version = drafts?.version
        val atSend = draftEdits.count
        if (conflict || (version != null && drafts?.currentForSend(version) != true)) {
            mutable.value = s.copy(sendNotice = "下書きを確認できません。画面を開き直してください")
            return
        }
        mutable.value = s.copy(sending = true, sendNotice = null)
        // A lifecycle STOP must not cancel a local insert then resend an already accepted draft.
        screenScope.launch {
            var accepted = false
            try {
                if (authLost || drafts?.ownsSession() == false) {
                    mutable.value = s.copy(sending = false)
                    return@launch
                }
                val outcome = snap.enqueueDraft(drafts, version, unchanged = { draftEdits.count == atSend }) { text, target ->
                    services.outboxEngine.enqueue(id, NewMessageDraft(contentMd = text, recipientMemberId = target))
                    accepted = true
                }
                if (outcome == null) {
                    mutable.value = s.copy(sending = false,
                        sendNotice = "下書きが別画面で変更されたか、送信受付中です。重ねて送信しないでください")
                    return@launch
                }
                val cleared = outcome.cleared
                val sameEdit = outcome.sameEdit
                val otherWon = sameEdit && version != null && cleared == null
                if (otherWon) conflict = true
                mutable.value = s.copy(sending = false, draft = if (sameEdit) "" else s.draft,
                    sendNotice = if (otherWon) "送信箱に追加しました。別の下書きは消去していません。画面を開き直してください"
                    else "送信箱に追加しました")
                if (cleared != null && !cleared.written.await() && drafts?.isCurrent(cleared) == true) {
                    mutable.value = s.copy(sendNotice = "送信箱に追加済みです。端末下書きの消去を確認できません。再送しないでください")
                }
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) {
                mutable.value = s.copy(sending = false, sendNotice = if (accepted)
                    "送信箱に追加済みです。下書きの状態は未確認です。再送しないでください"
                    else "送信箱に追加できません。送信ボタンで再試行してください")
            }
        }
    }
}
