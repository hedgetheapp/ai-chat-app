package dev.hedgetheapp.aichat.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class NotificationPayloadTest {
    private val data = mapOf(
        "kind" to "approval_waiting",
        "title" to "承認待ち",
        "body" to "テスト案件",
        "target_path" to "/board?case=case-42",
    )

    @Test fun acceptsBothKindsAndPreservesContent() {
        for ((wire, kind) in listOf(
            "approval_waiting" to NotificationKind.ApprovalWaiting,
            "critical_error" to NotificationKind.CriticalError,
        )) {
            val parsed = parseNotificationPayload(data + ("kind" to wire)) as PayloadResult.Accepted
            assertEquals(kind, parsed.payload.kind)
            assertEquals("承認待ち", parsed.payload.title)
            assertEquals("テスト案件", parsed.payload.body)
            assertEquals("/board?case=case-42", parsed.payload.targetPath)
            assertEquals(BoardCaseTarget("case-42"), parsed.payload.target)
        }
    }

    @Test fun distinguishesMissingAndBlankFields() {
        for (field in data.keys) {
            assertEquals(PayloadResult.Rejected(field, PayloadResult.Reason.Missing),
                parseNotificationPayload(data - field))
            assertEquals(PayloadResult.Rejected(field, PayloadResult.Reason.Blank),
                parseNotificationPayload(data + (field to " \t")))
        }
    }

    @Test fun rejectsUnknownKindsInvalidTextAndInvalidTargets() {
        assertEquals(PayloadResult.Rejected("kind", PayloadResult.Reason.UnknownKind),
            parseNotificationPayload(data + ("kind" to "new_message")))
        assertEquals(PayloadResult.Rejected("title", PayloadResult.Reason.InvalidText),
            parseNotificationPayload(data + ("title" to "bad\u0000title")))
        assertEquals(PayloadResult.Rejected("target_path", PayloadResult.Reason.InvalidTarget),
            parseNotificationPayload(data + ("target_path" to "/notes?case=42")))
    }

    @Test fun resolvesCaseIdOnce() {
        assertEquals(BoardCaseTarget("a-1_2"), resolveNotificationTarget("/board?case=a%2D1_2"))
        assertEquals(BoardCaseTarget("42"), resolveNotificationTarget("/board?case=42"))
    }

    @Test fun rejectsNonLocalAmbiguousAndMalformedLinks() {
        for (path in listOf(
            "", "/board", "/board?case=", "/board?case=.", "/board?case=%2e%2e",
            "/boards?case=1", "/board?id=1", "/board?case=1&case=2", "/board?case=1&x=2",
            "https://example.invalid/board?case=1", "//example.invalid/board?case=1",
            "/board?case=%20", "/board?case=1%2f2", "/board?case=%252f", "/board?case=%",
            "/board?case=1#2", "/board?case=1%26case%3D2", "/board?case=1\n",
        )) assertNull(path, resolveNotificationTarget(path))
    }
}
