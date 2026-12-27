package dev.hedgetheapp.aichat.core.sync

import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import org.junit.Assert.*
import org.junit.Test

// JVM-only. These are the policy and socket-scoped ledger called by WebSyncClient;
// the handlers below record a dial, a scheduled retry, or a refetch hint, not I/O.
class WebSyncFixBTest {
    private data class Session(val user: String?)
    private class AuthHarness {
        val gate = WebSyncSessionGate()
        var connects = 0
        var stops = 0
        var retries = 0
        fun finish(response: ApiResult<Session?>) {
            gate.finish(sessionDecision(response) { it.user != null },
                connect = { connects++ }, stop = { stops++ }, retry = { retries++ })
        }
    }

    @Test fun nullOrDeniedStopsUntilExplicitRecoveryWhichAlsoRequiresAValidSession() {
        val denied = listOf<ApiResult<Session?>>(
            ApiResult.Ok(null, 200), ApiResult.Ok(Session(null), 200),
            ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null),
            ApiResult.Err(HttpKind.FORBIDDEN, 403, null)
        )
        for (response in denied) {
            val h = AuthHarness()
            assertTrue(h.gate.begin())
            assertFalse(h.gate.begin()) // a second subscriber cannot launch a parallel check
            h.finish(response)
            assertTrue(h.gate.stopped)
            assertFalse(h.gate.begin())
            assertEquals(0, h.connects)
            assertEquals(0, h.retries)
            assertEquals(1, h.stops)

            assertTrue(h.gate.resume())
            assertTrue(h.gate.begin())
            h.finish(ApiResult.Ok(null, 200))
            assertFalse(h.gate.begin())
            assertEquals(0, h.connects)
            assertTrue(h.gate.resume())
            assertTrue(h.gate.begin())
            h.finish(ApiResult.Ok(Session("fixture"), 200))
            assertEquals(1, h.connects)
            assertEquals(0, h.retries)
        }
    }

    @Test fun unverifiedOnlySchedulesARetryAndNeverDials() {
        val h = AuthHarness()
        for (response in listOf(
            ApiResult.Err(HttpKind.RATE_LIMITED, 429, null),
            ApiResult.Err(HttpKind.UNKNOWN, 200, null), // TypedSessionApi conversion failure
            ApiResult.Err(HttpKind.SERVER_ERROR, 503, null)
        )) {
            assertTrue(h.gate.begin())
            h.finish(response)
            assertFalse(h.gate.stopped)
        }
        assertEquals(0, h.connects)
        assertEquals(0, h.stops)
        assertEquals(3, h.retries)
        assertTrue(h.gate.begin())
        h.finish(ApiResult.Ok(Session("fixture"), 200))
        assertEquals(1, h.connects)
    }

    private class SubHarness {
        val ledger = WebSyncSubscriptions()
        val events = mutableListOf<String>()
        val repairs = mutableListOf<String>()
        val cancelled = mutableListOf<String>()
        fun ack(req: String?, id: String, vararg snapshot: String) {
            ledger.acknowledge(req, id, snapshot.asList(),
                cancelTimer = { cancelled.add(it) },
                health = { cid, state -> events.add("$cid:$state") },
                repair = { cid ->
                    repairs.add(cid)
                    assertTrue(ledger.start(cid, "repair-" + cid))
                })
        }
        fun changed(id: String) {
            if (ledger.acceptsChanged(id)) events.add(id + ":changed")
        }
    }

    @Test fun sequentialAcksKeepTheOriginalBRequestAndSignalCatchUpForEarlierChanges() {
        val h = SubHarness()
        assertTrue(h.ledger.start("A", "a1"))
        assertTrue(h.ledger.start("B", "b1"))
        h.ack("a1", "A", "A")
        h.changed("A")
        h.changed("B") // not yet confirmed; the HEALTHY hint will request a refetch
        assertTrue(h.ledger.isPending("B", "b1"))
        assertFalse(h.ledger.start("B", "duplicate"))
        assertEquals(listOf("A"), h.cancelled)
        h.ack("b1", "B", "A", "B")
        h.changed("B")
        assertEquals(listOf("A:HEALTHY", "A:changed", "B:HEALTHY", "B:changed"), h.events)
        assertEquals(listOf("A", "B"), h.cancelled)
        assertTrue(h.repairs.isEmpty())
    }

    @Test fun snapshotCannotConfirmAPendingPeerAndUnknownAcksCannotMutateIt() {
        val h = SubHarness()
        h.ledger.start("A", "a1")
        h.ledger.start("B", "b1")
        h.ack("a1", "A", "A", "B")
        h.changed("B")
        h.ack("a1", "B", "B")
        h.ack(null, "B", "B")
        h.ack("b1", "A", "A")
        assertTrue(h.ledger.isPending("B", "b1"))
        assertTrue(h.ledger.acceptsChanged("A"))
        assertEquals(listOf("A:HEALTHY"), h.events)
    }

    @Test fun missingConfirmedGetsOneRepairAndRepeatedOmissionCannotLoop() {
        val h = SubHarness()
        h.ledger.start("A", "a1")
        h.ledger.start("B", "b1")
        h.ack("a1", "A", "A")
        h.ack("b1", "B", "B")
        h.changed("A")
        assertEquals(listOf("A:HEALTHY", "B:HEALTHY", "A:DEGRADED"), h.events)
        assertTrue(h.ledger.isPending("A", "repair-A"))
        h.ack("repair-A", "A", "B") // own ACK omits A again
        repeat(10) { h.ack("repair-A", "A", "B") }
        assertEquals(listOf("A"), h.repairs)
        assertFalse(h.ledger.isPending("A", "repair-A"))
        assertFalse(h.ledger.acceptsChanged("A"))
        assertTrue(h.ledger.acceptsChanged("B"))
    }

    @Test fun successfulRepairRestoresHealthyWithoutResettingBudgetOnTheSameSocket() {
        val h = SubHarness()
        h.ledger.start("A", "a1")
        h.ack("a1", "A")  // own first ACK omits A
        h.ack("repair-A", "A", "A")
        h.changed("A")
        h.ledger.start("B", "b1")
        h.ack("b1", "B", "B")
        assertEquals(listOf("A:DEGRADED", "A:HEALTHY", "A:changed", "B:HEALTHY", "A:DEGRADED"), h.events)
        assertEquals(listOf("A"), h.repairs)
    }

    @Test fun staleAfterUnsubscribeErrorOrSocketReplacementCannotConfirm() {
        val h = SubHarness()
        h.ledger.start("A", "old")
        h.ledger.forget("A")
        h.ledger.start("A", "current")
        h.ack("old", "A", "A")
        assertNull(h.ledger.error("old"))
        assertEquals("A", h.ledger.error("current"))
        h.ack("current", "A", "A")
        h.ledger.start("B", "before-reconnect")
        h.ledger.clear()
        h.ledger.start("B", "after-reconnect")
        h.ack("before-reconnect", "B", "B")
        assertTrue(h.events.isEmpty())
        h.ack("after-reconnect", "B", "B")
        assertEquals(listOf("B:HEALTHY"), h.events)
    }
}
