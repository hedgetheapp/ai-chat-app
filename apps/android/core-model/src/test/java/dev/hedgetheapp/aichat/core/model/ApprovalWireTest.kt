package dev.hedgetheapp.aichat.core.model

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class ApprovalWireTest {
    private val json = F3Wire.json
    private fun targetJson(body: String): ApprovalTargetField =
        json.decodeFromString<Job>(
            """{"status":"waiting_approval","status_label":"確認待ち","created_at":"t","updated_at":"t",
               "id":"j","job_type":"x","timing":{},"cancel_requested":false,
               "verified_approval_target":$body}"""
        ).verified_approval_target

    @Test fun validTargetParsesStrictly() {
        val field = targetJson("""{"kind":"document_revision","document_id":"doc_1-x","revision":3}""")
        assertEquals(
            ApprovalTargetField.Present(VerifiedApprovalTarget("document_revision", "doc_1-x", 3)),
            field,
        )
    }

    @Test fun explicitNullIsDistinguishedFromAbsentAndMalformed() {
        assertEquals(ApprovalTargetField.ExplicitNull, targetJson("null"))
        val absent = json.decodeFromString<Job>(
            """{"status":"waiting_approval","status_label":"確認待ち","created_at":"t","updated_at":"t",
               "id":"j","job_type":"x","timing":{},"cancel_requested":false}"""
        ).verified_approval_target
        assertEquals(ApprovalTargetField.Absent, absent)
        // §2.6/§5: a value that fails parsing must NOT collapse into explicit null.
        for (bad in listOf(
            """{"kind":"document_revision","document_id":"doc1","revision":3,"extra":1}""",
            """{"kind":"other","document_id":"doc1","revision":3}""",
            """{"kind":"document_revision","document_id":"doc 1","revision":3}""",
            """{"kind":"document_revision","document_id":"doc1","revision":0}""",
            """{"kind":"document_revision","document_id":"doc1","revision":"3"}""",
            """{"kind":"document_revision","document_id":"doc1"}""",
            """{"kind":"document_revision","document_id":"doc1","revision":3.5}""",
            """"doc1"""",
        )) assertEquals("must be Malformed: $bad", ApprovalTargetField.Malformed, targetJson(bad))
    }

    @Test fun jobDetailModeRequestOmitsMessageIdAndCarriesSource() {
        val keys = json.encodeToJsonElement(
            Approval(operation_id = "op", approval_source = "job_detail")
        ).jsonObject
        assertEquals(setOf("operation_id", "approval_source"), keys.keys)
        assertEquals("job_detail", (keys["approval_source"] as JsonPrimitive).content)
        // Legacy mode is unchanged.
        assertEquals(setOf("operation_id", "approval_message_id"),
            json.encodeToJsonElement(Approval("op", "m")).jsonObject.keys)
    }

    @Test fun approvalInputModesAreExclusiveByConstruction() {
        // §2.1: exactly one of approval_message_id / approval_source.
        assertThrows(IllegalArgumentException::class.java) { Approval("op") }
        assertThrows(IllegalArgumentException::class.java) {
            Approval(operation_id = "op", approval_message_id = "m", approval_source = "job_detail")
        }
        assertThrows(IllegalArgumentException::class.java) {
            Approval(operation_id = "op", approval_source = "somewhere_else")
        }
        assertEquals("job_detail", Approval.jobDetail("op").approval_source)
        assertNull(Approval.jobDetail("op").approval_message_id)
    }

    @Test fun errorCodeComesFromTheErrorFieldOnly() {
        assertEquals("invalid_state", jobErrorCode("""{"error":"invalid_state","current":{"status":"completed"}}"""))
        assertEquals("fingerprint_mismatch", jobErrorCode("""{"error":"fingerprint_mismatch"}"""))
        assertNull(jobErrorCode("""{"error":123}"""))
        assertNull(jobErrorCode("""{"message":"invalid_state"}"""))
        assertNull(jobErrorCode("not json"))
        assertNull(jobErrorCode(null))
        assertTrue("acceptance_conditions_changed" in AcceptanceRejectionCodes)
        assertTrue("project_archived" in AcceptanceRejectionCodes)
        assertTrue("member_not_nominatable" in AcceptanceRejectionCodes)
        assertTrue("settings_require_adjustment" in AcceptanceRejectionCodes)
    }

    @Test fun comparisonMustMatchTheVerifiedTargetExactly() {
        val target = VerifiedApprovalTarget("document_revision", "doc1", 3)
        fun row(id: String, revision: Long, status: String, project: String, body: String,
                baseId: String? = null, baseRevision: Long? = null) = buildJsonObject {
            put("id", id); put("revision", revision); put("doc_status", status)
            put("project_id", project); put("content_md", body)
            baseId?.let { put("base_document_id", it) }
            baseRevision?.let { put("base_document_revision", it) }
        }
        val good = buildJsonObject {
            put("proposal", row("doc1", 3, "proposal", "p", "after", baseId = "base1", baseRevision = 2))
            put("base", row("base1", 2, "canonical", "p", "before"))
        }
        assertEquals(RevisionComparison("before", "after"), checkedRevisionComparison(good, target, "p"))
        // Wrong revision, wrong project, or a base that is not the proposal's base all fail.
        val wrongRevision = buildJsonObject {
            put("proposal", row("doc1", 4, "proposal", "p", "after", baseId = "base1", baseRevision = 2))
            put("base", row("base1", 2, "canonical", "p", "before"))
        }
        assertNull(checkedRevisionComparison(wrongRevision, target, "p"))
        assertNull(checkedRevisionComparison(good, target, "other-project"))
        val wrongBase = buildJsonObject {
            put("proposal", row("doc1", 3, "proposal", "p", "after", baseId = "base1", baseRevision = 2))
            put("base", row("base9", 2, "canonical", "p", "before"))
        }
        assertNull(checkedRevisionComparison(wrongBase, target, "p"))
        assertNull(checkedRevisionComparison(JsonNull, target, "p"))
        // Revisions beyond the JS safe-integer range are not trustworthy.
        // Optional follow-up: the proposal's base_document_revision carries
        // the SAME unsafe value as the base row, so the version-mismatch
        // check alone would pass — only the safe-integer cap can reject it.
        val unsafeBase = buildJsonObject {
            put("proposal", row("doc1", 3, "proposal", "p", "after", baseId = "base1",
                baseRevision = 9007199254740992L))
            put("base", row("base1", 9007199254740992L, "canonical", "p", "before"))
        }
        assertNull(checkedRevisionComparison(unsafeBase, target, "p"))
    }
}
