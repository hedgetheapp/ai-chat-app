package dev.hedgetheapp.aichat.ui.board

import java.io.File
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ApprovalPendingStoreTest {
    @get:Rule val tmp = TemporaryFolder()

    private fun store(dir: File = tmp.newFolder()) = FileApprovalPendingStore(dir, "scope")

    @Test fun recordSurvivesStoreRecreation() {
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(store(dir).save(record))
        // A new store instance over the same directory models a process restart.
        assertEquals(PendingApprovalLoad.Present(record), store(dir).load("job1"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("other"))
    }

    @Test fun recordWithoutTargetRoundTrips() {
        val s = store()
        assertTrue(s.save(PendingApproval("job1", "op1")))
        assertEquals(PendingApprovalLoad.Present(PendingApproval("job1", "op1")), s.load("job1"))
    }

    @Test fun clearRequiresTheSameOperationId() {
        val s = store()
        assertTrue(s.save(PendingApproval("job1", "op1", "doc1", 3)))
        s.clear("job1", "another-op")
        assertTrue(s.load("job1") is PendingApprovalLoad.Present)
        s.clear("job1", "op1")
        assertEquals(PendingApprovalLoad.None, s.load("job1"))
    }

    @Test fun malformedBytesAreUnreadableNeverNone() {
        val s = store()
        val path = s.fileFor("job1")
        path.writeBytes("""{"job_id":"job1","operation_id":"op1","source":"job_detail","bogus":1}""".toByteArray())
        assertEquals(PendingApprovalLoad.Unreadable, s.load("job1"))
        path.writeBytes("not json".toByteArray())
        assertEquals(PendingApprovalLoad.Unreadable, s.load("job1"))
        // A record for a different job in this job's slot is also unreadable.
        path.writeBytes(PendingApprovalRecord.encode(PendingApproval("job2", "op1")))
        assertEquals(PendingApprovalLoad.Unreadable, s.load("job1"))
    }

    @Test fun codecRejectsIncompleteTargetPair() {
        assertThrows(Exception::class.java) {
            PendingApprovalRecord.decode(
                """{"job_id":"j","operation_id":"o","source":"job_detail","document_id":"d"}"""
                    .toByteArray(), "j")
        }
    }
}
