package dev.hedgetheapp.aichat.ui.outbox

import dev.hedgetheapp.aichat.core.model.PostMessageReceipt
import dev.hedgetheapp.aichat.core.model.PostMessageRequest
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.ConversationApi
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.core.outbox.MessageSender
import dev.hedgetheapp.aichat.core.outbox.OutboxEntry
import dev.hedgetheapp.aichat.core.outbox.SendOutcome
import dev.hedgetheapp.aichat.core.outbox.recipientIds
import kotlin.math.floor
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

class ApiMessageSender(private val conversationApi: ConversationApi) : MessageSender {
    override suspend fun send(entry: OutboxEntry): SendOutcome =
        receiptOutcome(entry.messageId, entry.recipientIds().size, conversationApi.postMessage(
            entry.conversationId, PostMessageRequest(fixedPayload(entry))
        ))
}

// Only persisted fields enter the body, even after a claim or retry.
internal fun fixedPayload(entry: OutboxEntry): JsonObject = buildJsonObject {
    put("message_id", entry.messageId)
    put("content_md", entry.contentMd)
    put("recipients", buildJsonArray {
        entry.recipientIds().forEach { memberId ->
            add(buildJsonObject { put("member_id", memberId) })
        }
    })
    entry.jobType?.let { put("job_type", it) }
    entry.targetDate?.let { put("target_date", it) }
    entry.crossReferenceProjectId?.let { put("cross_reference_project_id", it) }
    entry.quoteMessageId?.let { put("quote_message_id", it) }
}

private fun JsonElement?.stringValue(): String? =
    (this as? JsonPrimitive)?.takeIf { it.isString }?.content

// Match JSON.parse + Number.isSafeInteger, including 1.0 and 1e0.
// Quoted numbers, booleans, null, NaN and infinities cannot pass.
private val jsonNumber = Regex("""-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?""")

private fun JsonElement?.isPositiveSafeInteger(): Boolean {
    val token = this as? JsonPrimitive ?: return false
    if (token.isString || !jsonNumber.matches(token.content)) return false
    val number = token.content.toDoubleOrNull() ?: return false
    return number >= 1.0 && number <= 9_007_199_254_740_991.0 && floor(number) == number
}

internal fun isValidSaveAck(raw: JsonElement, expectedId: String, expectedJobs: Int): Boolean {
    val obj = raw as? JsonObject ?: return false
    if (obj["ack"] != JsonPrimitive(true) || obj["message_id"].stringValue() != expectedId) return false
    val jobs = obj["job_ids"] as? JsonArray ?: return false
    return jobs.size == expectedJobs && jobs.all { !it.stringValue().isNullOrEmpty() } &&
        obj["server_seq"].isPositiveSafeInteger() && obj["turn_seq"].isPositiveSafeInteger()
}

internal fun receiptOutcome(
    expectedId: String, expectedJobs: Int, result: ApiResult<PostMessageReceipt>,
): SendOutcome =
    when (result) {
        is ApiResult.Ok -> if (result.status in 200..299 &&
            isValidSaveAck(result.value.payload, expectedId, expectedJobs)) {
            SendOutcome.Confirmed(expectedId)
        } else {
            SendOutcome.Failure(HttpKind.UNKNOWN, true)
        }
        is ApiResult.Err -> SendOutcome.Failure(result.kind, when (result.kind) {
            HttpKind.UNKNOWN, HttpKind.SERVER_ERROR, HttpKind.RATE_LIMITED -> true
            else -> false
        })
    }
