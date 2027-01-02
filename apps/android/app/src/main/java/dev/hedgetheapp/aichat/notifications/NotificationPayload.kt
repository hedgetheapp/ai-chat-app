package dev.hedgetheapp.aichat.notifications

import java.net.URLDecoder

/** Mirrors RemoteMessage.notification. Only target_path comes from RemoteMessage.data. */
internal data class FcmNotification(val title: String?, val body: String?)

internal sealed interface NotificationTarget {
    data object Default : NotificationTarget
    data class BoardCase(val caseId: String) : NotificationTarget
}

private val caseIdPattern = Regex("""[A-Za-z0-9._~-]+""")

/** Allow only the app root and a single local case link. Never launch a supplied URI. */
internal fun resolveNotificationTarget(targetPath: String): NotificationTarget? {
    if (targetPath == "/") return NotificationTarget.Default
    val prefix = "/board?case="
    if (!targetPath.startsWith(prefix)) return null
    val id = try {
        URLDecoder.decode(targetPath.removePrefix(prefix), "UTF-8")
    } catch (_: IllegalArgumentException) {
        return null
    }
    if (!caseIdPattern.matches(id) || id == "." || id == "..") return null
    return NotificationTarget.BoardCase(id)
}

internal data class NotificationPayload(
    val title: String,
    val body: String,
    val target: NotificationTarget,
)

internal sealed interface PayloadResult {
    data class Accepted(val payload: NotificationPayload) : PayloadResult
    data class Rejected(val field: String, val reason: Reason) : PayloadResult
    enum class Reason { Missing, Blank, InvalidText, InvalidTarget }
}

internal fun parseNotificationPayload(notification: FcmNotification?, data: Map<String, String>): PayloadResult {
    val title = notification?.title ?: return PayloadResult.Rejected("title", PayloadResult.Reason.Missing)
    val body = notification.body ?: return PayloadResult.Rejected("body", PayloadResult.Reason.Missing)
    val path = data["target_path"] ?: return PayloadResult.Rejected("target_path", PayloadResult.Reason.Missing)
    for ((field, value) in listOf("title" to title, "body" to body, "target_path" to path)) {
        if (value.isBlank()) return PayloadResult.Rejected(field, PayloadResult.Reason.Blank)
        if (value.any { it.isISOControl() && it !in "\r\n\t" }) {
            return PayloadResult.Rejected(field, PayloadResult.Reason.InvalidText)
        }
    }
    val target = resolveNotificationTarget(path)
        ?: return PayloadResult.Rejected("target_path", PayloadResult.Reason.InvalidTarget)
    return PayloadResult.Accepted(NotificationPayload(title, body, target))
}
