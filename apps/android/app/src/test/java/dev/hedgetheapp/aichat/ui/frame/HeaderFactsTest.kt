package dev.hedgetheapp.aichat.ui.frame

import dev.hedgetheapp.aichat.core.model.Conversation
import dev.hedgetheapp.aichat.ui.conversation.parseProjectRoster
import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Test

class HeaderFactsTest {
    private val root = Conversation("c", "main", null, null, null, "チャット", 0, 0, 0, null, 0, "", "")
    private fun json(s: String) = Json.parseToJsonElement(s)
    private fun rawVm(judged: String, rows: String, window: Int = 150) =
        json("""{"judged_at":"$judged","online_window_sec":$window,"runners":[$rows]}""")
    private fun beat(id: String, second: String) =
        """{"runner_id":"$id","last_heartbeat_at":"2026-01-01T00:00:${second}Z","age_sec":1}"""
    private fun a(id: String, project: String = "p", active: Int = 1, archived: Int = 0) =
        """{"id":"a-$id","project_id":"$project","member_id":"$id","is_active":$active,"member":{"name":"$id","is_archived":$archived,"theme_color":"blue"}}"""
    private fun roster(vararg rows: String) = parseProjectRoster("p", json("""{"assignments":[${rows.joinToString(",")}]}"""))

    @Test fun onlyVerifiedRootRowsSelectRosterSource() {
        assertEquals(HeaderSource.Main, headerSource("c", listOf(root)))
        assertEquals(HeaderSource.Project("p"), headerSource("c", listOf(root.copy(scope_type = "project_stream", project_id = "p"))))
        assertNull(headerSource("missing", listOf(root)))
        assertNull(headerSource("c", listOf(root, root)))
        assertNull(headerSource("c", listOf(root.copy(scope_type = "thread", parent_conversation_id = "parent"))))
        assertNull(headerSource("c", listOf(root.copy(scope_type = "project_stream"))))
        assertNull(headerSource("c", listOf(root.copy(is_archived = 1))))
    }
    @Test fun projectsUseOnlyActiveNonArchivedAssignmentsInServerOrder() {
        assertEquals(listOf("b", "a"), roster(a("b"), a("x", active=0), a("y", archived=1), a("a"), a("b"))?.map { it.id })
        assertEquals(emptyList<String>(), roster()?.map { it.id })
        assertNull(roster(a("ok"), a("wrong", project="other")))
        assertNull(roster(a("ok"), a("broken", active=2)))
        assertNull(roster(a("ok"), a("b").replace("\"name\":\"b\"", "\"id\":\"wrong\",\"name\":\"b\"")))
    }
    @Test fun stackWidthsAndOffsetsMatchU11() {
        assertNull(geometry(0))
        assertEquals(listOf(22,36,50,50,50), listOf(1,2,3,4,8).map { geometry(it)!!.width })
        assertEquals(50, 2 * geometry(3)!!.step + geometry(3)!!.diameter)
        assertEquals(38, 2 * geometry(4)!!.step + geometry(4)!!.diameter)
    }
    @Test fun latestHeartbeatUsesServerClockAndStrictBoundary() {
        val rows = beat("older","00") + "," + beat("newer","10")
        val at = parseVm(rawVm("2026-01-01T00:02:39Z", rows), 1000, null)!!
        assertEquals("newer", at.beat!!.id)
        assertEquals(VmKind.Online, at.display(1999).kind)
        assertEquals(VmKind.Offline, at.display(2000).kind)
        val repeated = parseVm(rawVm("2026-01-01T00:02:39Z", rows), 9000, at.beat)!!
        assertEquals(2000L, repeated.beat!!.deadline)
    }
    @Test fun absentReportIsNotAbsentSourceOrAnInventedSuccess() {
        assertEquals(VmKind.NoReport, parseVm(rawVm("2026-01-01T00:00:00Z",""),1000,null)!!.display(1000).kind)
        assertNull(parseVm(rawVm("not-a-time",""),1000,null))
        assertNull(parseVm(rawVm("2026-01-01T00:00:00Z","",151),1000,null))
        assertNull(parseVm(rawVm("2026-01-01T00:00:00Z","{}"),1000,null))
        assertNotNull(VmUi(VmKind.ReadError).warning)
        assertNotNull(VmUi(VmKind.Online, stale=true).warning)
        assertNull(VmUi(VmKind.Online).warning)
    }
}
