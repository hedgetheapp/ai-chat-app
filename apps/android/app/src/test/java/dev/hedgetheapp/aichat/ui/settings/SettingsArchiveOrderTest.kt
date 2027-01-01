package dev.hedgetheapp.aichat.ui.settings

import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import org.junit.Assert.*
import org.junit.Test

/** Drive the production confirmation gates; explicitly deliver each GET in the chosen order. */
class SettingsArchiveOrderTest {
    private val tracker = ArchiveVerificationStore().trackerFor("member")
    private val accepted = JobCancelOutcome.Sent(CancelJobReceiptDto("running", true))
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

    @Test fun pendingStopSurvivesReeditThenLateReceiptRequiresPostStopVersion() {
        val a = Dialog().apply { open(); listReply(read, working) }
        assertTrue(tracker.beginCancel(a.session, "j"))
        a.close()
        val b = Dialog().apply { open(); memberReply(listReply(read, working)!!, "v1") }
        assertFalse(b.canConfirm())
        assertFalse(tracker.beginCancel(b.session, "j"))
        tracker.finishCancel("j", accepted)
        assertFalse(b.canConfirm())
        assertNull(b.listReply(b.read, working))
        assertNull(tracker.beginCheckedMemberRead(b.session))
        b.reload()
        val fresh = b.listReply(b.read, empty)!!
        assertFalse(b.canConfirm())
        b.memberReply(fresh, "v2")
        assertTrue(b.canConfirm())
        assertEquals("v2", b.version)
    }

    @Test fun lateStopAfterCloseStoresFactButCannotStartReadsForClosedOwner() {
        val a = Dialog().apply { open() }
        val oldProtection = a.read
        assertTrue(tracker.beginCancel(a.session, "j"))
        a.close()
        tracker.finishCancel("j", accepted)
        assertEquals(setOf("j"), tracker.pendingStopJobIds)
        assertEquals(1, a.requests)
        val b = Dialog().apply { open() }
        assertNull(a.listReply(oldProtection, empty))
        a.reload()
        assertEquals(1, a.requests)
        assertTrue(tracker.acceptsProtection(b.session, b.read))
        assertFalse(b.canConfirm())
        b.memberReply(b.listReply(b.read, empty)!!, "after-stop")
        assertTrue(b.canConfirm())
    }

    @Test fun detailChangedBeforeEarlierMemberReplyKeepsRefreshPending() {
        val d = Dialog().apply { open() }
        val old = d.listReply(d.read, working)!!
        assertTrue(tracker.beginCancel(d.session, "j"))
        tracker.finishCancel("j", JobCancelOutcome.StatusChanged("completed"))
        d.memberReply(old, "stale") // The old GET returns AFTER the detail GET detected change.
        assertTrue(tracker.needsMemberRefresh)
        assertNull(d.version)
        assertFalse(d.canConfirm())
        val current = d.listReply(d.read, empty)!!
        d.memberReply(current, "latest")
        assertTrue(d.canConfirm())
        d.memberReply(old, "very late")
        assertEquals("latest", d.version)
    }

    @Test fun lateOldStopCannotStartCompetingReadAndStrandReopenedDialog() {
        val a = Dialog().apply { open() }
        assertTrue(tracker.beginCancel(a.session, "j"))
        a.close()
        val b = Dialog().apply { open() }
        val beforeReceipt = b.listReply(b.read, working)!!
        tracker.finishCancel("j", accepted)
        assertEquals(1, a.requests) // Only B was notified and issued the recheck.
        assertEquals(2, b.requests)
        val afterReceipt = b.listReply(b.read, empty)!!
        a.reload()
        assertNull(tracker.beginCheckedMemberRead(a.session))
        a.close() // A stale disposer must not detach B.
        assertTrue(tracker.acceptsMember(b.session, afterReceipt))
        b.memberReply(afterReceipt, "new")
        b.memberReply(beforeReceipt, "old")
        assertEquals("new", b.version)
        assertTrue(b.canConfirm())
    }

    @Test fun postStatusChangedAfterVerifiedDiscardsListAndEnablesFreshRetry() {
        val d = Dialog().apply { open(); memberReply(listReply(read, working)!!, "verified") }
        assertTrue(d.canConfirm())
        assertTrue(tracker.beginCancel(d.session, "j"))
        val conflict = JobCancelOutcome.Failed(
            ApiResult.Err(HttpKind.CONFLICT, 409, """{"error":"status_changed"}"""),
        )
        assertTrue(conflict.statusChangedOnPost)
        tracker.finishCancel("j", conflict)
        assertTrue(tracker.pendingStopJobIds.isEmpty()) // Rejection is not stop acceptance.
        assertFalse(d.listLoaded)
        assertNull(d.version)
        assertFalse(d.canConfirm())
        assertEquals(2, d.requests)
        val failedRead = d.read // No success callback for the failed protection GET.
        d.reload() // Visible protection retry can continue all the way to the member GET.
        assertNull(d.listReply(failedRead, empty))
        d.memberReply(d.listReply(d.read, empty)!!, "post-conflict")
        assertTrue(d.canConfirm())
        assertFalse(conflict.copy(error = conflict.error.copy(rawBody = """{"error":"other"}""")).statusChangedOnPost)
    }
}
