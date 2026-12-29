package dev.hedgetheapp.aichat.core.model

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * The server-owned verified approval target projection (design §2.2/§3).
 * Mirrors the Web `parseVerifiedApprovalTarget` contract exactly: only
 * `{ kind: "document_revision", document_id, revision }` with no extra keys,
 * a bounded identifier and a safe positive integer revision is valid.
 */
@Serializable
data class VerifiedApprovalTarget(
    val kind: String,
    val document_id: String,
    val revision: Long,
)

private val ApprovalDocumentId = Regex("^[A-Za-z0-9_-]{1,128}$")

/**
 * Parse outcome for the `verified_approval_target` field. The distinction
 * between [ExplicitNull] and [Malformed] is load-bearing (design §2.6/§5):
 * only a null the server explicitly sent can prove the saved target expired;
 * an unparseable value must keep the unconfirmed record alive.
 */
sealed interface ApprovalTargetField {
    /** The field was absent from the payload. Not evidence of expiry. */
    data object Absent : ApprovalTargetField
    /** The server explicitly sent JSON null: the target is gone. */
    data object ExplicitNull : ApprovalTargetField
    /** A value that does not satisfy the projection contract. */
    data object Malformed : ApprovalTargetField
    data class Present(val target: VerifiedApprovalTarget) : ApprovalTargetField
}

fun parseVerifiedApprovalTarget(raw: JsonElement?): ApprovalTargetField {
    if (raw == null) return ApprovalTargetField.Absent
    if (raw === JsonNull) return ApprovalTargetField.ExplicitNull
    val value = raw as? JsonObject ?: return ApprovalTargetField.Malformed
    if (value.keys != setOf("kind", "document_id", "revision")) return ApprovalTargetField.Malformed
    val kind = (value["kind"] as? JsonPrimitive)?.takeIf { it.isString }?.content
    val documentId = (value["document_id"] as? JsonPrimitive)?.takeIf { it.isString }?.content
    val revisionPrimitive = value["revision"] as? JsonPrimitive
    val revision = revisionPrimitive?.takeIf { !it.isString }?.content?.let { text ->
        // JSON number in plain integer form, within the safe-integer range.
        text.toLongOrNull()?.takeIf { it in 1..9007199254740991L && text == it.toString() }
    }
    if (kind != "document_revision" || documentId == null || !ApprovalDocumentId.matches(documentId) ||
        revision == null) return ApprovalTargetField.Malformed
    return ApprovalTargetField.Present(VerifiedApprovalTarget(kind, documentId, revision))
}

object ApprovalTargetFieldSerializer : KSerializer<ApprovalTargetField> {
    override val descriptor: SerialDescriptor =
        PrimitiveSerialDescriptor("ApprovalTargetField", PrimitiveKind.STRING)

    override fun deserialize(decoder: Decoder): ApprovalTargetField {
        val element = (decoder as JsonDecoder).decodeJsonElement()
        return parseVerifiedApprovalTarget(element)
    }

    override fun serialize(encoder: Encoder, value: ApprovalTargetField) {
        val element: JsonElement = when (value) {
            is ApprovalTargetField.Present -> buildJsonObject {
                put("kind", value.target.kind)
                put("document_id", value.target.document_id)
                put("revision", value.target.revision)
            }
            else -> JsonNull
        }
        encoder.encodeSerializableValue(JsonElement.serializer(), element)
    }
}

/** Validated approve success body (design §2.1): status + successor are required evidence. */
@Serializable
data class ApproveReceipt(
    val status: String,
    val job_id: String? = null,
    val successor_job_id: String? = null,
)

/** A revision comparison snapshot pinned to one verified target (Web `checkedComparison`). */
data class RevisionComparison(val base: String, val proposal: String)

fun checkedRevisionComparison(
    raw: JsonElement, target: VerifiedApprovalTarget, projectId: String,
): RevisionComparison? {
    val root = raw as? JsonObject ?: return null
    val proposal = root["proposal"] as? JsonObject ?: return null
    val base = root["base"] as? JsonObject ?: return null
    fun string(row: JsonObject, key: String): String? =
        (row[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
    fun revision(row: JsonObject, key: String): Long? =
        (row[key] as? JsonPrimitive)?.takeIf { !it.isString }?.content?.toLongOrNull()
            // Same safe-integer ceiling as the Web Number.isSafeInteger check.
            ?.takeIf { it in -9007199254740991L..9007199254740991L }
    val baseRevision = revision(base, "revision")
    if (string(proposal, "id") != target.document_id ||
        revision(proposal, "revision") != target.revision ||
        string(proposal, "doc_status") != "proposal" ||
        string(proposal, "base_document_id").isNullOrEmpty() ||
        string(proposal, "base_document_id") != string(base, "id") ||
        string(base, "doc_status") != "canonical" ||
        string(proposal, "project_id") != projectId ||
        string(base, "project_id") != projectId ||
        baseRevision == null || baseRevision < 1 ||
        revision(proposal, "base_document_revision") != baseRevision) return null
    val before = string(base, "content_md") ?: return null
    val after = string(proposal, "content_md") ?: return null
    return RevisionComparison(before, after)
}

/** The 409 error code from a Worker error body (`{ "error": "<code>", ... }`), or null. */
fun jobErrorCode(rawBody: String?): String? {
    if (rawBody.isNullOrBlank()) return null
    return try {
        val parsed = kotlinx.serialization.json.Json.parseToJsonElement(rawBody)
        (parsed as? JsonObject)?.get("error")?.jsonPrimitive
            ?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
    } catch (_: Exception) {
        null
    }
}

/** Acceptance-condition 409 codes that are definitive rejections once recorded (design §2.6/§5). */
val AcceptanceRejectionCodes = setOf(
    "acceptance_conditions_changed", "project_archived",
    "member_not_nominatable", "settings_require_adjustment",
)
