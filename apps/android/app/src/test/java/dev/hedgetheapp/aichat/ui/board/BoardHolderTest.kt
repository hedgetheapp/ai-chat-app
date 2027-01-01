package dev.hedgetheapp.aichat.ui.board

import dev.hedgetheapp.aichat.core.model.*
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class BoardHolderTest {
    private data class WireCase(val id: String = "case-a", val project: String? = null,
        val member: String? = null, val revision: Long = 2, val state: String = "awaiting_action",
        val waiting: String = "self") {
        val section get() = if (state == "cancelled") "completed" else state
        fun json() = buildJsonObject {
            put("card_type", "case"); put("card_key", id); put("title", "Example " + id)
            put("project_id", project?.let { JsonPrimitive(it) } ?: JsonNull)
            put("member_id", member?.let { JsonPrimitive(it) } ?: JsonNull)
            put("status", state); put("status_label", state); put("section", section)
            put("case_info", buildJsonObject {
                put("waiting_on", waiting); put("revision", revision)
                put("condition_kind", "event"); put("condition_text", "Example")
                put("job_id", JsonNull)
            })
        }
    }
    private companion object {
        fun boardDto(rows: List<WireCase>, project: String? = null) = buildJsonObject {
            put("project", buildJsonObject { put("id", project ?: "@all"); put("name", "Example"); put("status", "active") })
            put("sections", buildJsonArray {
                for (key in listOf("awaiting_action", "failed", "stopped", "review", "working", "completed")) {
                    add(buildJsonObject {
                        put("section", key)
                        put("cards", JsonArray(rows.filter { it.section == key && (project == null || it.project == project) }.map { it.json() }))
                    })
                }
            })
        }
        fun evidenceDto(case: String = "case-a", id: String = "e", head: Char = 'a', round: Long = 1,
            verdict: String = "PASS", summary: String = "Example", stamp: String = "2026-01-01T00:00:00Z") =
            buildJsonObject {
                put("id", id); put("case_id", case); put("task_id", "task-example"); put("pr_number", JsonNull)
                put("head_sha", head.toString().repeat(40)); put("round", round)
                put("verdict", verdict); put("ci_status", "green")
                put("summary_lines", buildJsonArray { add(JsonPrimitive(summary)) })
                put("decision_options", buildJsonArray {
                    for (label in listOf("Approve", "Reject")) add(buildJsonObject {
                        put("label", label); put("description", "Example")
                    })
                })
                put("evidence_ref", JsonNull); put("created_at", stamp); put("updated_at", stamp)
            }
        fun envelope(revision: Long, vararg evidence: JsonObject) = buildJsonObject {
            put("revision", revision); put("evidences", JsonArray(evidence.toList()))
        }
        fun receipt(id: String, decision: Decision, revision: Long) = buildJsonObject {
            put("id", id); put("state", decision.resultState); put("revision", revision)
        }
        fun conflict(current: Long) = ApiResult.Err(HttpKind.CONFLICT, 409, buildJsonObject {
            put("error", "revision_conflict"); put("current_revision", current)
        }.toString())
        fun <T> ok(r: ApiResult<T>): T = (r as ApiResult.Ok<T>).value
    }

    private class CaseFixture {
        var serverRows = listOf(WireCase())
        val evidence = mutableMapOf<String, JsonElement>("case-a" to envelope(2, evidenceDto()))
        val writes = mutableListOf<Triple<String, Decision, Long>>()
        val gets = mutableListOf<String>()
        var boardFailure: ApiResult.Err? = null
        var boardAwait: suspend () -> Unit = {}
        var evidenceFailure: ApiResult.Err? = null
        var reply: suspend (String, Decision, Long) -> ApiResult<JsonElement> = { id, d, rev -> applied(id, d, rev) }
        fun advance(rev: Long, state: String = "awaiting_action") {
            serverRows = serverRows.map { if (it.id == "case-a") it.copy(revision = rev, state = state) else it }
            evidence["case-a"] = envelope(rev, evidenceDto(round = rev, summary = "Version " + rev))
        }
        fun applied(id: String, d: Decision, rev: Long): ApiResult<JsonElement> {
            serverRows = serverRows.map { if (it.id == id) it.copy(state = d.resultState, revision = rev + 1) else it }
            val pack = requireNotNull(evidence[id]).jsonObject.getValue("evidences")
            evidence[id] = buildJsonObject { put("revision", rev + 1); put("evidences", pack) }
            return ApiResult.Ok(receipt(id, d, rev + 1), 200)
        }
        val api = CaseEvidenceApi(
            get = { path ->
                gets.add(path)
                when {
                    path == "/api/v1/board" -> {
                        val result = boardFailure ?: ApiResult.Ok(boardDto(serverRows), 200)
                        boardAwait()
                        result
                    }
                    path == "/api/v1/projects/project/board" -> ApiResult.Ok(boardDto(serverRows, "project"), 200)
                    path.startsWith("/api/v1/cases/") && path.endsWith("/evidences") -> {
                        val id = path.removePrefix("/api/v1/cases/").removeSuffix("/evidences")
                        evidenceFailure ?: ApiResult.Ok(requireNotNull(evidence[id]), 200)
                    }
                    else -> error("unexpected GET " + path)
                }
            },
            post = { path, body ->
                check(path.startsWith("/api/v1/cases/") && path.endsWith("/decide"))
                val id = path.removePrefix("/api/v1/cases/").removeSuffix("/decide")
                val input = requireNotNull(body).jsonObject
                check(input.keys == setOf("decision", "revision"))
                val d = Decision.values().single { it.wire == input.getValue("decision").jsonPrimitive.content }
                val rev = input.getValue("revision").jsonPrimitive.long
                writes.add(Triple(id, d, rev)); reply(id, d, rev)
            },
        )
        val h = CaseBoardHolder(CaseIo(api), "project", CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)) {
            error("unexpected auth")
        }
        val s get() = h.flow.value
        val row get() = s.rows.single { it.id == "case-a" }
        fun start() { h.refresh(); h.load("case-a") }
        fun decide(d: Decision) { val target = row; h.decide(target, s.confirmed(target), d) }
    }

    @Test fun factoryCaseAllRouteIncludesUnassignedAndProjectFilterDoesNot() = runBlocking {
        val f = CaseFixture()
        f.serverRows += listOf(WireCase("case-p", "project", "m"), WireCase("case-other", "other", "m"))
        f.evidence["case-p"] = envelope(2, evidenceDto(case = "case-p"))
        val global = ok(f.api.cases(null))
        assertEquals(listOf("case-a", "case-p", "case-other"), global.map { it.id })
        assertNull(global.first().project); assertNull(global.first().member)
        assertEquals(listOf("case-p"), ok(f.api.cases("project")).map { it.id })
        assertEquals(listOf("/api/v1/board", "/api/v1/projects/project/board"), f.gets)
        f.start()
        assertEquals(global, f.s.visibleRows)
        f.h.filter(true, null)
        assertEquals(listOf("case-p"), f.s.visibleRows.map { it.id })
        f.h.show("case-a"); assertNull(f.s.selected)
        f.decide(Decision.Approve); assertTrue(f.writes.isEmpty())
        f.h.filter(false, "m"); assertEquals(listOf("case-p", "case-other"), f.s.visibleRows.map { it.id })
        f.h.filter(true, "m"); assertEquals(listOf("case-p"), f.s.visibleRows.map { it.id })
        f.h.filter(false, null)
        f.h.show("case-a")
        assertEquals("case-a", f.s.selected); assertTrue(f.s.ready(f.row))
        f.decide(Decision.Approve)
        assertEquals(listOf(Triple("case-a", Decision.Approve, 2L)), f.writes)
        assertEquals("completed", f.row.status)
    }

    @Test fun caseParserRejectsWrongScopeOrIncompleteGlobalSections() = runBlocking {
        val global = boardDto(listOf(WireCase(), WireCase("case-other", "other", null)))
        val individualWithForeignRows = buildJsonObject {
            put("project", buildJsonObject { put("id", "project") })
            put("sections", global.getValue("sections"))
        }
        val incomplete = buildJsonObject {
            put("project", global.getValue("project"))
            put("sections", JsonArray(global.getValue("sections").jsonArray.take(1)))
        }
        val wrongScope = CaseEvidenceApi({ ApiResult.Ok(global, 200) }, { _, _ -> error("POST") })
        assertTrue(wrongScope.cases("project") is ApiResult.Err)
        val foreignRows = CaseEvidenceApi({ ApiResult.Ok(individualWithForeignRows, 200) }, { _, _ -> error("POST") })
        assertTrue(foreignRows.cases("project") is ApiResult.Err)
        val missing = CaseEvidenceApi({ ApiResult.Ok(incomplete, 200) }, { _, _ -> error("POST") })
        assertTrue(missing.cases(null) is ApiResult.Err)
    }

    @Test fun caseCardSendsApproveOnceAtDisplayedRevision() {
        val f = CaseFixture(); f.start()
        val started = f.row; val shown = f.s.confirmed(started)
        val response = CompletableDeferred<Unit>()
        f.reply = { id, d, rev -> response.await(); f.applied(id, d, rev) }
        f.h.decide(started, shown, Decision.Approve)
        f.h.decide(started, shown, Decision.Reject)
        assertTrue(f.s.busy); assertEquals(started, f.row)
        response.complete(Unit)
        assertEquals(listOf(Triple("case-a", Decision.Approve, 2L)), f.writes)
        assertEquals("completed", f.row.status); assertEquals(3L, f.row.revision)
        assertFalse(f.s.ready(started)); assertFalse(f.s.ready(f.row))
        assertEquals(3L, f.s.confirmed(f.row)?.revision)
    }

    @Test fun caseDetailRejectUsesRealStoppedTransition() {
        val f = CaseFixture(); f.start(); f.h.show(f.row.id)
        assertEquals("case-a", f.s.selected)
        f.decide(Decision.Reject)
        assertEquals(listOf(Triple("case-a", Decision.Reject, 2L)), f.writes)
        assertEquals("stopped", f.row.status); assertEquals("stopped", f.row.section)
        assertEquals(3L, f.s.confirmed(f.row)?.revision); assertNotNull(f.s.confirmed(f.row)?.latest)
        assertFalse(f.s.ready(f.row))
    }

    @Test fun caseEvidenceRevisionMismatchBothDirectionsFailsClosedThenRecovers() {
        for ((boardRev, packRev) in listOf(2L to 3L, 3L to 2L)) {
            val f = CaseFixture(); f.serverRows = listOf(WireCase(revision = boardRev))
            f.evidence["case-a"] = envelope(packRev, evidenceDto(head = 'b'))
            f.start()
            assertFalse(f.s.ready(f.row)); assertNull(f.s.confirmed(f.row))
            assertEquals(boardRev, f.row.revision) // never copy the evidence revision into the row
            f.decide(Decision.Approve); assertTrue(f.writes.isEmpty())
            assertTrue("case-a" in f.s.failed)
            assertEquals(2, f.gets.count { it.endsWith("/evidences") }) // one bounded mismatch reread
            f.h.show("case-a")
            f.advance(minOf(boardRev, packRev))
            f.h.refresh()
            assertFalse(f.s.ready(f.row)) // an aligned but regressed pair is still older than an observed version
            f.evidenceFailure = ApiResult.Err(HttpKind.UNKNOWN, 0, null)
            f.h.refresh()
            assertFalse(f.s.ready(f.row))
            f.evidenceFailure = null
            f.advance(4)
            f.h.refresh()
            assertTrue(f.s.ready(f.row))
            assertEquals(4L, f.s.confirmed(f.row)?.revision)
            f.decide(Decision.Approve)
            assertEquals(listOf(Triple("case-a", Decision.Approve, 4L)), f.writes)
        }
    }

    @Test fun caseEvidenceRejectsBareArrayMissingBadRevisionAndOtherCaseRows() = runBlocking {
        val f = CaseFixture()
        val row = evidenceDto()
        val malformed = listOf(
            JsonArray(listOf(row)),
            buildJsonObject { put("evidences", JsonArray(listOf(row))) },
            buildJsonObject { put("revision", "2"); put("evidences", JsonArray(listOf(row))) },
            buildJsonObject { put("revision", 2.5); put("evidences", JsonArray(listOf(row))) },
            envelope(0, row), envelope(-1, row), envelope(9_007_199_254_740_992L, row),
            envelope(2, row, evidenceDto(case = "other")),
        )
        for (bad in malformed) {
            f.evidence["case-a"] = bad
            assertTrue(f.api.latest("case-a") is ApiResult.Err)
            f.h.refresh(); f.h.load("case-a")
            assertNull(f.s.confirmed(f.row))
            f.decide(Decision.Approve); assertFalse(f.s.ready(f.row))
        }
        assertTrue(f.writes.isEmpty())
        f.evidence["case-a"] = envelope(2, row)
        f.h.refresh(); f.h.load("case-a")
        assertTrue(f.s.ready(f.row))
    }

    @Test fun caseUsesServerFirstRowNotLocalTimestampOrIdSorting() {
        val combinations = listOf(
            evidenceDto(id = "z", head = 'b', round = 2, stamp = "2026-01-01T00:00:01Z"),
            evidenceDto(id = "z", head = 'b', round = 2),
            evidenceDto(id = "z", head = 'b', round = 1, stamp = "2026-01-01T00:00:01Z"),
        )
        for (older in combinations) {
            val f = CaseFixture()
            val first = evidenceDto(id = "a", head = 'c', round = 2, verdict = "DESIGN_NG", summary = "Server current")
            f.evidence["case-a"] = envelope(2, first, older)
            f.start()
            val observation = requireNotNull(f.s.confirmed(f.row))
            val pack = requireNotNull(observation.latest)
            assertEquals("a", pack.id); assertEquals("c".repeat(40), pack.sha)
            assertEquals(2L, pack.round); assertEquals("DESIGN_NG", pack.verdict)
            assertEquals(listOf("Server current"), pack.lines); assertEquals(2L, observation.revision)
            val wrong = observation.copy(revision = 1)
            f.h.decide(f.row, wrong, Decision.Approve); assertTrue(f.writes.isEmpty())
            val wrongHead = observation.copy(latest = pack.copy(sha = "b".repeat(40)))
            f.h.decide(f.row, wrongHead, Decision.Approve); assertTrue(f.writes.isEmpty())
            f.h.decide(f.row, observation, Decision.Reject)
            assertEquals(listOf(Triple("case-a", Decision.Reject, 2L)), f.writes)
        }
    }

    @Test fun caseUnknownSameVersionAllowsOnlyFreshExplicitDecisionWithoutAutoPost() {
        val f = CaseFixture(); f.start()
        f.reply = { _, _, _ -> ApiResult.Err(HttpKind.UNKNOWN, 0, null) }
        f.decide(Decision.Approve)
        assertEquals(CASE_SAME_VERSION, f.s.caseNotices["case-a"])
        assertTrue(f.s.ready(f.row)); assertEquals(1, f.writes.size)
        f.h.refresh(); f.h.load("case-a")
        assertEquals(1, f.writes.size)
        f.reply = { id, d, rev -> f.applied(id, d, rev) }
        f.decide(Decision.Reject)
        assertEquals(listOf(Triple("case-a", Decision.Approve, 2L), Triple("case-a", Decision.Reject, 2L)), f.writes)
        assertEquals("stopped", f.row.status)
    }

    @Test fun caseUnknownAfterAppliedWriteDoesNotReapply() {
        val f = CaseFixture(); f.start()
        val old = f.row; val observation = f.s.confirmed(old)
        f.reply = { id, d, rev -> f.applied(id, d, rev); ApiResult.Err(HttpKind.UNKNOWN, 0, null) }
        f.decide(Decision.Approve)
        assertEquals("completed", f.row.status); assertEquals(3L, f.row.revision)
        assertFalse(f.s.ready(f.row)); assertFalse(f.s.ready(old))
        f.h.decide(old, observation, Decision.Reject)
        f.decide(Decision.Reject)
        assertEquals(1, f.writes.size)
    }

    @Test fun caseUnknownWithoutReadbackStaysHeldUntilExplicitRefreshAndNewTap() {
        val f = CaseFixture(); f.start(); f.h.show("case-a")
        f.reply = { _, _, _ ->
            f.evidenceFailure = ApiResult.Err(HttpKind.UNKNOWN, 0, null)
            ApiResult.Err(HttpKind.UNKNOWN, 0, null)
        }
        f.decide(Decision.Approve)
        assertTrue("case-a" in f.s.held); assertFalse(f.s.ready(f.row))
        assertEquals(CASE_UNCONFIRMED, f.s.notice); assertEquals(1, f.writes.size)
        f.evidenceFailure = null
        f.h.refresh()
        assertEquals(CASE_SAME_VERSION, f.s.notice); assertTrue(f.s.ready(f.row))
        assertEquals(1, f.writes.size)
        f.reply = { id, d, rev -> f.applied(id, d, rev) }
        f.decide(Decision.Approve)
        assertEquals(2, f.writes.size); assertEquals("completed", f.row.status)
    }

    @Test fun caseConflictOldRowAndFailedOrMismatchedRereadsStayHeldUntilNewAlignedSnapshot() {
        val f = CaseFixture(); f.start(); f.h.show("case-a")
        val old = f.row; val shown = f.s.confirmed(old)
        f.reply = { _, _, _ -> ApiResult.Err(HttpKind.CONFLICT, 409, null) }
        f.decide(Decision.Approve)
        assertEquals(CASE_UNCONFIRMED, f.s.notice); assertFalse(f.s.ready(old))
        assertTrue("case-a" in f.s.held)
        f.boardFailure = ApiResult.Err(HttpKind.UNKNOWN, 0, null)
        f.h.refresh(); assertFalse(f.s.ready(old)); assertEquals(CASE_UNCONFIRMED, f.s.notice)
        f.boardFailure = null
        f.advance(4)
        f.evidenceFailure = ApiResult.Err(HttpKind.UNKNOWN, 0, null)
        f.h.refresh(); assertFalse(f.s.ready(f.row)); assertEquals(CASE_UNCONFIRMED, f.s.notice)
        f.evidenceFailure = null
        f.evidence["case-a"] = envelope(3, evidenceDto())
        f.h.refresh(); assertFalse(f.s.ready(f.row)); assertNull(f.s.confirmed(f.row))
        assertEquals(CASE_UNCONFIRMED, f.s.notice); assertTrue("case-a" in f.s.held)
        f.advance(4)
        f.h.refresh(); assertTrue(f.s.ready(f.row)); assertEquals(CASE_UPDATED, f.s.notice)
        assertEquals(4L, f.s.confirmed(f.row)?.revision)
        assertFalse(f.s.ready(old))
        f.h.decide(old, shown, Decision.Approve)
        assertEquals(1, f.writes.size)
        f.reply = { id, d, rev -> f.applied(id, d, rev) }
        f.decide(Decision.Approve)
        assertEquals(listOf(Triple("case-a", Decision.Approve, 2L), Triple("case-a", Decision.Approve, 4L)), f.writes)
    }

    @Test fun caseConflictCurrentRevisionIsFloorEvenForAnAlignedOlderPair() {
        val f = CaseFixture(); f.start(); f.h.show("case-a")
        val old = f.row; val shown = f.s.confirmed(old)
        f.reply = { _, _, _ ->
            f.advance(3)
            conflict(5)
        }
        f.decide(Decision.Approve)
        assertEquals(1, f.writes.size)
        assertEquals(3L, f.row.revision)
        assertEquals(5L, f.s.observedRevisions["case-a"])
        assertEquals(2L, f.s.rejectedThrough["case-a"])
        assertTrue("case-a" in f.s.held)
        assertEquals(CASE_UNCONFIRMED, f.s.caseNotices["case-a"])
        assertNull(f.s.confirmed(f.row)); assertFalse(f.s.ready(f.row))
        f.decide(Decision.Reject); assertEquals(1, f.writes.size)

        // Both directions of disagreement at/below the known 409 floor.
        f.advance(4); f.evidence["case-a"] = envelope(5, evidenceDto(head = 'b'))
        f.h.refresh()
        assertEquals(CASE_UNCONFIRMED, f.s.notice); assertFalse(f.s.ready(f.row))
        assertTrue("case-a" in f.s.held)
        f.advance(5); f.evidence["case-a"] = envelope(4, evidenceDto(head = 'c'))
        f.h.refresh()
        assertEquals(CASE_UNCONFIRMED, f.s.notice); assertFalse(f.s.ready(f.row))
        assertTrue("case-a" in f.s.held)

        f.advance(5)
        f.h.refresh()
        assertEquals(CASE_UPDATED, f.s.notice)
        assertEquals(5L, f.s.confirmed(f.row)?.revision)
        assertTrue(f.s.ready(f.row)); assertFalse("case-a" in f.s.held)
        f.h.decide(old, shown, Decision.Approve)
        assertEquals(1, f.writes.size)

        // A later lower aligned pair must not become actionable even after release.
        f.advance(4)
        f.h.refresh(); assertFalse(f.s.ready(f.row)); assertNull(f.s.confirmed(f.row))
        f.advance(5); f.h.refresh()
        f.reply = { id, d, rev -> f.applied(id, d, rev) }
        f.decide(Decision.Reject)
        assertEquals(listOf(Triple("case-a", Decision.Approve, 2L), Triple("case-a", Decision.Reject, 5L)), f.writes)
        assertEquals("stopped", f.row.status)
    }

    @Test fun caseConflictRevisionRequiresTheActualValidErrorEnvelope() {
        assertEquals(5L, conflict(5).caseConflictRevision())
        assertEquals(1L, conflict(1).caseConflictRevision())
        assertEquals(9_007_199_254_740_991L, conflict(9_007_199_254_740_991L).caseConflictRevision())
        assertEquals(5L, ApiResult.Err(HttpKind.CONFLICT, 409,
            """{ "current_revision": 5, "error": "revision_conflict" }""").caseConflictRevision())
        for (bad in listOf(null, "not json", "[]", "{}",
            """{"error":"revision_conflict","current_revision":"5"}""",
            """{"error":"revision_conflict","current_revision":2.5}""",
            """{"error":"revision_conflict","current_revision":05}""",
            """{"error":"revision_conflict","current_revision":5e}""",
            """{"error":"revision_conflict","current_revision":5e+}""",
            """{"error":"revision_conflict","current_revision":0999999999}""",
            """{"error":"revision_conflict","current_revision":5.0}""",
            """{"error":"revision_conflict","current_revision":5e0}""",
            """{"error":"revision_conflict","current_revision":+5}""",
            """{"error":"revision_conflict","current_revision":null}""",
            """{"error":"revision_conflict","current_revision":0}""",
            """{"error":"revision_conflict","current_revision":-1}""",
            """{"error":"revision_conflict","current_revision":9007199254740992}""",
            """{"error":"other_conflict","current_revision":5}""")) {
            assertNull(ApiResult.Err(HttpKind.CONFLICT, 409, bad).caseConflictRevision())
        }
        assertNull(ApiResult.Err(HttpKind.UNKNOWN, 500, conflict(5).rawBody).caseConflictRevision())
        assertNull(ApiResult.Err(HttpKind.UNKNOWN, 409, conflict(5).rawBody).caseConflictRevision())
        assertNull(ApiResult.Err(HttpKind.CONFLICT, 400, conflict(5).rawBody).caseConflictRevision())
    }

    @Test fun caseMalformedConflictCannotCreateAnObservedFloorAndStillRejectsSentRevision() {
        val f = CaseFixture(); f.start(); f.h.show("case-a")
        val old = f.row; val shown = f.s.confirmed(old)
        f.reply = { _, _, _ -> ApiResult.Err(HttpKind.CONFLICT, 409,
            """{"error":"revision_conflict","current_revision":0999999999}""") }
        f.decide(Decision.Approve)
        assertEquals(2L, f.s.observedRevisions["case-a"])
        assertEquals(2L, f.s.rejectedThrough["case-a"])
        assertTrue("case-a" in f.s.held)
        assertEquals(CASE_UNCONFIRMED, f.s.caseNotices["case-a"])
        assertFalse(f.s.ready(f.row))
        f.h.decide(old, shown, Decision.Reject)
        f.decide(Decision.Reject)
        assertEquals(listOf(Triple("case-a", Decision.Approve, 2L)), f.writes)

        f.advance(3)
        f.h.refresh()
        assertEquals(3L, f.s.observedRevisions["case-a"])
        assertEquals(2L, f.s.rejectedThrough["case-a"])
        assertEquals(CASE_UPDATED, f.s.notice)
        assertFalse("case-a" in f.s.held)
        assertTrue(f.s.ready(f.row))
        assertEquals(3L, f.s.confirmed(f.row)?.revision)
        f.h.decide(old, shown, Decision.Reject)
        assertEquals(1, f.writes.size)
        f.reply = { id, d, rev -> f.applied(id, d, rev) }
        f.decide(Decision.Reject)
        assertEquals(listOf(Triple("case-a", Decision.Approve, 2L), Triple("case-a", Decision.Reject, 3L)), f.writes)
        assertEquals("stopped", f.row.status)
    }

    @Test fun caseMultiplePersistentMismatchesUseOneLocalRetryEachWithoutDisablingHealthyCase() {
        val f = CaseFixture()
        f.serverRows = listOf(WireCase(), WireCase("case-b", revision = 3), WireCase("case-c"))
        f.evidence["case-a"] = envelope(3, evidenceDto())
        f.evidence["case-b"] = envelope(2, evidenceDto(case = "case-b"))
        f.evidence["case-c"] = envelope(2, evidenceDto(case = "case-c"))
        f.h.refresh(); f.h.load("case-c")
        val token = f.s.epoch
        val good = f.s.rows.single { it.id == "case-c" }
        val goodPack = f.s.confirmed(good)
        assertNotNull(goodPack); assertTrue(f.s.ready(good))

        val gate = CompletableDeferred<Unit>()
        f.boardAwait = { gate.await() }
        f.h.load("case-a") // mismatch, local board retry now suspended
        f.h.load("case-b") // mismatch, own finite retry queued
        assertEquals(setOf("case-a", "case-b"), f.s.failed)
        assertEquals(setOf("case-a", "case-b"), f.s.autoRetried)
        assertEquals(goodPack, f.s.confirmed(good)); assertTrue(f.s.ready(good))
        assertFalse(f.s.loading); assertFalse(f.s.stale)

        // Simulate card/detail effects firing repeatedly, including while waiting.
        repeat(6) { f.s.visibleRows.forEach { f.h.load(it.id) } }
        gate.complete(Unit)
        repeat(6) { f.s.visibleRows.forEach { f.h.load(it.id) } }
        assertEquals(token, f.s.epoch)
        assertEquals(setOf("case-a", "case-b"), f.s.failed)
        assertEquals(setOf("case-a", "case-b"), f.s.autoRetried)
        for (bad in f.s.rows.filter { it.id != good.id }) {
            assertNull(f.s.confirmed(bad)); assertFalse(f.s.ready(bad))
        }
        assertEquals(goodPack, f.s.confirmed(good)); assertTrue(f.s.ready(good))
        assertEquals(3, f.gets.count { it == "/api/v1/board" })
        assertEquals(2, f.gets.count { it == "/api/v1/cases/case-a/evidences" })
        assertEquals(2, f.gets.count { it == "/api/v1/cases/case-b/evidences" })
        assertEquals(1, f.gets.count { it == "/api/v1/cases/case-c/evidences" })
        assertEquals(8, f.gets.size); assertTrue(f.writes.isEmpty())

        // A user-initiated refresh is a new cycle, not blocked by spent budgets.
        f.h.show("case-a")
        f.serverRows = f.serverRows.map { if (it.id == "case-c") it else it.copy(revision = 4) }
        f.evidence["case-a"] = envelope(4, evidenceDto())
        f.evidence["case-b"] = envelope(4, evidenceDto(case = "case-b"))
        f.h.refresh(); f.s.visibleRows.forEach { f.h.load(it.id) }
        assertTrue(f.s.rows.all { f.s.ready(it) })
        assertTrue(f.s.failed.isEmpty()); assertTrue(f.s.autoRetried.isEmpty())
        assertEquals(4, f.gets.count { it == "/api/v1/board" })
        assertEquals(12, f.gets.size); assertTrue(f.writes.isEmpty())
        f.decide(Decision.Approve)
        assertEquals(listOf(Triple("case-a", Decision.Approve, 4L)), f.writes)
    }

    @Test fun caseLocalBoardRetryFailureDoesNotEraseAnotherFailureOrHealthyPair() {
        val f = CaseFixture()
        f.serverRows = listOf(WireCase(), WireCase("case-b"), WireCase("case-c"))
        f.evidence["case-a"] = envelope(3, evidenceDto())
        f.evidence["case-b"] = envelope(3, evidenceDto(case = "case-b"))
        f.evidence["case-c"] = envelope(2, evidenceDto(case = "case-c"))
        f.h.refresh(); f.h.load("case-c")
        val healthy = f.s.rows.single { it.id == "case-c" }
        f.boardFailure = ApiResult.Err(HttpKind.UNKNOWN, 0, null)
        f.h.load("case-a")
        assertTrue(f.s.ready(healthy)); assertFalse(f.s.stale)
        assertTrue("case-a" in f.s.failed)
        f.boardFailure = null
        f.h.load("case-b")
        repeat(6) { f.s.visibleRows.forEach { f.h.load(it.id) } }
        assertEquals(setOf("case-a", "case-b"), f.s.failed)
        assertEquals(setOf("case-a", "case-b"), f.s.autoRetried)
        assertTrue(f.s.ready(healthy)); assertTrue(f.writes.isEmpty())
        assertEquals(3, f.gets.count { it == "/api/v1/board" })
        assertEquals(7, f.gets.size) // A's failed board reread cannot fetch a second pack
    }

    @Test fun caseHealthyDecisionInvalidatesAnotherCasesLateAutomaticRead() {
        val f = CaseFixture()
        f.serverRows = listOf(WireCase(), WireCase("case-c"))
        f.evidence["case-a"] = envelope(3, evidenceDto())
        f.evidence["case-c"] = envelope(2, evidenceDto(case = "case-c"))
        f.h.refresh(); f.h.load("case-c")
        val healthy = f.s.rows.single { it.id == "case-c" }
        val pack = f.s.confirmed(healthy)
        val gate = CompletableDeferred<Unit>()
        f.boardAwait = { gate.await() }
        f.h.load("case-a")
        assertTrue(f.s.ready(healthy))
        f.boardAwait = {} // The original board request is still suspended.
        f.h.decide(healthy, pack, Decision.Approve)
        assertEquals(listOf(Triple("case-c", Decision.Approve, 2L)), f.writes)
        assertEquals("completed", f.s.rows.single { it.id == "case-c" }.status)
        gate.complete(Unit)
        assertEquals("completed", f.s.rows.single { it.id == "case-c" }.status)
        assertTrue("case-a" in f.s.failed)
        assertEquals(1, f.gets.count { it == "/api/v1/cases/case-a/evidences" })
        assertEquals(1, f.writes.size)
    }

    @Test fun caseExplicitRefreshInvalidatesSuspendedLocalRetryAndStartsNewCycle() {
        val f = CaseFixture()
        f.evidence["case-a"] = envelope(3, evidenceDto())
        f.h.refresh()
        val gate = CompletableDeferred<Unit>()
        f.boardAwait = { gate.await() }
        f.h.show("case-a")
        assertTrue("case-a" in f.s.failed); assertTrue("case-a" in f.s.autoRetried)
        val token = f.s.epoch
        f.boardAwait = {}
        f.advance(4)
        f.h.refresh()
        assertTrue(f.s.epoch > token); assertTrue(f.s.ready(f.row))
        assertTrue(f.s.autoRetried.isEmpty()); assertTrue(f.s.failed.isEmpty())
        gate.complete(Unit)
        assertEquals(4L, f.s.confirmed(f.row)?.revision); assertTrue(f.s.ready(f.row))
        assertEquals(2, f.gets.count { it == "/api/v1/cases/case-a/evidences" })
        assertTrue(f.writes.isEmpty())
    }

    @Test fun caseLocalBoardRereadInvalidatesAnotherPairOnlyWhenItsRowReallyAdvances() {
        val f = CaseFixture()
        f.serverRows = listOf(WireCase(), WireCase("case-c"))
        f.evidence["case-a"] = envelope(3, evidenceDto())
        f.evidence["case-c"] = envelope(2, evidenceDto(case = "case-c"))
        f.h.refresh(); f.h.load("case-c")
        val oldGood = f.s.rows.single { it.id == "case-c" }
        val oldPack = f.s.confirmed(oldGood)
        assertTrue(f.s.ready(oldGood))
        f.serverRows = f.serverRows.map { if (it.id == "case-c") it.copy(revision = 4) else it }
        f.evidence["case-c"] = envelope(4, evidenceDto(case = "case-c"))
        f.h.load("case-a")
        val newGood = f.s.rows.single { it.id == "case-c" }
        assertEquals(4L, newGood.revision)
        assertFalse(f.s.ready(oldGood)); assertNull(f.s.confirmed(newGood))
        f.h.load("case-c")
        assertTrue(f.s.ready(newGood)); assertEquals(4L, f.s.confirmed(newGood)?.revision)
        f.h.decide(oldGood, oldPack, Decision.Approve)
        assertTrue(f.writes.isEmpty())
        repeat(6) { f.s.visibleRows.forEach { f.h.load(it.id) } }
        assertEquals(2, f.gets.count { it == "/api/v1/board" })
        assertTrue("case-a" in f.s.failed); assertTrue(f.s.ready(newGood))
    }

    @Test fun caseConflictDisappearanceIsNotUpdateAndOtherWaitingStateCannotDecide() {
        val f = CaseFixture(); f.start(); f.h.show("case-a")
        f.reply = { _, _, _ -> f.serverRows = emptyList(); ApiResult.Err(HttpKind.CONFLICT, 409, null) }
        f.decide(Decision.Approve)
        assertEquals("対象案件は一覧にありません", f.s.notice); assertNull(f.s.selected)
        assertEquals(1, f.writes.size)
        f.serverRows = listOf(WireCase(revision = 3, waiting = "member"))
        f.evidence["case-a"] = envelope(3, evidenceDto())
        f.h.refresh(); f.h.show("case-a")
        assertNotNull(f.s.confirmed(f.row)); assertFalse(f.s.ready(f.row))
        f.decide(Decision.Approve); assertEquals(1, f.writes.size)
    }
    private fun card(id: String, title: String = id) = Card(
        status = "running", status_label = "実行中", created_at = "2026-01-01T00:00:00Z",
        updated_at = "2026-01-01T00:00:00Z", card_type = "job", card_key = id,
        member_id = "member", group = "working", title = title, linked_tasks = emptyList(), related_notes = emptyList()
    )
    private fun page(cards: List<Card>, more: Boolean, next: String?) = CardsPage("member", "working", cards, more, next)

    @Test fun mergeRetainsExistingRowsAndFirstSeenOrder() {
        val a = card("a"); val b = card("b"); val c = card("c")
        assertEquals(listOf(a,b,c), mergeCards(listOf(a,a,b), listOf(card("b","changed"), c,c)))
        assertEquals(emptyList<Card>(), mergeCards(emptyList(), emptyList()))
    }
    @Test fun paginationRetainsOpaqueCursorAndStopsAtTerminalPage() {
        val start = slice(listOf(card("a")), true, "x+%/=")
        val second = extend(start, page(listOf(card("a"), card("b")), true, "next"), "x+%/=")
        assertEquals("next", second.next)
        assertEquals(setOf("x+%/="), second.used)
        val end = extend(second, page(listOf(card("b"), card("c")), false, null), "next")
        assertEquals(listOf("a","b","c"), end.cards.map { it.card_key })
        assertFalse(end.more); assertNull(end.next); assertFalse(end.invalid)
    }
    @Test fun refusesBrokenMissingOrRepeatedCursorWithoutLosingPriorRows() {
        val a = card("a")
        assertTrue(slice(listOf(a), true, "").invalid)
        assertTrue(slice(listOf(a), false, "unexpected").invalid)
        val start = slice(listOf(a), true, "1")
        val second = extend(start, page(emptyList(), true, "2"), "1")
        for (p in listOf(page(listOf(card("b")), true, "1"), page(emptyList(), true, null),
                         page(emptyList(), false, "3"), page(emptyList(), true, "2"))) {
            val refused = extend(second, p, "2")
            assertTrue(refused.invalid); assertEquals(listOf(a), refused.cards)
        }
    }
    @Test fun onlyApprovalWaitShowsApprovalAndReturnActions() {
        val wait = choices("waiting_approval", false)
        assertTrue(wait.approvalRow); assertTrue(wait.reject)
        assertFalse(wait.approve) // An origin message alone never authorizes approval.
        for (status in listOf("running", "queued", "manual_review", "handoff", "failed", "completed", "unknown")) {
            val other = choices(status, false)
            assertFalse(other.approvalRow); assertFalse(other.approve); assertFalse(other.reject)
        }
        assertTrue(choices("running", false).stop)
        assertFalse(choices("running", true).stop)
        assertFalse(choices("handoff", false).stop)
    }
    @Test fun conflictAndAmbiguousWritesRequireReadbackNotResend() {
        assertEquals(Disposition.Conflict, disposition(ApiResult.Err(HttpKind.CONFLICT, 409, null)))
        assertEquals(Disposition.Auth, disposition(ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null)))
        assertEquals(Disposition.Reconcile, disposition(ApiResult.Ok(Unit, 200)))
        for (kind in listOf(HttpKind.UNKNOWN, HttpKind.SERVER_ERROR, HttpKind.CLIENT_ERROR, HttpKind.FORBIDDEN)) {
            assertEquals(Disposition.Unknown, disposition(ApiResult.Err(kind, 0, null)))
        }
    }

    // No Android APIs, network or coroutine-test clock: Unconfined runs inline until the explicit
    // deferred. New scope + new holder + same guard models replacement while AppServices survives.
    private class Fixture(status: String = "waiting_approval") {
        val guard = BoardWriteGuard()
        val key = BoardWriteGuard.Key("project", "j")
        var latest = JobDetail(
            job = Job(id = "j", project_id = "project", status = status, status_label = status,
                job_type = "test", created_at = "v0", updated_at = "v1", timing = Timing(),
                cancel_requested = false),
            related_tasks = emptyList(), related_notes = emptyList(), arrival_history = emptyList(),
            successor_jobs = emptyList(),
        )
        var readFailure: ApiResult.Err? = null
        var reads = 0
        var expired = 0
        val writes = mutableListOf<Pair<Write, String?>>()
        var response: suspend () -> ApiResult<*> = { ApiResult.Ok(Unit, 200) }
        private val io = BoardIo(
            board = { ApiResult.Ok(Board(BoardProject("project", "p", "active"), "now", 0, columns = emptyList()), 200) },
            cards = { _, _, _, _ -> error("unexpected pagination") },
            detail = { reads++; readFailure ?: ApiResult.Ok(latest, 200) },
            reject = { _, op ->
                check(guard.current(key)?.requestId == op)
                writes.add(Write.Reject to op); response()
            },
            cancel = { _ ->
                check(guard.current(key)?.action == Write.Cancel)
                writes.add(Write.Cancel to null); response()
            },
        )
        fun holder(scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)) =
            BoardHolder(io, "project", guard, scope) { expired++ }.also { it.open("j") }
        fun update(transform: (Job) -> Job) { latest = latest.copy(job = transform(latest.job)) }
    }
    private fun BoardHolder.agreed() = flow.value.detail!!.job.target()

    @Test fun onlyVersionChangedShowsNewDetailAndRequiresAnotherConfirmation() {
        val f = Fixture(); val h = f.holder()
        val agreed = h.agreed(); f.update { it.copy(updated_at = "v2") }
        h.perform(agreed, Write.Reject)
        assertEquals(2, f.reads); assertTrue(f.writes.isEmpty())
        assertEquals("v2", h.agreed().version); assertNotNull(h.flow.value.notice)
        h.perform(agreed, Write.Reject); assertTrue(f.writes.isEmpty())
        h.perform(h.agreed(), Write.Reject)
        assertEquals(1, f.writes.size)
    }
    @Test fun alreadyRequestedStopEvenWithUnchangedVersionCannotSend() {
        val f = Fixture("running"); val h = f.holder(); val agreed = h.agreed()
        f.update { it.copy(cancel_requested = true) }
        h.perform(agreed, Write.Cancel)
        assertTrue(f.writes.isEmpty()); assertTrue(h.agreed().cancelRequested)
        assertFalse(choices(h.agreed().status, h.agreed().cancelRequested).stop)
    }
    @Test fun authFailureOnPreflightExpiresWithoutMarkOrPost() {
        val f = Fixture(); val h = f.holder(); val agreed = h.agreed()
        f.readFailure = ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null)
        h.perform(agreed, Write.Reject)
        assertEquals(2, f.reads); assertEquals(1, f.expired); assertTrue(h.flow.value.expired)
        assertTrue(f.writes.isEmpty()); assertNull(f.guard.current(f.key))
    }
    @Test fun failedFetchAndForeignIdOrProjectDoNotExposeOrWrite() {
        for (branch in 0..2) {
            val f = Fixture(); val h = f.holder(); val agreed = h.agreed()
            when (branch) {
                0 -> f.readFailure = ApiResult.Err(HttpKind.UNKNOWN, 0, null)
                1 -> f.update { it.copy(id = "other") }
                2 -> f.update { it.copy(project_id = "other") }
            }
            h.perform(agreed, Write.Reject)
            assertTrue(f.writes.isEmpty()); assertNull(h.flow.value.detail)
            assertNotNull(h.flow.value.detailError); assertFalse(h.flow.value.writing)
        }
    }
    @Test fun differentStatusWithoutVersionChangeAlsoRequiresNewConfirmation() {
        val f = Fixture(); val h = f.holder(); val agreed = h.agreed()
        f.update { it.copy(status = "running") }; h.perform(agreed, Write.Reject)
        assertTrue(f.writes.isEmpty()); assertEquals("running", h.agreed().status)
    }
    @Test fun unchangedDetailSendsOnceAfterPreflightOnBothRoutes() {
        for (action in listOf(Write.Reject, Write.Cancel)) {
            val f = Fixture(if (action == Write.Reject) "waiting_approval" else "running")
            f.response = {
                assertEquals(2, f.reads); assertEquals(action, f.guard.current(f.key)?.action)
                ApiResult.Ok(Unit, 200)
            }
            val h = f.holder(); h.perform(h.agreed(), action)
            assertEquals(listOf(action), f.writes.map { it.first })
            assertEquals(3, f.reads); assertNull(f.guard.current(f.key)); assertFalse(h.flow.value.writing)
        }
    }
    @Test fun lostResponseRetainsRequestIdAndDoesNotResendAfterRecreation() {
        val f = Fixture(); f.response = { ApiResult.Err(HttpKind.UNKNOWN, 0, null) }
        val s = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val first = f.holder(s); first.perform(first.agreed(), Write.Reject)
        val op = f.writes.single().second!!; s.cancel()
        val next = f.holder(); next.perform(next.agreed(), Write.Reject)
        f.update { it.copy(updated_at = "v2") }; next.reread(); next.perform(next.agreed(), Write.Reject)
        assertEquals(op, f.guard.current(f.key)?.requestId); assertEquals(1, f.writes.size)
        f.update { it.copy(status = "completed", updated_at = "v3") }; next.reread()
        assertEquals("completed", next.agreed().status); assertNull(f.guard.current(f.key))
        assertEquals(1, f.writes.size)
    }
    @Test fun destructionAfterDispatchBeforeReplyLeavesGuardForNextHolder() {
        val f = Fixture(); val reply = CompletableDeferred<ApiResult<*>>()
        f.response = { reply.await() }
        val s = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val outgoing = f.holder(s); outgoing.perform(outgoing.agreed(), Write.Reject)
        val op = f.writes.single().second!!
        // A different holder already sees the in-flight entry, before the first scope dies.
        val overlapping = f.holder(); overlapping.perform(overlapping.agreed(), Write.Reject)
        assertEquals(false, f.guard.current(f.key)?.awaitingEvidence); s.cancel()
        val next = f.holder(); next.perform(next.agreed(), Write.Reject)
        assertEquals(true, f.guard.current(f.key)?.awaitingEvidence)
        assertEquals(op, f.guard.current(f.key)?.requestId); assertEquals(1, f.writes.size)
        reply.complete(ApiResult.Ok(Unit, 200))
        assertEquals(op, f.guard.current(f.key)?.requestId)
    }
    @Test fun unknownCancelSurvivesStatusChangeAndBlocksRejectFromReplacementHolder() {
        val f = Fixture("running")
        f.response = { ApiResult.Err(HttpKind.UNKNOWN, 0, null) }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val first = f.holder(scope)
        first.perform(first.agreed(), Write.Cancel)
        val pending = requireNotNull(f.guard.current(f.key))
        assertEquals(Write.Cancel, pending.action)
        assertTrue(pending.awaitingEvidence)
        assertEquals(listOf(Write.Cancel), f.writes.map { it.first })
        scope.cancel()

        f.update { it.copy(status = "waiting_approval", updated_at = "v2") }
        val next = f.holder() // open() reads canonical detail with the same process guard
        val target = next.agreed()
        assertEquals("waiting_approval", target.status)
        assertFalse(target.cancelRequested)
        assertTrue(choices(target.status, target.cancelRequested).reject)
        val writesBefore = f.writes.size
        next.perform(target, Write.Reject)
        assertEquals(0, f.writes.size - writesBefore)
        assertSame(pending, f.guard.current(f.key))

        f.update { it.copy(cancel_requested = true) }
        next.reread()
        assertTrue(next.agreed().cancelRequested)
        assertNull(f.guard.current(f.key))
        assertEquals(0, f.writes.size - writesBefore) // confirmation itself never retries
        f.response = { ApiResult.Ok(Unit, 200) }
        next.perform(next.agreed(), Write.Reject) // only a new explicit confirmation writes
        assertEquals(listOf(Write.Cancel, Write.Reject), f.writes.map { it.first })
    }
    @Test fun conflictStaysLockedUntilConfirmedStopEvenWithSameRunningStatus() {
        val f = Fixture("running"); f.response = { ApiResult.Err(HttpKind.CONFLICT, 409, null) }
        val h = f.holder(); h.perform(h.agreed(), Write.Cancel)
        val next = f.holder(); next.perform(next.agreed(), Write.Cancel)
        assertNotNull(f.guard.current(f.key)); assertEquals(1, f.writes.size)
        f.update { it.copy(cancel_requested = true) }; next.reread()
        assertTrue(next.agreed().cancelRequested); assertNull(f.guard.current(f.key))
        assertEquals(1, f.writes.size)
    }
    @Test fun staleReadAndOverlappingPreflightCannotSettleOrSendNewAttempt() {
        val g = BoardWriteGuard(); val k = BoardWriteGuard.Key("p", "j")
        val t = Target("j", "p", "1", "running", false)
        val ep = g.ifIdle(k)!!; val e = g.begin(k, ep, t, Write.Cancel)!!
        g.awaitEvidence(e); g.reconcile(e, t.copy(cancelRequested = true))
        assertNotNull(g.current(k)) // observed before outcome became unknown
        val waiting = g.current(k)!!
        g.reconcile(waiting, t.copy(project = "elsewhere", cancelRequested = true))
        assertSame(waiting, g.current(k))
        g.reconcile(waiting, t.copy(cancelRequested = true)); assertNull(g.current(k))
        assertNull(g.begin(k, ep, t, Write.Cancel)) // stale preflight from before e started
        val newer = g.begin(k, g.ifIdle(k)!!, t, Write.Cancel)!!
        g.reconcile(waiting, t.copy(cancelRequested = true)); assertSame(newer, g.current(k))
    }
}
