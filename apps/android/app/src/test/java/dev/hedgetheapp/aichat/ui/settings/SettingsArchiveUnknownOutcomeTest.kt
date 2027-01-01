package dev.hedgetheapp.aichat.ui.settings

import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import org.junit.Assert.*
import org.junit.Test

/**
 * Round-3 regression (additional mandatory, settings detail): a
 * cancel POST whose outcome is UNKNOWN - no response at all, or a
 * server error - must not be folded into "nothing changed". The stop
 * may already be in progress on the server, so the current owner's
 * verified protection list / member version is invalidated and the
 * confirmation stays blocked until a fresh recheck completes. The
 * job is NOT promoted to an accepted stop (pendingStopJobIds) on a
 * guess, no read is started for the closed old owner, and the stop
 * is never re-sent automatically. A definitive refusal (4xx) and a
 * preflight failure (the POST was never sent) keep the old
 * release-only behaviour.
 */
class SettingsArchiveUnknownOutcomeTest {
    private val tracker = ArchiveVerificationStore().trackerFor("member")
    private val empty = ProtectionDto(0, 0, emptyList())
    private val working = ProtectionDto(0, 1, listOf(
        ProtectionJobDto("j", "job", "member", null, "running", "t", null),
    ))

    private inner class Dialog {
        val session = Any()
        var read = 0L
        var requests = 0
        var version: String? = null
        var listLoaded = false

        fun open() {
            tracker.openConfirmation(session) { reload() }
            reload()
        }

        fun reload() {
            val token = tracker.beginProtectionRead(session) ?: return
            read = token
            requests++
            version = null
            listLoaded = false
        }

        fun listReply(token: Long, body: ProtectionDto): Long? {
            if (!tracker.acceptsProtection(session, token)) return null
            listLoaded = true
            return if (tracker.onProtectionLoaded(body)) tracker.beginCheckedMemberRead(session) else null
        }

        fun memberReply(token: Long, value: String) {
            if (!tracker.acceptsMember(session, token)) return
            version = value
            tracker.onMemberLoaded()
        }

        fun canConfirm() = tracker.owns(session) && canConfirmMemberArchive(
            restoring = false, protectionLoaded = listLoaded,
            targetVerified = version != null && !tracker.needsMemberRefresh,
            cancelling = tracker.cancellingJobIds.isNotEmpty(),
        )

        fun close() = tracker.closeConfirmation(session)
    }

    private fun unknownFailed() = JobCancelOutcome.Failed(
        ApiResult.Err(HttpKind.UNKNOWN, -1, null),
    )

    @Test fun unknownOutcomeAfterReeditInvalidatesVerifiedVersionUntilRecheckCompletes() {
        val a = Dialog().apply { open(); listReply(read, working) }
        assertTrue(tracker.beginCancel(a.session, "j"))
        a.close()
        // B re-edits the same member and verifies the pre-stop
        // version v1 while A's POST is still in flight.
        val b = Dialog().apply { open() }
        val bMember = b.listReply(b.read, working)!!
        b.memberReply(bMember, "v1")
        assertFalse(b.canConfirm()) // still suppressed by the in-flight cancel

        val unknown = unknownFailed()
        assertTrue(unknown.outcomeUnknown)
        assertFalse(unknown.statusChangedOnPost)
        tracker.finishCancel("j", unknown)

        // Not an accepted stop, and no longer "in flight" either.
        assertTrue(tracker.pendingStopJobIds.isEmpty())
        assertTrue(tracker.cancellingJobIds.isEmpty())
        // B's verified v1 is invalidated; the recheck went to B only.
        assertTrue(tracker.needsMemberRefresh)
        assertEquals(1, a.requests)
        assertEquals(2, b.requests)
        assertNull(b.version)
        assertFalse(b.listLoaded)
        assertFalse(b.canConfirm())
        // The member reply B had in flight from before is now stale.
        b.memberReply(bMember, "stale")
        assertNull(b.version)
        // Only after a fresh protection + member read may B confirm,
        // and then on the freshly read version.
        val fresh = b.listReply(b.read, working)!!
        b.memberReply(fresh, "v2")
        assertTrue(b.canConfirm())
        assertEquals("v2", b.version)
    }

    @Test fun unknownOutcomeOnSameScreenRequiresRecheckBeforeConfirm() {
        val d = Dialog().apply { open(); memberReply(listReply(read, working)!!, "v1") }
        assertTrue(d.canConfirm())
        assertTrue(tracker.beginCancel(d.session, "j"))
        assertFalse(d.canConfirm())
        val serverError = JobCancelOutcome.Failed(
            ApiResult.Err(HttpKind.SERVER_ERROR, 500, "{}"),
        )
        assertTrue(serverError.outcomeUnknown)
        tracker.finishCancel("j", serverError)
        assertTrue(tracker.pendingStopJobIds.isEmpty())
        assertTrue(tracker.needsMemberRefresh)
        assertEquals(2, d.requests) // the recheck was handed to this owner
        assertNull(d.version)
        assertFalse(d.canConfirm())
        // The recheck's protection GET fails (no reply is delivered);
        // the visible retry still reaches the latest version.
        d.reload()
        assertEquals(3, d.requests)
        d.memberReply(d.listReply(d.read, empty)!!, "v2")
        assertTrue(d.canConfirm())
        assertEquals("v2", d.version)
    }

    @Test fun definitiveRefusalAndPreflightReleaseCancelWithoutInvalidating() {
        val d = Dialog().apply { open(); memberReply(listReply(read, working)!!, "v1") }
        assertTrue(d.canConfirm())
        assertTrue(tracker.beginCancel(d.session, "j"))
        // A 4xx answer is a definitive refusal: the server did not
        // apply the cancel, so the verified version stays valid.
        val refused = JobCancelOutcome.Failed(
            ApiResult.Err(HttpKind.CLIENT_ERROR, 400, """{"error":"bad_request"}"""),
        )
        assertFalse(refused.outcomeUnknown)
        assertFalse(refused.statusChangedOnPost)
        tracker.finishCancel("j", refused)
        assertTrue(tracker.cancellingJobIds.isEmpty())
        assertFalse(tracker.needsMemberRefresh)
        assertEquals(1, d.requests) // no recheck was started
        assertTrue(d.canConfirm())
        assertEquals("v1", d.version)

        // A preflight failure never sent the POST at all - even with
        // a transport-kind error it is release-only, never "unknown
        // outcome".
        assertTrue(tracker.beginCancel(d.session, "j"))
        tracker.finishCancel(
            "j",
            JobCancelOutcome.PreflightFailed(ApiResult.Err(HttpKind.UNKNOWN, -1, null)),
        )
        assertTrue(tracker.cancellingJobIds.isEmpty())
        assertFalse(tracker.needsMemberRefresh)
        assertEquals(1, d.requests)
        assertTrue(d.canConfirm())
    }
}
