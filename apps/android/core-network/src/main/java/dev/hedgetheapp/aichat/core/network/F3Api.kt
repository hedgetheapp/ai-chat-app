package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.model.*
import java.net.URLEncoder
import kotlinx.serialization.json.*

private fun esc(s: String) = URLEncoder.encode(s, "UTF-8").replace("+", "%20")
private fun segment(id: String): String {
    require(id.isNotBlank() && id != "." && id != "..") { "Expected a nonempty ID segment" }
    return esc(id)
}
private fun query(p: Map<String, String>): String =
    if (p.isEmpty()) "" else p.entries.joinToString("&", "?") { esc(it.key) + "=" + esc(it.value) }
private inline fun <T> ApiResult<JsonElement>.convert(decode: (JsonElement) -> T): ApiResult<T> =
    when (this) {
        is ApiResult.Err -> this
        is ApiResult.Ok -> try {
            ApiResult.Ok(decode(value), status)
        } catch (_: IllegalArgumentException) {
            // Invalid shape. Never put a session, message or job response in diagnostics.
            ApiResult.Err(HttpKind.UNKNOWN, status, null)
        }
    }
private inline fun <reified T> ApiResult<JsonElement>.typed(): ApiResult<T> =
    convert { F3Wire.json.decodeFromJsonElement<T>(it) }
private inline fun <reified T> body(dto: T): JsonElement = F3Wire.json.encodeToJsonElement(dto)

class ConversationApi(private val client: ApiClient) {
    private val base = "/api/v1/conversations"
    private fun path(id: String) = base + "/" + segment(id)
    suspend fun list(projectId: String? = null, parentConversationId: String? = null): ApiResult<Conversations> {
        val params = buildMap<String,String> {
            projectId?.takeIf { it.isNotEmpty() }?.let { put("project_id", it) }
            parentConversationId?.takeIf { it.isNotEmpty() }?.let { put("parent_conversation_id", it) }
        }
        return client.getJson(base + query(params)).convert { raw ->
            val page = F3Wire.json.decodeFromJsonElement<Conversations>(raw)
            page.copy(conversations = page.conversations.map { it.publicView() })
        }
    }

    /** A read only: server-side creation after a 404 is not part of this GET. */
    suspend fun main(): ApiResult<Conversation> = client.getJson(base + "/main").convert { F3Wire.json.decodeFromJsonElement<Conversation>(it).publicView() }
    suspend fun detail(id: String): ApiResult<Conversation> = client.getJson(path(id)).convert { F3Wire.json.decodeFromJsonElement<Conversation>(it).publicView() }
    /** Do not invent cursor names: pass the exact verified API query (raw, not percent encoded). */
    suspend fun messages(id: String, page: MessagePageQuery = MessagePageQuery()): ApiResult<Messages> =
        client.getJson(path(id) + "/messages" + query(page.parameters)).typed()
    suspend fun message(id: String, messageId: String): ApiResult<Message> =
        client.getJson(path(id) + "/messages/" + segment(messageId)).convert {
            F3Wire.json.decodeFromJsonElement<Message>(it).also { m -> require(m.id == messageId && m.conversation_id == id) }
        }
    suspend fun postMessage(id: String, request: PostMessageRequest): ApiResult<PostMessageReceipt> =
        client.postJson(path(id) + "/messages", request.fields).convert { PostMessageReceipt(it) }
    suspend fun threads(id: String): ApiResult<Threads> {
        // list() omits an empty filter. Preserve the former path(id) input contract.
        require(id.isNotBlank() && id != "." && id != "..") { "Expected a nonempty ID segment" }
        return when (val page = list(parentConversationId = id)) {
            is ApiResult.Err -> page
            is ApiResult.Ok -> ApiResult.Ok(Threads(threads = page.value.conversations), page.status)
        }
    }
    suspend fun sync(id: String, afterSeq: Long, visibleTurnSeqs: List<Long> = emptyList()): ApiResult<Sync> {
        val params = buildMap {
            put("after_seq", afterSeq.coerceAtLeast(0).toString())
            if (visibleTurnSeqs.isNotEmpty()) put("visible_turn_seqs", visibleTurnSeqs.joinToString(","))
        }
        return client.getJson(path(id) + "/sync" + query(params)).convert { F3Wire.json.decodeFromJsonElement<Sync>(it).publicView() }
    }
}

class ProjectsApi(private val client: ApiClient) {
    suspend fun list(): ApiResult<Projects> = client.getJson("/api/v1/projects").typed()
}

class TypedSessionApi(private val client: ApiClient) {
    // The better-auth happy-path envelope is provisional. Only JSON null means no session.
    suspend fun session(): ApiResult<SessionView?> = client.getJson("/api/auth/get-session").convert {
        if (it === JsonNull) null else F3Wire.json.decodeFromJsonElement<SessionView>(it)
    }
}

class BoardJobsApi(private val client: ApiClient) {
    private fun project(id: String) = "/api/v1/projects/" + segment(id) + "/board"
    private fun job(id: String) = "/api/v1/jobs/" + segment(id)
    private fun verify(cards: List<Card>, member: String, group: String) {
        require(cards.all { it.member_id == member && it.group == group })
    }
    suspend fun board(projectId: String): ApiResult<Board> = client.getJson(project(projectId)).convert {
        val data = F3Wire.json.decodeFromJsonElement<Board>(it)
        val ids = mutableSetOf<String>()
        require(data.project.id == projectId)
        for (c in data.columns) {
            require(ids.add(c.member_id) && c.groups.completed.window_days > 0)
            with(c.groups) {
                verify(awaiting_action.cards, c.member_id, "awaiting_action")
                verify(failed.cards, c.member_id, "failed")
                verify(working.cards, c.member_id, "working")
                verify(waiting.cards, c.member_id, "waiting")
                verify(completed.cards, c.member_id, "completed")
            }
        }
        data
    }

    suspend fun cards(projectId: String, member: String, group: String, cursor: String? = null): ApiResult<CardsPage> {
        val params = buildMap {
            put("member_id", member)
            put("group", group)
            put("limit", "20")
            if (cursor != null) put("cursor", cursor)
        }
        return client.getJson(project(projectId) + "/cards" + query(params)).convert {
            val p = F3Wire.json.decodeFromJsonElement<CardsPage>(it)
            require(p.member_id == member && p.group == group && p.has_more == !p.next_cursor.isNullOrEmpty())
            require(!p.has_more || p.next_cursor != cursor)
            verify(p.cards, member, group)
            p
        }
    }

    suspend fun detail(id: String): ApiResult<JobDetail> = client.getJson(job(id)).convert {
        F3Wire.json.decodeFromJsonElement<JobDetail>(it).also { d ->
            require(d.job.id == id)
            d.conversation?.let { c -> require(c.id == d.job.conversation_id && c.project_id == d.job.project_id) }
        }
    }
    // U-28: the success body is evidence, not an acknowledgement. Anything other
    // than a validated completed receipt is an uninterpretable outcome (UNKNOWN),
    // never a success and never a definitive rejection.
    suspend fun approve(id: String, request: Approval): ApiResult<ApproveReceipt> =
        client.postJsonReadingBody(job(id) + "/approve", body(request)).convert {
            val receipt = F3Wire.json.decodeFromJsonElement<ApproveReceipt>(it)
            require(receipt.status == "completed")
            require(!receipt.successor_job_id.isNullOrBlank())
            require(receipt.job_id == null || receipt.job_id == id)
            receipt
        }
    suspend fun revisionComparison(target: VerifiedApprovalTarget, projectId: String): ApiResult<RevisionComparison> =
        client.getJson("/api/v1/documents/" + segment(target.document_id) + "/revision-comparison").convert {
            checkedRevisionComparison(it, target, projectId)
                ?: throw IllegalArgumentException("Comparison does not match the verified target")
        }
    suspend fun reject(id: String, request: Rejection): ApiResult<JobActionResponse> =
        client.postJson(job(id) + "/reject", body(request)).convert { JobActionResponse }
    suspend fun cancel(id: String): ApiResult<CancelReceipt> =
        client.postJson(job(id) + "/cancel", null).typed()
    suspend fun confirmHandoff(id: String): ApiResult<JobActionResponse> =
        client.postJson(job(id) + "/confirm-handoff", null).convert { JobActionResponse }
}
