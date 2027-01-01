package dev.hedgetheapp.aichat.ui.board

import dev.hedgetheapp.aichat.core.network.ApiClient
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.serialization.json.*
import java.net.URLEncoder
import java.time.OffsetDateTime

internal data class FactoryCase(val id: String, val title: String, val project: String?,
    val member: String?, val status: String, val label: String, val revision: Long, val waitingOn: String,
    val section: String) {
    val needsDecision get() = status == "awaiting_action" && waitingOn == "self"
}

internal data class Evidence(val id: String, val caseId: String, val taskId: String, val pr: Long?,
    val sha: String, val round: Long, val verdict: String, val ci: String, val lines: List<String>,
    val ref: String?)

internal data class EvidenceSnapshot(val caseId: String, val revision: Long, val latest: Evidence?)
internal data class DecisionReceipt(val id: String, val state: String, val revision: Long)

internal enum class Decision(val wire: String, val resultState: String) {
    Approve("approve", "completed"), Reject("reject", "stopped")
}

private fun segment(id: String): String {
    require(usableId(id))
    return URLEncoder.encode(id, "UTF-8").replace("+", "%20")
}
private inline fun <T> ApiResult<JsonElement>.convert(parse: (JsonElement) -> T): ApiResult<T> = when (this) {
    is ApiResult.Err -> this
    is ApiResult.Ok -> try { ApiResult.Ok(parse(value), status) }
        catch (_: IllegalArgumentException) { ApiResult.Err(HttpKind.UNKNOWN, status, null) }
        catch (_: IllegalStateException) { ApiResult.Err(HttpKind.UNKNOWN, status, null) }
        catch (_: java.time.DateTimeException) { ApiResult.Err(HttpKind.UNKNOWN, status, null) }
        catch (_: NoSuchElementException) { ApiResult.Err(HttpKind.UNKNOWN, status, null) }
}

private fun JsonObject.string(k: String) = requireNotNull(this[k] as? JsonPrimitive).let {
    require(it.isString && it.content.isNotBlank()); it.content
}
private fun JsonObject.optional(k: String) = if (this[k] == null || this[k] == JsonNull) null else string(k)
private fun JsonObject.positive(k: String) = requireNotNull(this[k] as? JsonPrimitive).let {
    require(!it.isString)
    requireNotNull(it.longOrNull).also { n -> require(n in 1L..9_007_199_254_740_991L) }
}

// ApiClient retains the diagnostic body of non-2xx responses. Use the case
// decide contract only, without guessing a revision from a generic conflict.
private val caseRevisionInteger = Regex("""-?(?:0|[1-9][0-9]*)""")

internal fun ApiResult<*>.caseConflictRevision(): Long? {
    if (this !is ApiResult.Err || kind != HttpKind.CONFLICT || status != 409) return null
    val body = rawBody ?: return null
    return try {
        val obj = Json.parseToJsonElement(body).jsonObject
        if (obj.string("error") != "revision_conflict") return null
        // The tree retains the unquoted literal text; its numeric conversion
        // is permissive. Check the JSON integer grammar before converting.
        val literal = obj["current_revision"] as? JsonPrimitive ?: return null
        if (literal.isString || !caseRevisionInteger.matches(literal.content)) null
        else obj.positive("current_revision")
    } catch (_: IllegalArgumentException) {
        null
    } catch (_: IllegalStateException) {
        null
    }
}

private val caseSections = setOf("awaiting_action", "failed", "stopped", "review", "working", "completed")

internal class CaseEvidenceApi(
    private val get: suspend (String) -> ApiResult<JsonElement>,
    private val post: suspend (String, JsonElement?) -> ApiResult<JsonElement>,
) {
    constructor(client: ApiClient) : this(client::getJson, client::postJson)

    // U-32 sections contain cases; legacy columns intentionally omit them.
    // Null means global scope, NOT a project named "@all".
    suspend fun cases(project: String?) =
        get(if (project == null) "/api/v1/board" else {
            require(project != "@all"); "/api/v1/projects/" + segment(project) + "/board"
        }).convert { raw ->
            val board = raw.jsonObject
            require(board.getValue("project").jsonObject.string("id") == (project ?: "@all"))
            val seen = mutableSetOf<String>()
            val sections = board.getValue("sections").jsonArray
            require(sections.size == caseSections.size &&
                sections.map { it.jsonObject.string("section") }.toSet() == caseSections)
            sections.flatMap { section ->
                val bucket = section.jsonObject
                val sectionId = bucket.string("section")
                require(sectionId in caseSections)
                bucket.getValue("cards").jsonArray.mapNotNull { item ->
                    val c = item.jsonObject
                    if (c.string("card_type") != "case") return@mapNotNull null
                    val meta = c.getValue("case_info").jsonObject
                    val id = c.string("card_key")
                    require("project_id" in c && "member_id" in c)
                    val ownerProject = c.optional("project_id")
                    val member = c.optional("member_id")
                    require((ownerProject == null || usableId(ownerProject) && ownerProject != "@all") &&
                        (member == null || usableId(member)))
                    require((project == null || ownerProject == project) && usableId(id) && seen.add(id))
                    val state = c.string("status")
                    require((if (state == "cancelled") "completed" else state) == sectionId &&
                        c.string("section") == sectionId)
                    val waiting = meta.string("waiting_on")
                    require(waiting in setOf("self", "member", "external"))
                    FactoryCase(id, c.string("title"), ownerProject, member, state,
                        c.string("status_label"), meta.positive("revision"), waiting, sectionId)
                }
            }
        }

    suspend fun latest(caseId: String) =
        get("/api/v1/cases/" + segment(caseId) + "/evidences").convert { raw ->
            val envelope = raw.jsonObject
            val revision = envelope.positive("revision")
            val rows = envelope.getValue("evidences").jsonArray.map { item ->
                val e = item.jsonObject
                require(e.string("case_id") == caseId)
                val lines = e.getValue("summary_lines").jsonArray.map { line ->
                    val p = line.jsonPrimitive
                    require(p.isString && p.content.isNotBlank() && '\n' !in p.content && '\r' !in p.content)
                    p.content
                }
                require(lines.size <= 5)
                val opts = e["decision_options"]
                if (opts != null && opts != JsonNull) {
                    require(opts.jsonArray.size == 2)
                    opts.jsonArray.forEach { it.jsonObject.string("label"); it.jsonObject.string("description") }
                    if (opts.jsonArray.any { "id" in it.jsonObject })
                        require(opts.jsonArray.map { it.jsonObject.string("id") }.toSet() == setOf("approve", "reject"))
                }
                OffsetDateTime.parse(e.string("created_at"))
                OffsetDateTime.parse(e.string("updated_at"))
                Evidence(e.string("id"), caseId, e.string("task_id"),
                    if (e["pr_number"] == null || e["pr_number"] == JsonNull) null else e.positive("pr_number"),
                    e.string("head_sha").also { require(it.matches(Regex("(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})"))) },
                    e.positive("round"), e.string("verdict").also { require(it in setOf("PASS","DESIGN_NG","ESCALATED")) },
                    e.string("ci_status").also { require(it in setOf("green","red","pending")) }, lines,
                    e.optional("evidence_ref"))
            }
            // Worker round DESC, rowid DESC is authoritative, including equal rounds/timestamps.
            EvidenceSnapshot(caseId, revision, rows.firstOrNull())
        }

    suspend fun decide(c: FactoryCase, d: Decision): ApiResult<DecisionReceipt> {
        val result = post("/api/v1/cases/" + segment(c.id) + "/decide", buildJsonObject {
            put("decision", d.wire); put("revision", c.revision)
        })
        if (result is ApiResult.Ok && result.status != 200)
            return ApiResult.Err(HttpKind.UNKNOWN, result.status, null)
        return result.convert { raw ->
            val r = raw.jsonObject
            DecisionReceipt(r.string("id"), r.string("state"), r.positive("revision")).also {
                require(it.id == c.id && it.state == d.resultState && it.revision == c.revision + 1)
            }
        }
    }
}

internal class CaseIo(
    val cases: suspend (String?) -> ApiResult<List<FactoryCase>>,
    val latest: suspend (String) -> ApiResult<EvidenceSnapshot>,
    val decide: suspend (FactoryCase, Decision) -> ApiResult<DecisionReceipt>,
) {
    constructor(api: CaseEvidenceApi) : this(api::cases, api::latest, api::decide)
}
