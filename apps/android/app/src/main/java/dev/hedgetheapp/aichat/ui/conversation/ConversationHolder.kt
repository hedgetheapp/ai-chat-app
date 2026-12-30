package dev.hedgetheapp.aichat.ui.conversation

import dev.hedgetheapp.aichat.core.model.JobSnapshot
import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.core.model.Sync
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.core.outbox.NewMessageDraft
import dev.hedgetheapp.aichat.ui.draft.DeviceDrafts
import dev.hedgetheapp.aichat.ui.draft.DraftData
import dev.hedgetheapp.aichat.ui.draft.DraftEditor
import dev.hedgetheapp.aichat.ui.draft.DraftVersion
import dev.hedgetheapp.aichat.ui.session.AppServices
import java.net.URLEncoder
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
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

// A verified null project (main) is cacheable; an unverified response is not.
internal data class ConfirmationBinding(val projectId: String?)
internal data class ConversationConfirmation(val projectId: String, val count: Long)
private const val MAX_SAFE_COUNT = 9_007_199_254_740_991L
private const val CONFIRM_READ_GAP_MS = 5_000L

private fun safeSegment(id: String) = id.isNotBlank() && id != "." && id != ".."
private fun segment(id: String): String {
    require(safeSegment(id))
    return URLEncoder.encode(id, "UTF-8").replace("+", "%20")
}
private fun stringId(raw: JsonElement?): String? =
    (raw as? JsonPrimitive)?.takeIf { it.isString && safeSegment(it.content) }?.content

internal fun confirmationBinding(conversationId: String, raw: JsonElement): ConfirmationBinding? {
    val obj = raw as? JsonObject ?: return null
    if (stringId(obj["id"]) != conversationId) return null
    val project = obj["project_id"] ?: return null
    return if (project == JsonNull) ConfirmationBinding(null)
        else stringId(project)?.let { ConfirmationBinding(it) }
}

// Project-wide server total, before card pagination and independent of member filtering.
// Missing/malformed/mismatched is unknown, NOT a zero. No fallback to cards or outbox.
internal fun confirmationCount(projectId: String, raw: JsonElement): Long? {
    val obj = raw as? JsonObject ?: return null
    val project = obj["project"] as? JsonObject ?: return null
    if (stringId(project["id"]) != projectId) return null
    val n = obj["action_required_total"] as? JsonPrimitive ?: return null
    if (n.isString) return null
    return n.longOrNull?.takeIf { it in 0L..MAX_SAFE_COUNT }
}

internal interface ConversationPort {
    val drafts: DraftEditor? get() = null
    // Optional presentation reads. Existing callers/test ports need not supply a board.
    suspend fun confirmationBinding(): ConfirmationBinding? = null
    suspend fun confirmationCount(projectId: String): Long? = null
    suspend fun sync(after: Long): ApiResult<Sync>
    suspend fun page(before: Long): ApiResult<OlderPage>
    suspend fun members(): ApiResult<List<Member>>
    // The roster that "all" expands over: a project's active assignments when
    // this conversation belongs to a project, the global member list otherwise.
    suspend fun recipientRoster(): ApiResult<List<Member>> = members()
    // Presentation-only member directory for resolving past speakers. It may
    // contain members who are no longer eligible recipients; never send to it.
    suspend fun displayMembers(): ApiResult<List<Member>> = members()
    // Required 14 (round 6): the COMPLETE member directory, fetched with
    // completeness verification (MembersApi.completeList). Only a success
    // here may be used to judge that a member does NOT exist; the default
    // is "unknown" so ports that cannot provide a verified-complete list
    // never have their partial list treated as complete.
    suspend fun completeMembers(): ApiResult<List<Member>> =
        ApiResult.Err(HttpKind.UNKNOWN, 0, null)
    // Signals that the recipient roster may have changed elsewhere in the app
    // (e.g. the header member editor was confirmed). Default: never signals.
    val rosterChanges: Flow<Unit> get() = emptyFlow()
    suspend fun enqueue(text: String, recipientIds: List<String>)
    // Keep existing test ports/callers compatible; never silently drop a non-null quote.
    suspend fun enqueue(text: String, recipientIds: List<String>, quoteMessageId: String?) {
        require(quoteMessageId == null) { "This port does not support quotation" }
        enqueue(text, recipientIds)
    }
    fun listen(changed: () -> Unit): () -> Unit
}
internal class ConversationServices(private val services: AppServices, private val id: String) : ConversationPort {
    override val drafts by lazy { DeviceDrafts.conversation(services, id) }
    private val memberApi = MembersApi(services.apiClient)
    override suspend fun sync(after: Long) = services.conversationApi.sync(id, afterSeq = after)
    override suspend fun members() = memberApi.list()
    override suspend fun displayMembers() = memberApi.list()
    override suspend fun completeMembers() = memberApi.completeList()
    override val rosterChanges: Flow<Unit> = services.projectRosterChanges.map { }
    override suspend fun recipientRoster(): ApiResult<List<Member>> =
        when (val result = services.apiClient.getJson("/api/v1/conversations/" + segment(id))) {
            is ApiResult.Err -> result
            is ApiResult.Ok -> {
                val binding = confirmationBinding(id, result.value)
                val projectId = binding?.projectId
                when {
                    binding == null -> ApiResult.Err(HttpKind.UNKNOWN, result.status, null)
                    projectId == null -> memberApi.list()
                    // Project conversations expand "all" over the project's active
                    // assignments only; unassigned members must never be included.
                    else -> memberApi.projectRoster(projectId)
                }
            }
        }
    override suspend fun confirmationBinding(): ConfirmationBinding? =
        when (val result = services.apiClient.getJson("/api/v1/conversations/" + segment(id))) {
            is ApiResult.Ok -> confirmationBinding(id, result.value)
            is ApiResult.Err -> null
        }
    override suspend fun confirmationCount(projectId: String): Long? =
        when (val result = services.apiClient.getJson("/api/v1/projects/" + segment(projectId) + "/board")) {
            is ApiResult.Ok -> confirmationCount(projectId, result.value)
            is ApiResult.Err -> null
        }
    override suspend fun enqueue(text: String, recipientIds: List<String>) = enqueue(text, recipientIds, null)
    override suspend fun enqueue(text: String, recipientIds: List<String>, quoteMessageId: String?) {
        services.outboxEngine.enqueue(this.id, NewMessageDraft(contentMd = text, recipientMemberIds = recipientIds,
            quoteMessageId = quoteMessageId))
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

// Status vocabulary is the origin/main board grouping; unknown states are not running.
internal enum class AgentKind { Waiting, Running, Hidden }

// The only non-message item is reverse-layout index 0. The old message-only
// near-top predicate was index >= messages.size - 2.
internal fun messageNearTop(displayIndex: Int, messageCount: Int): Boolean =
    displayIndex in 1..messageCount && displayIndex >= messageCount - 1
internal fun agentKind(status: String): AgentKind = when (status) {
    "queued" -> AgentKind.Waiting
    "running", "handoff" -> AgentKind.Running
    else -> AgentKind.Hidden
}

internal data class AgentRow(
    val id: String, val memberId: String?, val status: String, val resultId: String?,
    val cancelRequested: Boolean, val phase: String?, val summary: String?,
    val step: Long?, val startedAt: String?, val endedAt: String?,
) {
    val kind get() = agentKind(status)
    val label get() = when {
        cancelRequested -> "停止要求中"
        status == "queued" -> "待機中"
        status == "handoff" -> "AI 間連携中"
        else -> "作業中"
    }
}
// This is the actual RunningAgentBar heading; the standalone state label is not its title.
internal fun runningBarHeading(row: AgentRow, name: String, syncUnknown: Boolean): String = when {
    syncUnknown -> "$name 状態を確認できません"
    row.cancelRequested -> "$name 停止要求中"
    row.status == "handoff" -> "$name AI 間連携中"
    else -> "$name が対応中"
}

internal data class AgentArrival(val messageId: String, val retiring: AgentRow?, val atMillis: Long)
internal data class AgentVisuals(
    val active: List<AgentRow> = emptyList(), val arrivals: List<AgentArrival> = emptyList(),
)
internal const val AGENT_ENTER_MILLIS = 180
internal fun monotonicMillis(): Long = System.nanoTime() / 1_000_000L

private val agentWire = Json { encodeDefaults = true }
private fun JsonObject.textField(name: String): String? =
    (this[name] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }

// Project only the existing snapshot; do not read job detail or infer long work from elapsed time.
internal fun agentRowFromSnapshot(job: JobSnapshot): AgentRow? {
    val raw = agentWire.encodeToJsonElement(job) as? JsonObject ?: return null
    val id = stringId(raw["job_id"]) ?: return null
    val cancelled = (raw["cancel_requested"] as? JsonPrimitive)?.let {
        !it.isString && (it.booleanOrNull == true || it.intOrNull == 1)
    } ?: false
    val step = (raw["public_step_number"] as? JsonPrimitive)?.takeIf { !it.isString }
        ?.longOrNull?.takeIf { it in 1L..MAX_SAFE_COUNT }
    return AgentRow(id, stringId(raw["target_member_id"]), job.status, stringId(raw["result_message_id"]),
        cancelled, raw.textField("live_phase"), raw.textField("live_summary"), step,
        raw.textField("started_at"), raw.textField("ended_at"))
}

internal data class ConfirmedAgentBody(val messageId: String, val jobId: String?)
private fun confirmedAgentBody(m: Message): ConfirmedAgentBody? {
    if (m.sender_type != "ai_member" || m.content_md.isBlank()) return null
    val raw = agentWire.encodeToJsonElement(m) as? JsonObject ?: return null
    // Never treat a cancellation notice, failed action or an accepted placeholder as a result.
    if (raw.textField("delivery_status") != "completed") return null
    return ConfirmedAgentBody(m.id, stringId(raw["job_id"]))
}

internal fun resultBelongsTo(body: ConfirmedAgentBody, job: AgentRow): Boolean =
    if (body.jobId != null && body.jobId != job.id) false
    else if (job.resultId != null) job.resultId == body.messageId
    else body.jobId == job.id

/** A completed body is owned by one execution until the conversation resets.
 * Snapshot status and the later enrichment of result_message_id are not execution identities.
 * Only validated forward pages enter here; older() never creates an appearance.
 */
private class AgentArrivals {
    private data class Attempt(val jobId: String, val startedAt: String?)
    // An empty/unparseable start is not an execution identity that can be carried
    // across snapshots of a job. Keep it as unknown, even when the row is queued.
    private fun AgentRow.attempt() = Attempt(id, startedAt?.takeIf { stamp(it) != null })
    private data class Observed(val body: ConfirmedAgentBody, val createdAt: java.time.Instant?)
    private fun stamp(text: String?) = try { text?.let { java.time.Instant.parse(it) } }
        catch (_: java.time.DateTimeException) { null }

    private var ready = false
    private val awaiting = linkedMapOf<String, AgentRow>()
    private val settled = mutableMapOf<Attempt, String>()
    private val owner = mutableMapOf<String, Attempt>()
    // Unbound confirmed forward bodies may precede their snapshot (or its exact result ID).
    // Index by ID / job rather than decoding all accumulated message text on every empty sync.
    private val unbound = mutableMapOf<String, Observed>()
    private val byJob = mutableMapOf<String, MutableSet<String>>()

    private fun isSettled(row: AgentRow): Boolean {
        val key = row.attempt()
        return (key.startedAt != null && key in settled) ||
            row.resultId?.let { owner[it] == key } == true
    }

    private fun take(id: String): Observed? {
        val found = unbound.remove(id) ?: return null
        found.body.jobId?.let { job ->
            byJob[job]?.let { ids -> ids.remove(id); if (ids.isEmpty()) byJob.remove(job) }
        }
        return found
    }
    fun reset() {
        ready = false
        awaiting.clear(); settled.clear(); owner.clear(); unbound.clear(); byJob.clear()
    }

    fun apply(old: ConversationState, newMessages: List<Message>, jobs: List<JobSnapshot>,
              cursor: Long, completePage: Boolean): AgentVisuals {
        val snapshots = jobs.mapNotNull(::agentRowFromSnapshot).distinctBy { it.id }
        val before = old.agents.active.associateBy { it.id }
        val at = monotonicMillis()
        val arrivals = old.agents.arrivals.filter { at - it.atMillis < AGENT_ENTER_MILLIS }.toMutableList()
        val fresh = hashSetOf<String>()
        val priorIds = if (newMessages.isEmpty()) emptySet<String>() else
            old.timeline.messages.mapTo(hashSetOf()) { it.id }
        for (m in newMessages) {
            if (m.id in owner) continue // replay, not another attempt's result
            take(m.id)
            val body = confirmedAgentBody(m) ?: continue
            unbound[m.id] = Observed(body, stamp(m.created_at))
            body.jobId?.let { byJob.getOrPut(it) { mutableSetOf() }.add(m.id) }
            if (ready && m.server_seq > cursor && m.id !in priorIds) fresh.add(m.id)
        }

        val pendingBeforePage = awaiting.toMap()
        // Preserve pending identity when a terminal success (or a missing snapshot) precedes
        // its body, but don't infer a successful result from failure/attention states.
        for (row in snapshots) {
            when {
                row.kind != AgentKind.Hidden -> awaiting[row.id] = row
                row.status == "completed" -> {
                    val prev = awaiting[row.id]
                    awaiting[row.id] = if (row.startedAt == null && prev != null)
                        row.copy(startedAt = prev.startedAt) else row
                }
                else -> awaiting.remove(row.id)
            }
        }
        // Resolve unambiguous links only. An exact result ID wins within a job; a contradictory
        // job ID is never accepted. Job-only linkage requires both comparable timestamps.
        // In particular, queued with no start time and no exact result ID cannot claim an
        // old result from the same job, even after reset or replay.
        val claims = mutableMapOf<String, MutableList<AgentRow>>()
        for (row in awaiting.values) {
            if (isSettled(row)) continue
            val attempt = row.attempt()
            val explicit = row.resultId
            if (attempt.startedAt != null && explicit != null &&
                owner[explicit] == Attempt(row.id, null)) {
                // An already verified exact link has acquired a concrete start time.
                // Refine that same result's ownership without animating/claiming it again.
                // Never move a result from another job or an already known execution.
                owner[explicit] = attempt
                settled[attempt] = explicit
                continue
            }
            val start = stamp(row.startedAt)
            if (explicit == null && start == null) continue
            val candidates: Collection<String> = explicit?.let { listOf(it) }
                ?: byJob[row.id].orEmpty()
            val id = candidates.singleOrNull { candidate ->
                val item = unbound[candidate] ?: return@singleOrNull false
                resultBelongsTo(item.body, row) && (explicit != null ||
                    (start != null && item.createdAt != null && !item.createdAt.isBefore(start)))
            } ?: continue
            claims.getOrPut(id) { mutableListOf() }.add(row)
        }
        for ((id, rows) in claims) {
            val row = rows.singleOrNull() ?: continue
            val attempt = row.attempt()
            owner[id] = attempt
            // Unknown-start rows are resolved only while the exact result ID is observed.
            // An unstarted retry with no ID must not inherit a synthetic (job, null) settlement.
            if (attempt.startedAt != null) settled[attempt] = id
            take(id)
            if (id in fresh) {
                val retiring = before[row.id]?.takeIf { it.attempt() == attempt }
                // Do not animate a past job that was already terminal and never displayed.
                if (retiring != null || row.kind != AgentKind.Hidden || pendingBeforePage[row.id]?.attempt() == attempt) {
                    arrivals.add(AgentArrival(id, retiring, at))
                }
            }
        }
        awaiting.entries.removeAll { (id, row) ->
            isSettled(row) || (row.kind == AgentKind.Hidden &&
                pendingBeforePage[id]?.attempt() != row.attempt())
        }
        if (completePage) ready = true
        val currentRows = snapshots.filter { it.kind != AgentKind.Hidden && !isSettled(it) }
        return AgentVisuals(currentRows, arrivals)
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
// Same-conversation loaded messages only. Do not fetch or guess a missing source.
internal fun loadedQuoteSource(rows: List<Message>, conversationId: String, id: String?): Message? =
    id?.takeIf { it.isNotBlank() }?.let { target -> rows.firstOrNull { it.id == target && it.conversation_id == conversationId } }

// U-25② (U-34必須2): an empty recipient selection means "all". Quoting an AI
// member's message in that state auto-selects the quoted member as the sole
// recipient. Any explicit selection is left untouched.
internal fun quoteAutoRecipients(current: List<String>, source: Message, eligibleIds: List<String>): List<String> {
    if (current.isNotEmpty()) return current
    val sender = source.sender_member_id?.takeIf { source.sender_type == "ai_member" } ?: return current
    return if (sender in eligibleIds) listOf(sender) else current
}

internal data class QuotePresentation(val id: String, val speaker: String, val excerpt: String,
    val memberId: String?, val loaded: Boolean)

internal fun quotePresentation(id: String, source: Message?, memberNames: Map<String, String>): QuotePresentation {
    if (source == null || source.id != id) return QuotePresentation(id, "引用元未読み込み",
        "元の発言は読み込み範囲外です", null, false)
    val member = source.sender_member_id?.takeIf { it.isNotBlank() && source.sender_type != "user" }
    val speaker = if (source.sender_type == "user") "自分" else
        member?.let(memberNames::get)?.takeIf { it.isNotBlank() } ?: "話者不明"
    val excerpt = source.content_md.trim().replace(Regex("\\s+"), " ")
    return QuotePresentation(id, speaker, excerpt, member, true)
}

// The reverse-layout tail is always item zero; message order is exactly ordered.
internal fun quoteJumpIndex(ordered: List<Message>, conversationId: String, id: String): Int? =
    ordered.indexOfFirst { it.id == id && it.conversation_id == conversationId }.takeIf { it >= 0 }?.plus(1)

internal data class ConversationState(
    val timeline: Timeline = Timeline(), val recipients: List<Member> = emptyList(),
    // History display only (speaker names / colors / quote sources). Kept apart
    // from [recipients] so a member whose assignment was removed still resolves
    // as the speaker of their past messages, without becoming sendable again.
    val displayMembers: Map<String, Member> = emptyMap(),
    // Required 14 (round 6): true only when [displayMembers] came from a
    // completeness-verified fetch (completeMembers) that succeeded.
    // A partial / failed directory load leaves this false, and the
    // proposal card must then treat the known-member set as unknown
    // (null) instead of judging real members nonexistent from the
    // recipient roster alone.
    val displayMembersComplete: Boolean = false,
    val recipientIds: List<String> = emptyList(),
    // True only while [recipients] is a roster confirmed by a successful load
    // that no later roster-change signal has invalidated. A roster change (or a
    // failed reload) flips this back to false at the moment the change is
    // noticed, and send() refuses to run until a reload succeeds again, so a
    // stale roster can never be used for sending (U-23 R3 必須3).
    val recipientsReady: Boolean = false,
    // True when a saved explicit selection no longer resolves against the
    // current roster. Sending is blocked until the user picks recipients again;
    // the saved selection is never silently remapped or shrunk.
    val recipientsInvalid: Boolean = false,
    val text: String = "", val syncing: Boolean = false,
    val paging: Boolean = false, val sending: Boolean = false, val initialReady: Boolean = false,
    val failures: Map<Operation, String> = emptyMap(),
    val confirmation: ConversationConfirmation? = null,
    val agents: AgentVisuals = AgentVisuals(),
    // Immutable selected source survives a same-conversation transient sync reset.
    // The screen keys the holder by conversationId, so no quote leaks to another conversation.
    val quote: Message? = null,
)
internal class ConversationHolder(
    private val conversationId: String, private val port: ConversationPort, private val authExpired: () -> Unit
) {
    private val drafts = port.drafts
    private val initial = drafts?.version?.data ?: DraftData()
    private var restoredQuote = initial.quote?.id
    private var draftConflict = false
    private val mutable = MutableStateFlow(ConversationState(
        text = initial.text, recipientIds = initial.recipients,
        recipientsInvalid = initial.recipientsInvalid,
        quote = initial.quote?.takeIf { it.conversation_id == conversationId && it.id.isNotBlank() },
    ))
    private fun draftWarning(message: String) = mutable.update {
        it.copy(failures = it.failures + (Operation.SEND to message))
    }
    // This is the only version adoption allowed without a new read of the screen.
    // Retain the visible recipient selection, not the accepted text or quote.
    private fun acceptOtherScreenClear() {
        if (expired || drafts?.adoptAcceptedClear() != true) return
        restoredQuote = null
        draftConflict = false
        mutable.update { it.copy(text = "", quote = null, failures = it.failures - Operation.SEND) }
    }

    private fun editDraft(next: ConversationState, resetQuoteCheck: Boolean = false) {
        if (expired || mutable.value.sending) return
        val previous = mutable.value
        if (resetQuoteCheck) restoredQuote = null
        val data = DraftData(next.text, next.recipientIds, next.quote,
            recipientsInvalid = next.recipientsInvalid)
        draftConflict = drafts?.change(data) == false
        mutable.value = next.copy(failures = previous.failures)
        if (draftConflict) draftWarning("下書きを保存できません。画面を開き直してください")
    }
    private val agentArrivals = AgentArrivals()
    val state = mutable.asStateFlow()
    // Both cursor-bearing reads share a lock: a delayed page can never repopulate a reset.
    private val timelineGate = Mutex()
    private val pageGate = Mutex()
    private val membersGate = Mutex()
    private val sendGate = Mutex()
    private var expired = false
    // Owned by the lifecycle watch. No board GET in timelineGate and no independent timer poll.
    private var confirmationRequests: Channel<Long>? = null
    private var confirmationEpoch = 0L
    private fun invalidateConfirmation() {
        confirmationEpoch++
        mutable.update { if (it.confirmation == null) it else it.copy(confirmation = null) }
    }
    private suspend fun observeConfirmation(requests: Channel<Long>) {
        var binding: ConfirmationBinding? = null
        var bindingEpoch: Long? = null
        for (epoch in requests) {
            if (expired || epoch != confirmationEpoch) continue
            if (bindingEpoch != epoch) {
                binding = null
                bindingEpoch = epoch
            }
            val confirmation = try {
                if (binding == null) binding = port.confirmationBinding()
                val projectId = binding?.projectId
                if (projectId == null || expired || epoch != confirmationEpoch) null
                else port.confirmationCount(projectId)?.takeIf { it > 0L }?.let {
                    ConversationConfirmation(projectId, it)
                }
            } catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { null } // Auxiliary GET only; never clear the conversation.
            if (!expired && epoch == confirmationEpoch && confirmationRequests === requests) {
                mutable.update { it.copy(confirmation = confirmation) }
            }
            // Coalesce busy socket/manual refreshes; consume the newest pending success after the gap.
            // A quiet conversation never issues requests merely because this delay ended.
            delay(CONFIRM_READ_GAP_MS)
        }
    }
    private fun clear(op: Operation) = mutable.update { it.copy(failures = it.failures - op) }
    private fun failed(op: Operation, status: Int? = null) = mutable.update {
        val detail = if (status != null && status > 0) " (HTTP " + status + ")" else ""
        it.copy(failures = it.failures + (op to (op.label + "に失敗しました" + detail)))
    }
    private fun <T> value(result: ApiResult<T>, op: Operation): T? = when (result) {
        is ApiResult.Ok -> result.value
        is ApiResult.Err -> {
            if (result.kind == HttpKind.AUTH_REQUIRED) {
                if (!expired) { expired = true; invalidateConfirmation(); authExpired() }
            } else failed(op, result.status)
            null
        }
    }

    /** Called on the screen's main dispatcher; callbacks on F4's executor only signal the channel. */
    suspend fun watch(withConfirmation: Boolean = false): Unit = coroutineScope {
        val acceptedWatch = drafts?.let { editor -> launch {
            editor.versions.collect { acceptOtherScreenClear() }
        } }
        val diskWatch = drafts?.let { editor -> launch {
            editor.failure.collect { failed ->
                if (failed) draftWarning("下書きを端末に保存できません。送信前に確認してください")
            }
        } }
        val wake = Channel<Unit>(Channel.CONFLATED)
        val stop = port.listen { wake.trySend(Unit) }
        // A roster change confirmed elsewhere (header member editor) refreshes
        // this conversation's recipients; the holder itself is not recreated.
        val rosterWatch = launch { port.rosterChanges.collect { loadMembers() } }
        val requests = if (withConfirmation) Channel<Long>(Channel.CONFLATED) else null
        invalidateConfirmation()
        confirmationRequests = requests
        val reader = requests?.let { q -> launch { observeConfirmation(q) } }
        try {
            wake.trySend(Unit)
            for (unused in wake) if (!expired) refresh()
        } finally {
            if (confirmationRequests === requests) {
                confirmationRequests = null
                invalidateConfirmation()
            }
            reader?.cancel(); requests?.close()
            rosterWatch.cancel()
            acceptedWatch?.cancel(); diskWatch?.cancel(); stop(); wake.close()
        }
    }
    suspend fun refresh() = timelineGate.withLock {
        if (expired) return@withLock
        mutable.update { it.copy(syncing = true) }
        clear(Operation.SYNC)
        var reachedEnd = false
        try {
            var resetOnce = false
            while (true) {
                val cursor = mutable.value.timeline.applied
                val s = value(port.sync(cursor), Operation.SYNC) ?: break
                require(s.conversation_id == conversationId)
                if (s.reset_required) {
                    invalidateConfirmation()
                    agentArrivals.reset()
                    mutable.update { it.copy(timeline = Timeline(), initialReady = false, agents = AgentVisuals(),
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
                val agents = try {
                    agentArrivals.apply(mutable.value, s.messages, s.job_snapshot, cursor, !s.has_more)
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) {
                    // A display projection must not turn a valid conversation sync into a failure.
                    agentArrivals.reset(); AgentVisuals()
                }
                mutable.update { state ->
                    val old = state.timeline
                    state.copy(initialReady = !s.has_more, agents = agents,
                        timeline = old.copy(messages = merge(old.messages, s.messages), applied = next,
                            boundary = s.boundary_seq, jobs = s.job_snapshot, replies = counts))
                }
                if (!s.has_more) { reachedEnd = true; break }
            }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { failed(Operation.SYNC) }
        finally {
            mutable.update { it.copy(syncing = false) }
            if (reachedEnd && !expired) confirmationRequests?.trySend(confirmationEpoch)
            else invalidateConfirmation()
        }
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
    // Set when a loadMembers() call arrives while another load is running.
    // The running load may have started before the roster change it must
    // observe, so its result must not be treated as current: the load loops
    // once more instead of dropping the request (U-23 R3 必須3).
    private val membersReloadPending = java.util.concurrent.atomic.AtomicBoolean(false)

    suspend fun loadMembers() {
        // Invalidate the current roster for sending the moment a (re)load is
        // requested, even if the actual fetch has to wait for the gate: from
        // here on the old list must not be used to send.
        // Required 14 (round 7): the same moment also invalidates the
        // member directory's COMPLETENESS. Round 6 only cleared it
        // inside loadMembersOnce AFTER the recipient roster had been
        // fetched successfully, so a reload that failed earlier (e.g.
        // the roster fetch) left the previous directory marked
        // complete and a member created elsewhere was judged
        // nonexistent from the stale list. Only a completeMembers()
        // success in THIS load may set it again.
        mutable.update { it.copy(recipientsReady = false, displayMembersComplete = false) }
        if (expired) return
        if (!membersGate.tryLock()) {
            membersReloadPending.set(true)
            return
        }
        try {
            var loaded = false
            do {
                membersReloadPending.set(false)
                mutable.update { it.copy(recipientsReady = false) }
                loaded = loadMembersOnce()
            } while (membersReloadPending.get() && !expired)
            if (loaded && !expired) mutable.update { it.copy(recipientsReady = true) }
        } finally { membersGate.unlock() }
    }

    /** One roster fetch. Returns true only when the roster was applied. */
    private suspend fun loadMembersOnce(): Boolean {
        try {
            clear(Operation.MEMBERS)
            val members = value(port.recipientRoster(), Operation.MEMBERS) ?: return false
            acceptOtherScreenClear()
            val active = members.filterNot { it.is_archived }.distinctBy { it.id }
            mutable.update { s ->
                val savedData = drafts?.version?.data
                val saved = savedData?.recipients.orEmpty()
                val wanted = s.recipientIds.ifEmpty { saved }
                // Keep the saved selection verbatim. If any of it no longer
                // resolves, mark the selection invalid instead of pruning it
                // into a different (smaller or "all") destination.
                val invalid = (savedData?.recipientsInvalid == true && wanted.isNotEmpty()) ||
                    wanted.any { id -> active.none { it.id == id } }
                s.copy(recipients = active, recipientIds = wanted, recipientsInvalid = invalid)
            }
            // Required 14 (round 6): the directory used to judge member
            // EXISTENCE must be the completeness-verified list. Try it
            // first: on success it also serves history display. On
            // failure, fall back to the tolerant display fetch for
            // names only and mark the directory NOT complete — a
            // recipient roster (project assignments only) plus a failed
            // directory fetch must never be treated as the full list of
            // existing members.
            mutable.update { s -> s.copy(displayMembersComplete = false) }
            val complete = try { port.completeMembers() } catch (e: CancellationException) { throw e }
                catch (_: Exception) { null }
            if (complete is ApiResult.Ok) {
                mutable.update { s ->
                    s.copy(
                        displayMembers = complete.value.associateBy { it.id },
                        displayMembersComplete = true,
                    )
                }
            } else {
                val display = try { port.displayMembers() } catch (e: CancellationException) { throw e }
                    catch (_: Exception) { null }
                if (display is ApiResult.Ok) {
                    mutable.update { s -> s.copy(displayMembers = display.value.associateBy { it.id }) }
                }
            }
            return true
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { failed(Operation.MEMBERS); return false }
    }
    fun toggleRecipient(id: String) {
        acceptOtherScreenClear()
        val s = mutable.value
        if (s.recipients.none { it.id == id }) return
        // Re-selecting from an invalid selection starts from its resolvable
        // part; the tap is the explicit new selection replacing the stale one.
        val base = if (s.recipientsInvalid)
            s.recipientIds.filter { rid -> s.recipients.any { it.id == rid } } else s.recipientIds
        val ids = if (id in base) base.filterNot { it == id } else base + id
        // A fresh explicit pick is the user's re-selection: it clears the
        // invalid state left by a disappeared saved recipient.
        editDraft(s.copy(recipientIds = ids, recipientsInvalid = false))
    }
    fun selectAllRecipients() {
        acceptOtherScreenClear()
        editDraft(mutable.value.copy(recipientIds = emptyList(), recipientsInvalid = false))
    }
    fun edit(text: String) {
        val before = mutable.value.text
        acceptOtherScreenClear()
        // A same-value callback from the old composition is not a new body.
        if (text != before) editDraft(mutable.value.copy(text = text))
    }
    fun selectQuote(messageId: String) {
        acceptOtherScreenClear()
        val s = mutable.value
        val source = loadedQuoteSource(s.timeline.messages, conversationId, messageId) ?: return
        // U-25②: with the destination still on "all", quoting an AI member
        // narrows the recipients to that member only. This applies only when
        // the quote actually changes: re-selecting the quote that is already
        // selected (e.g. one restored with the draft) is a fully equal
        // operation, not an edit — it must not advance the draft generation,
        // or it could escape an in-flight acceptance of the same draft and
        // requeue it (ConversationDraftRestoreTest).
        val recipients = if (source == s.quote) s.recipientIds
            else quoteAutoRecipients(s.recipientIds, source, s.recipients.map { it.id })
        editDraft(s.copy(quote = source, recipientIds = recipients), resetQuoteCheck = true)
    }
    fun clearQuote() {
        acceptOtherScreenClear()
        editDraft(mutable.value.copy(quote = null), resetQuoteCheck = true)
    }

    suspend fun send() {
        if (expired || !sendGate.tryLock()) return
        var accepted = false
        var reserved: DraftVersion? = null
        try {
            acceptOtherScreenClear()
            val s = mutable.value
            if (!s.recipientsReady) {
                draftWarning("宛先一覧を確認中です。取得が完了してから送信してください")
                return
            }
            if (s.recipientsInvalid) {
                draftWarning("保存した宛先の一部が無効になりました。宛先を選び直してください")
                return
            }
            val targets = s.recipientIds.ifEmpty { s.recipients.map { it.id } }
                .filter { id -> s.recipients.any { it.id == id } }.distinct()
            if (targets.isEmpty()) return
            if (s.text.isBlank()) return
            mutable.update { it.copy(sending = true) }; clear(Operation.SEND)
            val version = drafts?.version
            if (draftConflict || (version != null && drafts?.currentForSend(version) != true)) {
                draftWarning("下書きを確認できません。画面を開き直してください")
                return
            }
            // A restored quote is visible/removable offline; never enqueue a cached snapshot
            // as evidence that the original message still belongs to the current conversation.
            if (restoredQuote != null && (s.quote?.id != restoredQuote || loadedQuoteSource(mutable.value.timeline.messages,
                    conversationId, restoredQuote) == null)) {
                draftWarning("引用元を読み込むか、引用を解除してから送信してください")
                return
            }
            if (expired || targets.any { id -> mutable.value.recipients.none { it.id == id } }) return
            if (version != null) {
                if (drafts?.beginSend(version) != true) {
                    draftWarning("下書きが別画面で変更されたか、送信受付中です。重ねて送信しないでください")
                    return
                }
                reserved = version
            }
            port.enqueue(s.text, targets, s.quote?.id)
            accepted = true
            // Return from enqueue is the durable queue boundary, not network delivery.
            val cleared = version?.let { drafts?.clearAccepted(it) }
            if (version == null || cleared != null) {
                restoredQuote = null
                mutable.update { it.copy(text = "", quote = null) }
                if (cleared != null && !cleared.written.await() && drafts?.isCurrent(cleared) == true) {
                    draftWarning("送信箱に追加済みです。端末下書きの消去を確認できません。再送しないでください")
                }
            } else {
                // This screen rejected edits while sending. Remove its accepted display,
                // but never touch the newer generation in the other screen.
                restoredQuote = null
                draftConflict = true
                mutable.update { it.copy(text = "", quote = null) }
                draftWarning("送信箱に追加しました。別の下書きは消去していません。画面を開き直してください")
            }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) {
            if (accepted) draftWarning("送信箱に追加済みです。下書きの状態は未確認です。再送しないでください")
            else failed(Operation.SEND)
        }
        finally {
            reserved?.let { drafts?.endSend(it) }
            mutable.update { it.copy(sending = false) }
            sendGate.unlock()
        }
    }
    suspend fun retry(op: Operation) = when (op) {
        Operation.SYNC -> refresh()
        Operation.PAGE -> older()
        Operation.MEMBERS -> loadMembers()
        Operation.SEND -> send()
    }
}
