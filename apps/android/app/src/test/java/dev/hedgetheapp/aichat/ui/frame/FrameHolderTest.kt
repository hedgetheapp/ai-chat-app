package dev.hedgetheapp.aichat.ui.frame

import dev.hedgetheapp.aichat.core.model.*
import dev.hedgetheapp.aichat.core.network.*
import dev.hedgetheapp.aichat.ui.AppDestination
import dev.hedgetheapp.aichat.ui.SettingsCategory
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class FrameHolderTest {
    private fun chat(id: String, p: String?, title: String, archived: Int = 0) = Conversation(
        id = id, scope_type = if (p == null) "main" else "project", project_id = p,
        parent_conversation_id = null, root_message_id = null, title = title,
        reply_count = 0, last_server_seq = 0, last_turn_seq = 0, last_message_at = null,
        is_archived = archived, created_at = "", updated_at = "",
    )
    private val projects = listOf(ProjectSummary("b", "Beta"), ProjectSummary("a", "Alpha"))
    private val chats = listOf(chat("main", null, "メイン"), chat("1", "a", "  "),
        chat("2", "missing", "所属不明"), chat("3", null, "旧メイン", 1),
        chat("4", "b", "古い", -1), chat("5", "a", "第二"))

    @Test fun groupsPreserveOrderAndNeverReclassifyMissingParentAsUnassigned() {
        val grouped = groupDrawer(projects, chats)
        assertEquals(listOf("b", "a"), grouped.projects.map { it.project.id })
        assertTrue(grouped.projects.first().conversations.isEmpty())
        assertEquals(listOf("1", "5"), grouped.projects.last().conversations.map { it.id })
        assertEquals(listOf("3", "4"), grouped.archived.map { it.id })
        val allShown = grouped.projects.flatMap { it.conversations } + grouped.archived
        assertEquals(listOf("1", "5", "3", "4"), allShown.map { it.id })
        assertFalse(allShown.any { it.id == "main" || it.id == "2" })
        assertTrue(groupDrawer(projects, chats.filter { it.is_archived == 0 }).archived.isEmpty())
        assertEquals("（無題）", rowTitle(chats[1]))
        assertEquals("メイン", rowTitle(chats.first()))
    }

    @Test fun titleUsesDestinationAndFallsBackWithoutANonblankVisibleTitle() {
        fun title(d: AppDestination?) = destinationTitle(d, projects, chats, "AIチャット")
        assertEquals("AIチャット", title(null))
        assertEquals("メイン", title(AppDestination.Conversation("main")))
        assertEquals("会話", title(AppDestination.Conversation("1")))
        assertEquals("会話", title(AppDestination.Conversation("3")))
        assertEquals("会話", title(AppDestination.Conversation("absent")))
        assertEquals("Beta", title(AppDestination.Board("b")))
        assertEquals("ボード", title(AppDestination.Board("missing")))
        assertEquals("スレッド", title(AppDestination.Thread("main", "message")))
        assertEquals("送信箱", title(AppDestination.Outbox))
        assertEquals("タスク", title(AppDestination.Tasks))
        assertEquals("ノート", title(AppDestination.Notes))
        assertEquals("設定", title(AppDestination.Settings))
        assertEquals(listOf("メンバー", "役割", "AI接続", "アカウント"),
            SettingsCategory.values().map { title(AppDestination.SettingsDetail(it)) })
    }

    @Test fun boardUsesCurrentProjectThenFirstButEmptyProjectsDoNotChangeDestination() {
        val n = FrameNavigation().visit(AppDestination.Conversation("1")).visit(AppDestination.Notes)
        assertEquals(AppDestination.Board("a"), n.target(FrameTab.Board, projects, chats))
        assertEquals(AppDestination.Notes, n.target(FrameTab.Board, emptyList(), chats))
        for (id in listOf("main", "2", "absent")) {
            val other = n.visit(AppDestination.Conversation(id)).visit(AppDestination.Tasks)
            assertEquals(AppDestination.Board("b"), other.target(FrameTab.Board, projects, chats))
            assertEquals(AppDestination.Conversation(id), other.target(FrameTab.Conversation, projects, chats))
        }
    }

    @Test fun mainCanArriveWhileElsewhereButCannotReplaceTheViewOrAnExplicitChat() {
        assertEquals(AppDestination.Conversation("main"), FrameNavigation().withMain("main").destination)
        assertNull(FrameNavigation().withMain(" ").destination)
        val early = FrameNavigation().visit(AppDestination.Tasks).withMain("main")
        assertEquals(AppDestination.Tasks, early.destination)
        assertEquals(AppDestination.Conversation("main"), early.target(FrameTab.Conversation, projects, chats))
        val picked = FrameNavigation().visit(AppDestination.Conversation("5")).visit(AppDestination.Notes)
        assertEquals(picked, picked.withMain("main"))
    }

    @Test fun settingsReturnsToItsOriginAndOnlyFourTabRootsHaveATab() {
        for (origin in listOf(AppDestination.Notes, AppDestination.Board("a"), AppDestination.Thread("1", "m"))) {
            val n = FrameNavigation().visit(origin).visit(AppDestination.Settings)
            for (child in listOf(AppDestination.Outbox, AppDestination.SettingsDetail(SettingsCategory.Account))) {
                val sub = n.visit(child)
                assertNull(tabFor(sub.destination))
                assertEquals(AppDestination.Settings, sub.back().destination)
                assertEquals(origin, sub.back().back().destination)
            }
        }
        val late = FrameNavigation().visit(AppDestination.Settings).withMain("main")
        assertEquals(AppDestination.Conversation("main"), late.back().destination)
        assertNull(tabFor(AppDestination.Settings))
        assertNull(tabFor(AppDestination.Thread("1", "m")))
        assertEquals(FrameTab.Conversation, tabFor(null))
        assertEquals(FrameTab.Conversation, tabFor(AppDestination.Conversation("1")))
        assertEquals(FrameTab.Board, tabFor(AppDestination.Board("a")))
        assertEquals(FrameTab.Tasks, tabFor(AppDestination.Tasks))
        assertEquals(FrameTab.Notes, tabFor(AppDestination.Notes))
    }

    @Test fun sectionsRetryIndependentlyAndBadgeTracksLatestCount() = runBlocking {
        var n = 0
        val h = FrameHolder(
            { if (n++ == 0) ApiResult.Err(HttpKind.SERVER_ERROR, 500, null) else ApiResult.Ok(Projects(projects), 200) },
            { ApiResult.Ok(Conversations(chats), 200) }, flowOf(3, 0, 2),
            { error("not an expiry") },
        )
        h.projects()
        h.conversations()
        assertEquals(Section.Failed, h.state.value.projects)
        assertEquals(chats, h.state.value.conversations.readyOrNull())
        h.projects()
        assertEquals(projects, h.state.value.projects.readyOrNull())
        h.observeBadge()
        assertEquals(2, h.state.value.badge)
    }

    @Test fun eitherSectionCanExpireSessionOnceAndNoOtherFetchRepopulatesIt() = runBlocking {
        for (projectFirst in listOf(false, true)) {
            var exits = 0
            var calls = 0
            val err = ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null)
            val h = FrameHolder({ calls++; err }, { calls++; err }, flowOf(6), { exits++ })
            if (projectFirst) h.projects() else h.conversations()
            h.conversations()
            h.projects()
            h.observeBadge()
            assertTrue(h.state.value.expired)
            assertNull(h.state.value.badge)
            assertEquals(1, exits)
            assertEquals(1, calls)
        }
    }
}
