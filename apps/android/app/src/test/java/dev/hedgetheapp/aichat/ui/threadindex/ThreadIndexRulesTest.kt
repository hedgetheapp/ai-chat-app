package dev.hedgetheapp.aichat.ui.threadindex

import dev.hedgetheapp.aichat.core.model.ThreadIndexItem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant
import java.time.ZoneId

class ThreadIndexRulesTest {
    private fun item(
        id: String = "t1",
        parent_id: String = "p1",
        root_id: String = "r1",
        title: String = "Title",
        project_id: String? = null,
        project_name: String? = null,
        is_archived: Int = 0,
        replies: Long = 0,
        updated: String = "2026-03-04T09:05:00+09:00",
        excerpt: String? = null,
        sender_type: String? = null,
        sender_member_id: String? = null,
        started_at: String? = null,
        state: String = "unknown",
        actors: List<String> = emptyList(),
    ): ThreadIndexItem = ThreadIndexItem(
        id = id,
        parent_id = parent_id,
        root_id = root_id,
        title = title,
        project_id = project_id,
        project_name = project_name,
        is_archived = is_archived,
        replies = replies,
        updated = updated,
        excerpt = excerpt,
        sender_type = sender_type,
        sender_member_id = sender_member_id,
        started_at = started_at,
        state = state,
        actors = actors,
    )

    @Test
    fun groupBucketsByState() {
        val items = listOf(
            item(id = "approval", state = "approval"),
            item(id = "running", state = "running"),
            item(id = "queued", state = "queued"),
            item(id = "complete", state = "complete"),
            item(id = "attention", state = "attention"),
            item(id = "unknown", state = "unknown"),
        )

        val groups = ThreadIndexRules.group(items, ThreadIndexScope.All, null)

        assertEquals(listOf("approval", "running", "queued"), groups.active.map { it.id })
        assertEquals(listOf("approval"), groups.approval.map { it.id })
        assertEquals(listOf("complete"), groups.complete.map { it.id })
        assertEquals(listOf("attention", "unknown"), groups.other.map { it.id })
    }

    @Test
    fun groupChatScopeFiltersByProjectIncludingMainConversation() {
        val main = item(id = "main", project_id = null, state = "running")
        val project = item(id = "project", project_id = "p1", project_name = "P", state = "running")
        val items = listOf(main, project)

        assertEquals(
            listOf("main"),
            ThreadIndexRules.group(items, ThreadIndexScope.Chat, null).active.map { it.id },
        )
        assertEquals(
            listOf("project"),
            ThreadIndexRules.group(items, ThreadIndexScope.Chat, "p1").active.map { it.id },
        )
        assertEquals(
            listOf("main", "project"),
            ThreadIndexRules.group(items, ThreadIndexScope.All, "p1").active.map { it.id },
        )
    }

    @Test
    fun affiliationForProjectAndMainItems() {
        assertEquals("# メイン会話", ThreadIndexRules.affiliation(item(project_id = null)))
        assertEquals(
            "# Project",
            ThreadIndexRules.affiliation(item(project_id = "p1", project_name = "Project")),
        )
    }

    @Test
    fun stateLabels() {
        val now = Instant.parse("2026-03-04T00:05:00Z").toEpochMilli()

        assertEquals("確認", ThreadIndexRules.stateLabel(item(state = "approval"), now))
        assertEquals("✓ 完了", ThreadIndexRules.stateLabel(item(state = "complete"), now))
        assertEquals("待機・引継ぎ中", ThreadIndexRules.stateLabel(item(state = "queued"), now))
        assertEquals("要対応", ThreadIndexRules.stateLabel(item(state = "attention"), now))
        assertEquals("状態未確認", ThreadIndexRules.stateLabel(item(state = "unknown"), now))

        val started = Instant.ofEpochMilli(now - 65_000).toString()
        assertEquals(
            "● 実行中 1:05",
            ThreadIndexRules.stateLabel(item(state = "running", started_at = started), now),
        )
        assertEquals(
            "● 実行中",
            ThreadIndexRules.stateLabel(item(state = "running", started_at = null), now),
        )
    }

    @Test
    fun contextualTimeFormatsInDeviceZone() {
        val zone = ZoneId.of("Asia/Tokyo")
        val sameDayNow = Instant.parse("2026-03-04T00:05:00Z").toEpochMilli()
        val otherDayNow = Instant.parse("2026-03-05T00:00:00Z").toEpochMilli()

        assertEquals(
            "09:05",
            ThreadIndexRules.contextualTime("2026-03-04T09:05:00+09:00", sameDayNow, zone),
        )
        assertEquals(
            "3月4日 09:05",
            ThreadIndexRules.contextualTime("2026-03-04T09:05:00+09:00", otherDayNow, zone),
        )
        assertEquals(
            "2025年3月4日 09:05",
            ThreadIndexRules.contextualTime("2025-03-04T09:05:00+09:00", otherDayNow, zone),
        )
    }

    @Test
    fun plainExcerptCollapsesWhitespaceAndTruncatesAt180CodePoints() {
        assertEquals("a b c", ThreadIndexRules.plainExcerpt("a\n\n b\t c"))
        assertEquals("a".repeat(180), ThreadIndexRules.plainExcerpt("a".repeat(180)))
        assertEquals("a".repeat(180) + "…", ThreadIndexRules.plainExcerpt("a".repeat(181)))
    }

    @Test
    fun excerptLineFormatsMissingUserAndUnknownMemberSenders() {
        assertEquals(
            "まだ返信はありません",
            ThreadIndexRules.excerptLine(item(excerpt = null), { null }),
        )

        val userLine = ThreadIndexRules.excerptLine(
            item(excerpt = "hello", sender_type = "user"),
            { null },
        )
        assertTrue(userLine.startsWith("清志："))

        val memberLine = ThreadIndexRules.excerptLine(
            item(excerpt = "hi", sender_member_id = "1234567890abcdef"),
            { null },
        )
        assertEquals("メンバー 12345678：hi", memberLine)
    }
}
