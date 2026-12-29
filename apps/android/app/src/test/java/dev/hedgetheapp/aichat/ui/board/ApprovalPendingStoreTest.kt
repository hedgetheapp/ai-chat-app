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
        // Present (sendable) afterwards. Mandatory 11: it is not merely
        // Unreadable either — the durable failed-save marker (written
        // BEFORE the rename) classifies it as FailedUnsent: known to have
        // never been sent, so it cannot be auto-sent, yet it does not
        // suppress the job forever.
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
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertFalse(s.save(record))
        val loaded = FileApprovalPendingStore(dir, "scope").load("job1")
        assertTrue("a failed save must not leave a sendable record, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.FailedUnsent(record), loaded)
    }

    @Test fun contentMismatchWithEveryInvalidationFailingStillNeverSendable() {
        // Mandatory 5, round-4 combination: after the content mismatch the
        // delete fails, the direct overwrite cannot help (deletion seam
        // refuses and later renames are refused too), and only then do
        // reads recover. The guarantee must come from the save procedure
        // itself (the pre-publish failed-save marker), not from any
        // post-publish cleanup succeeding.
        val dir = tmp.newFolder()
        var renames = 0
        var mainReads = 0
        val s = FileApprovalPendingStore(dir, "scope",
            renameOp = { from, to ->
                renames++
                if (renames == 1) from.renameTo(to) else false // only the publish rename works
            },
            readOp = { f ->
                if (!f.path.endsWith(".new")) {
                    mainReads++
                    if (mainReads == 1) byteArrayOf(7, 7) // mismatching read-back
                    else f.readBytes()
                } else f.readBytes()
            },
            deleteOp = { false }) // every delete fails
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertFalse(s.save(record))
        // Reads have recovered; a fresh store instance (new holder/process)
        // must still never see a sendable record for the failed save.
        val fresh = FileApprovalPendingStore(dir, "scope")
        val loaded = fresh.load("job1")
        assertTrue("failed save left a sendable record: $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.FailedUnsent(record), loaded)
        // And the known-unsent record can be cleaned up explicitly.
        assertTrue(fresh.clear("job1", "op1"))
        assertEquals(PendingApprovalLoad.None, fresh.load("job1"))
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
        // Mandatory 6: the restricted record's main write fails (rename
        // refused), yet a fresh store instance — a new holder or a new
        // process — still loads the record as state-check-only because
        // save() persisted the restriction sidecar first. The sidecar is a
        // full durable copy of the restricted record, so the save's
        // contract (record durably stored) is met through it and save()
        // reports success; the restriction is not re-written afterwards.
        val dir = tmp.newFolder()
        val original = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(store(dir).save(original))
        val failing = FileApprovalPendingStore(dir, "scope", renameOp = { _, _ -> false })
        assertTrue(failing.save(original.copy(stateCheckOnly = true)))
        assertEquals(
            PendingApprovalLoad.Present(original.copy(stateCheckOnly = true)),
            store(dir).load("job1"))
    }

    @Test fun sidecarReadFailureNeverReturnsAResendableRecord() {
        // Mandatory 6-1 regression: the main record is intact and the
        // restriction sidecar EXISTS, but reading the sidecar alone fails
        // in a fresh store instance. Absence and read failure are different
        // facts: with the restriction state unknown, load() must not hand
        // back the resendable original — it stays suppressed (Unreadable).
        val dir = tmp.newFolder()
        val original = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(store(dir).save(original))
        assertTrue(store(dir).markRestricted(original))
        val faulty = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (f.path.endsWith(".restricted")) throw java.io.IOException("sidecar read fault")
            f.readBytes()
        })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        // Once the fault clears, the restriction is still there.
        assertEquals(
            PendingApprovalLoad.Present(original.copy(stateCheckOnly = true)),
            store(dir).load("job1"))
    }

    @Test fun bothRestrictionSavePathsFailingKeepsSuppression() {
        // Mandatory 6 regression: BOTH restriction save paths fail — the
        // main rename is refused and the sidecar location is unusable (a
        // directory sits there, so the atomic replace and the direct write
        // both fail). The original record must not come back resendable in
        // a fresh store. Round 5: save() now writes the restriction
        // evidence into the marker channel FIRST, so the fresh load
        // restores the record as state-check-only from that evidence
        // (stronger than the previous Unreadable suppression).
        val dir = tmp.newFolder()
        val original = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(store(dir).save(original))
        val sidecarPath = File(store(dir).fileFor("job1").path + ".restricted")
        assertTrue(sidecarPath.mkdir())
        val failing = FileApprovalPendingStore(dir, "scope", renameOp = { _, _ -> false })
        assertFalse(failing.save(original.copy(stateCheckOnly = true)))
        assertFalse(failing.markRestricted(original))
        assertEquals(
            PendingApprovalLoad.Present(original.copy(stateCheckOnly = true)),
            store(dir).load("job1"))
    }

    @Test fun restrictionRestoredFromMarkerWhenSidecarCannotBeCreated() {
        // Mandatory 6, round 5: the sidecar is never created at all
        // (Absent — every write to a .restricted path fails) AND the main
        // rename is refused. The restriction evidence that DID save (the
        // marker channel) must still restore the record as
        // state-check-only in a fresh store; the unrestricted body must
        // never come back.
        val dir = tmp.newFolder()
        val original = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(store(dir).save(original))
        val failing = FileApprovalPendingStore(dir, "scope",
            renameOp = { _, _ -> false },
            writeOp = { f, bytes ->
                if (f.path.contains(".restricted")) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            })
        assertFalse(failing.save(original.copy(stateCheckOnly = true)))
        assertFalse(File(store(dir).fileFor("job1").path + ".restricted").exists())
        assertEquals(
            PendingApprovalLoad.Present(original.copy(stateCheckOnly = true)),
            store(dir).load("job1"))
    }

    @Test fun consecutiveSaveFailuresDoNotResurrectFirstUnsentOperation() {
        // Mandatory 5, round 5: operation A's save fails AFTER its body
        // was published (content mismatch, deletion refused) — A is
        // FailedUnsent. The user explicitly retries with operation B;
        // B's pre-publish marker save must NOT overwrite A's unsent
        // evidence, and B's rename failure must not leave a state where
        // a fresh store resurrects A as Present (sendable).
        val dir = tmp.newFolder()
        var mainReads = 0
        val faultyA = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (!f.path.endsWith(".new") && f.name.matches(Regex("pending-approval-v1-[0-9a-f]+"))) {
                    mainReads++
                    if (mainReads == 1) byteArrayOf(9, 9, 9) // mismatching read-back
                    else f.readBytes()
                } else f.readBytes()
            },
            deleteOp = { false })
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse(faultyA.save(recordA))
        assertEquals(PendingApprovalLoad.FailedUnsent(recordA), store(dir).load("job1"))
        // Operation B: rename refused. Its save must fail WITHOUT
        // destroying A's evidence.
        val faultyB = FileApprovalPendingStore(dir, "scope", renameOp = { _, _ -> false })
        assertFalse(faultyB.save(PendingApproval("job1", "opB", "doc1", 3)))
        // A fresh store (new holder / process restart) still sees A as
        // known-unsent — never Present.
        assertEquals(PendingApprovalLoad.FailedUnsent(recordA), store(dir).load("job1"))
    }

    @Test fun clearAfterMainDeleteAndTombstoneWriteBothFailStaysSettled() {
        // Mandatory 9-1, round 5: at settle time the main deletion fails
        // AND the tombstone location is unusable (a directory sits at
        // .cleared, so its write fails). clear() must still leave durable
        // settled evidence through the fallback channel, so a fresh store
        // never resurrects the settled operation as Present.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(store(dir).save(record))
        val mainPath = store(dir).fileFor("job1")
        assertTrue(File(mainPath.path + ".cleared").mkdir()) // tombstone write will fail
        val faulty = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        assertTrue(faulty.clear("job1", "op1"))
        // A fresh store confirms the deletion and settles for good.
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        assertFalse(mainPath.exists())
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun renameAndTempDeleteFailureRecoverWithoutPermanentSuppression() {
        // Mandatory 11, round 5: the first save fails at the rename AND
        // the temp deletion also fails, leaving `.new` + the F: marker
        // behind with no main file. After the fault clears, clearing the
        // known-unsent operation must remove the temp file too —
        // otherwise the next load flips to Unreadable and suppresses the
        // job forever for an operation that was never sent.
        val dir = tmp.newFolder()
        val faulty = FileApprovalPendingStore(dir, "scope",
            renameOp = { _, _ -> false }, deleteOp = { false })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertFalse(faulty.save(record))
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        val recovered = store(dir)
        assertTrue(recovered.clear("job1", "op1"))
        assertEquals(PendingApprovalLoad.None, recovered.load("job1"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1")) // second load too
        // And a new explicit operation can be saved afterwards.
        val next = PendingApproval("job1", "op2", "doc1", 4)
        assertTrue(recovered.save(next))
        assertEquals(PendingApprovalLoad.Present(next), store(dir).load("job1"))
    }

    @Test fun partialMarkerWriteFailureDoesNotSuppressForever() {
        // Mandatory 11, round 5: the pre-publish marker write itself is
        // cut short (partial bytes reach the marker file, the write
        // reports failure). The save aborts before publishing, and after
        // the fault clears an explicit new operation must be possible —
        // the partial marker must not linger as permanent Unreadable.
        val dir = tmp.newFolder()
        val faulty = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                if (f.path.endsWith(".failed")) {
                    f.writeBytes(bytes.copyOf(3)) // truncated partial write
                    false
                } else { f.writeBytes(bytes); true }
            })
        assertFalse(faulty.save(PendingApproval("job1", "op1", "doc1", 3)))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        val next = PendingApproval("job1", "op2", "doc1", 3)
        assertTrue(store(dir).save(next))
        assertEquals(PendingApprovalLoad.Present(next), store(dir).load("job1"))
    }

    @Test fun commitMarkerFailureWithCommittedEvidenceKeepsRecordRecoverable() {
        // Mandatory 12: the F: -> C: marker rewrite fails (injected via
        // the marker seam), but the independent committed-evidence
        // channel succeeds. The save may then succeed, and a fresh store
        // must restore the record as Present (possibly sent, same
        // operation_id) — never as known-unsent.
        val dir = tmp.newFolder()
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> { f.writeBytes(bytes); true }
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false // commit rewrite fails
                    else -> { // F: write: atomic temp + rename, as production
                        val tmpF = File(f.path + ".tmp")
                        tmpF.writeBytes(bytes); tmpF.renameTo(f)
                    }
                }
            })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(s.save(record))
        assertEquals(PendingApprovalLoad.Present(record), store(dir).load("job1"))
    }

    @Test fun commitFailureOnEveryChannelReportsFailureAndStaysUnsent() {
        // Mandatory 12: when BOTH committed-evidence channels fail, the
        // failure is reported to the caller (save returns false, so no
        // POST is started), and the intact F: marker keeps the record
        // classified as known-unsent — consistent, because nothing was
        // sent.
        val dir = tmp.newFolder()
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> {
                        val tmpF = File(f.path + ".tmp")
                        tmpF.writeBytes(bytes); tmpF.renameTo(f)
                    }
                }
            })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertFalse(s.save(record))
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        // After the fault clears the operation can be cleaned up and a
        // new explicit save succeeds.
        assertTrue(store(dir).clear("job1", "op1"))
        assertTrue(store(dir).save(record.copy(operationId = "op2")))
    }

    @Test fun corruptMainFileDoesNotHideAValidSidecar() {
        // Mandatory 6-3 regression: the main file is the corrupted
        // neutralized remnant of a failed restriction update, while the
        // sidecar holds a valid restricted record. load() must use the
        // sidecar (state reconciliation stays possible), not Unreadable.
        val dir = tmp.newFolder()
        val s = store(dir)
        val original = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(s.save(original))
        assertTrue(s.markRestricted(original))
        s.fileFor("job1").writeBytes(byteArrayOf(0)) // corrupted main file
        assertEquals(
            PendingApprovalLoad.Present(original.copy(stateCheckOnly = true)),
            store(dir).load("job1"))
    }

    @Test fun tombstoneIsKeptUntilTheMainDeletionIsConfirmed() {
        // Mandatory 9 regression: clear() during a read fault leaves a
        // tombstone. On recovery, the first load sees the tombstone but the
        // main deletion FAILS while other deletions would succeed — the
        // tombstone must survive that load, so a SECOND load (fresh store,
        // modelling a new holder) still reads the operation as settled
        // instead of resurrecting it as Present.
        val dir = tmp.newFolder()
        var fault = false
        val faulty = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (fault && !f.path.endsWith(".new") && !f.path.endsWith(".cleared") &&
                !f.path.endsWith(".restricted") && !f.path.endsWith(".failed")) {
                throw java.io.IOException("read fault")
            }
            f.readBytes()
        })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(faulty.save(record))
        fault = true
        assertTrue(faulty.clear("job1", "op1")) // tombstone written despite the fault
        fault = false
        val mainPath = faulty.fileFor("job1")
        val clearedPath = File(mainPath.path + ".cleared")
        assertTrue(clearedPath.exists())
        val deleteFailsForMain = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        assertEquals(PendingApprovalLoad.None, deleteFailsForMain.load("job1"))
        assertTrue("tombstone must survive until the main deletion is confirmed",
            clearedPath.exists())
        assertTrue(mainPath.exists())
        // A new holder/store now confirms the deletion and settles for good.
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        assertFalse(mainPath.exists())
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun clearedMarkerReadFailureIsNotAbsence() {
        // Mandatory 9: a tombstone that exists but cannot be read right
        // now must not be treated as "no tombstone" — the record stays
        // suppressed (Unreadable) instead of coming back resendable, and
        // recovers to the settled reading once reads work again.
        val dir = tmp.newFolder()
        val s = store(dir)
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(s.save(record))
        File(s.fileFor("job1").path + ".cleared").writeBytes("op1".toByteArray())
        val faulty = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (f.path.endsWith(".cleared")) throw java.io.IOException("marker read fault")
            f.readBytes()
        })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun tombstoneForADifferentOperationDoesNotEraseTheRecord() {
        // Review follow-up: a leftover tombstone naming operation A must
        // not erase (or restrict) operation B's record, and B's sidecar
        // must survive a load that merely observes A's tombstone.
        val dir = tmp.newFolder()
        val s = store(dir)
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(s.save(recordB))
        assertTrue(s.markRestricted(recordB))
        File(s.fileFor("job1").path + ".cleared").writeBytes("opA".toByteArray())
        assertEquals(
            PendingApprovalLoad.Present(recordB.copy(stateCheckOnly = true)),
            s.load("job1"))
        assertTrue(s.fileFor("job1").exists())
        assertTrue(File(s.fileFor("job1").path + ".restricted").exists())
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
