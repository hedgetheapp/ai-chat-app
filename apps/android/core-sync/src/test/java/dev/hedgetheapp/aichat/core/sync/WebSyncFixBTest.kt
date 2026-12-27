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
        val dials = mutableListOf<Long>()
        var stops = 0
        var retries = 0
        var socketEvents = 0
        private var socketEpoch: Long? = null

        fun start(): Long = checkNotNull(gate.begin())

        // One desired subscription in this fake. Use the same resume choreography
        // as the client: release transport, then invoke the typed check (never dial).
        fun reauthenticate(): Long {
            var check: Long? = null
            gate.resume(resetTransport = { socketEpoch = null }, recheck = { check = start() })
            return checkNotNull(check)
        }

        fun finish(epoch: Long, response: ApiResult<Session?>) {
            gate.finish(epoch, sessionDecision(response) { it.user != null },
                connect = { socketEpoch = it; dials.add(it) },
                stop = { stops++ }, retry = { retries++ })
        }

        fun callback(epoch: Long, failure: Int? = null, sameSocket: Boolean = socketEpoch == epoch) {
            gate.socketEvent(epoch, sameSocket, failure) {
                socketEvents++
                if (failure != null) {
                    socketEpoch = null
                    if (gate.stopped) stops++ else retries++
                }
            }
        }
    }

    private val valid: ApiResult<Session?> = ApiResult.Ok(Session("fixture"), 200)
    private val denied = listOf<ApiResult<Session?>>(
        ApiResult.Ok(null, 200), ApiResult.Ok(Session(null), 200),
        ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null),
        ApiResult.Err(HttpKind.FORBIDDEN, 403, null)
    )

    @Test fun nullOrDeniedStopsUntilExplicitRecoveryWhichAlsoRequiresAValidSession() {
        for (response in denied) {
            val h = AuthHarness()
            val first = h.start()
            assertNull(h.gate.begin())
            h.finish(first, response)
            assertTrue(h.gate.stopped)
            assertNull(h.gate.begin())
            assertTrue(h.dials.isEmpty())
            assertEquals(0, h.retries)
            assertEquals(1, h.stops)

            val second = h.reauthenticate()
            assertTrue(second > first)
            assertFalse(h.gate.stopped)
            assertTrue(h.dials.isEmpty())
            h.finish(second, ApiResult.Ok(null, 200))
            assertTrue(h.gate.stopped)
            assertNull(h.gate.begin())
            assertEquals(2, h.stops)
            val third = h.reauthenticate()
            assertTrue(third > second)
            h.finish(third, valid)
            assertEquals(listOf(third), h.dials)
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
            h.finish(h.start(), response)
            assertFalse(h.gate.stopped)
        }
        assertTrue(h.dials.isEmpty())
        assertEquals(0, h.stops)
        assertEquals(3, h.retries)
        val current = h.start()
        h.finish(current, valid)
        assertEquals(listOf(current), h.dials)
    }

    @Test fun lateCheckCannotStopConnectRetryOrReleaseTheNewCheck() {
        val retry: ApiResult<Session?> = ApiResult.Err(HttpKind.SERVER_ERROR, 503, null)
        for (response in denied + listOf(valid, retry)) {
            val h = AuthHarness()
            val old = h.start()
            val current = h.reauthenticate() // old HTTP request still in flight
            assertTrue(current > old)
            h.finish(old, response)
            assertFalse(h.gate.stopped)
            assertNull(h.gate.begin()) // current check is still pending
            assertTrue(h.dials.isEmpty())
            assertEquals(0, h.stops)
            assertEquals(0, h.retries)
            h.finish(current, valid)
            assertEquals(listOf(current), h.dials)
        }
    }

    @Test fun staleHandshakeCannotStopOrOpenNewTransportButCurrentRefusalStillStops() {
        for (status in listOf(401, 403)) {
            val h = AuthHarness()
            val old = h.start()
            h.finish(old, valid)
            val current = h.reauthenticate() // old upgrade has not completed
            assertTrue(current > old)
            h.callback(old, status)
            assertFalse(h.gate.stopped)
            assertEquals(listOf(old), h.dials)
            assertNull(h.gate.begin()) // a new check, not an unverified replacement socket
            h.finish(current, valid)

            // Isolate the epoch guard from the socket-identity guard on late open/refusal.
            h.callback(old, sameSocket = true)
            h.callback(old, status, sameSocket = true)
            h.callback(current, status, sameSocket = false)
            assertFalse(h.gate.stopped)
            assertEquals(0, h.socketEvents)
            assertEquals(0, h.stops)
            assertEquals(0, h.retries)
            assertEquals(listOf(old, current), h.dials)

            h.callback(current, status)
            assertTrue(h.gate.stopped)
            assertNull(h.gate.begin())
            assertEquals(1, h.socketEvents)
            assertEquals(1, h.stops)
            assertEquals(0, h.retries)
            val recovered = h.reauthenticate()
            assertEquals(listOf(old, current), h.dials)
            h.finish(recovered, valid)
            h.callback(recovered)
            assertFalse(h.gate.stopped)
            assertEquals(listOf(old, current, recovered), h.dials)
            assertEquals(2, h.socketEvents)
        }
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
