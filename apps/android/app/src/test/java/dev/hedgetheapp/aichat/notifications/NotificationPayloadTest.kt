package dev.hedgetheapp.aichat.notifications

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class NotificationPayloadTest {
    private val notification = FcmNotification("承認待ち", "テスト案件")
    private val data = mapOf("target_path" to "/board?case=case-42")

    private fun checkMessage(title: String, body: String, path: String, target: NotificationTarget) {
        val result = parseNotificationPayload(FcmNotification(title, body), mapOf("target_path" to path))
        assertEquals(PayloadResult.Accepted(NotificationPayload(title, body, target)), result)
    }

    @Test fun singleCaseUsesNotificationTextAndDataPath() {
        checkMessage("承認待ち", "テスト案件", "/board?case=case-42", NotificationTarget.BoardCase("case-42"))
    }

    @Test fun aggregateOpensDefaultScreen() {
        checkMessage("案件の通知", "案件に関する通知が2件あります。", "/", NotificationTarget.Default)
    }

    @Test fun testPushOpensDefaultScreen() {
        checkMessage("テスト通知", "プッシュ通知が有効です。", "/", NotificationTarget.Default)
    }

    @Test fun distinguishesMissingAndBlankFieldsAndDoesNotReadTextFromData() {
        val missingTitle = PayloadResult.Rejected("title", PayloadResult.Reason.Missing)
        assertEquals(missingTitle, parseNotificationPayload(null, data + mapOf("title" to "a", "body" to "b")))
        assertEquals(missingTitle, parseNotificationPayload(notification.copy(title = null), data))
        assertEquals(PayloadResult.Rejected("body", PayloadResult.Reason.Missing),
            parseNotificationPayload(notification.copy(body = null), data))
        assertEquals(PayloadResult.Rejected("target_path", PayloadResult.Reason.Missing),
            parseNotificationPayload(notification, emptyMap()))
        assertEquals(PayloadResult.Rejected("title", PayloadResult.Reason.Blank),
            parseNotificationPayload(notification.copy(title = " "), data))
        assertEquals(PayloadResult.Rejected("body", PayloadResult.Reason.Blank),
            parseNotificationPayload(notification.copy(body = "\t"), data))
        assertEquals(PayloadResult.Rejected("target_path", PayloadResult.Reason.Blank),
            parseNotificationPayload(notification, mapOf("target_path" to "")))
        assertEquals(PayloadResult.Rejected("title", PayloadResult.Reason.InvalidText),
            parseNotificationPayload(notification.copy(title = "bad\u0000title"), data))
    }

    @Test fun resolvesCaseIdOnce() {
        assertEquals(NotificationTarget.BoardCase("a-1_2"), resolveNotificationTarget("/board?case=a%2D1_2"))
        assertEquals(NotificationTarget.BoardCase("42"), resolveNotificationTarget("/board?case=42"))
    }

    @Test fun rejectsNonLocalAmbiguousAndMalformedLinksBeforeDisplay() {
        for (path in listOf(
            "/cases/1", "/?case=1", "/board", "/board?case=", "/board?case=.", "/board?case=%2e%2e",
            "/boards?case=1", "/board?id=1", "/board?case=1&case=2", "/board?case=1&x=2",
            "https://example.invalid/board?case=1", "//example.invalid/board?case=1",
            "/board?case=%20", "/board?case=1%2f2", "/board?case=%252f", "/board?case=%",
            "/board?case=1#2", "/board?case=1%26case%3D2", "/board?case=1\n",
        )) {
            assertNull(path, resolveNotificationTarget(path))
            assertEquals(path, PayloadResult.Rejected("target_path", PayloadResult.Reason.InvalidTarget),
                parseNotificationPayload(notification, mapOf("target_path" to path)))
        }
    }
}
