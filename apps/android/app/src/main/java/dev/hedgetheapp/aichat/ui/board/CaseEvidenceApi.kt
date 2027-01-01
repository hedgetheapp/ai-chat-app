package dev.hedgetheapp.aichat.ui.board

import dev.hedgetheapp.aichat.core.network.ApiClient
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.serialization.json.*
import java.net.URLEncoder
import java.time.OffsetDateTime

internal data class FactoryCase(val id: String, val title: String, val member: String?, val status: String,
    val label: String, val revision: Long, val waitingOn: String) {
    val needsDecision get() = status == "awaiting_action" && waitingOn == "self"
}

internal data class Evidence(val id: String, val caseId: String, val taskId: String, val pr: Long?,
    val sha: String, val round: Long, val verdict: String, val ci: String, val lines: List<String>,
    val ref: String?, val updated: java.time.Instant)

internal enum class Decision(val wire: String) { Approve("approve"), Reject("reject") }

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
}

private fun JsonObject.string(k: String) = requireNotNull(this[k] as? JsonPrimitive).let {
    require(it.isString && it.content.isNotBlank()); it.content
}
private fun JsonObject.optional(k: String) = if (this[k] == null || this[k] == JsonNull) null else string(k)
private fun JsonObject.positive(k: String) = requireNotNull(this[k] as? JsonPrimitive).let {
    require(!it.isString); requireNotNull(it.longOrNull).also { n -> require(n > 0) }
}

internal class CaseEvidenceApi(private val client: ApiClient) {
    // The legacy Board DTO contains job/task columns, not the U-32 case sections.
    suspend fun cases(project: String) =
        client.getJson("/api/v1/projects/" + segment(project) + "/board").convert { raw ->
            val board = raw.jsonObject
            require(board.getValue("project").jsonObject.string("id") == project)
            val seen = mutableSetOf<String>()
            board.getValue("sections").jsonArray.flatMap { section ->
                section.jsonObject.getValue("cards").jsonArray.mapNotNull { item ->
                    val c = item.jsonObject
                    if (c.string("card_type") != "case") return@mapNotNull null
                    val meta = c.getValue("case_info").jsonObject
                    val id = c.string("card_key")
                    require(c.string("project_id") == project && usableId(id) && seen.add(id))
                    FactoryCase(id, c.string("title"), c.optional("member_id"), c.string("status"),
                        c.string("status_label"), meta.positive("revision"), meta.string("waiting_on"))
                }
            }
        }

    suspend fun latest(caseId: String) =
        client.getJson("/api/v1/cases/" + segment(caseId) + "/evidences").convert { raw ->
            val rows = if (raw is JsonArray) raw else raw.jsonObject.getValue("evidences").jsonArray
            rows.map { item ->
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
                Evidence(e.string("id"), caseId, e.string("task_id"),
                    if (e["pr_number"] == null || e["pr_number"] == JsonNull) null else e.positive("pr_number"),
                    e.string("head_sha").also { require(it.matches(Regex("(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})"))) },
                    e.positive("round"), e.string("verdict").also { require(it in setOf("PASS","DESIGN_NG","ESCALATED")) },
                    e.string("ci_status").also { require(it in setOf("green","red","pending")) }, lines,
                    e.optional("evidence_ref"), OffsetDateTime.parse(e.string("updated_at")).toInstant())
            }.maxWithOrNull(compareBy<Evidence> { it.round }.thenBy { it.updated }.thenBy { it.id })
        }
    suspend fun decide(c: FactoryCase, d: Decision) =
        client.postJson("/api/v1/cases/" + segment(c.id) + "/decide", buildJsonObject {
            put("decision", d.wire); put("revision", c.revision)
        })
}

internal class CaseIo(
    val cases: suspend (String) -> ApiResult<List<FactoryCase>>,
    val latest: suspend (String) -> ApiResult<Evidence?>,
    val decide: suspend (FactoryCase, Decision) -> ApiResult<*>,
) {
    constructor(api: CaseEvidenceApi) : this(api::cases, api::latest, api::decide)
}
