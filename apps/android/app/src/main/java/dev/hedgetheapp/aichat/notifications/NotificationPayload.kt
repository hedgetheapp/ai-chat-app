package dev.hedgetheapp.aichat.notifications

import java.net.URLDecoder

internal enum class NotificationKind(val wireName: String) {
    ApprovalWaiting("approval_waiting"),
    CriticalError("critical_error"),
}

internal data class BoardCaseTarget(val caseId: String)

private val caseIdPattern = Regex("""[A-Za-z0-9._~-]+""")

/** Accept a single local case link. Never pass a remote URI to the OS. */
internal fun resolveNotificationTarget(targetPath: String): BoardCaseTarget? {
    val prefix = "/board?case="
    if (!targetPath.startsWith(prefix)) return null
    val id = try {
        URLDecoder.decode(targetPath.removePrefix(prefix), "UTF-8")
    } catch (_: IllegalArgumentException) {
        return null
    }
    if (!caseIdPattern.matches(id) || id == "." || id == "..") return null
    return BoardCaseTarget(id)
}

internal data class NotificationPayload(
    val kind: NotificationKind,
    val title: String,
    val body: String,
    val targetPath: String,
    val target: BoardCaseTarget,
)

internal sealed interface PayloadResult {
    data class Accepted(val payload: NotificationPayload) : PayloadResult
    data class Rejected(val field: String, val reason: Reason) : PayloadResult
    enum class Reason { Missing, Blank, InvalidText, UnknownKind, InvalidTarget }
}

internal fun parseNotificationPayload(data: Map<String, String>): PayloadResult {
    for (field in listOf("kind", "title", "body", "target_path")) {
        val value = data[field] ?: return PayloadResult.Rejected(field, PayloadResult.Reason.Missing)
        if (value.isBlank()) return PayloadResult.Rejected(field, PayloadResult.Reason.Blank)
        if (value.any { it.isISOControl() && it !in "\r\n\t" }) {
            return PayloadResult.Rejected(field, PayloadResult.Reason.InvalidText)
        }
    }
    val kind = NotificationKind.entries.firstOrNull { it.wireName == data["kind"] }
        ?: return PayloadResult.Rejected("kind", PayloadResult.Reason.UnknownKind)
    val path = data.getValue("target_path")
    val target = resolveNotificationTarget(path)
        ?: return PayloadResult.Rejected("target_path", PayloadResult.Reason.InvalidTarget)
    return PayloadResult.Accepted(
        NotificationPayload(kind, data.getValue("title"), data.getValue("body"), path, target),
    )
}
