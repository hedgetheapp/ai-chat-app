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

    @Test fun stateCheckOnlyRestrictionRoundTrips() {
        val s = store()
        val record = PendingApproval("job1", "op1", "doc1", 3, stateCheckOnly = true)
        assertTrue(s.save(record))
        assertEquals(PendingApprovalLoad.Present(record), store(s.fileFor("job1").parentFile!!).load("job1"))
        // Records written before the flag existed decode as resendable.
        val legacy = store()
        legacy.fileFor("job1").writeBytes(
            """{"job_id":"job1","operation_id":"op0","source":"job_detail","document_id":"doc1","revision":3}"""
                .toByteArray())
        assertEquals(
            PendingApprovalLoad.Present(PendingApproval("job1", "op0", "doc1", 3, stateCheckOnly = false)),
            legacy.load("job1"))
    }

    @Test fun renameFailurePreservesTheExistingRecord() {
        val dir = tmp.newFolder()
        var renameOk = true
        val s = FileApprovalPendingStore(dir, "scope", renameOp = { from, to ->
            if (renameOk) from.renameTo(to) else false
        })
        val original = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(s.save(original))
        renameOk = false
        // A failed atomic replace must not delete the existing record.
        assertFalse(s.save(PendingApproval("job1", "op2", "doc1", 4)))
        assertEquals(PendingApprovalLoad.Present(original),
            FileApprovalPendingStore(dir, "scope").load("job1"))
    }

    @Test fun readBackFailureAfterRenameIsCommittedAtTheRename() {
        // Mandatory 5 (review follow-up): the rename of the verified temp
        // file is the commit point. A transient read-back failure after the
        // rename does NOT un-commit the save — the previous shape (report
        // failure + delete the main file) left a sendable record behind
        // whenever the delete itself failed.
        val dir = tmp.newFolder()
        var failMainRead = false
        val s = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (failMainRead && !f.path.endsWith(".new")) throw java.io.IOException("read failed")
            f.readBytes()
        })
        assertTrue(s.save(PendingApproval("job1", "op1", "doc1", 3)))
        failMainRead = true
        assertTrue(s.save(PendingApproval("job1", "op2", "doc1", 4)))
        // The save reported success, and what loads later is exactly the
        // record that was saved — never a stale or phantom one.
        assertEquals(PendingApprovalLoad.Present(PendingApproval("job1", "op2", "doc1", 4)),
            FileApprovalPendingStore(dir, "scope").load("job1"))
    }

    @Test fun readBackAndDeleteFailureAfterRenameCannotResurrectAFailedSave() {
        // Mandatory 5's exact failing combination: rename succeeds, the
        // read-back fails AND a delete would fail too. Because the rename
        // is the commit point, the save is a success and the record that
        // later loads as Present is precisely the one whose save succeeded
        // — a save reported as FAILED never leaves a sendable record.
        val dir = tmp.newFolder()
        var failMainRead = false
        val s = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (failMainRead && !f.path.endsWith(".new")) throw java.io.IOException("read failed")
                f.readBytes()
            },
            deleteOp = { false }) // every delete fails
        assertTrue(s.save(PendingApproval("job1", "op1", "doc1", 3)))
        failMainRead = true
        assertTrue(s.save(PendingApproval("job1", "op2", "doc1", 4)))
        assertEquals(PendingApprovalLoad.Present(PendingApproval("job1", "op2", "doc1", 4)),
            FileApprovalPendingStore(dir, "scope").load("job1"))
    }

    @Test fun contentMismatchAfterRenameWithDeleteFailureLeavesNoSendableRecord() {
        // Mandatory 5 regression, the exact remaining combination: rename
        // succeeds, the read-back shows DIFFERENT bytes, and the delete
        // fails. save() reports failure, so the record must never load as
        // Present (sendable) afterwards — the file is neutralized in place
        // and reads back as Unreadable (suppression only).
        val dir = tmp.newFolder()
        var mainReads = 0
        val s = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (!f.path.endsWith(".new")) {
                    mainReads++
                    if (mainReads == 1) byteArrayOf(9, 9, 9) // the mismatching read-back
                    else f.readBytes()
                } else f.readBytes()
            },
            deleteOp = { false }) // every delete fails
        assertFalse(s.save(PendingApproval("job1", "op1", "doc1", 3)))
        val loaded = FileApprovalPendingStore(dir, "scope").load("job1")
        assertTrue("a failed save must not leave a sendable record, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.Unreadable, loaded)
    }

    @Test fun clearDuringReadFaultLeavesTombstoneSoSettledOperationStaysSettled() {
        // Mandatory 9 regression at store level: a read fault that begins
        // after the save and is still active at clear() time must not let
        // the settled operation resurface once reads recover.
        val dir = tmp.newFolder()
        var fault = false
        val s = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (fault && !f.path.endsWith(".new") && !f.path.endsWith(".cleared"))
                throw java.io.IOException("read fault")
            f.readBytes()
        })
        assertTrue(s.save(PendingApproval("job1", "op1", "doc1", 3)))
        fault = true
        assertTrue(s.clear("job1", "op1")) // tombstone written despite the fault
        fault = false
        assertEquals(PendingApprovalLoad.None, FileApprovalPendingStore(dir, "scope").load("job1"))
        // A tombstone for a different operation must not erase a record.
        val s2 = store()
        assertTrue(s2.save(PendingApproval("job1", "opA", "doc1", 3)))
        assertFalse(s2.clear("job1", "opB"))
        assertTrue(s2.load("job1") is PendingApprovalLoad.Present)
    }

    @Test fun restrictionSidecarSurvivesMainFileLoss() {
        // Mandatory 6 at store level: when the main file is lost during a
        // failed restriction update, the sidecar revives the record as
        // state-check-only — never resendable, never vanished.
        val dir = tmp.newFolder()
        val s = store(dir)
        assertTrue(s.save(PendingApproval("job1", "op1", "doc1", 3)))
        assertTrue(s.markRestricted(PendingApproval("job1", "op1", "doc1", 3)))
        assertTrue(s.fileFor("job1").delete()) // main file lost
        assertEquals(
            PendingApprovalLoad.Present(PendingApproval("job1", "op1", "doc1", 3, stateCheckOnly = true)),
            store(dir).load("job1")) // a fresh store instance = process restart
    }

    @Test fun failedRestrictedSaveStillLoadsRestrictedInAFreshStore() {
        // Mandatory 6: the restricted record's own save fails (rename
        // refused), yet a fresh store instance — a new holder or a new
        // process — still loads the record as state-check-only because
        // save() persisted the restriction sidecar first.
        val dir = tmp.newFolder()
        val original = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(store(dir).save(original))
        val failing = FileApprovalPendingStore(dir, "scope", renameOp = { _, _ -> false })
        assertFalse(failing.save(original.copy(stateCheckOnly = true)))
        assertEquals(
            PendingApprovalLoad.Present(original.copy(stateCheckOnly = true)),
            store(dir).load("job1"))
    }

    @Test fun corruptTempContentFailsTheSaveWithoutTouchingTheMainFile() {
        val dir = tmp.newFolder()
        val s = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (f.path.endsWith(".new")) byteArrayOf(0) else f.readBytes()
        })
        assertFalse(s.save(PendingApproval("job1", "op1", "doc1", 3)))
        assertEquals(PendingApprovalLoad.None, FileApprovalPendingStore(dir, "scope").load("job1"))
    }

    @Test fun interruptedSaveLeavesUnreadableNotSendable() {
        val s = store()
        // Only the temp file exists: a save was interrupted mid-way. That is
        // suppression (Unreadable), never a resendable Present.
        File(s.fileFor("job1").path + ".new").writeBytes(
            PendingApprovalRecord.encode(PendingApproval("job1", "op1", "doc1", 3)))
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
