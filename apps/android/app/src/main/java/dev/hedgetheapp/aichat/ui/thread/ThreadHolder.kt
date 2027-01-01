package dev.hedgetheapp.aichat.ui.thread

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

    /** Restored recipient selection: [ids] is null only before an origin exists.
     * [invalid] means a saved explicit selection no longer fully resolves; the
     * caller must block sending until the user picks recipients again, instead
     * of falling back to the origin or shrinking to the survivors. */
    data class DraftSelection(val ids: List<String>?, val invalid: Boolean = false)

    fun draftSelection(origin: String?, saved: List<String>, allSelected: Boolean = false,
        savedInvalid: Boolean = false, eligible: (String) -> Boolean): DraftSelection {
        if (origin == null) return DraftSelection(null)
        // An explicit "all" choice (empty list) must survive the round trip and
        // stay distinct from the initial origin-only default.
        if (allSelected) return DraftSelection(emptyList())
        if (saved.isEmpty()) return DraftSelection(listOf(origin))
        val invalid = savedInvalid || saved.any { !eligible(it) }
        return DraftSelection(saved, invalid)
    }

    fun draftRecipients(origin: String?, saved: List<String>, eligible: (String) -> Boolean): List<String>? =
        draftSelection(origin, saved, eligible = eligible).ids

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


// U-34: a thread quote source is the root message or an already-loaded reply.
// Never fetch or guess a missing source (same rule as the main conversation).
internal fun threadQuoteSource(root: Message?, replies: List<Message>, id: String?): Message? {
    val target = id?.takeIf { it.isNotBlank() } ?: return null
    if (root != null && root.id == target) return root
    return replies.firstOrNull { it.id == target }
}

internal fun ThreadState.selectQuoteSource(id: String): ThreadState? =
    threadQuoteSource(root, replies, id)?.let { copy(quote = it) }

// threadId, the restored selection and the roster are published together.
// A stale reply on lifecycle re-entry cannot become a draft quote before that.
internal fun ThreadState.selectDraftQuote(id: String): ThreadState? {
    if (threadId == null) return null
    val selected = selectQuoteSource(id) ?: return null
    return if (selected.quote == quote) selected else selected.withQuoteAutoRecipient(selected.quote!!)
}

// Reverse-layout thread list has no auxiliary tail item: the index is direct.
internal fun threadQuoteJumpIndex(ordered: List<Message>, id: String): Int? =
    ordered.indexOfFirst { it.id == id }.takeIf { it >= 0 }

internal data class ThreadState(
    val root: Message? = null, val replies: List<Message> = emptyList(),
    val threadId: String? = null, val members: List<ThreadMember> = emptyList(),
    val recipientIds: List<String>? = null,
    // A saved explicit selection that no longer fully resolves. Blocks sending
    // until the user picks recipients again; never remapped to the origin.
    val recipientsInvalid: Boolean = false,
    val draft: String = "", val busy: Boolean = false,
    val ready: Boolean = false, val archived: Boolean = false, val more: Boolean = false,
    val paging: Boolean = false, val sending: Boolean = false, val failure: String? = null,
    val sendNotice: String? = null,
    val syncCursor: Long = 0L, val historyEpoch: Long = 0L, val resetFor: String? = null,
    // U-34: quote selected in this thread (a reply or the root message).
    // Persisted with the thread draft (U-23②) so re-opening the thread
    // restores it, exactly like the main conversation draft.
    val quote: Message? = null,
    // Presentation only; never use these records as eligible send recipients.
    val displayMembers: Map<String, Member> = emptyMap(),
    val replyRelations: Map<String, ReplyRelation> = emptyMap(),
) {
    // A retry may re-open the same thread. Its reset obligation survives lifecycle restarts.
    fun emptyHistory(reset: String?) = copy(replies = emptyList(), replyRelations = emptyMap(), syncCursor = 0L,
        more = false, paging = false, ready = false, historyEpoch = historyEpoch + 1, resetFor = reset)

    fun ownsOlder(id: String, epoch: Long) =
        threadId == id && historyEpoch == epoch && resetFor == null && ready && paging && more

    val rootRecipient: String? get() = ThreadRules.recipient(ThreadRules.rootSender(root), members)
    val effectiveRecipientIds: List<String> get() = recipientIds ?: listOfNotNull(rootRecipient)
    val sendTargets: List<String> get() = when {
        recipientsInvalid -> emptyList()
        effectiveRecipientIds.isEmpty() -> members.filter { !it.archived }.map { it.id }
        else -> effectiveRecipientIds.filter { id -> members.any { it.id == id && !it.archived } }
    }
    // U-34: a thread rooted at the user's own message has no origin recipient,
    // but the Worker still allows branching from it. Picking recipients (the
    // default is "all") and sending must stay possible there too.
    val canPick: Boolean get() = resetFor == null && ready && !archived && threadId != null &&
        (rootRecipient != null || root?.sender_type == "user")
    val canSend: Boolean get() = canPick && !recipientsInvalid && !sending && draft.isNotBlank() && sendTargets.isNotEmpty()
}

// Used at the live holder entry points, not as a new navigation/read/transport path.
// Null means no direct accepted predecessor: do not adopt any other editor's contents.
internal fun ThreadState.adoptAcceptedDraft(editor: DraftEditor?): ThreadState? =
    if (editor?.adoptAcceptedClear() == true) copy(draft = "", quote = null, sendNotice = null) else null

internal fun ThreadState.localDraftData(editor: DraftEditor?): DraftData {
    val ids = recipientIds ?: return editor?.version?.data?.copy(text = draft, quote = quote)
        ?: DraftData(draft, quote = quote)
    // Persist the explicit-all marker alongside the empty list, and the invalid
    // marker alongside an unresolvable selection, so both survive a restore.
    // The quote snapshot rides along (U-34必須4) so it survives re-opening.
    return DraftData(draft, ids, quote = quote, allSelected = ids.isEmpty(),
        recipientsInvalid = recipientsInvalid)
}

// U-25② (applied to threads by U-34): while the destination is "all", quoting
// an AI member's message auto-selects that member as the sole recipient.
// An explicit selection (including the origin-only default) is never touched.
internal fun ThreadState.withQuoteAutoRecipient(source: Message): ThreadState {
    val sender = source.sender_member_id?.takeIf { source.sender_type == "ai_member" } ?: return this
    if (recipientsInvalid || effectiveRecipientIds.isNotEmpty()) return this
    if (members.none { it.id == sender && !it.archived }) return this
    return copy(recipientIds = listOf(sender))
}

internal fun ThreadState.toggleDraftRecipient(id: String): ThreadState? {
    if (!canPick || members.none { it.id == id && !it.archived }) return null
    // Re-selecting from an invalid selection starts from its resolvable part;
    // the user's tap is the explicit new selection that replaces the stale one.
    val base = if (recipientsInvalid)
        effectiveRecipientIds.filter { m -> members.any { it.id == m && !it.archived } }
    else effectiveRecipientIds
    val toggled = if (id in base) base - id else base + id
    // A fresh explicit pick is the user's re-selection: it clears the invalid state.
    return copy(recipientIds = toggled, recipientsInvalid = false)
}

internal fun ThreadState.selectAllDraftRecipients(): ThreadState? =
    if (canPick) copy(recipientIds = emptyList(), recipientsInvalid = false) else null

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
    enqueue: suspend (String, List<String>) -> Unit,
): ThreadDraftAcceptance? {
    check(canSend)
    val sendTargets = this.sendTargets
    require(sendTargets.isNotEmpty())
    if (version != null && editor?.beginSend(version) != true) return null
    try {
        enqueue(draft, sendTargets)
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
            check(!rebuilding) { "Repeated thread history reset" }
            rebuilding = true
            needsPage = true
            continue
        }
        val firstBatch = rows.isEmpty()
        rows = ThreadRules.merge(id, rows, delta.rows)
        relations = ThreadRules.mergeRelations(rows, relations, delta.rows, delta.relations)
        val next = delta.applied ?: (delta.rows.maxOfOrNull { it.server_seq } ?: cursor)
        require(next >= cursor && (!delta.hasMore || next > cursor))
        cursor = next
        if (firstBatch && !rebuilding) more = (rows.firstOrNull()?.server_seq ?: 0L) > 1
        if (!delta.hasMore) {
            state.value = state.value.copy(replies = rows, replyRelations = relations, syncCursor = cursor, more = more,
                resetFor = null, ready = true, busy = false)
            return
        }
        // Preserve the existing incremental display for ordinary (non-reset) sync.
        if (!rebuilding) state.value = state.value.copy(replies = rows, replyRelations = relations, syncCursor = cursor, more = more)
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
) {
    private val api = ThreadApi(services.apiClient)
    private val displayApi = MembersApi(services.apiClient)
    private val drafts = DeviceDrafts.thread(services, parentId, rootId)
    private val draftEdits = ThreadDraftEdits()
    private var conflict = false
    private val mutable = MutableStateFlow(ThreadState(
        draft = drafts?.version?.data?.text.orEmpty(), quote = drafts?.version?.data?.quote))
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
            root = null, recipientIds = null, members = emptyList(), displayMembers = emptyMap())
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
                val thread = api.open(parentId, rootId).need("スレッドを特定できないため送信できません")
                // A thread in a project conversation expands "all" over the
                // project's active assignments, not the global member list.
                val threadProjectId = thread.project_id
                val members = if (threadProjectId != null) {
                    displayApi.projectRoster(threadProjectId).need("宛先を取得できません")
                        .map { ThreadMember(it.id, it.name, it.is_archived) }
                } else api.members().need("宛先を取得できません")
                acceptOtherScreenClear()
                val origin = ThreadRules.recipient(ThreadRules.rootSender(root), members)
                val savedData = drafts?.version?.data
                // U-34: a user-authored root has no origin recipient, so the
                // origin-based restore cannot run. Restore the saved explicit
                // selection verbatim instead (invalid stays invalid), and fall
                // back to the "all" default only when nothing was saved.
                val selection = if (root.sender_type == "user") {
                    when {
                        savedData?.allSelected == true -> ThreadRules.DraftSelection(emptyList())
                        savedData == null || savedData.recipients.isEmpty() ->
                            ThreadRules.DraftSelection(null)
                        else -> ThreadRules.DraftSelection(savedData.recipients,
                            savedData.recipientsInvalid || savedData.recipients.any { id ->
                                members.none { it.id == id && !it.archived }
                            })
                    }
                } else ThreadRules.draftSelection(origin, savedData?.recipients.orEmpty(),
                    allSelected = savedData?.allSelected == true,
                    savedInvalid = savedData?.recipientsInvalid == true) { id ->
                    members.any { it.id == id && !it.archived }
                }
                mutable.value = s.emptyHistory(s.resetFor?.takeIf { it == thread.id }).copy(
                    root = root, threadId = thread.id, members = members, recipientIds = selection.ids,
                    recipientsInvalid = selection.invalid,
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

    private suspend fun sync(id: String) = syncThreadHistory(mutable, id,
        after = { cursor -> api.sync(id, cursor).need("返信を同期できません") },
        latest = { api.page(id).need("返信を取り直せません") },
    )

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
    // U-34必須5: quote changes go through editDraft like every other draft
    // edit, so they advance draftEdits.count (the send-acceptance generation)
    // and are persisted with the draft. A quote picked while an earlier send
    // is being accepted therefore survives that send's completion handling.
    fun selectQuote(id: String) {
        if (run == null) return
        acceptOtherScreenClear()
        if (s.threadId == null) {
            mutable.value = s.copy(sendNotice = "宛先の取得後に引用を選び直してください")
            return
        }
        s.selectDraftQuote(id)?.let(::editDraft)
    }
    fun clearQuote() {
        acceptOtherScreenClear()
        if (s.quote != null) editDraft(s.copy(quote = null))
    }

    fun choose(id: String) {
        acceptOtherScreenClear()
        if (run != null) s.toggleDraftRecipient(id)?.let(::editDraft)
    }
    fun chooseAll() {
        acceptOtherScreenClear()
        if (run != null) s.selectAllDraftRecipients()?.let(::editDraft)
    }

    fun send() {
        acceptOtherScreenClear()
        val snap = s
        if (run == null || !snap.canSend) return
        // U-34: never enqueue a quote whose source is no longer loaded in this thread.
        if (snap.quote != null && threadQuoteSource(snap.root, snap.replies, snap.quote.id) == null) {
            mutable.value = s.copy(sendNotice = "引用元を読み込むか、引用を解除してから送信してください")
            return
        }
        val id = snap.threadId ?: return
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
                val outcome = snap.enqueueDraft(drafts, version, unchanged = { draftEdits.count == atSend }) { text, targets ->
                    services.outboxEngine.enqueue(id, NewMessageDraft(contentMd = text,
                        recipientMemberIds = targets, quoteMessageId = snap.quote?.id))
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
                    quote = if (sameEdit) null else s.quote,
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
