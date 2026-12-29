package dev.hedgetheapp.aichat.ui.frame

import dev.hedgetheapp.aichat.core.model.Conversation
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.ui.conversation.MemberColor
import dev.hedgetheapp.aichat.ui.conversation.parseProjectRoster
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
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
    // U-23 R3 必須16: 参加者0人のプロジェクトでも編成画面への入口が残る。
    // メイン会話には編成画面自体がないので入口は出ない。
    @Test fun emptyProjectRosterKeepsEditorEntryWhileMainKeepsNone() {
        assertTrue(showsEmptyRosterEditorEntry(HeaderSource.Project("p"), 0))
        assertFalse(showsEmptyRosterEditorEntry(HeaderSource.Project("p"), 1))
        assertFalse(showsEmptyRosterEditorEntry(HeaderSource.Main, 0))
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

    private fun vmOk(judged: String, rows: String): ApiResult<JsonElement> =
        ApiResult.Ok(rawVm(judged, rows), 200)

    @Test fun reportDeadlineAndHistorySurviveRestartButNotAnotherLogin() = runBlocking {
        var expiries = 0
        fun frame() = FrameHolder({ error("not used") }, { error("not used") }, flowOf(0)) { expiries++ }
        val h = frame()
        val first = vmOk("2026-01-01T00:02:20Z", beat("runner","00")) // 140s old
        assertTrue(h.recordVm(first, 1000))
        assertEquals(11000L, h.vmHistory.value.previousBeat!!.deadline)
        assertEquals(VmKind.Online, h.vmHistory.value.display(10999)!!.kind)
        // The lifecycle poller is stopped/recreated, but the same holder is retained.
        val interrupted = ApiResult.Err(HttpKind.UNKNOWN, 200, null)
        assertTrue(h.recordVm(interrupted, 10000))
        assertEquals(VmUi(VmKind.Online, stale = true), h.vmHistory.value.display(10000))
        assertNotNull(h.vmHistory.value.display(10000)!!.warning)
        // Same heartbeat, server age144s at device t=10000: naive deadline=16000.
        assertTrue(h.recordVm(vmOk("2026-01-01T00:02:24Z", beat("runner","00")), 10000))
        assertEquals(11000L, h.vmHistory.value.previousBeat!!.deadline)
        assertEquals(VmKind.Offline, h.vmHistory.value.display(12000)!!.kind)
        // A genuinely newer report can set a new deadline.
        assertTrue(h.recordVm(vmOk("2026-01-01T00:02:24Z", beat("runner","10")), 12000))
        assertEquals(28000L, h.vmHistory.value.previousBeat!!.deadline)
        assertEquals(VmKind.Online, h.vmHistory.value.display(12000)!!.kind)
        // Other session-owned holder starts empty, even for same server and same runner.
        val other = frame()
        assertNull(other.vmHistory.value.display(12000))
        assertTrue(other.recordVm(interrupted, 12000))
        assertEquals(VmUi(VmKind.ReadError), other.vmHistory.value.display(12000))
        assertNull(other.vmHistory.value.previousBeat)
        // A 401 clears the old holder and remains the existing, single expiry path.
        val unauthorized = ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null)
        assertFalse(h.recordVm(unauthorized, 13000))
        assertTrue(h.state.value.expired)
        assertEquals(VmHistory(), h.vmHistory.value)
        assertFalse(h.recordVm(first, 14000))
        h.expireOnce()
        assertEquals(1, expiries)
        assertEquals(VmHistory(), h.vmHistory.value)
    }

    @Test fun resumedFailureAfterPreviouslyKnownDeadlineIsStaleOffline() {
        val good = VmHistory().after(vmOk("2026-01-01T00:02:20Z", beat("runner","00")), 1000)
        val resumed = good.after(ApiResult.Err(HttpKind.UNKNOWN, -1, null), 12000)
        assertEquals(VmUi(VmKind.Offline, stale = true), resumed.display(12000))
        assertNotNull(resumed.display(12000)!!.warning)
        assertEquals(11000L, resumed.previousBeat!!.deadline)
    }

    @Test fun completedInvalidAndInterruptedResponseBodiesHaveDifferentOutcomes() {
        val truncated = ApiResult.Err(HttpKind.UNKNOWN, 200, null)
        val invalid = ApiResult.Err(HttpKind.UNKNOWN, 200, "{")
        val emptyBody = ApiResult.Err(HttpKind.UNKNOWN, 200, "")
        val notFound = ApiResult.Err(HttpKind.NOT_FOUND, 404, "{}")
        val failedPersistence = ApiResult.Err(HttpKind.UNKNOWN, 200, null, cookiePersistenceFailed = true)
        val initial = VmHistory()
        val confirmed = initial.after(vmOk("2026-01-01T00:02:20Z", beat("runner","00")), 1000)
        assertEquals(VmError.FetchFailed, vmError(truncated))
        assertEquals(VmUi(VmKind.ReadError), initial.after(truncated, 2000).display(2000))
        assertNotNull(initial.after(truncated, 2000).display(2000)!!.warning)
        assertEquals(VmUi(VmKind.Online, stale = true), confirmed.after(truncated, 2000).display(2000))
        assertNotNull(confirmed.after(truncated, 2000).display(2000)!!.warning)
        for (error in listOf(invalid, emptyBody, notFound, failedPersistence)) {
            assertEquals(VmError.Unavailable, vmError(error))
            assertNull(initial.after(error, 2000).display(2000))
            assertNull(confirmed.after(error, 2000).display(2000))
        }
        val wrongShape = ApiResult.Ok(json("{}"), 200)
        assertNull(initial.after(wrongShape, 2000).display(2000))
        assertNull(confirmed.after(wrongShape, 2000).display(2000))
        val noReport = vmOk("2026-01-01T00:00:00Z", "")
        assertEquals(VmKind.NoReport, initial.after(noReport, 2000).display(2000)!!.kind)
        assertEquals(VmKind.NoReport, confirmed.after(noReport, 2000).display(2000)!!.kind)
        assertEquals(VmError.AuthExpired, vmError(ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null)))
    }

    @Test fun namedAndArbitrarySixDigitMemberColorsAreOpaqueCirclesWithWhiteText() {
        val colors = mapOf(
            "blue" to 0xFF1967D2, "green" to 0xFF137333, "purple" to 0xFF7627BB,
            "amber" to 0xFFB06000, "rose" to 0xFFC5221F,
            "#1967D2" to 0xFF1967D2, "#137333" to 0xFF137333, "#7627bb" to 0xFF7627BB,
            "#b06000" to 0xFFB06000, "#C5221F" to 0xFFC5221F,
            "#2468AC" to 0xFF2468AC, "#abcDeF" to 0xFFABCDEF,
            "#FFFFFF" to 0xFFFFFFFF, "#000000" to 0xFF000000,
        )
        for ((key, circle) in colors) {
            assertEquals(key, HeaderAvatarInk(0xFFFFFFFF.toInt(), circle.toInt()),
                avatarInk(MemberColor.UnverifiedKey(key)))
        }
        val neutral = HeaderAvatarInk(0xFF5F6368.toInt(), 0xFFF0F4F9.toInt())
        for (key in listOf("", "not-a-color", "#123", "2468AC", "#2468ACFF", "#aabbcg", " #2468AC ")) {
            assertEquals(key, neutral, avatarInk(MemberColor.UnverifiedKey(key)))
        }
        assertEquals(neutral, avatarInk(MemberColor.Automatic))
        assertEquals(neutral, avatarInk(MemberColor.Unspecified))
        assertEquals(neutral, avatarInk(null))
    }

    @Test fun vmAndRosterUseIndependentDisplayFacts() {
        val good = VmHistory().after(vmOk("2026-01-01T00:02:20Z", beat("runner","00")), 1000)
        val failed = VmHistory().after(ApiResult.Err(HttpKind.SERVER_ERROR, 500, null), 1000)
        val unavailable = VmHistory().after(ApiResult.Err(HttpKind.NOT_FOUND, 404, null), 1000)
        val list = roster(a("person"))!!
        // These are the actual display gates: VmHistory.display -> title dot;
        // rosterForHeader -> geometry -> member stack. Neither reads the other.
        val empty = ApiResult.Ok(emptyList<dev.hedgetheapp.aichat.ui.conversation.Member>(), 200)
        val rosterError = ApiResult.Err(HttpKind.SERVER_ERROR, 500, "{}")
        val valid = ApiResult.Ok(list, 200)
        for (noMembers in listOf(empty, rosterError)) {
            assertNull(geometry(rosterForHeader(noMembers).size))
            assertEquals(VmKind.Online, good.display(1000)!!.kind)
            assertEquals(VmKind.ReadError, failed.display(1000)!!.kind)
            assertNull(unavailable.display(1000))
        }
        assertEquals(22, geometry(rosterForHeader(valid).size)!!.width)
        assertEquals(VmKind.Online, good.display(1000)!!.kind)
        assertEquals(VmKind.ReadError, failed.display(1000)!!.kind)
        assertNull(unavailable.display(1000))
    }
}
