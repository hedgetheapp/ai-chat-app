package dev.hedgetheapp.aichat.ui.threadindex

import dev.hedgetheapp.aichat.core.model.ThreadIndexItem
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.util.Locale

internal enum class ThreadIndexScope { All, Chat }

internal enum class ThreadIndexTab(val label: String) {
    Active("進行中"),
    Approval("確認"),
    Complete("✓ 完了スレッド"),
}

internal data class ThreadIndexGroups(
    val active: List<ThreadIndexItem>,
    val approval: List<ThreadIndexItem>,
    val complete: List<ThreadIndexItem>,
    val other: List<ThreadIndexItem>,
) {
    fun forTab(tab: ThreadIndexTab): List<ThreadIndexItem> = when (tab) {
        ThreadIndexTab.Active -> active
        ThreadIndexTab.Approval -> approval
        ThreadIndexTab.Complete -> complete
    }
}

internal object ThreadIndexRules {
    const val USER_NAME = "清志"

    private val timeFormatter = DateTimeFormatter.ofPattern("HH:mm", Locale.JAPAN)
    private val monthDayFormatter = DateTimeFormatter.ofPattern("M'月'd'日' HH:mm", Locale.JAPAN)
    private val fullDateFormatter = DateTimeFormatter.ofPattern("yyyy'年'M'月'd'日' HH:mm", Locale.JAPAN)

    fun group(items: List<ThreadIndexItem>, scope: ThreadIndexScope, chatProjectId: String?): ThreadIndexGroups {
        val visible = if (scope == ThreadIndexScope.All) {
            items
        } else {
            items.filter { it.project_id == chatProjectId }
        }
        val active = visible.filter { it.state == "approval" || it.state == "queued" || it.state == "running" }
        val approval = visible.filter { it.state == "approval" }
        val complete = visible.filter { it.state == "complete" }
        val other = visible.filter { it.state == "unknown" || it.state == "attention" }
        return ThreadIndexGroups(active, approval, complete, other)
    }

    fun affiliation(item: ThreadIndexItem): String =
        if (item.project_id == null) "# メイン会話" else "# " + item.project_name

    fun stateLabel(item: ThreadIndexItem, nowMillis: Long): String = when (item.state) {
        "approval" -> "確認"
        "complete" -> "✓ 完了"
        "running" -> "● 実行中" + elapsedLabel(item.started_at, nowMillis)
        "queued" -> "待機・引継ぎ中"
        "attention" -> "要対応"
        "unknown" -> "状態未確認"
        else -> "状態未確認"
    }

    fun actorName(actor: String, memberName: (String) -> String?): String = when {
        actor == "user" -> USER_NAME
        actor.startsWith("member:") -> {
            val id = actor.removePrefix("member:")
            memberName(id) ?: "メンバー " + id.take(8)
        }
        else -> actor
    }

    fun senderName(item: ThreadIndexItem, memberName: (String) -> String?): String {
        val memberId = item.sender_member_id
        return when {
            item.sender_type == "user" -> USER_NAME
            memberId != null -> memberName(memberId) ?: "メンバー " + memberId.take(8)
            else -> "AI メンバー"
        }
    }

    fun excerptLine(item: ThreadIndexItem, memberName: (String) -> String?): String {
        val raw = item.excerpt ?: return "まだ返信はありません"
        return senderName(item, memberName) + "：" + plainExcerpt(raw)
    }

    fun plainExcerpt(raw: String): String {
        val collapsed = raw.replace(Regex("\\s+"), " ").trim()
        val codePoints = collapsed.codePointCount(0, collapsed.length)
        if (codePoints <= 180) return collapsed
        val end = collapsed.offsetByCodePoints(0, 180)
        return collapsed.substring(0, end) + "…"
    }

    fun contextualTime(iso: String, nowMillis: Long, zone: ZoneId): String {
        val instant = parseIso(iso) ?: return ""
        val time = instant.atZone(zone)
        val now = Instant.ofEpochMilli(nowMillis).atZone(zone)
        return when {
            time.toLocalDate() == now.toLocalDate() -> time.format(timeFormatter)
            time.year == now.year -> time.format(monthDayFormatter)
            else -> time.format(fullDateFormatter)
        }
    }

    fun elapsedLabel(startedAt: String?, nowMillis: Long): String {
        if (startedAt == null) return ""
        val instant = parseIso(startedAt) ?: return ""
        val diffMillis = nowMillis - instant.toEpochMilli()
        val seconds = Math.floorDiv(diffMillis, 1000L).coerceAtLeast(0L)
        val minutes = seconds / 60
        val secs = seconds % 60
        return " " + minutes + ":" + secs.toString().padStart(2, '0')
    }

    private fun parseIso(iso: String): Instant? {
        return try {
            OffsetDateTime.parse(iso).toInstant()
        } catch (e: DateTimeParseException) {
            try {
                Instant.parse(iso)
            } catch (e: DateTimeParseException) {
                null
            }
        }
    }
}
