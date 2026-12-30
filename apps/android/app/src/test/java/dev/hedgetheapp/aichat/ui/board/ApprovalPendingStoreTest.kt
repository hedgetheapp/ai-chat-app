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
        // Round 11 (optional 2): the second save must be for the SAME
        // operation — a different operation's save is now refused by the
        // mandatory 5-2 Present guard BEFORE the rename is ever reached,
        // which silently voided this test's original purpose.
        assertFalse(s.save(PendingApproval("job1", "op1", "doc1", 4)))
        assertEquals(PendingApprovalLoad.Present(original),
            FileApprovalPendingStore(dir, "scope").load("job1"))
    }

    @Test fun readBackFailureAfterRenameIsCommittedAtTheRename() {
        // Mandatory 5 (review follow-up): the rename of the verified temp
        // file is the commit point. A transient read-back failure after the
        // rename does NOT un-commit the save — the previous shape (report
        // failure + delete the main file) left a sendable record behind
        // whenever the delete itself failed.
        // Round 10 (mandatory 5-2): this test's purpose is the save's own
        // establishment under a post-rename read fault, NOT permission to
        // overwrite an unconfirmed prior operation — so the prior
        // operation is settled (cleared) first, and the read fault is
        // injected only from the second save on. The prior-protection
        // side is covered by unconfirmedPresentRefusesDifferentOperationSave.
        val dir = tmp.newFolder()
        var failMainRead = false
        val mainPath = FileApprovalPendingStore(dir, "scope").fileFor("job1")
        val s = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (failMainRead && f == mainPath) throw java.io.IOException("read failed")
            f.readBytes()
        })
        assertTrue(s.save(PendingApproval("job1", "op1", "doc1", 3)))
        assertTrue(s.clear("job1", "op1"))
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
        val mainPath = FileApprovalPendingStore(dir, "scope").fileFor("job1")
        val s = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (failMainRead && f == mainPath) throw java.io.IOException("read failed")
                f.readBytes()
            },
            deleteOp = { false }) // every delete fails
        assertTrue(s.save(PendingApproval("job1", "op1", "doc1", 3)))
        // Round 10 (mandatory 5-2): settle the prior operation first —
        // this test verifies the rename commit point under read+delete
        // failure, not overwriting an unconfirmed record (that refusal
        // is covered separately). Deletion itself always fails here, so
        // the settle lands through the durable tombstone channel.
        assertTrue(s.clear("job1", "op1"))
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
        val mainPath = FileApprovalPendingStore(dir, "scope").fileFor("job1")
        val s = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f == mainPath && f.exists()) {
                    mainReads++
                    // Only reads of an EXISTING main file count, so the
                    // post-rename read-back is the 1st counted read.
                    if (mainReads == 1) byteArrayOf(9, 9, 9)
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
                if (!f.path.endsWith(".new") && f.exists()) {
                    mainReads++
                    // Only reads of an EXISTING main file count, so the
                    // mismatching read-back is the 1st counted read.
                    if (mainReads == 1) byteArrayOf(7, 7)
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
                if (f.exists() && f.name.matches(Regex("pending-approval-v1-[0-9a-f]+"))) {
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

    @Test fun interruptedSaveLeavesFailedUnsentNotSendable() {
        // Round 8 (mandatory 11): a temp ALONE (no marker record, no
        // committed evidence) is a save that died BEFORE its rename
        // commit point — the temp was never published, so nothing was
        // ever sent for it. The round-6 expectation (permanent
        // Unreadable) is exactly the permanent-suppression defect
        // mandatory 11-1 flags: the record now classifies FailedUnsent,
        // which is still NEVER a resendable Present and never auto-sent,
        // but can be cleaned up so a new explicit operation is possible.
        val s = store()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        File(s.fileFor("job1").path + ".new").writeBytes(
            PendingApprovalRecord.encode(record))
        val loaded = s.load("job1")
        assertTrue("interrupted save must never be sendable: $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.FailedUnsent(record), loaded)
        assertTrue(s.clearFailedUnsent("job1", "op1"))
        assertEquals(PendingApprovalLoad.None, s.load("job1"))
    }

    // ---- Review follow-up 6: rounds for mandatories 5/6/7/9/11/12/13/14 ----

    /** Atomic marker write used by several seams below (production shape). */
    private fun atomicMarkerWrite(f: File, bytes: ByteArray): Boolean {
        val tmpF = File(f.path + ".tmp")
        tmpF.writeBytes(bytes)
        return tmpF.renameTo(f)
    }

    @Test fun markerReadFailureDuringNextSavePreservesPriorUnsentEvidence() {
        // Mandatory 5, round 6: A is FailedUnsent (body published, content
        // mismatch, deletion refused). B's save starts while the prior
        // MARKER cannot be read at all (transient I/O fault) and B's own
        // rename then fails. A must not come back Present afterwards: the
        // read failure is not proof that A's evidence was stale, so B's
        // save is refused before it can overwrite anything.
        val dir = tmp.newFolder()
        var mainReads = 0
        val faultyA = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.exists() && f.name.matches(Regex("pending-approval-v1-[0-9a-f]+"))) {
                    mainReads++
                    if (mainReads == 1) byteArrayOf(9, 9, 9) else f.readBytes()
                } else f.readBytes()
            },
            deleteOp = { false })
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse(faultyA.save(recordA))
        assertEquals(PendingApprovalLoad.FailedUnsent(recordA), store(dir).load("job1"))
        val markerPath = File(store(dir).fileFor("job1").path + ".failed")
        val markerBefore = markerPath.readBytes()
        // B: the marker read throws; the body itself reads fine.
        val faultyB = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed")) throw java.io.IOException("marker read fault")
                f.readBytes()
            },
            renameOp = { _, _ -> false })
        assertFalse(faultyB.save(PendingApproval("job1", "opB", "doc1", 3)))
        assertTrue("prior marker must be byte-for-byte intact",
            markerPath.readBytes().contentEquals(markerBefore))
        assertEquals(PendingApprovalLoad.FailedUnsent(recordA), store(dir).load("job1"))
    }

    @Test fun markerSaveFailureCleanupDoesNotDeleteExistingMarkerWhenReadFails() {
        // Mandatory 5, round 6 (583-line path): B's pre-publish marker
        // write fails after a partial write; the post-failure re-read of
        // the marker throws. The cleanup must NOT delete the existing
        // .failed file — a read exception cannot distinguish a partial
        // write of B from a pre-existing marker of A.
        val dir = tmp.newFolder()
        val failedPath = File(store(dir).fileFor("job1").path + ".failed")
        failedPath.writeBytes("F:{".toByteArray()) // a pre-existing marker remnant
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed")) throw java.io.IOException("marker read fault")
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                if (f.path.endsWith(".failed")) { f.writeBytes(bytes.copyOf(3)); false }
                else atomicMarkerWrite(f, bytes)
            })
        assertFalse(faulty.save(PendingApproval("job1", "opB", "doc1", 3)))
        assertTrue("the existing .failed must not be deleted on a read exception",
            failedPath.exists())
    }

    @Test fun committedRecordStillHonoursRestrictionSidecar() {
        // Mandatory 6, round 6: the initial save succeeded ONLY through
        // the .committed channel (C: rewrite failed, F: marker intact).
        // The restriction update then fails its marker rewrite and its
        // body update, but the sidecar saves. A fresh load must evaluate
        // the sidecar BEFORE the committed channel's early Present return.
        val dir = tmp.newFolder()
        val original = PendingApproval("job1", "op1", "doc1", 3)
        val initial = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> atomicMarkerWrite(f, bytes)
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        assertTrue(initial.save(original))
        assertEquals(PendingApprovalLoad.Present(original), store(dir).load("job1"))
        val mainPath = store(dir).fileFor("job1")
        val updating = FileApprovalPendingStore(dir, "scope",
            renameOp = { from, to -> if (to == mainPath) false else from.renameTo(to) },
            markerWriteOp = { f, bytes ->
                // The restricted record's marker rewrite fails; anything
                // else uses the production atomic write.
                if (String(bytes, Charsets.UTF_8).contains("state_check_only")) false
                else atomicMarkerWrite(f, bytes)
            })
        updating.save(original.copy(stateCheckOnly = true))
        assertEquals(
            PendingApprovalLoad.Present(original.copy(stateCheckOnly = true)),
            store(dir).load("job1"))
    }

    @Test fun committedRecordWithUnreadableSidecarIsNotResendable() {
        // Mandatory 6, round 6: same initial state as above, restriction
        // sidecar durable — but at load time the sidecar alone cannot be
        // read. The committed channel must not bypass the unknown
        // restriction state with an unrestricted Present.
        val dir = tmp.newFolder()
        val original = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(store(dir).save(original))
        assertTrue(store(dir).markRestricted(original))
        val faulty = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (f.path.endsWith(".restricted")) throw java.io.IOException("sidecar read fault")
            f.readBytes()
        })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertEquals(
            PendingApprovalLoad.Present(original.copy(stateCheckOnly = true)),
            store(dir).load("job1"))
    }

    @Test fun settledRemnantCleanupInSaveAllowsNewOperationOnceStorageRecovers() {
        // Mandatory 14 (round 7, superseding the round-6 expectation):
        // A's settle could neither delete the body nor write the
        // tombstone, so the S: fallback is durable while the body
        // remains. Once storage has recovered, a NEW operation's save
        // completes the settled cleanup itself and is accepted — the
        // user must not have to refetch first.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(store(dir).save(record))
        val mainPath = store(dir).fileFor("job1")
        val faulty = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f == mainPath) false else f.delete() },
            markerWriteOp = { f, bytes ->
                if (f.path.endsWith(".cleared")) false else atomicMarkerWrite(f, bytes)
            })
        assertTrue(faulty.clear("job1", "op1")) // settled via the S: fallback
        assertTrue(mainPath.exists())
        assertTrue(File(mainPath.path + ".failed").readBytes().decodeToString().startsWith("S:"))
        // Storage recovered: the new save cleans the remnant up and goes
        // through; the settled operation never resurfaces.
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(store(dir).save(recordB))
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    @Test fun settledMarkerRefusesNewSaveWhileBodyCannotBeDeleted() {
        // Mandatory 14 (round 7): while the settled body CANNOT be
        // removed, the S: protection stands — a new save is refused and
        // the settled evidence survives byte-for-byte.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(store(dir).save(record))
        val mainPath = store(dir).fileFor("job1")
        val faulty = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f == mainPath) false else f.delete() },
            markerWriteOp = { f, bytes ->
                if (f.path.endsWith(".cleared")) false else atomicMarkerWrite(f, bytes)
            })
        assertTrue(faulty.clear("job1", "op1")) // settled via the S: fallback
        val markerBefore = File(mainPath.path + ".failed").readBytes()
        assertFalse(faulty.save(PendingApproval("job1", "opB", "doc1", 3)))
        assertTrue(mainPath.exists())
        assertTrue(File(mainPath.path + ".failed").readBytes().contentEquals(markerBefore))
        // A fresh load settles A for good (and never returns Present).
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun clearedEvidenceIsEvaluatedWhenBodyOrTombstoneCannotBeRead() {
        // Mandatory 9, round 6: F:A + .committed=A + .cleared=A on disk.
        // (i) While the BODY cannot be read, the tombstone still settles
        // the operation — the committed channel must not resurrect it as
        // Present. (ii) While the TOMBSTONE cannot be read, the load must
        // not bypass it via the committed channel either.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        val probe = store(dir)
        probe.fileFor("job1").writeBytes(PendingApprovalRecord.encode(record))
        File(probe.fileFor("job1").path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray())
        File(probe.fileFor("job1").path + ".committed").writeBytes("op1".toByteArray())
        File(probe.fileFor("job1").path + ".cleared").writeBytes("op1".toByteArray())
        val bodyFault = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (f.name.matches(Regex("pending-approval-v1-[0-9a-f]+")))
                throw java.io.IOException("body read fault")
            f.readBytes()
        })
        assertEquals(PendingApprovalLoad.None, bodyFault.load("job1"))
        val tombstoneFault = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (f.path.endsWith(".cleared")) throw java.io.IOException("tombstone read fault")
            f.readBytes()
        })
        assertEquals(PendingApprovalLoad.Unreadable, tombstoneFault.load("job1"))
        // With reads healthy the operation is settled, never Present.
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun clearReportsFailureWhenEverySettledChannelFailsAndRetryThenWorks() {
        // Mandatory 9, round 6: the main deletion fails (injected through
        // the delete seam — NOT a directory at the tombstone location),
        // the tombstone write fails and the S: fallback write fails, so
        // clear() reports failure. A later retry with healthy storage
        // actually completes the erasure.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(store(dir).save(record))
        val mainPath = store(dir).fileFor("job1")
        val faulty = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f == mainPath) false else f.delete() },
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".cleared") -> false
                    String(bytes, Charsets.UTF_8).startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        assertFalse(faulty.clear("job1", "op1"))
        assertTrue(mainPath.exists())
        assertEquals(PendingApprovalLoad.Present(record), store(dir).load("job1"))
        // The retry is effective: the operation is erased for good.
        assertTrue(store(dir).clear("job1", "op1"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun tempVerificationReadExceptionCleansUpTempAndDoesNotSuppress() {
        // Mandatory 11, round 6 (i): the temp write succeeds but reading
        // it back for verification throws. The save fails BEFORE any
        // marker exists and BEFORE any send — and the temp file must
        // still be cleaned up, so later loads are None, not a permanent
        // Unreadable.
        val dir = tmp.newFolder()
        val faulty = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (f.path.endsWith(".new")) throw java.io.IOException("temp read fault")
            f.readBytes()
        })
        assertFalse(faulty.save(PendingApproval("job1", "op1", "doc1", 3)))
        assertFalse(File(store(dir).fileFor("job1").path + ".new").exists())
        assertEquals(PendingApprovalLoad.None, faulty.load("job1"))
        assertEquals(PendingApprovalLoad.None, faulty.load("job1")) // repeated loads too
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun cleanupWithUnreadableTempDoesNotDeleteUnsentMarkerFirst() {
        // Mandatory 11, round 6 (ii): rename + temp-delete both failed,
        // leaving `.new` + F:A. At cleanup time the temp's operation
        // cannot be determined (read exception) and its deletion fails
        // too — the F: marker must NOT be deleted first (that ordering
        // flipped the next load to permanent Unreadable).
        val dir = tmp.newFolder()
        val stuck = FileApprovalPendingStore(dir, "scope",
            renameOp = { _, _ -> false }, deleteOp = { false })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertFalse(stuck.save(record))
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        val tempPath = File(store(dir).fileFor("job1").path + ".new")
        val markerPath = File(store(dir).fileFor("job1").path + ".failed")
        assertTrue(tempPath.exists()); assertTrue(markerPath.exists())
        val cleanupFault = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".new")) throw java.io.IOException("temp read fault")
                f.readBytes()
            },
            deleteOp = { f -> if (f.path.endsWith(".new")) false else f.delete() })
        assertFalse(cleanupFault.clear("job1", "op1"))
        assertTrue("unsent marker must survive a failed temp cleanup", markerPath.exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        // Once the fault clears, the same cleanup completes.
        assertTrue(store(dir).clear("job1", "op1"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun cleanupWithPartialTempContentStillCompletes() {
        // Mandatory 11, round 6 (ii, partial-write variant): the leftover
        // temp cannot be decoded at all. Unknown ownership is not "a
        // different operation" — cleanup deletes the temp together with
        // the marker instead of leaving permanent suppression behind.
        val dir = tmp.newFolder()
        val stuck = FileApprovalPendingStore(dir, "scope",
            renameOp = { _, _ -> false }, deleteOp = { false })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertFalse(stuck.save(record))
        File(store(dir).fileFor("job1").path + ".new").writeBytes(byteArrayOf(1, 2, 3))
        assertTrue(store(dir).clear("job1", "op1"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun committedReadFailureDoesNotClassifySentRecordAsUnsent() {
        // Mandatory 12, round 6: the save committed through the
        // .committed channel (F: marker intact, .committed durable) and
        // the POST was started. At load time ONLY the .committed read
        // fails: the record must not be classified FailedUnsent (which
        // the holder would erase), and once reads recover it must come
        // back Present for same-ID recovery.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        val initial = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> atomicMarkerWrite(f, bytes)
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        assertTrue(initial.save(record))
        val faulty = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (f.path.endsWith(".committed")) throw java.io.IOException("committed read fault")
            f.readBytes()
        })
        val duringFault = faulty.load("job1")
        assertTrue("committed read failure must not prove unsent, was $duringFault",
            duringFault !is PendingApprovalLoad.FailedUnsent)
        assertEquals(PendingApprovalLoad.Unreadable, duringFault)
        assertEquals(PendingApprovalLoad.Present(record), store(dir).load("job1"))
    }

    @Test fun readBackFailureAfterCommittedRenameCountsAsCommitted() {
        // Mandatory 13: the C: rewrite's rename SUCCEEDS but the
        // post-rename read-back throws, and the .committed channel fails
        // without publishing. The evidence IS on disk, so the save must
        // report success (the POST may start) — never save=false for an
        // operation a later load restores as sendable.
        val dir = tmp.newFolder()
        var failedReads = 0
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                if (f.path.endsWith(".committed")) false else atomicMarkerWrite(f, bytes)
            },
            markerReadBackOp = { f ->
                if (f.path.endsWith(".failed")) {
                    failedReads++
                    // 1st read-back verifies the F: write; the 2nd is the
                    // C: rewrite's post-rename read-back.
                    if (failedReads == 2) throw java.io.IOException("read-back fault")
                }
                f.readBytes()
            })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(s.save(record))
        assertEquals(PendingApprovalLoad.Present(record), store(dir).load("job1"))
    }

    @Test fun readBackFailureAfterCommittedFileRenameCountsAsCommitted() {
        // Mandatory 13 (other channel): the C: rewrite fails without
        // publishing, while the .committed rename succeeds and only its
        // read-back throws. Same guarantee: save reports success and the
        // record loads Present — the two facts never contradict.
        val dir = tmp.newFolder()
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            markerReadBackOp = { f ->
                if (f.path.endsWith(".committed")) throw java.io.IOException("read-back fault")
                f.readBytes()
            })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(s.save(record))
        assertEquals(PendingApprovalLoad.Present(record), store(dir).load("job1"))
    }

    @Test fun newSaveSupersedesProvablyUnsentPriorOnceStorageRecovers() {
        // Mandatory 14 (store level): both committed channels fail before
        // publishing, so A's save reports failure and nothing is sent.
        // After storage recovers, a NEW explicit operation's save must be
        // accepted (the provably-unsent prior is superseded), not refused
        // forever by the prior-evidence guard.
        val dir = tmp.newFolder()
        val failing = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse(failing.save(recordA))
        assertEquals(PendingApprovalLoad.FailedUnsent(recordA), store(dir).load("job1"))
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(store(dir).save(recordB))
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    // ---- Review follow-up 7: rounds for mandatories 5/6/7/9/11/12/13/14/15 ----

    /** A store whose committed evidence lands ONLY in the .committed file. */
    private fun committedChannelStore(dir: File) = FileApprovalPendingStore(dir, "scope",
        markerWriteOp = { f, bytes ->
            when {
                f.path.endsWith(".committed") -> atomicMarkerWrite(f, bytes)
                String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                else -> atomicMarkerWrite(f, bytes)
            }
        })

    /** Saves [record] with both committed channels failing: FailedUnsent. */
    private fun unsentRecord(dir: File, record: PendingApproval) {
        val failing = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        assertFalse(failing.save(record))
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load(record.jobId))
    }

    @Test fun bothMarkerAndBodyUnreadableRefusesNewSaveAndPreservesPriorEvidence() {
        // Mandatory 5 (round 7 regression table): FailedUnsent(A) exists;
        // B's save starts while BOTH the prior marker and the body fail
        // to read, and B's own rename would fail too. The prior evidence
        // must not be overwritten on a guess: B is refused, A survives
        // byte-for-byte, and a fresh store still reads FailedUnsent(A).
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        unsentRecord(dir, recordA)
        val mainPath = store(dir).fileFor("job1")
        val markerPath = File(mainPath.path + ".failed")
        val bodyBefore = mainPath.readBytes(); val markerBefore = markerPath.readBytes()
        val faultyB = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed") || f == mainPath)
                    throw java.io.IOException("read fault")
                f.readBytes()
            },
            renameOp = { _, _ -> false })
        assertFalse(faultyB.save(PendingApproval("job1", "opB", "doc1", 3)))
        assertTrue(mainPath.readBytes().contentEquals(bodyBefore))
        assertTrue(markerPath.readBytes().contentEquals(markerBefore))
        assertEquals(PendingApprovalLoad.FailedUnsent(recordA), store(dir).load("job1"))
    }

    @Test fun restrictionMarkerOnlySaveSurvivesAndMarkerReadFaultSuppresses() {
        // Mandatory 6 (round 7 regression table): the initial save
        // committed ONLY through the .committed channel. The restriction
        // update then saves ONLY the restriction F: marker (sidecar
        // creation and body update both fail). While that marker reads
        // fine, the record restores as state-check-only; while the marker
        // alone cannot be read, the committed channel must NOT bypass it
        // with an unrestricted Present.
        val dir = tmp.newFolder()
        val original = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(committedChannelStore(dir).save(original))
        val updating = FileApprovalPendingStore(dir, "scope",
            renameOp = { _, _ -> false },
            writeOp = { f, bytes ->
                if (f.path.contains(".restricted")) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> atomicMarkerWrite(f, bytes)
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        assertFalse(updating.save(original.copy(stateCheckOnly = true)))
        assertEquals(
            PendingApprovalLoad.Present(original.copy(stateCheckOnly = true)),
            store(dir).load("job1"))
        val markerFault = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (f.path.endsWith(".failed")) throw java.io.IOException("marker read fault")
            f.readBytes()
        })
        assertEquals(PendingApprovalLoad.Unreadable, markerFault.load("job1"))
        assertEquals(
            PendingApprovalLoad.Present(original.copy(stateCheckOnly = true)),
            store(dir).load("job1"))
    }

    @Test fun settledMarkerReadFaultIsNotBypassedByCommittedEvidence() {
        // Mandatory 9 (round 7 regression table): .committed=A + S:A +
        // body A on disk; only the .failed (S:) read fails. The committed
        // channel must not resurrect the settled operation as Present.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        val probe = store(dir)
        probe.fileFor("job1").writeBytes(PendingApprovalRecord.encode(record))
        File(probe.fileFor("job1").path + ".failed").writeBytes("S:op1".toByteArray())
        File(probe.fileFor("job1").path + ".committed").writeBytes("op1".toByteArray())
        val faulty = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (f.path.endsWith(".failed")) throw java.io.IOException("marker read fault")
            f.readBytes()
        })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun settledRemnantsWithoutBodyDoNotResurrectThroughCommittedEvidence() {
        // Mandatory 9 (round 7 regression table): the body deletion
        // succeeded during clear(), but the process died before the
        // F:A / .committed / .cleared remnants were removed. A fresh
        // store must read the settled operation as settled (None) —
        // the .cleared evidence outranks the committed channel.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        val probe = store(dir)
        File(probe.fileFor("job1").path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray())
        File(probe.fileFor("job1").path + ".committed").writeBytes("op1".toByteArray())
        File(probe.fileFor("job1").path + ".cleared").writeBytes("op1".toByteArray())
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun tempVerifyExceptionWithTempDeleteFailureLeavesRecoverableEvidence() {
        // Mandatory 11 (round 7 regression table): temp verification
        // throws AND the temp deletion fails. The save reports failure,
        // but the failed-save marker is left as evidence, so after
        // storage recovers the record classifies as FailedUnsent (never
        // permanent Unreadable) and repeated reopen/cleanup cycles
        // complete normally.
        val dir = tmp.newFolder()
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".new")) throw java.io.IOException("temp read fault")
                f.readBytes()
            },
            deleteOp = { f -> if (f.path.endsWith(".new")) false else f.delete() })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertFalse(faulty.save(record))
        val recovered = store(dir)
        assertEquals(PendingApprovalLoad.FailedUnsent(record), recovered.load("job1"))
        assertEquals(PendingApprovalLoad.FailedUnsent(record), recovered.load("job1"))
        assertTrue(recovered.clearFailedUnsent("job1", "op1"))
        assertEquals(PendingApprovalLoad.None, recovered.load("job1"))
        assertEquals(PendingApprovalLoad.None, recovered.load("job1"))
        val next = PendingApproval("job1", "op2", "doc1", 4)
        assertTrue(recovered.save(next))
        assertEquals(PendingApprovalLoad.Present(next), store(dir).load("job1"))
    }

    @Test fun unsentCleanupAlsoDisposesOrphanTempOfLaterFailedSave() {
        // Mandatory 11 (round 7 regression table): A's unsent evidence
        // (body + F:A) coexists with B's leftover temp (B never got
        // published). Cleaning A up through the conversation route must
        // dispose of B's orphan temp too, so reopening the detail is not
        // permanently Unreadable.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        val probe = store(dir)
        probe.fileFor("job1").writeBytes(PendingApprovalRecord.encode(recordA))
        File(probe.fileFor("job1").path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        val tempPath = File(probe.fileFor("job1").path + ".new")
        tempPath.writeBytes(PendingApprovalRecord.encode(recordB))
        assertEquals(PendingApprovalLoad.FailedUnsent(recordA), probe.load("job1"))
        assertTrue(probe.clearFailedUnsent("job1", "opA"))
        assertFalse(tempPath.exists())
        assertEquals(PendingApprovalLoad.None, probe.load("job1"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun unsentCleanupRefusesWhenCommittedExistenceFaultClears() {
        // Mandatory 12 (round 8 correction of the round-7 expectation):
        // an open fault on an EXISTING .committed file (modelled as
        // FileNotFoundException, the shape Android's FileInputStream
        // produces for open/fstat errors) is NOT absence — the round-7
        // version of this test expected FailedUnsent here, which was
        // itself the misclassification the review flagged. The load is
        // Unreadable, the unsent cleanup refuses while the fault
        // persists through its re-check (regression table row 12-1), and
        // nothing is erased; after the fault clears the record is
        // Present and the settled-purpose clear() still erases it.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(committedChannelStore(dir).save(record))
        var fault = true
        val faulty = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (fault && f.path.endsWith(".committed"))
                throw java.io.FileNotFoundException("existence check fault")
            f.readBytes()
        })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertFalse(faulty.clearFailedUnsent("job1", "op1"))
        assertEquals(PendingApprovalLoad.Present(record), store(dir).load("job1"))
        fault = false
        assertEquals(PendingApprovalLoad.Present(record), faulty.load("job1"))
        assertTrue(store(dir).clear("job1", "op1"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun committedMarkerReadBackMismatchDoesNotContradictSaveFailure() {
        // Mandatory 13 (round 7 regression table): the C: rename
        // publishes TRUNCATED bytes, the read-back sees the mismatch,
        // the mismatched file cannot be deleted, and the .committed
        // channel fails outright. save() reports failure; the published
        // mismatch must not be treated as "the previous F: stands" —
        // save() re-establishes the F: evidence, so a fresh store reads
        // FailedUnsent, never Present.
        val dir = tmp.newFolder()
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> {
                        f.writeBytes(bytes.copyOf(4)) // truncated "C:op"
                        true
                    }
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            deleteOp = { f -> if (f.path.endsWith(".failed")) false else f.delete() })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertFalse(s.save(record))
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
    }

    @Test fun mismatchedCommittedMarkerDoesNotVouchForBody() {
        // Mandatory 13 (round 7): a marker holding C: for a DIFFERENT
        // (e.g. truncated) operation_id does not vouch for the body.
        // Only the dedicated committed channel naming THIS operation
        // restores it as Present.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        val probe = store(dir)
        probe.fileFor("job1").writeBytes(PendingApprovalRecord.encode(record))
        File(probe.fileFor("job1").path + ".failed").writeBytes("C:opX".toByteArray())
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
        File(probe.fileFor("job1").path + ".committed").writeBytes("op1".toByteArray())
        assertEquals(PendingApprovalLoad.Present(record), probe.load("job1"))
    }

    @Test fun handoverAbortsWhenPriorBodyCannotBeRetired() {
        // Mandatory 15 (round 7): B's save starts over FailedUnsent(A),
        // but A's BODY cannot be deleted. The handover aborts before
        // anything is overwritten: A's evidence is untouched and no
        // mismatched pair can appear.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        unsentRecord(dir, recordA)
        val mainPath = store(dir).fileFor("job1")
        val markerBefore = File(mainPath.path + ".failed").readBytes()
        val stuck = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        assertFalse(stuck.save(PendingApproval("job1", "opB", "doc1", 3)))
        assertTrue(mainPath.exists())
        assertTrue(File(mainPath.path + ".failed").readBytes().contentEquals(markerBefore))
        assertEquals(PendingApprovalLoad.FailedUnsent(recordA), store(dir).load("job1"))
    }

    @Test fun handoverWithMarkerDeleteAndRenameFailuresNeverBecomesSendable() {
        // Mandatory 15 (round 7): the other independent failure point —
        // A's marker cannot be deleted during the handover, and B's own
        // body rename then fails. Whatever combination remains, a fresh
        // store must never see a sendable record for A or B.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        unsentRecord(dir, recordA)
        val faulty = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f.path.endsWith(".failed")) false else f.delete() },
            renameOp = { _, _ -> false })
        assertFalse(faulty.save(PendingApproval("job1", "opB", "doc1", 3)))
        val loaded = store(dir).load("job1")
        assertTrue("handover failure must not leave a sendable record, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        // B was never sent and left no body behind; the single-file
        // marker restore re-establishes A's prior unsent evidence.
        assertEquals(
            PendingApprovalLoad.FailedUnsent(PendingApproval("job1", "opA", "doc1", 3)),
            loaded)
    }

    @Test fun crashWindowMarkerBodyCombinationsAreNeverSendable() {
        // Mandatory 15 (round 7 regression table): the exact on-disk
        // states a crash between marker publication and body publication
        // (or between the old restore steps) could leave behind. None of
        // them may load as Present for an operation whose save never
        // committed.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        // B's marker published, A's (unsent) body still in place.
        probe.fileFor("job1").writeBytes(PendingApprovalRecord.encode(recordA))
        File(probe.fileFor("job1").path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordB).decodeToString()).toByteArray())
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
        // B's body published, A's (unsent) marker restored over it.
        probe.fileFor("job1").writeBytes(PendingApprovalRecord.encode(recordB))
        File(probe.fileFor("job1").path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
        // B's marker published, no body at all yet.
        assertTrue(probe.fileFor("job1").delete())
        File(probe.fileFor("job1").path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordB).decodeToString()).toByteArray())
        assertEquals(PendingApprovalLoad.FailedUnsent(recordB), probe.load("job1"))
    }


    // ---- Review follow-up 8: rounds for mandatories 5/6/9/11/12/13/14/15/16 ----

    @Test fun priorFaultRecoveryReclassifiesWholeRecordBeforeHandover() {
        // Mandatory 5 (round 8 regression table): prior A is FailedUnsent.
        // B's save starts while the prior marker AND body reads fail; by
        // the guard's re-read the marker has recovered. The whole prior
        // record must be re-classified (FailedUnsent) and retired on that
        // basis — not carried as a stale Unreadable into a save that then
        // fails B's rename and strands A as permanently Unreadable.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        unsentRecord(dir, recordA)
        val mainPath = store(dir).fileFor("job1")
        var faultReads = 0
        val faultyB = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if ((f == mainPath || f.path.endsWith(".failed")) && ++faultReads <= 4)
                    throw java.io.IOException("transient read fault")
                f.readBytes()
            },
            renameOp = { _, _ -> false })
        assertFalse(faultyB.save(PendingApproval("job1", "opB", "doc1", 3)))
        // A was retired on the recovered classification; B's own unsent
        // evidence is what remains — cleanable, never Unreadable/Present.
        assertEquals(
            PendingApprovalLoad.FailedUnsent(PendingApproval("job1", "opB", "doc1", 3)),
            store(dir).load("job1"))
        val recovered = store(dir)
        assertTrue(recovered.clearFailedUnsent("job1", "opB"))
        assertEquals(PendingApprovalLoad.None, recovered.load("job1"))
    }

    @Test fun restrictionMarkerOpenFaultAfterRestartNeverRestoresUnrestricted() {
        // Mandatory 6 (round 8 regression table): only the restriction
        // F:A marker was persisted; after a process restart, an OPEN
        // fault on .failed (FileNotFoundException on an existing file)
        // must not lose the restriction and restore unrestricted Present.
        val dir = tmp.newFolder()
        val original = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(committedChannelStore(dir).save(original))
        val updating = FileApprovalPendingStore(dir, "scope",
            renameOp = { _, _ -> false },
            writeOp = { f, bytes ->
                if (f.path.contains(".restricted")) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> atomicMarkerWrite(f, bytes)
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        assertFalse(updating.save(original.copy(stateCheckOnly = true)))
        val openFault = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (f.path.endsWith(".failed"))
                throw java.io.FileNotFoundException("open fault on existing marker")
            f.readBytes()
        })
        val during = openFault.load("job1")
        assertTrue("restriction must not be lost to an open fault, was $during",
            during !is PendingApprovalLoad.Present || during.record.stateCheckOnly)
        assertEquals(PendingApprovalLoad.Unreadable, during)
        assertEquals(
            PendingApprovalLoad.Present(original.copy(stateCheckOnly = true)),
            store(dir).load("job1"))
    }

    @Test fun restrictedBodyNotBypassedByOldUnrestrictedMarkerPair() {
        // Mandatory 6 (round 8 regression table): the restriction was
        // persisted ONLY in the body; the old unrestricted F:A +
        // .committed=A pair remains. While the body cannot be read, the
        // old pair must not restore the record as unrestricted.
        val dir = tmp.newFolder()
        val unrestricted = PendingApproval("job1", "op1", "doc1", 3)
        val restricted = unrestricted.copy(stateCheckOnly = true)
        val probe = store(dir)
        probe.fileFor("job1").writeBytes(PendingApprovalRecord.encode(restricted))
        File(probe.fileFor("job1").path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(unrestricted).decodeToString()).toByteArray())
        File(probe.fileFor("job1").path + ".committed").writeBytes("op1".toByteArray())
        assertEquals(PendingApprovalLoad.Present(restricted), probe.load("job1"))
        val mainPath = probe.fileFor("job1")
        val bodyFault = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (f == mainPath) throw java.io.IOException("body read fault")
            f.readBytes()
        })
        assertEquals(PendingApprovalLoad.Unreadable, bodyFault.load("job1"))
        assertEquals(PendingApprovalLoad.Present(restricted), store(dir).load("job1"))
    }

    @Test fun clearKeepsTombstoneUntilResurrectionChannelsAreGone() {
        // Mandatory 9 (round 8 regression table): body deletion succeeds
        // during clear(), but F:A / .committed=A cannot be deleted yet.
        // The .cleared tombstone must be dropped LAST — deleting it
        // before the channels are gone would resurrect the settled
        // operation as Present (the process-death window in the table).
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(record))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("op1".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("op1".toByteArray())
        val stuck = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f ->
                if (f.path.endsWith(".failed") || f.path.endsWith(".committed")) false
                else f.delete()
            })
        assertTrue(stuck.clear("job1", "op1"))
        assertFalse(mainPath.exists())
        assertTrue("tombstone must outlive the resurrection channels",
            File(mainPath.path + ".cleared").exists())
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun bodyAndTombstoneReadFaultsBlockCommittedRestoration() {
        // Mandatory 9 (round 8 regression table): body and .cleared are
        // BOTH unreadable while F:A + .committed=A remain. The committed
        // channel must not restore the (possibly settled) operation.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(record))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("op1".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("op1".toByteArray())
        val faulty = FileApprovalPendingStore(dir, "scope", readOp = { f ->
            if (f == mainPath || f.path.endsWith(".cleared"))
                throw java.io.IOException("read fault")
            f.readBytes()
        })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun markerWriteFailurePlusTempDeleteFailureRecoversAfterFaultClears() {
        // Mandatory 11 (round 8 regression table): the F: marker write
        // fails AND the temp deletion fails, leaving only the temp. The
        // operation was never published, so after recovery it classifies
        // known-unsent (from the temp itself) and cleans up normally.
        val dir = tmp.newFolder()
        val faulty = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { _, bytes ->
                !String(bytes, Charsets.UTF_8).startsWith("F:")
            },
            deleteOp = { f -> if (f.path.endsWith(".new")) false else f.delete() })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertFalse(faulty.save(record))
        val recovered = store(dir)
        assertEquals(PendingApprovalLoad.FailedUnsent(record), recovered.load("job1"))
        assertTrue(recovered.clearFailedUnsent("job1", "op1"))
        assertEquals(PendingApprovalLoad.None, recovered.load("job1"))
        val next = PendingApproval("job1", "op2", "doc1", 4)
        assertTrue(recovered.save(next))
        assertEquals(PendingApprovalLoad.Present(next), store(dir).load("job1"))
    }

    @Test fun orphanTempDeleteFailureDuringUnsentCleanupKeepsEvidence() {
        // Mandatory 11 (round 8 regression table): cleaning A up while
        // another operation's orphan temp cannot be deleted must fail
        // WITH A's evidence intact — the orphan disposal is part of the
        // cleanup verdict, not an afterthought after evidence deletion.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        unsentRecord(dir, recordA)
        val probe = store(dir)
        val tempPath = File(probe.fileFor("job1").path + ".new")
        tempPath.writeBytes(PendingApprovalRecord.encode(recordB))
        val faulty = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f.path.endsWith(".new")) false else f.delete() })
        assertFalse(faulty.clearFailedUnsent("job1", "opA"))
        assertTrue(tempPath.exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(recordA), store(dir).load("job1"))
        val recovered = store(dir)
        assertTrue(recovered.clearFailedUnsent("job1", "opA"))
        assertFalse(tempPath.exists())
        assertEquals(PendingApprovalLoad.None, recovered.load("job1"))
    }

    @Test fun mismatchRemovedDuringCommitReestablishesUnsentEvidence() {
        // Mandatory 13 (round 8 regression table): the C: rewrite
        // publishes mismatched bytes, the read-back sees the mismatch,
        // the mismatched file CAN be deleted this time, and the
        // .committed channel fails. Deleting the mismatch destroyed the
        // F: evidence, so save() must re-establish the unsent state —
        // the published body must never load as sendable afterwards.
        val dir = tmp.newFolder()
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> {
                        f.writeBytes(bytes.copyOf(4)) // truncated "C:op"
                        true
                    }
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertFalse(s.save(record))
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
    }

    @Test fun settledMarkerSurvivesBodyOpenFaultDuringNewSave() {
        // Mandatory 14 (round 8 regression table): S:A protects a settled
        // remnant body. A body OPEN fault (FileNotFoundException on an
        // existing file) during B's save must not be read as absence:
        // the S: protection stands until the body's absence or deletion
        // is actually confirmed, and the round-7 same-screen retry after
        // a successful cleanup is unaffected (covered elsewhere).
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("S:opA".toByteArray())
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f == mainPath)
                    throw java.io.FileNotFoundException("open fault on existing body")
                f.readBytes()
            },
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        assertFalse(faulty.save(PendingApproval("job1", "opB", "doc1", 3)))
        assertTrue(mainPath.exists())
        assertEquals("S:opA",
            File(mainPath.path + ".failed").readBytes().decodeToString())
    }

    @Test fun retireWithBodyOpenFaultNeverStripsUnsentMarker() {
        // Mandatory 15 (round 8 regression table): FailedUnsent(A) is
        // confirmed normally; inside retire, the body's re-read alone
        // hits an open fault and the body cannot be deleted either. The
        // unsent marker must NOT be deleted off a surviving body — the
        // handover aborts with A's evidence intact.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        unsentRecord(dir, recordA)
        val mainPath = store(dir).fileFor("job1")
        var bodyReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f == mainPath && ++bodyReads == 2)
                    throw java.io.FileNotFoundException("open fault in retire")
                f.readBytes()
            },
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        assertFalse(faulty.save(PendingApproval("job1", "opB", "doc1", 3)))
        assertTrue(mainPath.exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(recordA), store(dir).load("job1"))
    }

    @Test fun settledMarkerRestoreNeverLandsOnNewUnsentBody() {
        // Mandatory 15 (round 8 regression table): A's settled body is
        // cleaned, the S:A deletion fails, B's body is published, and
        // BOTH of B's committed channels fail. Restoring the snapshot
        // would land S:A on top of body B and resurrect B as sendable;
        // instead B's own unsent evidence must stand.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("S:opA".toByteArray())
        val faulty = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f.path.endsWith(".failed")) false else f.delete() },
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertFalse(faulty.save(recordB))
        assertEquals(PendingApprovalLoad.FailedUnsent(recordB), store(dir).load("job1"))
    }

    @Test fun consecutiveSaveFailuresRecoverToAcceptNewExplicitOperation() {
        // Mandatory 16 (round 8 regression table): A and B both publish
        // their bodies and both fail BOTH committed channels, in two
        // consecutive saves on the same screen. The marker restore must
        // not strand body B under F:A as permanently Unreadable: after
        // storage recovers, a fresh holder/store cleans B up as
        // known-unsent and a NEW explicit operation is accepted.
        val dir = tmp.newFolder()
        val failing = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertFalse(failing.save(recordA))
        assertFalse(failing.save(recordB))
        val recovered = store(dir)
        assertEquals(PendingApprovalLoad.FailedUnsent(recordB), recovered.load("job1"))
        assertTrue(recovered.clearFailedUnsent("job1", "opB"))
        assertEquals(PendingApprovalLoad.None, recovered.load("job1"))
        val recordC = PendingApproval("job1", "opC", "doc1", 3)
        assertTrue(recovered.save(recordC))
        assertEquals(PendingApprovalLoad.Present(recordC), store(dir).load("job1"))
    }

    @Test fun codecRejectsIncompleteTargetPair() {
        assertThrows(Exception::class.java) {
            PendingApprovalRecord.decode(
                """{"job_id":"j","operation_id":"o","source":"job_detail","document_id":"d"}"""
                    .toByteArray(), "j")
        }
    }

    // ---- Review follow-up 9: rounds for mandatories 5/6/9/11/12/13/14/15/16/17 ----

    @Test fun staleCommittedEvidenceDoesNotConfirmUnreadableBodyIdentity() {
        // Mandatory 5 (round 9 regression table): body A + F:A + a STALE
        // .committed=X from an older operation whose own cleanup failed.
        // The body stays unreadable through both classifications; the
        // marker only becomes readable again at the re-classification
        // gate. Round 8's exception (a) accepted .committed=X as
        // "identity confirmed" for body A and let B's save proceed,
        // stranding both operations as permanently Unreadable. Round 9:
        // readable evidence channels must AGREE on one operation.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        val markerPath = File(mainPath.path + ".failed")
        markerPath.writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        val markerBefore = markerPath.readBytes()
        var failedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                when {
                    f == mainPath -> throw java.io.IOException("body read fault")
                    f.path.endsWith(".failed") && ++failedReads <= 4 ->
                        throw java.io.IOException("marker read fault")
                    else -> f.readBytes()
                }
            },
            renameOp = { _, _ -> false })
        assertFalse(faulty.save(PendingApproval("job1", "opB", "doc1", 3)))
        assertTrue("prior marker must be byte-for-byte intact",
            markerPath.readBytes().contentEquals(markerBefore))
        assertTrue(mainPath.exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(recordA), store(dir).load("job1"))
    }

    @Test fun delayedRestrictionUpdateForOlderOperationRefusedOverNewerEvidence() {
        // Mandatory 5 (round 9 regression table): B's evidence (F:B +
        // .committed=B) is on disk and the prior state classifies
        // Unreadable (body unreadable + sidecar unreadable). A delayed
        // restriction update for the OLDER operation A must be refused:
        // round 8's exception (b) required only negative checks (no
        // channel in Failed state), so it would have overwritten B's
        // record with A's restriction. Round 9 requires every readable
        // channel to name the restriction's own operation.
        val dir = tmp.newFolder()
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(committedChannelStore(dir).save(recordB))
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        // An unreadable restriction sidecar is one Unreadable cause.
        File(mainPath.path + ".restricted").writeBytes(byteArrayOf(1, 2, 3))
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f == mainPath || f.path.endsWith(".restricted"))
                    throw java.io.IOException("read fault")
                f.readBytes()
            })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertFalse(faulty.save(
            PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)))
        // B's evidence is untouched: with the sidecar remnant removed, a
        // healthy store still restores exactly B.
        assertTrue(File(mainPath.path + ".restricted").delete())
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    @Test fun restrictionMarkerOpenFaultWithUnknownExistenceNeverRestoresUnrestricted() {
        // Mandatory 6 (round 9 regression table): only the restriction
        // F:A marker was persisted; after a restart, .failed hits an
        // open fault AND its existence cannot be confirmed either way
        // (the existence oracle reports Unknown — an I/O error on the
        // target path, the case the round-8 directory listing misread
        // as Absent). The restriction must not be lost: the load stays
        // Unreadable, never an unrestricted Present.
        val dir = tmp.newFolder()
        val original = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(committedChannelStore(dir).save(original))
        val updating = FileApprovalPendingStore(dir, "scope",
            renameOp = { _, _ -> false },
            writeOp = { f, bytes ->
                if (f.path.contains(".restricted")) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> atomicMarkerWrite(f, bytes)
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        assertFalse(updating.save(original.copy(stateCheckOnly = true)))
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed"))
                    throw java.io.FileNotFoundException("open fault on existing marker")
                f.readBytes()
            },
            existenceOp = { f -> if (f.path.endsWith(".failed")) null else f.exists() })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertEquals(
            PendingApprovalLoad.Present(original.copy(stateCheckOnly = true)),
            store(dir).load("job1"))
    }

    @Test fun undecodableRestrictedBodyNotBypassedByOldUnrestrictedMarkerPair() {
        // Mandatory 6 (round 9 regression table): the body holds the
        // RESTRICTED version of A but its bytes can no longer be decoded
        // at all; the old unrestricted F:A + .committed=A pair remains.
        // Round 8 only blocked the pair while the body could not be
        // READ; a decode failure fell through to the unrestricted
        // restoration and the already-restricted operation was resent.
        val dir = tmp.newFolder()
        val unrestricted = PendingApproval("job1", "op1", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(byteArrayOf(0x7B, 0x22, 0x6A)) // truncated JSON body
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(unrestricted).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("op1".toByteArray())
        val loaded = probe.load("job1")
        assertTrue("undecodable body must not restore unrestricted, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.Unreadable, loaded)
    }

    @Test fun settledBodyDeleteFailureWithPresentExistenceKeepsAllEvidence() {
        // Mandatory 9 (round 9 regression table): settled A with the
        // full evidence set; the body deletion FAILS and the existence
        // oracle confirms the body is still there (the round-8 listing
        // misjudged this as absence mid-enumeration and let load() drop
        // the marker, the committed evidence and finally the tombstone,
        // resurrecting the settled operation as Present). No evidence
        // may be dropped while the body remains.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(record))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("op1".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("op1".toByteArray())
        val stuck = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        assertEquals(PendingApprovalLoad.None, stuck.load("job1"))
        assertTrue("body must remain", mainPath.exists())
        assertTrue("marker must remain", File(mainPath.path + ".failed").exists())
        assertTrue("committed evidence must remain",
            File(mainPath.path + ".committed").exists())
        assertTrue("tombstone must remain", File(mainPath.path + ".cleared").exists())
        // Once storage recovers, the same settled operation clears fully.
        assertTrue(store(dir).clear("job1", "op1"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun firstClearWritesSettledEvidenceBeforeDeletingBody() {
        // Mandatory 9 (round 9 regression table): the FIRST clear of an
        // operation whose resurrection pair (F:A + .committed=A) is
        // still on disk and which has no tombstone yet. Dying right
        // after the body deletion used to resurrect the settled
        // operation as Present. Round 9 makes the settled evidence
        // durable BEFORE the body is touched — observed here through
        // the delete seam: at the moment the body deletion runs, the
        // .cleared tombstone must already exist.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(record))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("op1".toByteArray())
        val clearedPath = File(mainPath.path + ".cleared")
        var tombstoneExistedAtBodyDelete: Boolean? = null
        val observing = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f ->
                if (f == mainPath) tombstoneExistedAtBodyDelete = clearedPath.exists()
                f.delete()
            })
        assertTrue(observing.clear("job1", "op1"))
        assertEquals("settled evidence must precede the body deletion",
            true, tombstoneExistedAtBodyDelete)
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun partialTempAloneRecoversInsteadOfSuppressingForever() {
        // Mandatory 11 (round 9 regression table): a partially written
        // temp ALONE (no body, no marker, no committed evidence, no
        // sidecar) is a pre-publish scratch file of a save that died
        // before its rename — nothing was ever sent for it. Round 8
        // could only classify decodable temps, so this stayed
        // Unreadable forever. Round 9 disposes of it in load(); while
        // the disposal itself fails, suppression stays.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val tempPath = File(probe.fileFor("job1").path + ".new")
        tempPath.writeBytes(byteArrayOf(0x7B, 0x22)) // partial write
        val stuck = FileApprovalPendingStore(dir, "scope", deleteOp = { false })
        assertEquals(PendingApprovalLoad.Unreadable, stuck.load("job1"))
        assertTrue(tempPath.exists())
        assertEquals(PendingApprovalLoad.None, probe.load("job1"))
        assertFalse(tempPath.exists())
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun retireAbortsWhenPartialTempCannotBeDisposed() {
        // Mandatory 11 (round 9 regression table): retire of
        // FailedUnsent(A) meets a partially written temp whose deletion
        // fails. Round 8's retire ignored deleteTempFor's result and
        // dropped A's marker anyway, stranding the temp without its
        // evidence. Round 9 aborts the retire with A's marker intact.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        unsentRecord(dir, recordA)
        val mainPath = store(dir).fileFor("job1")
        File(mainPath.path + ".new").writeBytes(byteArrayOf(0x7B)) // partial temp
        val faulty = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f.path.endsWith(".new")) false else f.delete() })
        assertFalse(faulty.save(PendingApproval("job1", "opB", "doc1", 3)))
        assertTrue("unsent marker must survive the aborted retire",
            File(mainPath.path + ".failed").exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(recordA), store(dir).load("job1"))
    }

    @Test fun committedReadFaultWithPresentExistenceBlocksUnsentErasure() {
        // Mandatory 12 (round 9 regression table): .committed hits a
        // read fault that persists through load() AND through the
        // cleanup's re-classification, while the existence oracle
        // confirms the file is present (the round-8 listing misjudged
        // it Absent and eraseUnsent deleted a possibly-sent record).
        // The unsent erasure must be refused with all evidence intact.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "op1", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(record))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("op1".toByteArray())
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".committed"))
                    throw java.io.FileNotFoundException("open fault on committed evidence")
                f.readBytes()
            })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertFalse(faulty.clearFailedUnsent("job1", "op1"))
        assertTrue(mainPath.exists())
        assertTrue(File(mainPath.path + ".failed").exists())
        assertTrue(File(mainPath.path + ".committed").exists())
        assertEquals(PendingApprovalLoad.Present(record), store(dir).load("job1"))
    }

    @Test fun mismatchRemovedRestoresUnsentStateWithoutRecreateOrBodyDelete() {
        // Mandatory 13 (round 9 regression table): the C: rewrite
        // publishes mismatched bytes which are then removed (destroying
        // F:), the .committed channel fails, and the body cannot be
        // deleted. Round 9 restores the previous F: bytes as part of
        // the marker write itself, so the unsent state depends on
        // neither a post-hoc marker re-creation nor the body deletion:
        // the seam below fails every F: write after the first (the
        // pre-publish one and the in-write restore are the only two
        // that may succeed — a third would be a re-creation).
        val dir = tmp.newFolder()
        var fWrites = 0
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val s = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f == mainPath) false else f.delete() },
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> {
                        f.writeBytes(bytes.copyOf(4)) // truncated mismatch
                        true
                    }
                    String(bytes, Charsets.UTF_8).startsWith("F:") ->
                        if (++fWrites <= 2) atomicMarkerWrite(f, bytes) else false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertFalse(s.save(record))
        assertTrue("body deletion was refused, body remains", mainPath.exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
    }

    @Test fun confirmedMismatchRewriteExceptionIsNotCountedAsCommitted() {
        // Mandatory 13 (round 9 regression table), production marker
        // path: the published C: reads back as a CONFIRMED mismatch,
        // then the rewrite itself throws (the temp path is sabotaged
        // into a directory). Round 8 mapped that exception to
        // PublishedUnverified — counted as a commit — and the save
        // started the POST on a broken marker. Round 9: after a
        // confirmed mismatch, a rewrite exception is a removal /
        // restoration outcome, never a commit.
        val dir = tmp.newFolder()
        var failedReadBacks = 0
        val s = FileApprovalPendingStore(dir, "scope",
            markerReadBackOp = { f ->
                when {
                    f.path.endsWith(".committed") -> byteArrayOf(0)
                    f.path.endsWith(".failed") -> {
                        if (++failedReadBacks == 2) {
                            File(f.path + ".tmp").mkdir() // rewrite will throw
                            byteArrayOf(0)
                        } else f.readBytes()
                    }
                    else -> f.readBytes()
                }
            })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertFalse(s.save(record))
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
    }

    @Test fun settledMarkerRecoveredDuringSaveRefusesNewMarkerWhileBodyRemains() {
        // Mandatory 14 (round 9 regression table): the initial marker
        // read fails transiently, so save() does not see S:A up front;
        // load() then recovers and confirms S:A, but the settled body
        // cannot be deleted. Round 8 only ran the settled-remnant
        // cleanup on the initial read, so F:B was published over S:A
        // and the settled A came back Present. Round 9 re-checks for
        // S: after classification, before any new marker is published.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("S:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        var failedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed") && ++failedReads == 1)
                    throw java.io.IOException("initial marker read fault")
                f.readBytes()
            },
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        assertFalse(faulty.save(PendingApproval("job1", "opB", "doc1", 3)))
        assertTrue(mainPath.exists())
        assertEquals("S:opA",
            File(mainPath.path + ".failed").readBytes().decodeToString())
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun retireWithExistencePresentAndDeleteFailureKeepsUnsentMarker() {
        // Mandatory 15 (round 9 regression table): inside retire, the
        // body cannot be deleted and the existence oracle confirms it
        // is still present (the round-8 listing misjudged this as
        // Absent mid-enumeration). The unsent marker must not be
        // stripped off a surviving body.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        unsentRecord(dir, recordA)
        val mainPath = store(dir).fileFor("job1")
        val faulty = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f == mainPath) false else f.delete() },
            existenceOp = { f -> if (f == mainPath) true else f.exists() })
        assertFalse(faulty.save(PendingApproval("job1", "opB", "doc1", 3)))
        assertTrue(mainPath.exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(recordA), store(dir).load("job1"))
    }

    @Test fun newBodyPublishedThenMisjudgedAbsentNeverRestoresSettledMarker() {
        // Mandatory 15 (round 9 regression table): A's settled body is
        // cleaned but S:A's deletion fails; B's body is then published
        // and both of B's commit channels fail. When the post-failure
        // judgement re-reads the body, a read fault plus an existence
        // misjudgement reports it Absent. Round 8 restored S:A over
        // body B on that basis, resurrecting B as sendable. Round 9
        // keys the judgement on saveInternal's own publication fact:
        // the new body WAS published, so the prior marker is never
        // restored and B keeps its own unsent evidence.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("S:opA".toByteArray())
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f == mainPath) throw java.io.IOException("body read fault")
                f.readBytes()
            },
            deleteOp = { f -> if (f.path.endsWith(".failed")) false else f.delete() },
            existenceOp = { f -> if (f == mainPath) false else f.exists() },
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertFalse(faulty.save(recordB))
        assertEquals(PendingApprovalLoad.FailedUnsent(recordB), store(dir).load("job1"))
    }

    @Test fun consecutiveCommitFailuresWithBodyFaultAfterPublishRecoverAsLatestUnsent() {
        // Mandatory 16 (round 9 regression table): A and B both fail
        // both commit channels in consecutive saves; during B's save
        // the body re-read faults and existence is misjudged Absent.
        // Round 8 restored F:A over body B, stranding it as permanently
        // Unreadable. Round 9: B's publication fact governs, B keeps
        // its own unsent evidence, and after recovery a fresh store
        // cleans B up and accepts a new explicit operation.
        val dir = tmp.newFolder()
        val failing = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse(failing.save(recordA))
        val mainPath = store(dir).fileFor("job1")
        val faultyB = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f == mainPath) throw java.io.IOException("body read fault")
                f.readBytes()
            },
            existenceOp = { f -> if (f == mainPath) false else f.exists() },
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertFalse(faultyB.save(recordB))
        val recovered = store(dir)
        assertEquals(PendingApprovalLoad.FailedUnsent(recordB), recovered.load("job1"))
        assertTrue(recovered.clearFailedUnsent("job1", "opB"))
        assertEquals(PendingApprovalLoad.None, recovered.load("job1"))
        val recordC = PendingApproval("job1", "opC", "doc1", 3)
        assertTrue(recovered.save(recordC))
        assertEquals(PendingApprovalLoad.Present(recordC), store(dir).load("job1"))
    }

    @Test fun restrictionUpdateTempAloneIsNeverClassifiedUnsent() {
        // Mandatory 17 (round 9 regression table): A was saved and sent
        // (C:A + .committed=A on disk); a fingerprint_mismatch then
        // drove a restriction update whose stateCheckOnly temp was
        // written but never renamed before the process died, and the
        // body is gone. Round 8's temp-alone classification returned
        // FailedUnsent(A) and eraseUnsent could delete a SENT
        // operation's evidence. Round 9 excludes restriction-update
        // temps and temps whose operation holds commit evidence.
        val dir = tmp.newFolder()
        val restricted = PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val tempPath = File(mainPath.path + ".new")
        tempPath.writeBytes(PendingApprovalRecord.encode(restricted))
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        val loaded = probe.load("job1")
        assertTrue("restriction temp must not classify unsent, was $loaded",
            loaded !is PendingApprovalLoad.FailedUnsent)
        assertEquals(PendingApprovalLoad.Unreadable, loaded)
        assertFalse(probe.clearFailedUnsent("job1", "opA"))
        assertTrue(tempPath.exists())
        assertTrue(File(mainPath.path + ".committed").exists())
        // Same exclusion via the committed channel alone: a decodable
        // non-restricted temp whose operation is named by .committed.
        val dir2 = tmp.newFolder()
        val probe2 = store(dir2)
        val mainPath2 = probe2.fileFor("job1")
        File(mainPath2.path + ".new").writeBytes(
            PendingApprovalRecord.encode(PendingApproval("job1", "opA", "doc1", 3)))
        File(mainPath2.path + ".committed").writeBytes("opA".toByteArray())
        assertEquals(PendingApprovalLoad.Unreadable, probe2.load("job1"))
        assertFalse(probe2.clearFailedUnsent("job1", "opA"))
    }

    // ---- Review follow-up 10: rounds for mandatories 5/6/9/11/12/13/14/18/19 ----

    @Test fun delayedRestrictionRefusedWhenOnlyBodyOfNewerOperationUnreadable() {
        // Mandatory 5-1 (round 10 regression table): B's body ALONE is
        // unreadable (F:B + .committed=B readable, sidecar confirmed
        // absent). Round 9's exception (a) — identity confirmed by B's
        // committed evidence — let a delayed restriction update for the
        // OLDER operation A through, replacing B's evidence. Round 10:
        // exception (a) never authorises a restriction update for a
        // different operation.
        val dir = tmp.newFolder()
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(store(dir).save(recordB))
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f == mainPath) throw java.io.IOException("body read fault")
                f.readBytes()
            })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertFalse(faulty.save(
            PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)))
        // B's evidence is untouched once reads recover.
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    @Test fun unconfirmedPresentRefusesDifferentOperationSave() {
        // Mandatory 5-2 (round 10): a Present (possibly-sent, outcome
        // unconfirmed) record must not be replaced by a different
        // operation's save at store level either — the holder-side
        // suppression is the first line, this is the guarantee behind
        // it. A same-operation restriction update still goes through.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue(store(dir).save(recordA))
        assertFalse(store(dir).save(PendingApproval("job1", "opB", "doc1", 4)))
        assertEquals(PendingApprovalLoad.Present(recordA), store(dir).load("job1"))
        assertTrue(store(dir).save(recordA.copy(stateCheckOnly = true)))
        assertEquals(PendingApprovalLoad.Present(recordA.copy(stateCheckOnly = true)),
            store(dir).load("job1"))
    }

    @Test fun corruptRestrictionMarkerNeverRestoresUnrestrictedRecord() {
        // Mandatory 6 (round 10 regression table): only the restriction
        // F:A update was persisted; the marker's bytes are then damaged
        // (read succeeds, decode fails). The marker may have held the
        // restriction, so the unrestricted body A + .committed=A must
        // not restore a resendable record.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes(
            "F:{damaged-restriction".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        val loaded = probe.load("job1")
        assertTrue("corrupt marker must not restore unrestricted, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.Unreadable, loaded)
    }

    @Test fun firstClearPrePersistsSettledEvidenceDespitePairReReadFault() {
        // Mandatory 9-1 (round 10 regression table): the first load()
        // succeeds, but the resurrection pair (.failed / .committed)
        // cannot be re-read during clear(). Round 9 skipped the
        // pre-persist on exactly that re-read, deleted the body, and
        // the settled operation resurrected as Present once reads
        // recovered. Round 10: the pre-persist does not depend on
        // re-reading the pair.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        // The pair re-read inside clear() is the .committed read AFTER
        // the two loads' reads (the test's load and clear's own load):
        // it throws from the third read on. The process-death point is
        // observed through the delete seam: at the moment the body
        // deletion runs, A's tombstone must ALREADY be durable.
        var committedReads = 0
        val clearedPath = File(mainPath.path + ".cleared")
        var tombstoneExistedAtBodyDelete: Boolean? = null
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".committed") && ++committedReads >= 3)
                    throw java.io.IOException("pair re-read fault")
                f.readBytes()
            },
            deleteOp = { f ->
                if (f == mainPath) tombstoneExistedAtBodyDelete = clearedPath.exists()
                f.delete()
            })
        assertEquals(PendingApprovalLoad.Present(recordA), faulty.load("job1"))
        assertTrue(faulty.clear("job1", "opA"))
        assertEquals("settled evidence must precede the body deletion " +
            "even when the pair cannot be re-read", true, tombstoneExistedAtBodyDelete)
        assertEquals("opA", clearedPath.readBytes().decodeToString())
        val after = store(dir).load("job1")
        assertTrue("settled operation must not resurrect, was $after",
            after !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.None, after)
    }

    @Test fun firstClearWithForeignTombstoneRemnantStillSettlesOwnOperation() {
        // Mandatory 9-2 (round 10 regression table): a leftover
        // .cleared=X from an older operation is still on disk. Round 9
        // read it as "a tombstone exists" and skipped A's pre-persist;
        // dying right after A's body deletion resurrected A through
        // F:A + .committed=A. Round 10: X's tombstone is no substitute
        // for A's own settled evidence (the S: channel carries it).
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        // Simulate the crash point: channel deletions after the body
        // deletion all fail.
        val stuck = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f == mainPath) f.delete() else false })
        stuck.clear("job1", "opA")
        assertFalse("body deletion happened", mainPath.exists())
        val after = store(dir).load("job1")
        assertTrue("settled A must not resurrect, was $after",
            after !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.None, after)
        // X's tombstone was not consumed by A's clear.
        assertEquals("opX", File(mainPath.path + ".cleared").readBytes().decodeToString())
    }

    @Test fun settledRemnantPairDoesNotBlockPartialTempRecovery() {
        // Mandatory 11 (round 10 regression table): .cleared=X +
        // .committed=X remnants (X settled, its channels' deletions
        // lagged) plus a partially written temp of a later save that
        // died before publishing. Round 9 required .committed to be
        // fully Absent for the temp disposal, so this stayed Unreadable
        // forever. Round 10 cleans the settled remnants with the temp.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        val tempPath = File(mainPath.path + ".new")
        tempPath.writeBytes(byteArrayOf(0x7B, 0x22)) // partial write
        assertEquals(PendingApprovalLoad.None, probe.load("job1"))
        assertFalse(tempPath.exists())
        // And the job accepts a genuinely new operation afterwards.
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue(probe.save(recordA))
        assertEquals(PendingApprovalLoad.Present(recordA), store(dir).load("job1"))
    }

    @Test fun singleCommitChannelAloneKeepsSuppressionWhenBodyLost() {
        // Mandatory 12 (round 10 regression table): save success is an
        // OR over the commit channels, so suppression on body loss is
        // an OR too. Each single-channel shape stays Unreadable.
        // (i) C:A only.
        val dir1 = tmp.newFolder()
        val probe1 = store(dir1)
        File(probe1.fileFor("job1").path + ".failed").writeBytes("C:opA".toByteArray())
        assertEquals(PendingApprovalLoad.Unreadable, probe1.load("job1"))
        // (ii) .committed=A only.
        val dir2 = tmp.newFolder()
        val probe2 = store(dir2)
        File(probe2.fileFor("job1").path + ".committed").writeBytes("opA".toByteArray())
        assertEquals(PendingApprovalLoad.Unreadable, probe2.load("job1"))
        // (iii) C:A + .committed read fault.
        val dir3 = tmp.newFolder()
        val probe3 = store(dir3)
        val mainPath3 = probe3.fileFor("job1")
        File(mainPath3.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath3.path + ".committed").writeBytes("opA".toByteArray())
        val faulty = FileApprovalPendingStore(dir3, "scope",
            readOp = { f ->
                if (f.path.endsWith(".committed")) throw java.io.IOException("read fault")
                f.readBytes()
            })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
    }

    @Test fun mismatchWithRestoreAndEveryFallbackFailingNeverLeavesSendableBody() {
        // Mandatory 13 (round 10 regression table): the C: rewrite
        // publishes mismatched bytes; restoring the previous F: bytes
        // fails; the other commit channel fails; the post-failure
        // marker re-establishment (atomic and direct) fails; the body
        // deletion fails. Round 9 deleted the mismatched marker first
        // and could end with the body standing alone (sendable).
        // Round 10 never deletes the mismatched bytes without a
        // replacement: the body is never left marker-less.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        var fWrites = 0
        val s = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f == mainPath) false else f.delete() },
            writeOp = { f, bytes ->
                // The direct-write fallback on the marker file fails;
                // every other plain write (temp files) works.
                if (f.path.endsWith(".failed")) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> {
                        f.writeBytes(bytes.copyOf(4)) // truncated mismatch
                        true
                    }
                    String(bytes, Charsets.UTF_8).startsWith("F:") ->
                        if (++fWrites <= 1) atomicMarkerWrite(f, bytes) else false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertFalse(s.save(record))
        assertTrue("body deletion was refused, body remains", mainPath.exists())
        assertTrue("a marker must remain beside the body",
            File(mainPath.path + ".failed").exists())
        val loaded = store(dir).load("job1")
        assertTrue("failed save must never leave a sendable body, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        // Round 16 expectation correction: this round-10 test expected
        // Unreadable, but round 15's armed failed-save tombstone (still
        // standing here — the save reported failure and its disarm was
        // never reached) proves this exact operation was never sent,
        // so the precise classification is FailedUnsent, exactly as in
        // failedSaveTombstoneOutranksSurvivingCommitPair. The round-10
        // invariant (never a sendable body) is unchanged; the test had
        // been failing since round 15 on this stale expectation.
        assertEquals(PendingApprovalLoad.FailedUnsent(record), loaded)
    }

    @Test fun mismatchedMarkerStateMidWriteIsNeverSendable() {
        // Mandatory 13 (round 10 regression table): the process-death
        // point right after a mismatched publication, before any
        // restoration — observed from inside the write seam with a
        // fresh store (a restarted process). The state at that point
        // is body + mismatched marker, which must not load sendable.
        val dir = tmp.newFolder()
        var observedMidWrite: PendingApprovalLoad? = null
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> atomicMarkerWrite(f, bytes)
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> {
                        f.writeBytes(bytes.copyOf(4)) // truncated mismatch
                        observedMidWrite = store(dir).load("job1")
                        true
                    }
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        val record = PendingApproval("job1", "op1", "doc1", 3)
        assertTrue(s.save(record))
        assertTrue("mid-write state must not be sendable, was $observedMidWrite",
            observedMidWrite != null && observedMidWrite !is PendingApprovalLoad.Present)
        // Round 15 (mandatory 13): the failed-save tombstone is armed
        // before publishing, so at this mid-write point the state is
        // not merely Unreadable — it is known-unsent (FailedUnsent),
        // which is the truth at that instant: save() has not returned,
        // so nothing has been sent. The round-10 invariant (never
        // sendable at the process-death point) is preserved.
        assertEquals(PendingApprovalLoad.FailedUnsent(record), observedMidWrite)
        assertEquals(PendingApprovalLoad.Present(record), store(dir).load("job1"))
    }

    @Test fun settledMarkerRecheckReadFailureRefusesNewSaveWhileBodyRemains() {
        // Mandatory 14 (round 10 regression table): the initial marker
        // read and the snapshot read fail; load() then recovers and
        // sees S:A (returning None because the settled body cannot be
        // deleted); the final re-check before publishing fails again.
        // Round 9 only refused on a READABLE S: at the re-check, so
        // F:B was published over S:A and settled A resurrected as
        // Present. Round 10 refuses while the body remains.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("S:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        var failedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed")) {
                    val n = ++failedReads
                    // Reads: 1 = initial marker, 2 = snapshot, 3 = the
                    // load() classification (succeeds, sees S:A),
                    // 4 = the final re-check (fails again).
                    if (n != 3) throw java.io.IOException("marker read fault")
                }
                f.readBytes()
            },
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        assertFalse(faulty.save(PendingApproval("job1", "opB", "doc1", 3)))
        assertTrue(mainPath.exists())
        assertEquals("S:opA",
            File(mainPath.path + ".failed").readBytes().decodeToString())
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun clearedTombstoneOutranksCommitEvidenceWhenBodyAbsent() {
        // Mandatory 18 (round 10 regression table): body absent,
        // C:A + .committed=A + .cleared=A — clear() had succeeded, so a
        // new holder/process must read the operation as settled, not
        // Unreadable forever. The remnants are cleaned up so the job
        // accepts a new operation.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opA".toByteArray())
        assertEquals(PendingApprovalLoad.None, probe.load("job1"))
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(probe.save(recordB))
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    @Test fun firstClearOfFullyCommittedOperationSurvivesDeathAfterBodyDeletion() {
        // Mandatory 18 (round 10 regression table): a normal save with
        // BOTH commit channels durable; the first clear then dies
        // right after the body deletion (every channel deletion
        // fails). Round 9's pre-persist only covered the F: form, so
        // C:A + .committed=A remained with no settled evidence and the
        // next load was Unreadable forever. Round 10 pre-persists the
        // tombstone for the committed form too.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue(store(dir).save(recordA))
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val clearedPath = File(mainPath.path + ".cleared")
        var tombstoneExistedAtBodyDelete: Boolean? = null
        val stuck = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f ->
                if (f == mainPath) {
                    // The process-death point: if clear() dies right
                    // here, the tombstone must already be durable.
                    tombstoneExistedAtBodyDelete = clearedPath.exists()
                    f.delete()
                } else false
            })
        stuck.clear("job1", "opA")
        assertFalse("body deletion happened", mainPath.exists())
        assertEquals("settled evidence must precede the body deletion",
            true, tombstoneExistedAtBodyDelete)
        assertEquals("opA", clearedPath.readBytes().decodeToString())
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun unreadableTempIsNeverDeletedAndReclassifiesAfterRecovery() {
        // Mandatory 19 (round 10 regression table): a complete
        // restricted temp is the ONLY remaining record of an
        // already-sent operation; its read fails transiently while the
        // existence oracle confirms it is present. Round 9's temp
        // disposal treated "cannot decode" and "cannot read" alike
        // and deleted it. Round 10 keeps suppression and the file, and
        // re-classifies (still protected) once reads recover.
        val dir = tmp.newFolder()
        val restricted = PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val tempPath = File(mainPath.path + ".new")
        tempPath.writeBytes(PendingApprovalRecord.encode(restricted))
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".new")) throw java.io.IOException("temp read fault")
                f.readBytes()
            },
            existenceOp = { f -> if (f.path.endsWith(".new")) true else f.exists() })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertTrue("a read-failed temp must not be deleted", tempPath.exists())
        // After recovery the same temp is still protected evidence:
        // never known-unsent, never erasable as such.
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
        assertTrue(tempPath.exists())
        assertFalse(probe.clearFailedUnsent("job1", "opA"))
    }

    @Test fun restrictionTempWithoutAnyCommitEvidenceIsNeverClassifiedUnsent() {
        // Optional 1 of round 9 / mandatory 17+19 (round 10): the
        // round-9 test always created .committed, so the existing
        // committed-channel check classified the load before the new
        // stateCheckOnly branch was reached. Independent case: a
        // restricted temp with NO C: marker and NO .committed at all
        // must still never be classified known-unsent.
        val dir = tmp.newFolder()
        val restricted = PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)
        val probe = store(dir)
        val tempPath = File(probe.fileFor("job1").path + ".new")
        tempPath.writeBytes(PendingApprovalRecord.encode(restricted))
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
        assertFalse(probe.clearFailedUnsent("job1", "opA"))
        assertTrue(tempPath.exists())
    }

    // ---- Review follow-up 11: mandatories 5/9/12/13/18/19/20/21 ----

    @Test fun holderFallbackMarkRestrictedCannotHideNewerOperationEvidence() {
        // Mandatory 5-1 (round 11 regression table): B's body alone is
        // unreadable; F:B + .committed=B are readable (the save committed
        // ONLY through the .committed channel, so the marker is F:B).
        // A's delayed fingerprint_mismatch is processed exactly the way
        // BoardHolder processes it: save(A, restricted) is refused, the
        // re-load is Unreadable, and the fallback calls markRestricted(A).
        // Round 10's markRestricted replaced the sidecar by rename BEFORE
        // any ID check, publishing .restricted=A over B's evidence.
        val dir = tmp.newFolder()
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(committedChannelStore(dir).save(recordB))
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        assertEquals("F:" + PendingApprovalRecord.encode(recordB).decodeToString(),
            File(mainPath.path + ".failed").readBytes().decodeToString())
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f == mainPath) throw java.io.IOException("body read fault")
                f.readBytes()
            })
        val restrictedA = PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)
        assertFalse(faulty.save(restrictedA))
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertFalse("the fallback sidecar must not be published over B's evidence",
            faulty.markRestricted(restrictedA))
        assertFalse(File(mainPath.path + ".restricted").exists())
        // Once reads recover, B's record is exactly as it was.
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    @Test fun loneCommittedReadFaultRecoveryStillRefusesDifferentOperationSave() {
        // Mandatory 5-2 + 12-1 (round 11 regression table): only
        // .committed=A remains; its read fails during the holder-side
        // pre-checks and recovers by the time save(B) re-classifies.
        // Round 10: the fault-time loads returned None (12-1), and
        // exception (a) had no body-existence condition, so save(B)
        // replaced A on channels that "agreed" vacuously.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".committed")) throw java.io.IOException("read fault")
                f.readBytes()
            },
            existenceOp = { f -> if (f.path.endsWith(".committed")) true else f.exists() })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertFalse(store(dir).save(PendingApproval("job1", "opB", "doc1", 3)))
        assertEquals("opA", File(mainPath.path + ".committed").readBytes().decodeToString())
        assertEquals(PendingApprovalLoad.Unreadable, store(dir).load("job1"))
    }

    @Test fun clearRetryKeepsSettledMarkerWhileBodyStillPresent() {
        // Mandatory 9 (round 11 regression table): S:A was pre-persisted,
        // the body deletion failed, the re-persist failed too, and the
        // holder retries clear(). load() returns None (the S: evidence
        // settles A) while the body is STILL there. Round 10's None
        // branch deleted S:A anyway; dying before the following
        // re-classification resurrected the settled A as Present.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("S:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        val stuck = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        assertTrue(stuck.clear("job1", "opA"))
        assertTrue("body deletion was refused, body remains", mainPath.exists())
        assertEquals("the sole settled evidence must survive the retry",
            "S:opA", File(mainPath.path + ".failed").readBytes().decodeToString())
        val after = store(dir).load("job1")
        assertTrue("settled A must not resurrect, was $after",
            after !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.None, after)
    }

    @Test fun settledRemnantCleanupStillEvaluatesNewerOperationCommitEvidence() {
        // Mandatory 12-2 (round 11 regression table): settled X's pair
        // (.committed=X + .cleared=X) remains; the newer A got C:A
        // published but could not replace .committed/.cleared; A's POST
        // response was lost and A's body is gone. Round 10 cleaned X
        // and returned None without ever evaluating A's C: evidence.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
        // And it stays suppressed on the next load too (X's remnants are
        // gone by then; A's lone C: still suppresses).
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
    }

    @Test fun markerSnapshotReadFailureNeverDeletesMismatchedMarker() {
        // Mandatory 13 (round 11 regression table): the old F:A bytes
        // cannot be READ at the C: rewrite (the rename seam arms the
        // fault, modelling a fault that begins after the F: write); the
        // C: publication is truncated (mismatch) and the other commit
        // channel fails. Round 10 treated the failed snapshot read as
        // "no previous content" and deleted the mismatched marker via
        // gone(), leaving the body standing alone as sendable Present.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        var failFailedReads = false
        val s = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (failFailedReads && f.path.endsWith(".failed"))
                    throw java.io.IOException("snapshot read fault")
                f.readBytes()
            },
            renameOp = { from, to ->
                val ok = from.renameTo(to)
                if (ok && to == mainPath) failFailedReads = true
                ok
            },
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> {
                        f.writeBytes(bytes.copyOf(4)) // truncated mismatch
                        true
                    }
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse(s.save(record))
        failFailedReads = false
        assertTrue("a marker must remain beside the body",
            File(mainPath.path + ".failed").exists())
        val loaded = store(dir).load("job1")
        assertTrue("failed save must never leave a sendable body, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.FailedUnsent(record), loaded)
    }

    @Test fun settledMarkerIsDeletedOnlyAfterCommitEvidence() {
        // Mandatory 18 (round 11 regression table): S:A is A's ONLY
        // settled evidence (.cleared is held by X); the body deletion
        // succeeds. Round 10 deleted S:A before .committed=A, so dying
        // between the two stranded a lone .committed (permanent
        // Unreadable for an already-settled operation). The deletion
        // ORDER is the invariant: commit evidence first, S: after.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue(store(dir).save(recordA))
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        val deletionOrder = mutableListOf<String>()
        val recording = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f ->
                when {
                    f.path.endsWith(".committed") -> deletionOrder.add("committed")
                    f.path.endsWith(".failed") -> deletionOrder.add("failed")
                    f.path.endsWith(".cleared") -> deletionOrder.add("cleared")
                }
                f.delete()
            })
        assertTrue(recording.clear("job1", "opA"))
        val committedIdx = deletionOrder.indexOf("committed")
        val failedIdx = deletionOrder.indexOf("failed")
        assertTrue("both channels were deleted: $deletionOrder",
            committedIdx >= 0 && failedIdx >= 0)
        assertTrue("commit evidence must be deleted before the S: marker: $deletionOrder",
            committedIdx < failedIdx)
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun readFailedTempWithUnknownExistenceKeepsSuppression() {
        // Mandatory 19 (round 11 regression table): a complete
        // restricted temp is the only trace of an already-sent
        // operation; its open fails AND the existence oracle returns
        // Unknown. Round 10 re-asked the oracle at the final judgement
        // and downgraded the ReadFailed to None, releasing suppression
        // (and a later save could overwrite the same .new).
        val dir = tmp.newFolder()
        val restricted = PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val tempPath = File(mainPath.path + ".new")
        tempPath.writeBytes(PendingApprovalRecord.encode(restricted))
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".new")) throw java.io.IOException("temp read fault")
                f.readBytes()
            },
            existenceOp = { f -> if (f.path.endsWith(".new")) null else f.exists() })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertTrue("a read-failed temp must not be deleted", tempPath.exists())
        assertFalse("a later save must not overwrite the unconfirmed temp",
            faulty.save(PendingApproval("job1", "opB", "doc1", 3)))
        assertTrue(tempPath.exists())
        assertTrue("the temp still holds the restricted record",
            tempPath.readBytes().contentEquals(PendingApprovalRecord.encode(restricted)))
    }

    @Test fun cleanedSettledCommitEvidenceIsNotRestoredByFailedSave() {
        // Mandatory 20 (round 11 regression table): settled X's pair
        // (C:X + .cleared=X) is cleaned by the load() INSIDE B's save;
        // B then fails before publishing (rename fails). Round 10's
        // snapshot restore put the cleaned C:X back — without .cleared,
        // a lone C:X that suppresses the job forever.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("C:opX".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        val failing = FileApprovalPendingStore(dir, "scope",
            renameOp = { _, _ -> false })
        assertFalse(failing.save(recordB))
        val markerNow = File(mainPath.path + ".failed").readBytes().decodeToString()
        assertFalse("cleaned C:X must not be restored alone, marker was $markerNow",
            markerNow == "C:opX")
        assertEquals(PendingApprovalLoad.FailedUnsent(recordB), store(dir).load("job1"))
    }

    @Test fun loneCommitEvidenceWithRecoveryCopyRestoresRecordForSameIdResend() {
        // Mandatory 21 (round 11 regression table): A's save committed
        // through ONE channel (.committed only); the POST response was
        // lost; the body and the marker were then lost too. Round 10
        // could only return Unreadable — suppression with NO path to
        // the §5 same-ID resend that produces a termination outcome.
        // Round 11: the recovery copy written at the commit point holds
        // the full record (same operation_id, saved target, restriction
        // state), so a fresh process restores Present(A) and the holder
        // resends the SAME id; a success response then settles it.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue(committedChannelStore(dir).save(recordA))
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        assertTrue(File(mainPath.path + ".recovery").exists())
        assertTrue(mainPath.delete())
        assertTrue(File(mainPath.path + ".failed").delete())
        // Fresh store = fresh process. The record comes back Present
        // with its full identity — resendable with the same ID, never
        // a fabricated new one.
        assertEquals(PendingApprovalLoad.Present(recordA), store(dir).load("job1"))
        // The resend's success settles it through the normal clear.
        assertTrue(store(dir).clear("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun recoveryCopyAloneWithoutCommitEvidenceDoesNotRestore() {
        // Mandatory 21 (boundary): the recovery copy is NOT commit
        // evidence by itself — a save that never reached a commit
        // channel never wrote one, and a stray recovery copy without a
        // surviving commit channel naming the same operation must not
        // manufacture a Present.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".recovery").writeBytes(
            PendingApprovalRecord.encode(PendingApproval("job1", "opA", "doc1", 3)))
        val loaded = probe.load("job1")
        assertTrue("recovery alone must not restore, was $loaded",
            loaded !is PendingApprovalLoad.Present)
    }

    @Test fun unrestrictedTempWithCommittedMarkerOnlyIsNeverClassifiedUnsent() {
        // Optional 1 of round 9 / mandatory 17 (round 10): independent
        // case — an UNRESTRICTED temp whose operation is named by a
        // C: marker, with NO .committed file. The round-9 test's
        // .committed classified this before the new marker branch;
        // the C:-only shape must be suppressed through the marker
        // branch itself.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".new").writeBytes(
            PendingApprovalRecord.encode(PendingApproval("job1", "opA", "doc1", 3)))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
        assertFalse(probe.clearFailedUnsent("job1", "opA"))
    }

    // ---- Review follow-up 12: mandatories 5/6/11/12/18/19/20/21/22 ----

    @Test fun markRestrictedRefusesWhenOtherOperationEvidenceUnreadable() {
        // Mandatory 5-1 (round 12): B's body is lost; C:B + .recovery=B
        // remain but BOTH fail to read during the alternative save's
        // pre-check. Round 11 collected only readable ids, so the empty
        // namedOps passed and .restricted=A was published over B.
        val dir = tmp.newFolder()
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("C:opB".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordB))
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed") || f.path.endsWith(".recovery"))
                    throw java.io.IOException("evidence read fault")
                f.readBytes()
            })
        val restrictedA = PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)
        assertFalse(faulty.markRestricted(restrictedA))
        assertFalse(File(mainPath.path + ".restricted").exists())
    }

    @Test fun markRestrictedRefusesWhenTempHoldsOtherOperation() {
        // Mandatory 5-1 (round 12): the body temp (.new) was not part of
        // round 11's pre-check at all. A temp holding B's record must
        // veto A's alternative restriction save.
        val dir = tmp.newFolder()
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".new").writeBytes(PendingApprovalRecord.encode(recordB))
        val restrictedA = PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)
        assertFalse(probe.markRestricted(restrictedA))
        assertFalse(File(mainPath.path + ".restricted").exists())
    }

    @Test fun restrictionUpdateSyncsRecoverySoBodyLossRestoresRestricted() {
        // Mandatory 6 (round 12): A is saved normally (.recovery holds
        // the UNRESTRICTED A), then restricted. The restriction save's
        // sidecar creation fails, but the restricted body save succeeds
        // and the marker ends as C:A. Round 11 never refreshed
        // .recovery on a restriction update, so a later body loss
        // restored the unrestricted A from the stale recovery copy.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue(store(dir).save(recordA))
        val noSidecar = FileApprovalPendingStore(dir, "scope",
            writeOp = { f, bytes ->
                if (f.path.contains(".restricted")) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertTrue(noSidecar.save(restrictedA))
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        assertFalse(File(mainPath.path + ".restricted").exists())
        // The recovery copy itself must now carry the restriction.
        val recoveryBytes = File(mainPath.path + ".recovery").readBytes()
        assertTrue(PendingApprovalRecord.decode(recoveryBytes, "job1").stateCheckOnly)
        // Body loss: only C:A + .committed=A + .recovery remain.
        assertTrue(mainPath.delete())
        val loaded = store(dir).load("job1")
        assertEquals(PendingApprovalLoad.Present(restrictedA), loaded)
    }

    @Test fun corruptRestrictionMarkerWithOldRecoveryDoesNotRestoreUnrestricted() {
        // Mandatory 6 (round 12): the restriction lived only in the F:
        // marker, which is now corrupt; the body is gone and the old
        // unrestricted .recovery + .committed remain. Round 11 restored
        // Present(A) unrestricted before ever reaching the Corrupt
        // judgement.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes(byteArrayOf(0x46, 0x3A, 0x7B, 0x22))
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
    }

    @Test fun incompleteCommitMarkerAloneDoesNotSuppressForever() {
        // Mandatory 11+13 (round 12): a truncated "C:" with NO valid
        // operation id was decoded as Committed("") and suppressed the
        // job forever, even though the save that produced it never sent
        // anything and the body was deleted. It is corrupt scratch:
        // with no other evidence naming an operation, the job recovers.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("C:".toByteArray())
        assertEquals(PendingApprovalLoad.None, probe.load("job1"))
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue(probe.save(record))
        assertEquals(PendingApprovalLoad.Present(record), store(dir).load("job1"))
    }

    @Test fun settledCleanupWithUnreadableNewerMarkerDoesNotReturnNone() {
        // Mandatory 12-2a (round 12): C:A + .committed=X + .cleared=X,
        // and A's marker now fails to READ. Round 11's otherEvidence
        // only counted evidence that yielded an operation id, so the
        // ReadFailed marker was invisible and the load returned None,
        // releasing A's suppression.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed")) throw java.io.IOException("marker read fault")
                f.readBytes()
            })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
    }

    @Test fun settledCleanupDoesNotRestoreSettledXFromStaleCommittedSnapshot() {
        // Mandatory 12-2b (round 12): X's cleanup deletes .committed=X
        // but .recovery=X's deletion fails. Round 11 kept judging with
        // the PRE-cleanup committed snapshot (X), paired it with the
        // surviving .recovery=X, and restored the settled X as Present.
        val dir = tmp.newFolder()
        val recordX = PendingApproval("job1", "opX", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordX))
        val stuck = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f.path.endsWith(".recovery")) false else f.delete() })
        val loaded = stuck.load("job1")
        assertTrue("settled X must not be restored, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.Unreadable, loaded)
    }

    @Test fun settledMarkerSurvivesWhenCommittedDeletionFails() {
        // Mandatory 18 (round 12): S:A is the ONLY settled evidence;
        // .committed=A's deletion fails (its .recovery deletion
        // succeeds). Round 11 deleted S:A anyway — the next load was
        // Unreadable on the lone .committed, or Present(A) when the
        // recovery copy also survived. The deletion RESULT is checked
        // here, not just the attempt: S:A must physically remain.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("S:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        val stuck = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f.path.endsWith(".committed")) false else f.delete() })
        assertEquals(PendingApprovalLoad.None, stuck.load("job1"))
        assertTrue(".committed deletion failed, so S: must physically remain",
            File(mainPath.path + ".failed").exists())
        assertEquals("S:opA", File(mainPath.path + ".failed").readBytes().decodeToString())
        // And the settled reading survives into the next process too.
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun settledRemnantCleanupDeletesCommitEvidenceBeforeSettledMarker() {
        // Mandatory 18 (round 12): clearSettledRemnant's body-present
        // path used the old order (marker first, commit evidence
        // second) — dying between them stranded .committed+.recovery
        // with no settled evidence. Observed at the commit deletion:
        // the S: marker must still be on disk at that moment.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("S:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        var settledMarkerPresentAtCommitDelete: Boolean? = null
        val recording = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f ->
                if (f.path.endsWith(".committed")) {
                    settledMarkerPresentAtCommitDelete =
                        File(mainPath.path + ".failed").exists()
                }
                f.delete()
            })
        recording.save(PendingApproval("job1", "opB", "doc1", 3))
        assertEquals("S: must outlive the commit-evidence deletion",
            true, settledMarkerPresentAtCommitDelete)
    }

    @Test fun readFailedRestrictedTempWithRecoveryDoesNotRestoreUnrestricted() {
        // Mandatory 19 (round 12): a complete restricted temp whose
        // read fails (existence Unknown), beside C:A + old unrestricted
        // .recovery. Round 11 restored Present(A) unrestricted from
        // the recovery copy before the final ReadFailed judgement.
        val dir = tmp.newFolder()
        val restricted = PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".new").writeBytes(PendingApprovalRecord.encode(restricted))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(
            PendingApprovalRecord.encode(restricted.copy(stateCheckOnly = false)))
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".new")) throw java.io.IOException("temp read fault")
                f.readBytes()
            },
            existenceOp = { f -> if (f.path.endsWith(".new")) null else f.exists() })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
    }

    @Test fun clearedSnapshotReadFailureDoesNotRestoreCleanedSettledMarker() {
        // Mandatory 20 (round 12): only the .cleared SNAPSHOT read at
        // save() entry fails; the load() inside the save recovers and
        // cleans the settled pair (C:X + .cleared=X); B then fails
        // before publishing. Round 11 collapsed the snapshot failure
        // to null and restored C:X alone — permanent Unreadable for a
        // settled operation.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("C:opX".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        var clearedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".cleared") && ++clearedReads == 1)
                    throw java.io.IOException("snapshot read fault")
                f.readBytes()
            },
            renameOp = { _, _ -> false })
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertFalse(faulty.save(recordB))
        val markerNow = File(mainPath.path + ".failed").readBytes().decodeToString()
        assertFalse("cleaned C:X must not be restored alone, marker was $markerNow",
            markerNow == "C:opX")
        assertEquals(PendingApprovalLoad.FailedUnsent(recordB), store(dir).load("job1"))
    }

    @Test fun clearedReadFailureWithCommittedMarkerDoesNotRestoreSettled() {
        // Mandatory 21-2 (round 12): A committed through C:A only and
        // was definitively rejected; .cleared=A was pre-saved and the
        // process died after the body deletion. On restart only the
        // .cleared read fails. Round 11's protection did not include
        // the C: marker form, so C:A + .recovery=A restored Present(A).
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".cleared")) throw java.io.IOException("cleared read fault")
                f.readBytes()
            })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
    }

    @Test fun saveFailsWhenRecoveryCannotBePersisted() {
        // Mandatory 21-3 (round 12): C:A succeeds, but .committed and
        // .recovery both fail to persist. Round 11 ignored the
        // recovery result and reported success — after the response
        // and the body were lost, only C:A remained and the operation
        // could never be recovered for a same-ID resend. Round 12:
        // the save FAILS, no POST starts, and the record classifies
        // as known-unsent (true: nothing was ever sent).
        val dir = tmp.newFolder()
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    f.path.endsWith(".recovery") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse(s.save(record))
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
    }

    @Test fun clearOfADoesNotDeleteClearedOfXWhileXCommitEvidenceRemains() {
        // Mandatory 22 (round 12): X's .committed+.cleared remain (its
        // .recovery too, in the first dir; without it in the second).
        // A's clear completes on A's own evidence. Round 11 deleted
        // the single-slot .cleared=X unconditionally: with the
        // recovery copy X resurrected as Present, without it X became
        // permanently Unreadable. Round 12 drops .cleared only for
        // the operation it names, once THAT operation's resurrection
        // evidence is confirmed gone.
        for (withRecovery in listOf(true, false)) {
            val dir = tmp.newFolder()
            val recordA = PendingApproval("job1", "opA", "doc1", 3)
            val recordX = PendingApproval("job1", "opX", "doc1", 3)
            val probe = store(dir)
            val mainPath = probe.fileFor("job1")
            mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
            File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
            File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
            File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
            if (withRecovery) {
                File(mainPath.path + ".recovery").writeBytes(
                    PendingApprovalRecord.encode(recordX))
            }
            assertTrue(probe.clear("job1", "opA"))
            // The invariant is the ORDER, not the tombstone's physical
            // survival: .cleared=X may only be gone once X's own
            // resurrection evidence (.committed / .recovery) is gone
            // too. (A later load may legitimately complete X's cleanup
            // in that order — commit channels first, tombstone last.)
            val committedX = File(mainPath.path + ".committed").let {
                it.exists() && it.readBytes().decodeToString() == "opX"
            }
            val recoveryX = File(mainPath.path + ".recovery").let {
                withRecovery && it.exists()
            }
            if (committedX || recoveryX) {
                assertTrue("X's tombstone must survive while its resurrection " +
                    "evidence remains (recovery=$withRecovery)",
                    File(mainPath.path + ".cleared").exists())
                assertEquals("opX",
                    File(mainPath.path + ".cleared").readBytes().decodeToString())
            }
            val after = store(dir).load("job1")
            assertTrue("X must neither resurrect nor suppress forever, was $after",
                after !is PendingApprovalLoad.Present)
            assertEquals(PendingApprovalLoad.None, after)
        }
    }

    // ---- Review follow-up 13: mandatories 5/6/11/12/13/18/19/21/22 ----

    @Test fun recoveryFailureAfterBothCommitChannelsNeverRestoresPresent() {
        // Mandatory 13/21-3 (round 13): BOTH commit channels succeed and
        // ONLY the .recovery write fails. Round 12 reported save=false
        // (the holder tells the user nothing was sent) but left C:A +
        // .committed=A standing, so the next load restored Present(A)
        // and a reopen auto-sent it. Round 13: the failed save revokes /
        // neutralises its commit evidence and verifies the result.
        val dir = tmp.newFolder()
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                if (f.path.endsWith(".recovery")) false else atomicMarkerWrite(f, bytes)
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse(s.save(record))
        val loaded = store(dir).load("job1")
        assertTrue("failed save must never load Present, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.FailedUnsent(record), loaded)
        // Body loss must not change that judgement either.
        val probe = store(dir)
        assertTrue(probe.fileFor("job1").delete())
        val afterLoss = store(dir).load("job1")
        assertTrue("failed save must never restore Present after body loss, was $afterLoss",
            afterLoss !is PendingApprovalLoad.Present)
    }

    @Test fun recoveryFailureAfterCommittedOnlyNeverRestoresPresentFromOldMarker() {
        // Mandatory 13/21-3 (round 13), second row of the review table:
        // the C: rewrite fails, .committed succeeds, .recovery fails.
        // The save reports failure; the old F:A must not come back as a
        // sendable restoration paired with the surviving .committed.
        val dir = tmp.newFolder()
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".recovery") -> false
                    f.path.endsWith(".committed") -> atomicMarkerWrite(f, bytes)
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse(s.save(record))
        val loaded = store(dir).load("job1")
        assertTrue("failed save must never load Present, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.FailedUnsent(record), loaded)
        val probe = store(dir)
        assertTrue(probe.fileFor("job1").delete())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
    }

    @Test fun markRestrictedSingleSnapshotRefusesWhenSecondReadWouldFail() {
        // Mandatory 5 (round 13): B's evidence (C:B + .recovery=B, body
        // lost) reads fine ONCE, but a second read of the same files
        // fails. Rounds 11/12 read each channel twice — fault check,
        // then id collection — so the id collection silently dropped
        // B and A's restriction was published over it. Round 13 judges
        // both from one snapshot per channel: B is named, A is refused,
        // and neither .restricted nor .recovery is published for A.
        val dir = tmp.newFolder()
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("C:opB".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordB))
        val readCounts = mutableMapOf<String, Int>()
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed") || f.path.endsWith(".recovery")) {
                    val n = (readCounts[f.path] ?: 0) + 1
                    readCounts[f.path] = n
                    if (n >= 2) throw java.io.IOException("second read fault")
                }
                f.readBytes()
            })
        val restrictedA = PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)
        assertFalse(faulty.markRestricted(restrictedA))
        assertFalse(File(mainPath.path + ".restricted").exists())
        assertEquals(recordB,
            PendingApprovalRecord.decode(File(mainPath.path + ".recovery").readBytes(), "job1"))
    }

    @Test fun restrictedRecoveryOutranksOldUnrestrictedMarkerPair() {
        // Mandatory 6 (round 13): body lost, old unrestricted F:A +
        // .committed=A survive, and the .recovery copy is the
        // RESTRICTED A. Round 12 returned the unrestricted F: record
        // from the F:+.committed exit before ever consulting the
        // restricted recovery copy.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(restrictedA))
        assertEquals(PendingApprovalLoad.Present(restrictedA), probe.load("job1"))
    }

    @Test fun truncatedUuidFragmentMarkerDoesNotSuppressForever() {
        // Mandatory 11 (round 13): a "C:" marker truncated to the first
        // two characters of a UUID names NO operation (production ids
        // are canonical UUIDs). With the unsent-evidence re-establish
        // failed and the body deleted, the fragment alone must not
        // become permanent suppression once storage recovers.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val uuid = "123e4567-e89b-12d3-a456-426614174000"
        File(mainPath.path + ".failed").writeBytes("C:${uuid.substring(0, 2)}".toByteArray())
        assertEquals(PendingApprovalLoad.None, probe.load("job1"))
        val record = PendingApproval("job1", uuid, "doc1", 3)
        assertTrue(probe.save(record))
        assertEquals(PendingApprovalLoad.Present(record), store(dir).load("job1"))
    }

    @Test fun corruptMarkerWithRecoveryOfOtherOperationDoesNotReturnNone() {
        // Mandatory 12-2a (round 13): X's settled pair (.committed=X +
        // .cleared=X) is being cleaned up while A's marker is CORRUPT
        // and a complete .recovery=A survives. Round 12's otherEvidence
        // counted neither the corrupt marker nor the recovery copy, so
        // the cleanup returned None and released A's suppression even
        // though a possibly-sent A's record remained.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes(byteArrayOf(0xFF.toByte(), 0xFE.toByte()))
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        val loaded = probe.load("job1")
        assertTrue("possibly-sent A must not be released as None, was $loaded",
            loaded != PendingApprovalLoad.None)
        assertTrue(loaded !is PendingApprovalLoad.Present)
    }

    @Test fun settledXIsNotRestoredWhenClearedReReadFailsAtRestoration() {
        // Mandatories 12-2b/21-2 (round 13): X's commit-evidence
        // deletions both fail; the post-cleanup .cleared=X read
        // succeeds; only the restoration-point re-read of .cleared
        // fails. Round 12 re-read .cleared at the restoration exit and
        // treated the failure as absence, resurrecting the settled X.
        // Round 13 keeps this load's own confirmed-settled snapshot.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val recordX = PendingApproval("job1", "opX", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordX))
        var clearedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".cleared")) {
                    clearedReads++
                    if (clearedReads >= 3) throw java.io.IOException("restoration re-read fault")
                }
                f.readBytes()
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed") || f.path.endsWith(".recovery")) false
                else f.delete()
            })
        val loaded = faulty.load("job1")
        assertTrue("settled X must not be restored, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.Unreadable, loaded)
        // recordA is referenced by the setup (its C: marker is what the
        // settled cleanup must keep evaluating); silence unused warnings
        // by asserting the marker still names it.
        assertEquals("C:opA", File(mainPath.path + ".failed").readBytes().decodeToString())
        assertTrue(recordA.operationId == "opA")
    }

    @Test fun settledMarkerSurvivesWhenJudgementReadFailsTransiently() {
        // Mandatory 18-1 (round 13): S:A + .committed=A + .recovery=A,
        // body lost, .committed deletion failing. The marker read used
        // for the S:-deletion JUDGEMENT fails transiently; the old
        // helper re-read the marker inside the deletion function, the
        // re-read recovered, and S:A was deleted past the guard.
        // Round 13 judges and deletes from ONE read (fail-closed).
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("S:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        var failedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed")) {
                    failedReads++
                    if (failedReads == 2) throw java.io.IOException("judgement read fault")
                }
                f.readBytes()
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed")) false else f.delete()
            })
        assertEquals(PendingApprovalLoad.None, faulty.load("job1"))
        assertEquals("S:opA", File(mainPath.path + ".failed").readBytes().decodeToString())
    }

    @Test fun newSaveRefusedWhileSettledRemnantCommitEvidenceRemains() {
        // Mandatory 18-2 (round 13): S:A is the only settled evidence
        // for A and its .committed cannot be deleted (cleanup
        // incomplete). A new save for B used to proceed and publish
        // F:B over S:A at the marker write, destroying A's settled
        // evidence and stranding the lone .committed=A. Round 13
        // refuses the new save before any marker is published.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("S:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        val stuck = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f ->
                if (f.path.endsWith(".committed") || f.path.endsWith(".recovery")) false
                else f.delete()
            })
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertFalse(stuck.save(recordB))
        assertEquals("S:opA", File(mainPath.path + ".failed").readBytes().decodeToString())
        assertEquals("opA", File(mainPath.path + ".committed").readBytes().decodeToString())
    }

    @Test fun readFailedRestrictedTempBlocksOldUnrestrictedMarkerPairRestoration() {
        // Mandatory 19 (round 13): a restricted .new whose READ fails
        // (existence Unknown), no body, old unrestricted F:A +
        // .committed=A. Round 12's ReadFailed guard did not cover the
        // F:+.committed restoration exit, which returned the
        // unrestricted record as sendable.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".new").writeBytes(PendingApprovalRecord.encode(restrictedA))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".new")) throw java.io.IOException("temp read fault")
                f.readBytes()
            },
            existenceOp = { f -> if (f.path.endsWith(".new")) null else f.exists() })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
    }

    @Test fun clearFallbackDoesNotOverwriteClearedOfXWhenBodyDeleteFails() {
        // Mandatory 22 (round 13): .cleared=X + .committed=X remain.
        // A's S:A pre-persist succeeds, then A's BODY deletion fails,
        // and clear()'s fallback used to write .cleared=A over X's
        // tombstone, destroying X's only settled evidence. Round 13
        // guards every .cleared write by the operation it names.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        val stuck = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        assertTrue(stuck.clear("job1", "opA"))
        assertEquals("opX", File(mainPath.path + ".cleared").readBytes().decodeToString())
        assertEquals("opX", File(mainPath.path + ".committed").readBytes().decodeToString())
    }

    @Test fun clearPrePersistFailureDoesNotOverwriteClearedOfX() {
        // Mandatory 22 (round 13), second row: same X remnants, and
        // A's S:A pre-persist itself FAILS (the S: channel is broken).
        // The fallback used to overwrite .cleared=X with A. Round 13:
        // the guarded write refuses, no settled channel is available,
        // clear reports failure and X's evidence is untouched.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        val broken = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                if (String(bytes, Charsets.UTF_8).startsWith("S:")) false
                else atomicMarkerWrite(f, bytes)
            })
        assertFalse(broken.clear("job1", "opA"))
        assertEquals("opX", File(mainPath.path + ".cleared").readBytes().decodeToString())
        assertEquals("opX", File(mainPath.path + ".committed").readBytes().decodeToString())
        assertTrue(mainPath.exists())
    }

    // ---- Review follow-up 14: mandatories 5/6/11/12/13/18/19/21 ----

    @Test fun failedSaveWithCommittedStuckAndSettledWriteFailingNeverRestoresPresent() {
        // Mandatory 13-1/13-2 (round 14): both commit channels land,
        // .recovery fails, the .committed deletion fails, AND the S:
        // escalation write fails. Round 13's chain ended there; worse,
        // when its inner steps HAD deleted body+marker, save()'s outer
        // handling re-created F: over the surviving .committed and the
        // failed save resurrected as Present. Round 14: the chain's
        // last resort is the failed-save tombstone, and save() runs the
        // chain instead of re-creating markers itself.
        val dir = tmp.newFolder()
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".recovery") -> false
                    String(bytes, Charsets.UTF_8).startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed")) false else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse(s.save(record))
        val loaded = store(dir).load("job1")
        assertTrue("failed save must never load Present, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.FailedUnsent(record), loaded)
        // The tombstone is the durable discriminator for the failed save.
        val probe = store(dir)
        assertEquals("opA",
            File(probe.fileFor("job1").path + ".failedsave").readBytes().decodeToString())
        // Body loss afterwards must not change the judgement either:
        // F: + .committed + tombstone (the round-13 outer-recreation
        // shape) still classifies as the failed save, never Present.
        assertTrue(probe.fileFor("job1").delete())
        val afterLoss = store(dir).load("job1")
        assertTrue("failed save must never restore Present after body loss, was $afterLoss",
            afterLoss !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.FailedUnsent(record), afterLoss)
    }

    @Test fun failedSaveWithBodyDeletionAlsoFailingNeverRestoresPresent() {
        // Mandatory 13-2 (round 14): same as above, and the BODY
        // deletion fails too, so F:A + .committed=A + body A all
        // survive. The tombstone is the only thing that can keep this
        // exact shape — indistinguishable from a committed save in
        // every other channel — from restoring as Present.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".recovery") -> false
                    String(bytes, Charsets.UTF_8).startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed") || f == mainPath) false else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse(s.save(record))
        assertTrue(mainPath.exists())
        val loaded = store(dir).load("job1")
        assertTrue("failed save must never load Present, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.FailedUnsent(record), loaded)
    }

    @Test fun failedSaveWithMarkerReestablishFailingAndBodyStuckNeverRestoresPresent() {
        // Mandatory 13-3 (round 14): C:A is published, .recovery fails,
        // the F: re-establishment fails on BOTH routes (atomic and
        // direct), .committed is deleted, and the body deletion fails.
        // Round 13's commitChannelsGone() never looked at the C:
        // marker, judged the channels "gone", and stopped — leaving
        // C:A + body to restore Present. Round 14 counts C: as a
        // commit channel, so the chain escalates to S: instead.
        // Round 15 (mandatory 13): the mechanism itself changed — the
        // recovery copy is written BEFORE the commit channels and the
        // failed-save tombstone is armed before publishing, so in this
        // seam setup the .recovery failure arrives before any commit
        // channel exists: no C: is ever published, the healthy F:
        // marker stands, and the record classifies FailedUnsent. The
        // invariant this test exists for — a failed save never loads
        // Present — is asserted exactly as before.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        var cPublished = false
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path.endsWith(".recovery") -> false
                    text.startsWith("C:") -> { cPublished = true; atomicMarkerWrite(f, bytes) }
                    text.startsWith("F:") && cPublished -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (f.path.endsWith(".failed")) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse(s.save(record))
        assertFalse("no commit channel is attempted before the recovery " +
            "copy (round 15 order)", cPublished)
        val loaded = store(dir).load("job1")
        assertTrue("failed save must never load Present, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.FailedUnsent(record), loaded)
    }

    @Test fun restrictionSaveAbortedWhenMarkRestrictedRefusesForOtherOperation() {
        // Mandatory 5 (round 14): A's body + C:A + .committed=A stand,
        // but the .recovery channel holds B's complete record.
        // markRestricted(A) refuses BECAUSE of B's evidence; round 13's
        // caller carried on regardless, published A's restricted body,
        // and its .recovery refresh replaced B's record. Round 14: the
        // refusal aborts the whole restriction save — body, marker and
        // B's recovery copy are all untouched.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordB))
        assertFalse(probe.save(recordA.copy(stateCheckOnly = true)))
        assertEquals(recordB, PendingApprovalRecord.decode(
            File(mainPath.path + ".recovery").readBytes(), "job1"))
        assertEquals(recordA, PendingApprovalRecord.decode(mainPath.readBytes(), "job1"))
        assertEquals("C:opA", File(mainPath.path + ".failed").readBytes().decodeToString())
    }

    @Test fun restrictedRecoveryRestoresRestrictedWhenBodyPresentWithCommittedMarker() {
        // Mandatory 6-1 (round 14): the normal committed shape — body
        // A (unrestricted), C:A, .committed=A — plus a RESTRICTED
        // .recovery=A from an interrupted restriction update. Round 13
        // consulted .recovery on the body-present path only in the
        // Uncommitted branch, so the Committed marker bypassed the
        // restriction and the record came back sendable.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(restrictedA))
        assertEquals(PendingApprovalLoad.Present(restrictedA), probe.load("job1"))
    }

    @Test fun restrictedRecoveryReadFailureWithBodyPresentIsUnreadable() {
        // Mandatory 6-2 (round 14): body A + F:A + .committed=A stand,
        // and the .recovery channel (holding the restricted copy)
        // cannot be READ. The body-absent path already failed closed
        // here; the body-present path fell into the unrestricted
        // return. Round 14: unknown restriction state is Unreadable
        // on both paths.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(restrictedA))
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".recovery")) throw java.io.IOException("recovery read fault")
                f.readBytes()
            })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
    }

    @Test fun loneCompleteCommittedMarkerFromFailedSaveDoesNotSuppressForever() {
        // Mandatory 11-1 (round 14): C:A published, .recovery failed,
        // the F: re-establishment failed on both routes, and the C:A
        // marker's DELETION kept failing. Round 13 left the complete
        // C:A standing alone (body deleted), which every later load
        // read as permanent Unreadable for an operation never sent.
        // Round 14 escalates to S: (a write, not a deletion), so once
        // storage recovers the job is free for a new operation.
        // Round 15: with the recovery copy written before the commit
        // channels, this seam setup never publishes C: at all — the
        // failed save is simply FailedUnsent (the truth: nothing was
        // sent), and once storage recovers a new operation proceeds.
        val dir = tmp.newFolder()
        var cPublished = false
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path.endsWith(".recovery") -> false
                    text.startsWith("C:") -> { cPublished = true; atomicMarkerWrite(f, bytes) }
                    text.startsWith("F:") && cPublished -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (f.path.endsWith(".failed")) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f -> if (f.path.endsWith(".failed")) false else f.delete() })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse(s.save(record))
        // Storage recovered (a plain store): the failed save is
        // known-unsent, never permanent suppression.
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(store(dir).save(recordB))
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    @Test fun committedUuidFragmentDoesNotSuppressAfterUnsentCleanup() {
        // Mandatory 11-2 (round 14): the .committed channel holds only
        // a truncated UUID fragment ("12") — a partial publication
        // naming NO operation. Round 13 applied the completeness
        // judgement only to C:/S: tokens, so after the unsent
        // operation's body and F: were cleaned up, the fragment alone
        // kept the job Unreadable forever.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1",
            "123e4567-e89b-12d3-a456-426614174000", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(record))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("12".toByteArray())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), probe.load("job1"))
        assertTrue(probe.clearFailedUnsent("job1", record.operationId))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(store(dir).save(recordB))
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    @Test fun bothCommitPrePublishFailuresLeaveHealthyFailedMarkerUntouched() {
        // Mandatory 11-3 (round 14), a round-13 regression: BOTH commit
        // channels fail BEFORE publishing anything. The healthy F:
        // marker already classifies the record FailedUnsent (the
        // faa55ef baseline behaviour); round 13 nevertheless routed
        // the failure through the re-establishment chain, whose
        // DIRECT write truncated the healthy marker mid-write and
        // turned a recoverable FailedUnsent into permanent Unreadable
        // when the body deletion also failed. Round 14 runs the chain
        // only when a mismatch actually destroyed the F:.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val record = PendingApproval("job1", "opA", "doc1", 3)
        val fBytes = ("F:" + PendingApprovalRecord.encode(record).decodeToString())
            .toByteArray(Charsets.UTF_8)
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".committed") -> false
                    String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (f.path.endsWith(".failed")) {
                    // A damaging direct write: truncates, then fails.
                    f.writeBytes(bytes.copyOf(bytes.size / 2)); false
                } else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        assertFalse(s.save(record))
        assertTrue("the healthy F: marker must survive byte-for-byte",
            File(mainPath.path + ".failed").readBytes().contentEquals(fBytes))
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
    }

    @Test fun settledCleanupWithOtherOperationRecoveryAloneKeepsSuppression() {
        // Mandatory 12-2a (round 14): X's settled pair (.cleared=X +
        // .committed=X) is cleaned up successfully, but A's complete
        // .recovery survives with its body and marker gone. Round 13
        // counted the recovery copy as "other evidence" only on the
        // Corrupt-marker path; with the marker simply Absent the load
        // fell through to None and released A's suppression without
        // any termination evidence for A.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        val loaded = probe.load("job1")
        assertTrue("possibly-sent A must not be released as None, was $loaded",
            loaded != PendingApprovalLoad.None)
        assertEquals(PendingApprovalLoad.Unreadable, loaded)
    }

    @Test fun settledXNotRestoredFromFailedPairWhenRecoveryReadRecoversLate() {
        // Mandatories 12-2b/21-2 (round 14): X was saved as F:X +
        // .committed=X + .recovery=X and later settled (.cleared=X).
        // During this load the marker read fails twice (initial +
        // cleanup judgement) and the .recovery read fails twice
        // (cleanup + post-cleanup), recovering only at the F:+committed
        // restoration exit. Round 13 applied the settled exclusion
        // only at the .recovery exit, so the same load that had
        // confirmed X settled restored Present(X) here.
        val dir = tmp.newFolder()
        val recordX = PendingApproval("job1", "opX", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordX).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordX))
        var failedReads = 0
        var recoveryReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                when {
                    f.path.endsWith(".failed") -> {
                        failedReads++
                        if (failedReads <= 2) throw java.io.IOException("marker read fault")
                        f.readBytes()
                    }
                    f.path.endsWith(".recovery") -> {
                        recoveryReads++
                        if (recoveryReads <= 2) throw java.io.IOException("recovery read fault")
                        f.readBytes()
                    }
                    else -> f.readBytes()
                }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed")) false else f.delete()
            })
        val loaded = faulty.load("job1")
        assertTrue("settled X must not be restored, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.None, loaded)
    }

    @Test fun sentOperationWithRecoveryIsNotClassifiedUnsentWhenCommittedLost() {
        // Mandatory 12-3 (round 14): A was saved as F:A + .committed=A
        // + .recovery=A and SENT (response lost); then .committed was
        // lost. Round 13 classified F:A + .recovery=A as FailedUnsent
        // without ever consulting .recovery — and eraseUnsent then
        // deleted the recovery copy of an operation that may have
        // been sent. Round 14: a surviving same-operation .recovery
        // defeats the unsent classification on both load paths, and
        // the unsent cleanup refuses to erase it.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        // Body-absent form.
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
        assertFalse(probe.clearFailedUnsent("job1", "opA"))
        assertTrue(File(mainPath.path + ".recovery").exists())
        // Body-present form.
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
        assertFalse(probe.clearFailedUnsent("job1", "opA"))
        assertTrue(File(mainPath.path + ".recovery").exists())
    }

    @Test fun newSaveRefusedWhenSettledAfterCleanupReadFails() {
        // Mandatory 18-2 (round 14): S:A + .committed=A remain (the
        // commit deletion is stuck). save(B)'s final re-check reads
        // the marker one last time (the 8th .failed read of the save)
        // and ONLY that read fails. Round 13 fell back to the older,
        // healthy settledNow read and published F:B over S:A. Round
        // 14 judges the final re-check by its LAST read alone: a
        // ReadFailed there refuses the save.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("S:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        var failedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed")) {
                    failedReads++
                    if (failedReads == 8) throw java.io.IOException("final re-check read fault")
                }
                f.readBytes()
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed") || f.path.endsWith(".recovery")) false
                else f.delete()
            })
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertFalse(faulty.save(recordB))
        assertEquals("S:opA", File(mainPath.path + ".failed").readBytes().decodeToString())
        assertEquals("opA", File(mainPath.path + ".committed").readBytes().decodeToString())
    }

    @Test fun restrictedTempReadFailureWithBodyPresentBlocksUnrestrictedRestore() {
        // Mandatory 19-1 (round 14): the unrestricted body A survives,
        // and a complete RESTRICTED .new (an interrupted restriction
        // update) cannot be READ, its existence Unknown. Round 13
        // sampled the temp only on the body-absent path, so the old
        // body came back as unrestricted Present and auto-sent.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".new").writeBytes(PendingApprovalRecord.encode(restrictedA))
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".new")) throw java.io.IOException("temp read fault")
                f.readBytes()
            },
            existenceOp = { f -> if (f.path.endsWith(".new")) null else f.exists() })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
    }

    @Test fun restrictedTempReadRecoveryOutranksOldUnrestrictedPair() {
        // Mandatory 19-2 (round 14): the round-13 test's state (old
        // unrestricted F:A + .committed=A + restricted .new, no body)
        // once the temp's read RECOVERS. Round 13's guard looked only
        // for ReadFailed, so the now-readable restricted temp was
        // ignored and the unrestricted F: record was restored.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".new").writeBytes(PendingApprovalRecord.encode(restrictedA))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        assertEquals(PendingApprovalLoad.Present(restrictedA), probe.load("job1"))
    }

    // ---- Review follow-up 15: mandatories 5/6/11/12/13/18/19/21/23 ----

    @Test fun failedSaveWithEveryPostCommitStepFailingNeverRestoresPresent() {
        // Mandatory 13-2 (round 15), shape 1 — round 16 comment
        // correction (optional 2): with round 15's save order the
        // injected .recovery write failure fires BEFORE either commit
        // channel is attempted (the recovery copy is written first),
        // so this test verifies the pre-commit failure stage: the
        // armed tombstone plus the intact F: marker classify the
        // failed save FailedUnsent on every later load, in a fresh
        // store too. (The post-commit / disarm stages are covered by
        // the round-16 disarm and cleanup tests.)
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val s = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                when {
                    f.path.endsWith(".recovery") -> false
                    String(bytes, Charsets.UTF_8).startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (f.path.endsWith(".failed")) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed") || f == mainPath) false else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse(s.save(record))
        val loaded = store(dir).load("job1")
        assertTrue("failed save must never load Present, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.FailedUnsent(record), loaded)
    }

    @Test fun failedSaveTombstoneOutranksSurvivingCommitPair() {
        // Mandatory 13-2/21-3 (round 15), shape 2: F:A was
        // re-established and the body deleted, but .committed=A and
        // the marker survived (their deletions failed) beside the
        // armed tombstone. The tombstone — armed before publishing,
        // disarmed only as a successful save's last step — outranks
        // the commit pair in both the body-present and body-absent
        // forms: never Present.
        val record = PendingApproval("job1", "opA", "doc1", 3)
        for (withBody in listOf(true, false)) {
            val dir = tmp.newFolder()
            val probe = store(dir)
            val mainPath = probe.fileFor("job1")
            if (withBody) mainPath.writeBytes(PendingApprovalRecord.encode(record))
            File(mainPath.path + ".failed").writeBytes(
                ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray())
            File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
            File(mainPath.path + ".failedsave").writeBytes("opA".toByteArray())
            val loaded = probe.load("job1")
            assertTrue("failed save must never load Present (body=$withBody), was $loaded",
                loaded !is PendingApprovalLoad.Present)
            assertEquals(PendingApprovalLoad.FailedUnsent(record), loaded)
        }
    }

    @Test fun failedSaveCleanupCompletesAfterStorageRecovers() {
        // Mandatory 11-1 (round 15): the round-14 stuck state — body A
        // + F:A + .committed=A + .failedsave=A — after storage has
        // fully recovered. Round 14's eraseUnsent refused on the mere
        // presence of .committed=A, so the cleanup never ran and no
        // new approval was ever possible. Round 15: the armed
        // tombstone proves the save failed, so the commit remnant is
        // known residue and the cleanup completes, tombstone included.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(record))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".failedsave").writeBytes("opA".toByteArray())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), probe.load("job1"))
        assertTrue(probe.clearFailedUnsent("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        // A NEW explicit operation (new operation_id) can be saved.
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(store(dir).save(recordB))
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    @Test fun failedSaveCleanupKeepsTombstoneWhenMarkerDeletionFails() {
        // Mandatory 11-2 (round 15): C:A + .failedsave=A remain and the
        // cleanup's marker deletion fails. The tombstone must NOT be
        // deleted on the strength of the attempt — that is what used
        // to manufacture a complete lone C:A (permanent Unreadable).
        // The cleanup reports failure with the tombstone intact, and
        // completes once the deletion works again.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(record))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".failedsave").writeBytes("opA".toByteArray())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), probe.load("job1"))
        val faulty = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f.path.endsWith(".failed")) false else f.delete() })
        assertFalse(faulty.clearFailedUnsent("job1", "opA"))
        assertTrue("the tombstone must survive a failed marker deletion",
            File(mainPath.path + ".failedsave").exists())
        assertEquals("opA",
            File(mainPath.path + ".failedsave").readBytes().decodeToString())
        // Once deletions work again, the state self-heals on the next
        // load (the lone-C: cleanup drops the marker first and the
        // tombstone only after verifying it is gone) and a new
        // operation is possible — no complete lone C:A ever remains.
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        assertFalse(File(mainPath.path + ".failed").exists())
        assertFalse(File(mainPath.path + ".failedsave").exists())
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(store(dir).save(recordB))
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    @Test fun settledRecoveryAloneIsSettledNotPermanentUnreadable() {
        // Mandatory 23 (round 15): A was settled — clear() deleted the
        // body and the commit evidence, only the .recovery deletion
        // failed once — leaving .cleared=A + .recovery=A. Round 14's
        // lone-.recovery suppression read this as permanently
        // Unreadable. Round 15: the tombstone settles its own
        // operation's recovery remnant (recovery first, tombstone
        // last), the load reads None, and a new operation proceeds.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".cleared").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(record))
        assertEquals(PendingApprovalLoad.None, probe.load("job1"))
        assertFalse(File(mainPath.path + ".recovery").exists())
        assertFalse(File(mainPath.path + ".cleared").exists())
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(store(dir).save(recordB))
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
        // The clear() route reaches the same settlement.
        val dir2 = tmp.newFolder()
        val probe2 = store(dir2)
        val mainPath2 = probe2.fileFor("job1")
        File(mainPath2.path + ".cleared").writeBytes("opA".toByteArray())
        File(mainPath2.path + ".recovery").writeBytes(PendingApprovalRecord.encode(record))
        assertTrue(probe2.clear("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, store(dir2).load("job1"))
    }

    @Test fun loneRecoveryReadFailureNeverReleasesSuppression() {
        // Mandatory 12-2a (round 15): a lone .recovery=A whose READ
        // fails must not read as None — with and without a settled
        // cleanup for another operation X earlier in the same load.
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        for (withSettledX in listOf(false, true)) {
            val dir = tmp.newFolder()
            val probe = store(dir)
            val mainPath = probe.fileFor("job1")
            if (withSettledX) {
                File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
                File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
            }
            File(mainPath.path + ".recovery").writeBytes(
                PendingApprovalRecord.encode(recordA))
            val faulty = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path.endsWith(".recovery")) throw java.io.IOException("recovery read fault")
                    f.readBytes()
                })
            val loaded = faulty.load("job1")
            assertTrue("unreadable recovery must not release suppression " +
                "(settledX=$withSettledX), was $loaded",
                loaded != PendingApprovalLoad.None)
            assertEquals(PendingApprovalLoad.Unreadable, loaded)
        }
    }

    @Test fun settledRestrictedMarkerIsNotRestoredAfterCleanup() {
        // Mandatories 12-2b/21-2 (round 15): X is confirmed settled in
        // this very load (.cleared=X + .committed=X), the cleanup's
        // .committed deletion fails, the marker read fails twice and
        // then recovers as a RESTRICTED F:X, and the .recovery read
        // fails. The restricted restoration exit must honour the
        // settled exclusion like every other exit: no Present(X).
        val dir = tmp.newFolder()
        val recordX = PendingApproval("job1", "opX", "doc1", 3)
        val restrictedX = recordX.copy(stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(restrictedX).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordX))
        var failedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                when {
                    f.path.endsWith(".failed") -> {
                        failedReads++
                        if (failedReads <= 2) throw java.io.IOException("marker read fault")
                        f.readBytes()
                    }
                    f.path.endsWith(".recovery") -> throw java.io.IOException("recovery read fault")
                    else -> f.readBytes()
                }
            },
            deleteOp = { f -> if (f.path.endsWith(".committed")) false else f.delete() })
        val loaded = faulty.load("job1")
        assertTrue("settled X must not be restored, was $loaded",
            loaded !is PendingApprovalLoad.Present)
        assertEquals(PendingApprovalLoad.None, loaded)
    }

    @Test fun unreadableBodyWithRecoveryIsNotClassifiedUnsent() {
        // Mandatories 12-3/19-1 (round 15): the body EXISTS but cannot
        // be decoded, F:A and a complete .recovery=A survive, and
        // .committed was lost. A was saved and sent (response lost);
        // round 14 classified this FailedUnsent on the body-unreadable
        // path without consulting .recovery. Round 15: the recovery
        // copy defeats the unsent classification there too, and the
        // unsent cleanup refuses to erase it. (Mandatory 5-2: a later
        // restriction save for another operation must not retire this
        // recovery copy either.)
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(byteArrayOf(9, 9, 9)) // exists, undecodable
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
        assertFalse(probe.clearFailedUnsent("job1", "opA"))
        assertTrue(File(mainPath.path + ".recovery").exists())
        // A delayed restriction update for a different operation must
        // be refused without touching B's... A's evidence.
        val restrictedB = PendingApproval("job1", "opB", "doc1", 3, stateCheckOnly = true)
        assertFalse(probe.save(restrictedB))
        assertEquals(recordA, PendingApprovalRecord.decode(
            File(mainPath.path + ".recovery").readBytes(), "job1"))
    }

    @Test fun restrictedTempWithOldUnrestrictedMarkerIsNotUnsent() {
        // Mandatory 19-2 (round 15): no body, an old UNRESTRICTED F:A,
        // and a complete RESTRICTED .new (an interrupted restriction
        // update), with the commit evidence and the recovery copy
        // lost. Round 14 classified this FailedUnsent (the temp was
        // consulted only on the F:+committed exit) and the unsent
        // cleanup could then delete the restricted temp itself.
        // Round 15: the restricted temp outranks the F: record on the
        // unsent exit too, and the temp survives.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".new").writeBytes(PendingApprovalRecord.encode(restrictedA))
        assertEquals(PendingApprovalLoad.Present(restrictedA), probe.load("job1"))
        assertFalse(probe.clearFailedUnsent("job1", "opA"))
        assertTrue(File(mainPath.path + ".new").exists())
        assertEquals(restrictedA, PendingApprovalRecord.decode(
            File(mainPath.path + ".new").readBytes(), "job1"))
    }

    @Test fun loneClearedOfSettledXDoesNotBlockCurrentRestrictionSave() {
        // Mandatory 6-3 (round 15): X settled completely; only its
        // .cleared=X tombstone remains (its deletion kept failing).
        // A was saved normally afterwards, and A's POST now returns
        // fingerprint_mismatch. Round 14's other-operation check
        // counted the dead tombstone as a refusal reason, so A's
        // restriction could never be persisted and a process restart
        // restored A UNRESTRICTED. Round 15: a tombstone whose
        // operation has no resurrection evidence left does not block.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        assertTrue(probe.save(restrictedA))
        // After a process restart A comes back RESTRICTED, never
        // resendable.
        assertEquals(PendingApprovalLoad.Present(restrictedA), store(dir).load("job1"))
    }

    @Test fun restrictionRefusalLeavesAllEvidenceUnchangedWhenRecoveryReadRecoversLate() {
        // Mandatory 5-1 (round 15): B's complete .recovery is the only
        // evidence, and its reads fail during the pre-checks, recovering
        // only later. The restriction save for A must be refused and —
        // the round-15 point — must not have published ANY evidence
        // before the refusal: no restricted F:A, no sidecar, no body,
        // and B's recovery copy byte-for-byte intact.
        val dir = tmp.newFolder()
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordB))
        var recoveryReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".recovery")) {
                    recoveryReads++
                    if (recoveryReads <= 3) throw java.io.IOException("recovery read fault")
                }
                f.readBytes()
            })
        val restrictedA = PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)
        assertFalse(faulty.save(restrictedA))
        assertFalse(File(mainPath.path + ".failed").exists())
        assertFalse(File(mainPath.path + ".restricted").exists())
        assertFalse(mainPath.exists())
        assertEquals(recordB, PendingApprovalRecord.decode(
            File(mainPath.path + ".recovery").readBytes(), "job1"))
    }

    @Test fun finalSettledRecheckUsesOnlyTheLastMarkerRead() {
        // Mandatory 18 (round 15): a settled remnant (.cleared=A +
        // C:A + body A, body deletion failing) and a new save B whose
        // settledNow marker read — and ONLY that read — fails, while
        // the final settledAfterCleanup read recovers to the healthy
        // C:A. Round 14 fell back to the older failed read and refused
        // B's save. Round 15 judges the final re-check by its last
        // read alone: B's save proceeds.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opA".toByteArray())
        var failedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed")) {
                    failedReads++
                    // Reads: 1=save's initial marker, 2=marker snapshot,
                    // 3=prior load, 4=settledNow (fails), 5=final re-check.
                    if (failedReads == 4) throw java.io.IOException("settledNow read fault")
                }
                f.readBytes()
            },
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(faulty.save(recordB))
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }
    // ===== Round 16 regression tests (mandatories 5/6/11/12/13/14/19/21) =====

    @Test fun disarmRenameFailurePlusFailedSaveReadFailureNeverReportsSuccess() {
        // Mandatories 12/21 (round 16): the disarm rename fails AND the
        // confirming re-read of the armed .failedsave fails. Rounds
        // 13-15 cast the Failed read to null and reported success, so
        // the holder sent the POST and a later load classified the
        // actually-sent operation FailedUnsent. Round 16: the disarm
        // judgement is tri-state and Unknown fails the save.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        // Block the disarm rename: the ".disarmed" target is a
        // non-empty directory, so File.renameTo onto it fails.
        val aside = java.io.File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        java.io.File(aside, "blocker").writeBytes(byteArrayOf(1))
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failedsave")) throw java.io.IOException("failedsave read fault")
                f.readBytes()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("a save whose disarm cannot be confirmed must not report success",
            faulty.save(record))
        // The armed tombstone is still on disk, naming opA.
        assertEquals("opA", java.io.File(mainPath.path + ".failedsave").readText())
        // And once reads recover the record is the failed save it is:
        // FailedUnsent, never a sendable Present from this save call.
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
    }

    @Test fun retireUnsentKeepsTombstoneWhenCommitEvidenceDeletionFails() {
        // Mandatories 13/21 (round 16): B's save failed at the disarm
        // (armed tombstone + body + .committed + .recovery stand). A
        // delayed restriction save for A retires B; B's .committed and
        // .recovery deletions FAIL but the tombstone deletion would
        // succeed. Round 16: retireUnsent confirms the resurrection
        // evidence is gone BEFORE dropping the tombstone, so B can
        // never reappear as Present on reopen.
        val dir = tmp.newFolder()
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordB))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordB).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opB".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordB))
        File(mainPath.path + ".failedsave").writeBytes("opB".toByteArray())
        assertEquals(PendingApprovalLoad.FailedUnsent(recordB), probe.load("job1"))
        val faulty = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f ->
                if (f.path.endsWith(".committed") || f.path.endsWith(".recovery")) false
                else f.delete()
            })
        val restrictedA = PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)
        assertFalse(faulty.save(restrictedA))
        assertTrue("the tombstone must survive while resurrection evidence stands",
            File(mainPath.path + ".failedsave").exists())
        val loaded = store(dir).load("job1")
        assertTrue("B must never reappear sendable, was $loaded",
            loaded !is PendingApprovalLoad.Present)
    }

    @Test fun eraseUnsentKeepsProofWhenEvidenceDeletionAndConfirmReadFail() {
        // Mandatories 11/13 (round 16): eraseUnsent deletes the
        // .committed/.recovery of a tombstoned failed save; the
        // deletions fail AND the confirming re-reads fail. The
        // failed-save proof (tombstone) must not be lost.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(record))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(record))
        File(mainPath.path + ".failedsave").writeBytes("opA".toByteArray())
        var faultReads = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (faultReads && (f.path.endsWith(".committed") || f.path.endsWith(".recovery")))
                    throw java.io.IOException("confirm read fault")
                f.readBytes()
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed") || f.path.endsWith(".recovery")) {
                    faultReads = true; false
                } else f.delete()
            })
        assertFalse(faulty.clearFailedUnsent("job1", "opA"))
        assertTrue("the failed-save tombstone must survive",
            File(mainPath.path + ".failedsave").exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
    }

    @Test fun loneCommittedCleanupKeepsTombstoneWhenConfirmReadFails() {
        // Mandatory 11 (round 16): C:A + .failedsave=A cleanup where
        // the marker deletion fails and the confirming marker re-read
        // also fails. ReadFailed counts as "still naming", so the
        // tombstone survives; after recovery the cleanup completes.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".failedsave").writeBytes("opA".toByteArray())
        var markerReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed")) {
                    markerReads++
                    // Round 17 (optional 2): the fault starts at the
                    // CONFIRMING re-read (#3), so the deletion stage is
                    // actually reached: #1 = initial load read, #2 =
                    // deleteFailedMarker's own read (the deletion is
                    // attempted and fails via deleteOp), #3 = the
                    // confirming re-read after it. Rounds 16 and
                    // earlier failed from #2, so the deletion itself
                    // was never attempted.
                    if (markerReads >= 3) throw java.io.IOException("marker confirm fault")
                }
                f.readBytes()
            },
            deleteOp = { f -> if (f.path.endsWith(".failed")) false else f.delete() })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertTrue("the tombstone must survive a failed confirming read",
            File(mainPath.path + ".failedsave").exists())
        // After recovery the lone-C cleanup completes.
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        assertFalse(File(mainPath.path + ".failedsave").exists())
    }

    @Test fun bodyAbsentFailedSaveWithRecoveryAndTombstoneCleansUp() {
        // Mandatory 11 (round 16): no body, F:A + .recovery=A +
        // .failedsave=A, no commit channel — a normal mid-failure
        // shape of round 15's save order (.recovery before commit).
        // The tombstone priority on the body-absent path classifies
        // FailedUnsent, the cleanup completes on a healthy store, and
        // a new explicit approval can be saved and sent.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(record))
        File(mainPath.path + ".failedsave").writeBytes("opA".toByteArray())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), probe.load("job1"))
        assertTrue(probe.clearFailedUnsent("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(store(dir).save(recordB))
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    @Test fun settledRecoveryPairWithCorruptTempDoesNotSuppressForever() {
        // Mandatory 11 (round 16): settled X (.cleared=X + .recovery=X)
        // beside a corrupt .new (DecodeFailed). The corrupt temp must
        // not block the settled pair's disposal: after the load the
        // job is free and a new operation can be saved.
        val dir = tmp.newFolder()
        val recordX = PendingApproval("job1", "opX", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordX))
        File(mainPath.path + ".new").writeBytes(byteArrayOf(9, 9, 9))
        assertEquals(PendingApprovalLoad.None, probe.load("job1"))
        assertFalse(File(mainPath.path + ".new").exists())
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(store(dir).save(recordB))
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    @Test fun markRestrictedRefusalSurvivesPostCheckReadFailure() {
        // Mandatory 5 (round 16): body A + C:A + .committed=A +
        // .recovery=B. The .recovery reads fail during the prior
        // loads and the restriction pre-check, recover to B INSIDE
        // markRestricted's snapshot (which refuses), and would fail
        // again at any post-check re-read. Round 16: the refusal
        // confirmed inside the save is final for that save, so the
        // restricted save aborts with ALL evidence unchanged — the
        // post-check re-read is never even consulted.
        // Read sequence for .recovery in save(): #1 prior load (fail),
        // #2 reloaded load (fail), #3 restriction pre-check (fail),
        // #4 markRestricted snapshot (recovers to B), #5+ would fail.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordB))
        var recoveryReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".recovery")) {
                    recoveryReads++
                    if (recoveryReads != 4) throw java.io.IOException("recovery read fault")
                }
                f.readBytes()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertFalse("a refusal confirmed inside the save must abort the whole save",
            faulty.save(restrictedA))
        assertTrue("the refusal window must actually have been reached",
            recoveryReads >= 4)
        // All evidence unchanged: marker still C:A (no restricted F:A
        // was published), no sidecar, body still unrestricted A, and
        // B's recovery copy byte-for-byte intact.
        assertEquals("C:opA", File(mainPath.path + ".failed").readText())
        assertFalse(File(mainPath.path + ".restricted").exists())
        assertEquals(recordA, PendingApprovalRecord.decode(mainPath.readBytes(), "job1"))
        assertEquals(recordB, PendingApprovalRecord.decode(
            File(mainPath.path + ".recovery").readBytes(), "job1"))
    }

    @Test fun settledCommitPairOfOldOperationDoesNotBlockCurrentRestriction() {
        // Mandatory 6 (round 16): old X settled but its .cleared=X +
        // .committed=X pair remains (body/marker/.recovery of X are
        // gone); A was saved with C: only. After storage recovers,
        // A's restriction update must succeed — the confirmed settled
        // pair is settled first — and a fresh process restores A
        // RESTRICTED, never resendable-unrestricted.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        assertTrue("the restriction must be persistable once X's settled pair is settled",
            probe.save(restrictedA))
        assertEquals(PendingApprovalLoad.Present(restrictedA), store(dir).load("job1"))
        assertFalse("X's settled pair must be cleaned, not left blocking",
            File(mainPath.path + ".cleared").exists())
    }

    @Test fun finalSettledReadRecoveryStillProtectsSettledBody() {
        // Mandatory 14 (round 16, reopened): body A + S:A only; the
        // body deletion fails, the initial and settledNow marker reads
        // fail, and the FINAL read recovers to S:A. B's marker must
        // not be published over the settled body.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("S:opA".toByteArray())
        var failedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed")) {
                    failedReads++
                    // .failed path reads in save(): #1 initial marker
                    // (fail), #2 marker snapshot, #3 prior load's
                    // marker (recovers to S:A, load reads None),
                    // #4 settledNow (fail), #5 final re-check
                    // (recovers to S:A).
                    if (failedReads == 1 || failedReads == 4)
                        throw java.io.IOException("marker read fault")
                }
                f.readBytes()
            },
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertFalse(faulty.save(recordB))
        assertEquals("S:opA", File(mainPath.path + ".failed").readText())
        assertEquals(recordA, PendingApprovalRecord.decode(mainPath.readBytes(), "job1"))
    }

    @Test fun bodyAbsentUnsentWithReadFailedRestrictedTempIsNotClassifiedUnsent() {
        // Mandatory 19 (round 16): no body, unrestricted F:A, a
        // restricted .new whose READ fails, and no commit/recovery
        // evidence. The classification must stay Unreadable — never
        // FailedUnsent (which would release the holder's suppression
        // and let a conflicting reject through).
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".new").writeBytes(PendingApprovalRecord.encode(restrictedA))
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".new")) throw java.io.IOException("temp read fault")
                f.readBytes()
            },
            existenceOp = { f -> if (f.path.endsWith(".new")) true else f.exists() })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertFalse(faulty.clearFailedUnsent("job1", "opA"))
        assertTrue(File(mainPath.path + ".new").exists())
    }

    @Test fun unsentCleanupDoesNotDeleteTempThatRecoversAsRestricted() {
        // Mandatory 19 (round 16): the unsent cleanup must not delete
        // a temp that reads as a RESTRICTED record for the same
        // operation at cleanup time.
        // Round 17 (optional 2): the injection now stages the fault
        // AT the cleanup's own pre-check. The temp's first read (the
        // classification load inside clearFailedUnsent) returns the
        // UNRESTRICTED record, so the operation classifies
        // FailedUnsent and the cleanup is actually entered; the
        // cleanup's pre-check read then recovers to the RESTRICTED
        // record (the temp's real content), and the erasure refuses
        // there — the temp is never deleted. (Round 16 failed the
        // first read, which the classification load consumed, so the
        // cleanup stage was never reached.)
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".new").writeBytes(PendingApprovalRecord.encode(restrictedA))
        var tempReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".new")) {
                    tempReads++
                    if (tempReads == 1) PendingApprovalRecord.encode(recordA)
                    else f.readBytes()
                } else f.readBytes()
            })
        assertFalse("the cleanup must refuse once its pre-check reads the restricted temp",
            faulty.clearFailedUnsent("job1", "opA"))
        assertTrue("the cleanup's pre-check stage must actually have been reached",
            tempReads >= 2)
        assertTrue("a restricted temp must never be deleted by unsent cleanup",
            File(mainPath.path + ".new").exists())
        assertEquals(restrictedA, PendingApprovalRecord.decode(
            File(mainPath.path + ".new").readBytes(), "job1"))
    }

    @Test fun sameOperationResaveRestoreFailureKeepsOldCommittedRecordUnsendableAsUnsent() {
        // Mandatory 21 (round 16): a same-operation re-save whose
        // pre-publish stage fails and whose snapshot restore (the
        // tombstone disarm) also fails must not turn the OLD committed
        // record into a clean FailedUnsent that erases its commit
        // evidence, nor into a state the cleanup can strip. The old
        // record's commit evidence survives the failed re-save.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue(store(dir).save(record))
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        assertTrue(File(mainPath.path + ".committed").exists() ||
            File(mainPath.path + ".failed").readText().startsWith("C:"))
        // A re-save of the SAME operation whose body rename fails:
        // nothing new is published, and the old record stays loadable
        // as the committed record it was (not reclassified unsent).
        // Round 17 (optional 1): the disarm rename now goes through
        // the renameOp seam, so this injection really does reach the
        // tombstone restore stage (round 16 called File.renameTo
        // directly there and the restore silently succeeded).
        val faulty = FileApprovalPendingStore(dir, "scope",
            renameOp = { _, _ -> false })
        assertFalse(faulty.save(record))
        val loaded = store(dir).load("job1")
        assertTrue("the old committed record must not become FailedUnsent, was $loaded",
            loaded !is PendingApprovalLoad.FailedUnsent)
    }

    @Test fun disarmSecondChannelVerifiedPublishSurvivesConfirmReadFailure() {
        // Mandatories 13/21 (round 17): the disarm rename fails, the
        // confirming read shows the armed form, and the second channel
        // (verified "C:<op>" content rewrite) PUBLISHES successfully —
        // but the additional confirming re-read after it fails. Round
        // 16 returned Unknown there, so save() reported failure while
        // the disk already held the disarmed "C:opA": the user was
        // told "not sent" and a later load restored Present. Round 17
        // trusts the write channel's own verified publication result:
        // the save succeeds, matching the disk state exactly.
        // .failedsave reads through readOp during one save():
        // #1 snapshot, #2 prior load, #3 arm snapshot, #4 disarm
        // confirming read (armed), #5 rewrite snapshot, #6 the
        // post-publish confirming re-read — the only one that fails.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val aside = java.io.File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        java.io.File(aside, "blocker").writeBytes(byteArrayOf(1))
        var fsReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath) {
                    fsReads++
                    if (fsReads == 6) throw java.io.IOException("post-publish confirm fault")
                }
                f.readBytes()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue("a verified disarm publication must not be downgraded by a " +
            "failed re-read (reads=$fsReads)", faulty.save(record))
        assertEquals("C:opA", java.io.File(fsPath).readText())
        assertEquals(PendingApprovalLoad.Present(record), store(dir).load("job1"))
    }

    @Test fun disarmSecondChannelMismatchPublishIsJudgedFromActualState() {
        // Mandatories 13/21 (round 17): the second disarm channel
        // publishes MISMATCHED bytes and restoring the previous
        // (armed) content fails too (PublishedMismatch). Round 16
        // converted that to a plain false and returned ArmedRemains
        // from the pre-rewrite confirmation alone — but the armed
        // form is no longer on disk, so the judgement contradicted
        // the actual state (save failed, yet the record loaded
        // Present). Round 17 re-reads the state after a mismatch
        // publication and judges from it: the armed form no longer
        // names this operation, so the disarm stands.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val aside = java.io.File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        java.io.File(aside, "blocker").writeBytes(byteArrayOf(1))
        // The seam publishes wrong bytes for the tombstone channel
        // only; every other marker channel gets the production
        // atomic write (temp + rename) with the intended bytes.
        val faulty2 = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                if (f.path == fsPath) {
                    f.writeBytes("opMismatch".toByteArray()); true
                } else {
                    val t = java.io.File(f.path + ".tmp")
                    t.writeBytes(bytes); t.renameTo(f)
                }
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue("the disarm judgement must match the actual disk state",
            faulty2.save(record))
        assertEquals("opMismatch", java.io.File(fsPath).readText())
        assertEquals(PendingApprovalLoad.Present(record), store(dir).load("job1"))
    }

    @Test fun clearOfSentOperationWithUnreadableBodyPersistsSettledEvidence() {
        // Mandatories 9/12 (round 17): a normally committed operation
        // (body A + unrestricted F:A + .committed=A + .recovery=A —
        // the shape of a save that committed through .committed only)
        // was SENT and its outcome is now confirmed, but the body
        // cannot be read at clear() time. Round 16's clear() routed
        // this Unreadable state to the unsent erasure on the strength
        // of the unrestricted F: record alone; the erasure refused
        // (no unsent proof), every retry failed the same way, and no
        // settled evidence was ever written — so once reads recovered
        // the settled operation resurfaced as Present and could be
        // resent. Round 17: without unsent proof, clear() persists
        // settled evidence instead.
        val dir = tmp.newFolder()
        val record = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(record))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(record).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(record))
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f == mainPath) throw java.io.IOException("body read fault")
                f.readBytes()
            })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        repeat(3) { faulty.clear("job1", "opA") }
        assertTrue("settled evidence must be persisted for the confirmed operation",
            File(mainPath.path + ".cleared").exists() ||
                File(mainPath.path + ".failed").readText() == "S:opA")
        assertTrue("the operation must not be erased as unsent",
            File(mainPath.path + ".committed").exists())
        // After recovery the settled operation stays settled — it
        // never resurfaces as a sendable Present.
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun settleConfirmedPairKeepsEvidenceWhileSettledBodyRemains() {
        // Mandatories 6/9 (round 17): settled X's pair (.cleared=X +
        // .committed=X) stands beside X's SURVIVING body (its deletion
        // keeps failing). A delayed restriction save for A reaches
        // settleConfirmedPair(X): round 16 deleted X's commit
        // evidence and then the .cleared tombstone without ever
        // checking the body, so X lost its settled evidence and later
        // restored as Present. Round 17 settles a pair only once the
        // body is confirmed gone or confirmed to be another
        // operation's.
        val dir = tmp.newFolder()
        val recordX = PendingApproval("job1", "opX", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordX))
        File(mainPath.path + ".failed").writeBytes("C:opX".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordX))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        val faulty = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f == mainPath) false else f.delete() })
        val restrictedA = PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)
        assertFalse(faulty.save(restrictedA))
        assertTrue("X's settled tombstone must survive while X's body remains",
            File(mainPath.path + ".cleared").exists())
        assertTrue("X's commit evidence must survive while X's body remains",
            File(mainPath.path + ".committed").exists())
        assertTrue("X's recovery copy must survive while X's body remains",
            File(mainPath.path + ".recovery").exists())
        assertEquals(recordX, PendingApprovalRecord.decode(mainPath.readBytes(), "job1"))
    }

    @Test fun retireUnsentWithOnlyCommittedDeletionFailingRecoversAfterFaultClears() {
        // Mandatory 11 (round 17): retireUnsent(B) where ONLY the
        // .committed deletion fails — body, marker and .recovery are
        // deleted, the tombstone is kept, and the retirement aborts.
        // The remnant (.committed=B + armed tombstone, nothing else)
        // has no record to classify, and rounds 12–16 left it
        // Unreadable forever with clearFailedUnsent unable to reach
        // it. Round 17: after storage recovers, the cleanup completes
        // and a new approval can be saved.
        val dir = tmp.newFolder()
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordB))
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordB).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opB".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordB))
        File(mainPath.path + ".failedsave").writeBytes("opB".toByteArray())
        val faulty = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f.path.endsWith(".committed")) false else f.delete() })
        val restrictedA = PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)
        assertFalse(faulty.save(restrictedA))
        // The partial-success remnant is exactly .committed + tombstone.
        assertFalse(mainPath.exists())
        assertFalse(File(mainPath.path + ".failed").exists())
        assertFalse(File(mainPath.path + ".recovery").exists())
        assertTrue(File(mainPath.path + ".committed").exists())
        assertTrue(File(mainPath.path + ".failedsave").exists())
        // After recovery the unsent cleanup reaches the remnant…
        assertTrue(store(dir).clearFailedUnsent("job1", "opB"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        // …and a new explicit approval can be saved and loaded.
        val recordC = PendingApproval("job1", "opC", "doc1", 3)
        assertTrue(store(dir).save(recordC))
        assertEquals(PendingApprovalLoad.Present(recordC), store(dir).load("job1"))
    }

    @Test fun markRestrictedRefusalFromObtainedRecoverySurvivesBodyReadFailure() {
        // Mandatory 5 (round 17): inside markRestrictedDetailed's
        // snapshot, .recovery=B is read SUCCESSFULLY and the very next
        // channel (the body) fails to read. Round 16 judged the fault
        // first and degraded the outcome to a plain Failed; the
        // caller's post-check re-read then failed on .recovery again,
        // B dropped out of the check, and the restricted F:A was
        // published. Round 17: evidence actually obtained is kept for
        // the rest of the save — the outcome is the other-operation
        // refusal and the whole restriction save aborts.
        // .recovery reads in save(): #1/#2 prior loads (fail), #3
        // restriction pre-check (fail), #4 markRestricted snapshot
        // (recovers to B, and arms the one-shot body read fault).
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordB))
        var recoveryReads = 0
        var bodyFaultArmed = false
        var bodyFaultConsumed = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                when {
                    f.path.endsWith(".recovery") -> {
                        recoveryReads++
                        if (recoveryReads == 4) {
                            bodyFaultArmed = true
                            f.readBytes()
                        } else throw java.io.IOException("recovery read fault")
                    }
                    f == mainPath && bodyFaultArmed -> {
                        bodyFaultArmed = false; bodyFaultConsumed = true
                        throw java.io.IOException("body read fault after recovery")
                    }
                    else -> f.readBytes()
                }
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertFalse("a refusal from obtained evidence must abort the whole save",
            faulty.save(restrictedA))
        assertTrue("the snapshot stage must actually have been reached",
            bodyFaultConsumed && recoveryReads >= 4)
        // Nothing was published over B's evidence.
        assertEquals("C:opA", File(mainPath.path + ".failed").readText())
        assertFalse(File(mainPath.path + ".restricted").exists())
        assertEquals(recordA, PendingApprovalRecord.decode(mainPath.readBytes(), "job1"))
        assertEquals(recordB, PendingApprovalRecord.decode(
            File(mainPath.path + ".recovery").readBytes(), "job1"))
    }

    @Test fun bodyAbsentCommittedUnsentWithReadFailedTempIsNotClassifiedUnsent() {
        // Mandatory 19-1 (round 17): no body, unrestricted F:A +
        // .committed=A + armed tombstone A, and a temp whose READ
        // fails. Round 16's F:+committed exit judged the tombstone
        // before the temp guard and returned FailedUnsent — releasing
        // the sheet's suppression while the temp's content (possibly
        // A's restricted update) was unknown. Round 17 judges the
        // fail-closed guards first: Unreadable.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".failedsave").writeBytes("opA".toByteArray())
        File(mainPath.path + ".new").writeBytes(PendingApprovalRecord.encode(restrictedA))
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".new")) throw java.io.IOException("temp read fault")
                f.readBytes()
            },
            existenceOp = { f -> if (f.path.endsWith(".new")) true else f.exists() })
        assertEquals(PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertFalse(faulty.clearFailedUnsent("job1", "opA"))
    }

    @Test fun unsentCleanupDoesNotDeleteOtherOperationsRestrictedOrphanTemp() {
        // Mandatory 19-2 (round 17): the unsent cleanup of A finds
        // another operation B's temp, and B's temp is a RESTRICTED
        // record (an interrupted restriction update — possibly B's
        // only restriction evidence). Round 16's deleteOrphanTemp
        // extracted only the operation id and deleted it as an
        // orphan before deleteTempFor()'s restricted guard could
        // apply. Round 17: a restricted temp is never disposed of as
        // an orphan; the cleanup aborts with A's evidence intact.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedB = PendingApproval("job1", "opB", "doc1", 3, stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".new").writeBytes(PendingApprovalRecord.encode(restrictedB))
        // Round 18 (mandatory 19): the EXPECTED CLASSIFICATION changed.
        // Rounds 13–17 expected FailedUnsent(A) here, but that is
        // exactly the classification the round-18 review showed frees
        // the holder's sheet for a competing rejection while B's
        // outcome is still undetermined (the cleanup below refuses,
        // the re-classification still read FailedUnsent, and the
        // holder freed the sheet). A restricted temp of another
        // operation now keeps the load Unreadable — the same
        // classification a restricted temp ALONE gets (mandatory 17) —
        // for as long as it stands.
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
        assertFalse(probe.clearFailedUnsent("job1", "opA"))
        assertTrue("B's restricted temp must not be deleted as an orphan",
            File(mainPath.path + ".new").exists())
        assertEquals(restrictedB, PendingApprovalRecord.decode(
            File(mainPath.path + ".new").readBytes(), "job1"))
        assertTrue("A's unsent evidence must survive the aborted cleanup",
            File(mainPath.path + ".failed").exists())
    }

    @Test fun disarmMismatchPublishPlusVerifyReadFailureRearmsTombstone() {
        // Mandatories 13/21 (round 18): the second disarm channel
        // publishes MISMATCHED bytes, restoring the armed content
        // fails (PublishedMismatch), AND the confirming re-read of the
        // actual state fails too. Round 17 returned Unknown there and
        // save() reported a handled failure — but the mismatched
        // publication had already destroyed the armed tombstone, so
        // once reads recovered the failed save loaded Present and the
        // approval the user was told was never sent could be
        // auto-sent. Round 18 re-establishes the armed tombstone
        // before reporting the failure.
        // .failedsave reads through readOp during one save():
        // #1 snapshot, #2 prior load, #3 arm snapshot, #4 arm direct
        // verify, #5 disarm confirming read (armed), #6 second-channel
        // snapshot, #7 the post-mismatch verify — the one that fails.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val aside = java.io.File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        java.io.File(aside, "blocker").writeBytes(byteArrayOf(1))
        var fsReads = 0
        var verifyFaultFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath) {
                    fsReads++
                    if (fsReads == 7) {
                        verifyFaultFired = true
                        throw java.io.IOException("post-mismatch verify fault")
                    }
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                if (f.path == fsPath) {
                    f.writeBytes("opMismatch".toByteArray()); true
                } else {
                    val t = java.io.File(f.path + ".tmp")
                    t.writeBytes(bytes); t.renameTo(f)
                }
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must still report failure", faulty.save(record))
        assertTrue("the post-mismatch verify fault must actually have fired " +
            "(reads=$fsReads)", verifyFaultFired)
        // The armed tombstone was re-established before the failure was
        // reported, so a healthy store classifies the failed save as
        // never sent — never as a sendable Present.
        assertEquals("opA", java.io.File(fsPath).readText())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
    }

    @Test fun retireUnsentRemnantWithCommittedPairAndArmedTombstoneCleansUpFromLoad() {
        // Mandatory 11 (round 18): retireUnsent(B) deletes the body
        // and .recovery but the C:B marker and .committed=B deletions
        // both fail, leaving C:B + .committed=B + armed tombstone B.
        // Rounds 14–17 could not clean this shape up from load(): the
        // lone-C: cleanup required .committed to be absent, and
        // clearFailedUnsent() required the marker to be absent, so the
        // shape stranded as permanently Unreadable even though the
        // armed tombstone proves B was never sent.
        val dir = tmp.newFolder()
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordB))
        File(mainPath.path + ".failed").writeBytes("C:opB".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opB".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordB))
        File(mainPath.path + ".failedsave").writeBytes("opB".toByteArray())
        val faulty = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f ->
                if (f.path.endsWith(".committed") || f.path.endsWith(".failed")) false
                else f.delete()
            })
        val restrictedA = PendingApproval("job1", "opA", "doc1", 3, stateCheckOnly = true)
        assertFalse("the retirement must abort while evidence deletions fail",
            faulty.save(restrictedA))
        // The partial-success remnant is exactly the review's shape.
        assertFalse(mainPath.exists())
        assertFalse(File(mainPath.path + ".recovery").exists())
        assertEquals("C:opB", File(mainPath.path + ".failed").readText())
        assertEquals("opB", File(mainPath.path + ".committed").readText())
        assertEquals("opB", File(mainPath.path + ".failedsave").readText())
        // After storage recovers, load() itself completes the cleanup…
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        assertFalse(File(mainPath.path + ".failed").exists())
        assertFalse(File(mainPath.path + ".committed").exists())
        assertFalse(File(mainPath.path + ".failedsave").exists())
        // …and a new explicit approval can be saved and loaded.
        val recordC = PendingApproval("job1", "opC", "doc1", 3)
        assertTrue(store(dir).save(recordC))
        assertEquals(PendingApprovalLoad.Present(recordC), store(dir).load("job1"))
    }

    @Test fun loneCommittedWithArmedTombstoneAndStaleClearedRemnantCleansUp() {
        // Mandatory 11 (round 18): the round-17 lone remnant
        // (.committed=B + armed tombstone B) plus an old .cleared=X
        // whose operation's resurrection evidence is ALL gone. Round
        // 17's loneShape also required .cleared to be absent, so the
        // stale tombstone remnant alone made the shape unreachable and
        // permanently Unreadable. Round 18: a .cleared whose operation
        // has no live evidence left does not block the cleanup.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".committed").writeBytes("opB".toByteArray())
        File(mainPath.path + ".failedsave").writeBytes("opB".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        assertEquals(PendingApprovalLoad.None, probe.load("job1"))
        assertFalse(File(mainPath.path + ".committed").exists())
        assertFalse(File(mainPath.path + ".failedsave").exists())
        assertFalse(File(mainPath.path + ".cleared").exists())
        // The holder's normal recovery path (load, then a new explicit
        // save) is reachable again.
        val recordC = PendingApproval("job1", "opC", "doc1", 3)
        assertTrue(store(dir).save(recordC))
        assertEquals(PendingApprovalLoad.Present(recordC), store(dir).load("job1"))
    }

    @Test fun restrictionRefusalFromSnapshotWhenRecoveryReadFailsDuringClearedJudgement() {
        // Mandatory 5 (round 18): body A + C:A + .committed=A +
        // .recovery=B, plus an old .cleared=X whose other evidence is
        // gone. During the restriction save, the .recovery reads are
        // staged so that a gone-judgement (settleConfirmedPair's
        // evidenceGone for X) OBTAINS B, while the ID-collection
        // snapshot read FAILS. Rounds 13–17 judged X's gone-ness by
        // re-reading the channels inside evidenceGone() and dropped
        // the obtained B on the floor: the snapshot's own failed
        // recovery read kept B out of namedOps, X was judged gone by
        // the re-read, and the save could proceed to publish the
        // restricted F:A over B's evidence. Round 18 judges from the
        // snapshot: a channel whose snapshot read failed counts as
        // "not gone", X stays in namedOps, and the save aborts before
        // anything is published.
        // .recovery reads are staged alternating: ID-collection
        // reads FAIL (even-numbered), while the re-reads a
        // gone-judgement would make SUCCEED and obtain B
        // (odd-numbered beyond the first). In save(): #1 prior load
        // (obtains B), #2 the pre-check's snapshot read — staged to
        // fail. Under rounds 13–17 the pre-check then re-read the
        // channel inside evidenceGone (obtaining B at #3), judged X
        // gone from that re-read, and lost BOTH facts — no refusal
        // stood at any of the three checks in the review's staging,
        // and the restricted F:A was published.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordB))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        var recoveryReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".recovery")) {
                    recoveryReads++
                    if (recoveryReads % 2 == 0) {
                        throw java.io.IOException("recovery snapshot fault")
                    }
                }
                f.readBytes()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertFalse("the restriction save must abort on the snapshot refusal",
            faulty.save(restrictedA))
        assertTrue("the staged snapshot stage must actually have been reached " +
            "(recoveryReads=$recoveryReads)", recoveryReads >= 2)
        // Nothing of the restriction was published over B's evidence.
        assertEquals("C:opA", File(mainPath.path + ".failed").readText())
        assertFalse(File(mainPath.path + ".restricted").exists())
        assertEquals(recordA, PendingApprovalRecord.decode(mainPath.readBytes(), "job1"))
        assertEquals(recordB, PendingApprovalRecord.decode(
            File(mainPath.path + ".recovery").readBytes(), "job1"))
    }

    @Test fun failedUnsentWithOtherOperationsRestrictedTempStaysUnreadable() {
        // Mandatory 19 (round 18): an unsent F:A and another
        // operation B's RESTRICTED temp co-exist. A is provably
        // unsent, but B's temp is an interrupted restriction update of
        // an already-sent operation whose outcome is undetermined —
        // a restricted temp alone classifies Unreadable (mandatory
        // 17), and adding A's unsent marker must not dilute that into
        // a sheet-freeing FailedUnsent. The classification stays
        // Unreadable for as long as B's temp stands, and the unsent
        // cleanup still refuses to touch B's temp.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedB = PendingApproval("job1", "opB", "doc1", 3, stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
        File(mainPath.path + ".new").writeBytes(PendingApprovalRecord.encode(restrictedB))
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
        assertFalse(probe.clearFailedUnsent("job1", "opA"))
        assertEquals(PendingApprovalLoad.Unreadable, probe.load("job1"))
        assertTrue("B's restricted temp must survive",
            File(mainPath.path + ".new").exists())
        assertEquals(restrictedB, PendingApprovalRecord.decode(
            File(mainPath.path + ".new").readBytes(), "job1"))
        // Once B's temp is resolved, A's unsent classification and its
        // normal cleanup path return.
        File(mainPath.path + ".new").delete()
        assertEquals(PendingApprovalLoad.FailedUnsent(recordA), probe.load("job1"))
        assertTrue(probe.clearFailedUnsent("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, probe.load("job1"))
    }

    @Test fun failedSaveChainKeepsSettledEvidenceWhileCommitPairSurvives() {
        // Mandatories 13/21-1 (round 19): the failure-side chain's
        // FINAL stage. The disarm rename fails, the second channel
        // publishes mismatched bytes, restoring them fails
        // (PublishedMismatch), the confirming re-read fails, and the
        // re-arm inside the disarm judgement fails too — so save()
        // runs the chain with the armed tombstone destroyed. In the
        // chain, the F: marker IS re-established, but both commit
        // files' deletions fail, the S: escalation fails, and the
        // tombstone re-establishment fails — while the BODY and the
        // MARKER deletions succeed. Rounds 14–18 ended the chain
        // there: with .committed=A + .recovery=A surviving and no
        // body/marker/tombstone left, the body-absent recovery
        // channel restored the failed save as an unrestricted
        // Present, and the approval the user was told was never sent
        // could be auto-sent on reopen. Round 19 evaluates the
        // recovery channel before the deletions: settled-side
        // evidence (.cleared=A) is established first, so the pair
        // settles the operation instead of resurrecting it.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished &&
                    try { f.readBytes().decodeToString() == "opMismatch" }
                    catch (_: Exception) { false }) {
                    throw java.io.IOException("post-mismatch verify fault")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opMismatch".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed") || f.path.endsWith(".recovery")) false
                else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the mismatch stage must actually have been reached",
            mismatchPublished)
        // The chain's end state: body and marker gone, the commit pair
        // surviving — and settled-side evidence standing against the
        // recovery channel.
        assertFalse(mainPath.exists())
        assertFalse(File(mainPath.path + ".failed").exists())
        assertEquals("opA", File(mainPath.path + ".committed").readText())
        assertEquals(record, PendingApprovalRecord.decode(
            File(mainPath.path + ".recovery").readBytes(), "job1"))
        assertEquals("settled evidence must stand while the pair survives",
            "opA", File(mainPath.path + ".cleared").readText())
        // A healthy load settles the operation — it must NOT restore
        // the failed save as a sendable Present from the pair.
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun incompleteFailedSaveDisarmContentReadsFailedClosed() {
        // Mandatories 13/21-2 (round 19): the .failedsave disarm form
        // gets the same completeness judgement as the .failed marker's
        // C:/S: tokens. A truncated disarm publication ("C:" alone or
        // "C:12", the head of a UUID) was read Absent (disarmed)
        // through round 18, so an UNVERIFIED disarm counted as a
        // confirmed one and the surviving commit pair restored the
        // failed save as Present. Incomplete disarm content is
        // unknown content: Failed, fail-closed.
        val record = PendingApproval("job1", "opA", "doc1", 3)
        for (partial in listOf("C:", "C:12")) {
            val dir = tmp.newFolder()
            val probe = store(dir)
            val mainPath = probe.fileFor("job1")
            File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
            File(mainPath.path + ".recovery").writeBytes(
                PendingApprovalRecord.encode(record))
            File(mainPath.path + ".failedsave").writeBytes(partial.toByteArray())
            assertEquals("incomplete disarm content '$partial' must not " +
                "release the failed save as Present",
                PendingApprovalLoad.Unreadable, probe.load("job1"))
        }
        // A COMPLETE disarm form still counts as disarmed: a genuinely
        // committed save restores as Present from its pair.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(
            PendingApprovalRecord.encode(record))
        File(mainPath.path + ".failedsave").writeBytes("C:opA".toByteArray())
        assertEquals(PendingApprovalLoad.Present(record), probe.load("job1"))
    }

    @Test fun rearmAfterDisarmConfirmReadFailureDoesNotTruncateArmedTombstone() {
        // Mandatory 11-3 (round 19): the disarm rename fails and the
        // FIRST confirming read after it fails too, so the disarm
        // judgement re-arms the tombstone. At that point the ORIGINAL
        // armed file is still standing, perfectly healthy — but the
        // round-18 re-arm's fallback was a direct in-place write: a
        // write that truncated the file and then failed midway left
        // an empty/partial id behind, and with the chain then
        // re-establishing F: and revoking the commit evidence, the
        // operation stranded as permanently Unreadable (the partial
        // tombstone content reads Failed forever, and
        // clearFailedUnsent refuses on it). Round 19 publishes the
        // fallback through a sibling temp + rename, so a failed
        // re-arm leaves the armed tombstone byte-for-byte intact.
        // (Production operation ids are canonical UUIDs, hence the
        // UUID-shaped id here: a 2-byte truncation of it is a partial
        // UUID, which reads Failed — the exact round-19 hazard.)
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        val opA = "123e4567-e89b-12d3-a456-426614174000"
        var disarmAttempted = false
        var confirmFaultFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            renameOp = { from, to ->
                if (to.path == aside.path) { disarmAttempted = true; false }
                else from.renameTo(to)
            },
            readOp = { f ->
                if (f.path == fsPath && disarmAttempted && !confirmFaultFired) {
                    confirmFaultFired = true
                    throw java.io.IOException("confirm read fault")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                if (f.path == fsPath && disarmAttempted) false
                else atomicMarkerWrite(f, bytes)
            },
            writeOp = { f, bytes ->
                if (disarmAttempted &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) {
                    // A write that puts partial bytes down and then
                    // fails — fatal to an in-place target, harmless to
                    // a sibling temp that is never renamed over it.
                    f.writeBytes(bytes.copyOf(2)); false
                } else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            })
        val record = PendingApproval("job1", opA, "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the confirming-read fault must actually have fired",
            confirmFaultFired)
        // The armed tombstone survived the failed re-arm intact.
        assertEquals("the re-arm must not truncate the healthy armed tombstone",
            opA, File(fsPath).readText())
        // So after recovery the failed save classifies FailedUnsent —
        // not permanently Unreadable — its cleanup completes, and a
        // NEW explicit operation can be saved.
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        assertTrue(store(dir).clearFailedUnsent("job1", opA))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        val recordB = PendingApproval("job1",
            "123e4567-e89b-12d3-a456-426614174001", "doc1", 3)
        assertTrue(store(dir).save(recordB))
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    @Test fun restrictionRefusalFromSettleObservedRecoverySurvivesLaterReadFaults() {
        // Mandatory 5 (round 19): body A + C:A + .committed=A +
        // .recovery=B, plus an old .cleared=X whose other evidence is
        // gone. The staging follows the round-19 review's order (the
        // round-18 test's alternating staging passed even on the old
        // implementation): .cleared reads succeed through the
        // pre-check's settle request (#3) and fail from the settle's
        // own re-confirmation (#4) on; .recovery reads succeed for
        // the prior load (#1) and for the settle's evidenceGone(X)
        // fallback (#2 — which OBTAINS B) and fail from the pre-check
        // snapshot (#3) on. Rounds 16–18 returned only a Boolean from
        // settleConfirmedPair and both callers ignored it: the B the
        // settle obtained never reached the refusal judgement, the
        // later snapshot/post-check reads failed on the same
        // channels, and the restriction for A was published over B's
        // evidence. Round 19 returns the settlement's observed
        // operation ids and merges them into BOTH refusal judgements.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordB))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        var clearedReads = 0
        var recoveryReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                when {
                    f.path.endsWith(".cleared") -> {
                        clearedReads++
                        if (clearedReads >= 4) {
                            throw java.io.IOException("cleared fault")
                        }
                        f.readBytes()
                    }
                    f.path.endsWith(".recovery") -> {
                        recoveryReads++
                        if (recoveryReads >= 3) {
                            throw java.io.IOException("recovery fault")
                        }
                        f.readBytes()
                    }
                    else -> f.readBytes()
                }
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertFalse("the restriction save must abort on the settle-observed refusal",
            faulty.save(restrictedA))
        assertTrue("the settle's evidenceGone must actually have obtained B " +
            "(recoveryReads=$recoveryReads)", recoveryReads >= 2)
        // Nothing of the restriction was published over B's evidence.
        assertEquals("C:opA", File(mainPath.path + ".failed").readText())
        assertFalse(File(mainPath.path + ".restricted").exists())
        assertEquals(recordA, PendingApprovalRecord.decode(mainPath.readBytes(), "job1"))
        assertEquals(recordB, PendingApprovalRecord.decode(
            File(mainPath.path + ".recovery").readBytes(), "job1"))
        assertEquals("opX", File(mainPath.path + ".cleared").readText())
    }

    @Test fun failedSaveChainGuardTransientReadFaultDoesNotFreeCommitPair() {
        // Mandatories 13/21 (round 20): the round-19 chain test's
        // staging, plus ONE more fault — a lone old .cleared=X (its
        // resurrection evidence already gone) whose read fails
        // TRANSIENTLY at exactly the chain tail's guarded write.
        // Rounds 13–19 refused the .cleared=A write on that failed
        // read (the write itself was never attempted) and completed
        // the body/marker deletions anyway: the surviving
        // .committed=A + .recovery=A pair then restored the failed
        // save as an unrestricted Present on the next healthy load.
        // Round 20: the guard retries the failed slot read once, the
        // write goes ahead once X is confirmed gone, and the pair
        // settles the operation instead of resurrecting it.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val clearedPath = mainPath.path + ".cleared"
        File(clearedPath).writeBytes("opX".toByteArray())
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var guardReadFaultFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished &&
                    try { f.readBytes().decodeToString() == "opMismatch" }
                    catch (_: Exception) { false }) {
                    throw java.io.IOException("post-mismatch verify fault")
                }
                if (f.path == clearedPath && mismatchPublished && !guardReadFaultFired) {
                    guardReadFaultFired = true
                    throw java.io.IOException("guard slot read fault")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opMismatch".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed") || f.path.endsWith(".recovery")) false
                else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the mismatch stage must actually have been reached",
            mismatchPublished)
        assertTrue("the guard's transient read fault must actually have fired",
            guardReadFaultFired)
        // The chain's end state: body and marker gone, the commit pair
        // surviving — and settled-side evidence established against
        // the pair DESPITE the transient guard fault.
        assertFalse(mainPath.exists())
        assertFalse(File(mainPath.path + ".failed").exists())
        assertEquals("opA", File(mainPath.path + ".committed").readText())
        assertEquals(record, PendingApprovalRecord.decode(
            File(mainPath.path + ".recovery").readBytes(), "job1"))
        assertEquals("settled evidence must stand while the pair survives",
            "opA", File(clearedPath).readText())
        // A healthy load settles the operation — it must NOT restore
        // the failed save as a sendable Present from the pair.
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun failedSaveChainIncompleteTombstoneRemnantDoesNotStrandUnsentOperation() {
        // Mandatory 11 (round 20): the second disarm channel publishes
        // an INCOMPLETE disarm form ("C:12", the head of a UUID), the
        // restoration of the armed bytes fails, and the re-arm inside
        // the disarm judgement fails too — so save() runs the
        // failure-side chain with "C:12" standing in .failedsave. In
        // the chain the F: marker IS re-established and BOTH commit
        // evidences are revoked, so rounds 15–19 ended the chain on
        // the early exit (unsentWritten && commitFilesGone) and left
        // "C:12" behind: that content reads Failed forever (round 19
        // made incomplete disarm content fail-closed, correctly), so
        // the job stayed permanently Unreadable and
        // clearFailedUnsent() refused — for an operation PROVEN
        // unsent. Round 20 sanitizes the incomplete remnant on that
        // exit (re-arm, or delete — the F: marker and the revoked
        // commit evidence already carry the unsent proof), so after
        // recovery the job is usable again. The read-side judgement
        // is unchanged: incomplete content still reads Failed.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("C:12".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the incomplete disarm publication must actually " +
            "have been reached", mismatchPublished)
        // The chain revoked both commit evidences and re-established
        // the unsent marker — and no incomplete tombstone remnant is
        // left to strand the job.
        assertFalse(File(mainPath.path + ".committed").exists())
        assertFalse(File(mainPath.path + ".recovery").exists())
        assertFalse("the incomplete tombstone remnant must not survive " +
            "the proven-unsent chain exit", File(fsPath).exists())
        // After recovery the failed save classifies FailedUnsent (not
        // permanently Unreadable), its cleanup completes, and a NEW
        // explicit operation can be saved.
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        assertTrue(store(dir).clearFailedUnsent("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(store(dir).save(recordB))
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    @Test fun restrictionRefusalFromSettleObservedUncommittedMarkerSurvivesLaterReadFaults() {
        // Mandatory 5 (round 20): body A + .committed=A + .recovery=A,
        // a complete RESTRICTED F:B in the marker channel, and an old
        // .cleared=X whose other evidence is gone. During A's
        // restriction save, the .failed reads are staged exactly as
        // the round-20 review traced them: reads #1–#5 (initial,
        // snapshot, prior classification, final confirmation) obtain
        // F:B, the settleConfirmedPair(X) inside each arbitration
        // (#6 pre-check, #8 internal, #10 post-check) obtains F:B,
        // and each arbitration's own marker snapshot (#7, #9, #11)
        // FAILS. Rounds 16–19 collected observedOps in the settle
        // only from a Committed marker, so the F:B the settle
        // actually read never reached the refusal judgements, every
        // snapshot that could have named B had failed, and the
        // restricted F:A was published over B's only evidence.
        // Round 20 collects the complete id from EVERY marker form
        // the settle obtains, so the pre-check refusal stands.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedB = PendingApproval("job1", "opB", "doc1", 3, stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        val failedBytes = ("F:" + PendingApprovalRecord.encode(restrictedB)
            .decodeToString()).toByteArray(Charsets.UTF_8)
        File(mainPath.path + ".failed").writeBytes(failedBytes)
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        var failedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed")) {
                    failedReads++
                    if (failedReads == 7 || failedReads == 9 || failedReads == 11) {
                        throw java.io.IOException("marker snapshot fault")
                    }
                }
                f.readBytes()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertFalse("the restriction save must abort on the settle-observed refusal",
            faulty.save(restrictedA))
        assertTrue("the staged arbitration reads must actually have been " +
            "reached (failedReads=$failedReads)", failedReads >= 7)
        // B's marker evidence is preserved byte-for-byte, and nothing
        // of A's restriction was published over it.
        assertTrue("B's restricted marker evidence must survive",
            File(mainPath.path + ".failed").readBytes().contentEquals(failedBytes))
        assertFalse(File(mainPath.path + ".restricted").exists())
        assertEquals(recordA, PendingApprovalRecord.decode(mainPath.readBytes(), "job1"))
        assertEquals(recordA, PendingApprovalRecord.decode(
            File(mainPath.path + ".recovery").readBytes(), "job1"))
        assertEquals("opX", File(mainPath.path + ".cleared").readText())
    }

    @Test fun settledPairCleanupWithOtherOperationsRestrictedTempStaysUnreadable() {
        // Mandatory 19 (round 20): a settled remnant pair for X
        // (.cleared=X + .committed=X, no body/marker/recovery) stands
        // beside ANOTHER operation B's interrupted restricted temp
        // (.new = restricted B). Rounds 13–19 re-read the temp during
        // the settled cleanup and judged the post-cleanup None from a
        // snapshot that never counted the restricted temp the
        // classification had already obtained: the cleanup's None
        // released the suppression while B's outcome was undetermined
        // (the very next load, with the pair gone, read the lone
        // restricted temp as Unreadable). Round 20 judges everything
        // from the classification's single temp sample and counts a
        // known restricted temp of a different operation as other
        // evidence against the None release — in BOTH temp-read
        // variants (all reads healthy, and the second .new read
        // failing, which is where the old re-read sat).
        val restrictedB = PendingApproval("job1", "opB", "doc1", 3, stateCheckOnly = true)
        fun seed(dir: File): File {
            val probe = store(dir)
            val mainPath = probe.fileFor("job1")
            File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
            File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
            File(mainPath.path + ".new").writeBytes(
                PendingApprovalRecord.encode(restrictedB))
            return mainPath
        }
        // Variant 1: every temp read succeeds.
        run {
            val dir = tmp.newFolder()
            val mainPath = seed(dir)
            assertEquals("a settled cleanup must not release the suppression " +
                "while B's restricted temp stands",
                PendingApprovalLoad.Unreadable, store(dir).load("job1"))
            assertTrue("B's restricted temp must survive",
                File(mainPath.path + ".new").exists())
            // Once B's temp is resolved, the settled pair's cleanup
            // completes and the job releases normally.
            File(mainPath.path + ".new").delete()
            assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        }
        // Variant 2: the second .new read fails (the old cleanup
        // re-read's position).
        run {
            val dir = tmp.newFolder()
            val mainPath = seed(dir)
            var tempReads = 0
            val faulty = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == mainPath.path + ".new") {
                        tempReads++
                        if (tempReads == 2) {
                            throw java.io.IOException("cleanup temp re-read fault")
                        }
                    }
                    f.readBytes()
                })
            assertEquals("a settled cleanup must not release the suppression " +
                "while B's restricted temp stands",
                PendingApprovalLoad.Unreadable, faulty.load("job1"))
            // Round 21 (round-20 review, optional 1): the single-sample
            // discipline is asserted DIRECTLY — one load() reads the
            // temp exactly once, so the staged second-read fault can
            // never fire any more.
            assertEquals("one load must sample the temp exactly once",
                1, tempReads)
            assertTrue("B's restricted temp must survive",
                File(mainPath.path + ".new").exists())
        }
    }

    @Test fun failedSaveChainGuardReadFaultContinuingDoesNotFreeCommitPair() {
        // Mandatories 13/21 (round 21): the round-20 staging, except
        // the old .cleared=X slot's read fault CONTINUES for the whole
        // failure-side chain — both guarded-write attempts fail on
        // their initial AND retry reads, and the tombstone re-arm
        // fails too. Rounds 19/20 then ended the chain with body +
        // F:A + .committed + .recovery all standing, which a healthy
        // load restores as an unrestricted Present. Round 21 judges
        // the chain's END STATE and exhausts the remaining remedies
        // (here the direct S: publication through the plain write
        // channel, which the atomic marker channel's S: failure does
        // not block), so the failed save never comes back sendable.
        // Both recovery-deletion outcomes are verified: the pair
        // surviving, and — the round-20 regression shape — only the
        // .recovery deletion succeeding while .committed survives.
        fun runVariant(recoveryDeletionFails: Boolean) {
            val dir = tmp.newFolder()
            val probe = store(dir)
            val mainPath = probe.fileFor("job1")
            val fsPath = mainPath.path + ".failedsave"
            val clearedPath = mainPath.path + ".cleared"
            File(clearedPath).writeBytes("opX".toByteArray())
            val aside = File(mainPath.path + ".failedsave.disarmed")
            aside.mkdirs()
            File(aside, "blocker").writeBytes(byteArrayOf(1))
            var mismatchPublished = false
            var guardFaultFired = false
            val faulty = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == fsPath && mismatchPublished &&
                        try { f.readBytes().decodeToString() == "opMismatch" }
                        catch (_: Exception) { false }) {
                        throw java.io.IOException("post-mismatch verify fault")
                    }
                    if (f.path == clearedPath && mismatchPublished) {
                        guardFaultFired = true
                        throw java.io.IOException("continuing guard slot read fault")
                    }
                    f.readBytes()
                },
                markerWriteOp = { f, bytes ->
                    val text = String(bytes, Charsets.UTF_8)
                    when {
                        f.path == fsPath && text.startsWith("C:") -> {
                            mismatchPublished = true
                            f.writeBytes("opMismatch".toByteArray()); true
                        }
                        f.path == fsPath && mismatchPublished -> false
                        text.startsWith("S:") -> false
                        else -> atomicMarkerWrite(f, bytes)
                    }
                },
                writeOp = { f, bytes ->
                    if (mismatchPublished &&
                        (f.path == fsPath || f.path == fsPath + ".tmp")) false
                    else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                },
                deleteOp = { f ->
                    if (f.path.endsWith(".committed") ||
                        (recoveryDeletionFails && f.path.endsWith(".recovery"))) false
                    else f.delete()
                })
            val record = PendingApproval("job1", "opA", "doc1", 3)
            assertFalse("the save must report failure", faulty.save(record))
            assertTrue("the mismatch stage must actually have been reached",
                mismatchPublished)
            assertTrue("the continuing guard fault must actually have fired",
                guardFaultFired)
            assertEquals("opA", File(mainPath.path + ".committed").readText())
            assertEquals("recovery deletion outcome must match the variant",
                !recoveryDeletionFails, !File(mainPath.path + ".recovery").exists())
            // The healthy classification must NOT restore the failed
            // save as a sendable Present in either variant.
            val healthy = store(dir).load("job1")
            assertTrue("the failed save must not come back Present " +
                "(recoveryDeletionFails=$recoveryDeletionFails), was $healthy",
                healthy !is PendingApprovalLoad.Present)
        }
        runVariant(recoveryDeletionFails = true)
        runVariant(recoveryDeletionFails = false)
    }

    @Test fun failedSaveChainReacquiredUnsentProofSanitizesIncompleteTombstone() {
        // Mandatory 11 (round 21): the round-20 incomplete-tombstone
        // staging ("C:12" published by the second disarm channel), but
        // the chain's F: re-establishment goes through the DIRECT
        // write — which lands a complete F:A — while its confirming
        // read-back alone fails, so unsentWritten=false. Both commit
        // evidences are revoked, and the marker RE-ACQUISITION then
        // proves the operation unsent (complete F:A). Rounds 15–20
        // returned on that re-acquisition WITHOUT sanitizing, leaving
        // "C:12" standing: permanently Unreadable, with
        // clearFailedUnsent refusing. Round 21 sanitizes on every
        // proven-unsent exit, this one included.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val failedPath = mainPath.path + ".failed"
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var directWriteSeen = false
        var verifyFaultFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == failedPath && directWriteSeen && !verifyFaultFired) {
                    verifyFaultFired = true
                    throw java.io.IOException("direct-write verify fault")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("C:12".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    f.path == failedPath && text.startsWith("F:") && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else {
                    if (f.path == failedPath && mismatchPublished) directWriteSeen = true
                    try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                }
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the incomplete disarm publication must actually " +
            "have been reached", mismatchPublished)
        assertTrue("the direct-write verify fault must actually have fired",
            verifyFaultFired)
        assertFalse(File(mainPath.path + ".committed").exists())
        assertFalse(File(mainPath.path + ".recovery").exists())
        assertFalse("the incomplete tombstone remnant must not survive " +
            "the re-acquired proven-unsent exit", File(fsPath).exists())
        // After recovery the failed save classifies FailedUnsent, its
        // cleanup completes, and a NEW explicit operation can be saved.
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        assertTrue(store(dir).clearFailedUnsent("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
        val recordB = PendingApproval("job1", "opB", "doc1", 3)
        assertTrue(store(dir).save(recordB))
        assertEquals(PendingApprovalLoad.Present(recordB), store(dir).load("job1"))
    }

    @Test fun sanitizeLeavesCompleteTombstoneAloneWhenFirstReadFails() {
        // Mandatory 11 (round 21): the sanitizer's target slot holds a
        // COMPLETE armed tombstone ("opA"), and the sanitizer's own
        // first acquisition of it fails transiently while the next
        // acquisition would obtain the complete content. Rounds 15–20
        // judged "Failed" from the first (failed) read and "bytes
        // obtainable" from the second, proceeded to rewrite, and when
        // the rewrite failed DELETED the healthy tombstone. Round 21
        // judges the very bytes it acquired: an acquisition that
        // fails proves nothing about the content, so the healthy
        // tombstone is neither replaced nor deleted.
        // Staging: the disarm's second channel publishes "opA" as the
        // mismatched bytes (a complete armed form), the confirming
        // read fails (read #1 after the mismatch), the re-arm inside
        // the disarm judgement fails (its snapshot is read #2), the
        // failure-side chain then re-establishes F: and revokes both
        // commit evidences, and the sanitizer's acquisition is read #3.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var fsReadsAfterMismatch = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished) {
                    fsReadsAfterMismatch++
                    if (fsReadsAfterMismatch == 1 || fsReadsAfterMismatch == 3) {
                        throw java.io.IOException("tombstone read fault")
                    }
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opA".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the mismatch stage must actually have been reached",
            mismatchPublished)
        assertTrue("the sanitizer's faulted acquisition must actually " +
            "have been reached (fsReads=$fsReadsAfterMismatch)",
            fsReadsAfterMismatch >= 3)
        assertEquals("the complete tombstone must survive untouched",
            "opA", File(fsPath).readText())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
    }

    @Test fun restrictionRefusalFromSaveObtainedMarkerSurvivesArbitrationReadFaults() {
        // Mandatory 5 (round 21): the round-20 test's file layout
        // (body A + .committed=A + .recovery=A, a complete RESTRICTED
        // F:B, an old .cleared=X whose evidence is gone), but the
        // .failed read fault now covers reads #6–#11 CONTINUOUSLY —
        // the settle AND snapshot reads of all three arbitrations
        // (pre-check / internal / post-check). Rounds 16–20 carried
        // only the settlement stage's observations, so the F:B that
        // save() itself had already obtained on reads #1–#5 (initial
        // marker, snapshot, prior classification, settled re-checks)
        // never reached any refusal judgement and the restricted F:A
        // was published over B's only evidence. Round 21 retains
        // every operation id obtained anywhere in the save and
        // reflects it in every arbitration's refusal judgement.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedB = PendingApproval("job1", "opB", "doc1", 3, stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        val failedBytes = ("F:" + PendingApprovalRecord.encode(restrictedB)
            .decodeToString()).toByteArray(Charsets.UTF_8)
        File(mainPath.path + ".failed").writeBytes(failedBytes)
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        var failedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed")) {
                    failedReads++
                    if (failedReads in 6..11) {
                        throw java.io.IOException("arbitration marker fault")
                    }
                }
                f.readBytes()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertFalse("the restriction save must abort on the save-obtained refusal",
            faulty.save(restrictedA))
        assertTrue("the staged arbitration reads must actually have been " +
            "reached (failedReads=$failedReads)", failedReads >= 6)
        // B's marker evidence is preserved byte-for-byte, and nothing
        // of A's restriction was published over it.
        assertTrue("B's restricted marker evidence must survive",
            File(mainPath.path + ".failed").readBytes().contentEquals(failedBytes))
        assertFalse(File(mainPath.path + ".restricted").exists())
        assertEquals(recordA, PendingApprovalRecord.decode(mainPath.readBytes(), "job1"))
        assertEquals(recordA, PendingApprovalRecord.decode(
            File(mainPath.path + ".recovery").readBytes(), "job1"))
        assertEquals("opX", File(mainPath.path + ".cleared").readText())
    }

    @Test fun settledPairCleanupWithMarkerRecoveryAndRestrictedTempStaysUnreadable() {
        // Mandatory 19 (round 21), residual 1: .cleared=X +
        // .committed=X + a complete unrestricted F:X stand beside
        // another operation B's restricted temp (.new=B). The
        // marker's first two reads fail; it recovers DURING the
        // settled pair's cleanup, and the post-cleanup classification
        // reaches the `uncommitted == commitSettledOp` None exit.
        // Rounds 18–20 counted B's temp as other evidence only for
        // the pre-cleanup None judgement, so this exit released the
        // suppression as None while B's outcome was undetermined.
        // Round 21 applies the restricted-temp blocking at the
        // load() wrapper for every None exit.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val recordX = PendingApproval("job1", "opX", "doc1", 3)
        val restrictedB = PendingApproval("job1", "opB", "doc1", 3, stateCheckOnly = true)
        File(mainPath.path + ".failed").writeBytes(
            ("F:" + PendingApprovalRecord.encode(recordX).decodeToString())
                .toByteArray(Charsets.UTF_8))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".new").writeBytes(
            PendingApprovalRecord.encode(restrictedB))
        var failedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path.endsWith(".failed")) {
                    failedReads++
                    if (failedReads <= 2) {
                        throw java.io.IOException("marker recovery fault")
                    }
                }
                f.readBytes()
            })
        assertEquals("the settled cleanup must not release the suppression " +
            "while B's restricted temp stands",
            PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertTrue("the staged marker reads must actually have been " +
            "reached (failedReads=$failedReads)", failedReads >= 3)
        assertTrue("B's restricted temp must survive",
            File(mainPath.path + ".new").exists())
        // Once B's temp is resolved, the settled pair's cleanup
        // completes and the job releases normally.
        File(mainPath.path + ".new").delete()
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun failedSaveChainEvalCommittedReadFaultDoesNotFreeCommitPair() {
        // Mandatories 13/21 (round 22), residual 1: the round-21
        // continuing-guard staging, plus ONE more fault — the
        // .committed read performed by the chain-end evaluation
        // (failedSavePresentRisk) itself fails transiently. Round 21
        // collapsed a failed committed read to "does not name the
        // operation", so the evaluation judged body + F:A +
        // .committed=A as risk-free and no remedy ran. Round 22
        // judges every evidence channel fail-closed: a failed read
        // COULD name the operation, the risk stands, and the direct
        // S: remedy settles it. Both recovery-deletion outcomes.
        fun runVariant(recoveryDeletionFails: Boolean) {
            val dir = tmp.newFolder()
            val probe = store(dir)
            val mainPath = probe.fileFor("job1")
            val fsPath = mainPath.path + ".failedsave"
            val clearedPath = mainPath.path + ".cleared"
            val committedPath = mainPath.path + ".committed"
            File(clearedPath).writeBytes("opX".toByteArray())
            val aside = File(mainPath.path + ".failedsave.disarmed")
            aside.mkdirs()
            File(aside, "blocker").writeBytes(byteArrayOf(1))
            var mismatchPublished = false
            var committedReadsAfterMismatch = 0
            var evalFaultFired = false
            val faulty = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == fsPath && mismatchPublished &&
                        try { f.readBytes().decodeToString() == "opMismatch" }
                        catch (_: Exception) { false }) {
                        throw java.io.IOException("post-mismatch verify fault")
                    }
                    if (f.path == clearedPath && mismatchPublished) {
                        throw java.io.IOException("continuing guard slot read fault")
                    }
                    if (f.path == committedPath && mismatchPublished) {
                        committedReadsAfterMismatch++
                        // Reads after the mismatch, in order: the
                        // chain's deleteCommittedEvidence, its two
                        // commitFilesGone checks, the chain tail's
                        // commitFilesGone — and the 5th is the
                        // chain-end evaluation's own read.
                        if (committedReadsAfterMismatch == 5) {
                            evalFaultFired = true
                            throw java.io.IOException("evaluation committed read fault")
                        }
                    }
                    f.readBytes()
                },
                markerWriteOp = { f, bytes ->
                    val text = String(bytes, Charsets.UTF_8)
                    when {
                        f.path == fsPath && text.startsWith("C:") -> {
                            mismatchPublished = true
                            f.writeBytes("opMismatch".toByteArray()); true
                        }
                        f.path == fsPath && mismatchPublished -> false
                        text.startsWith("S:") -> false
                        else -> atomicMarkerWrite(f, bytes)
                    }
                },
                writeOp = { f, bytes ->
                    if (mismatchPublished &&
                        (f.path == fsPath || f.path == fsPath + ".tmp")) false
                    else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                },
                deleteOp = { f ->
                    if (f.path.endsWith(".committed") ||
                        (recoveryDeletionFails && f.path.endsWith(".recovery"))) false
                    else f.delete()
                })
            val record = PendingApproval("job1", "opA", "doc1", 3)
            assertFalse("the save must report failure", faulty.save(record))
            assertTrue("the mismatch stage must actually have been reached",
                mismatchPublished)
            assertTrue("the evaluation's committed read fault must actually " +
                "have fired (reads=$committedReadsAfterMismatch)", evalFaultFired)
            assertEquals("opA", File(committedPath).readText())
            val healthy = store(dir).load("job1")
            assertTrue("the failed save must not come back Present " +
                "(recoveryDeletionFails=$recoveryDeletionFails), was $healthy",
                healthy !is PendingApprovalLoad.Present)
        }
        runVariant(recoveryDeletionFails = true)
        runVariant(recoveryDeletionFails = false)
    }

    @Test fun failedSaveChainBodyDeletedMarkerReadsFailThenRemediesBreakPair() {
        // Mandatories 13/21 (round 22), residual 2: after the chain,
        // the remedies delete the BODY successfully, but the marker
        // deletion's pre-read and the next evaluation's marker read
        // both fail, so F:A + .committed=A stand at that evaluation.
        // Round 21's evaluation could not even see the F: record
        // (ReadFailed) and judged risk-free. Round 22 treats a
        // failed marker read as "could be this operation's F:", the
        // risk stands, the remedies continue, and once the marker
        // read recovers the F: is dropped — the lone .committed that
        // remains is not sendable.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val clearedPath = mainPath.path + ".cleared"
        val failedPath = mainPath.path + ".failed"
        File(clearedPath).writeBytes("opX".toByteArray())
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var bodyDeleted = false
        var markerFaultsAfterBodyDelete = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished &&
                    try { f.readBytes().decodeToString() == "opMismatch" }
                    catch (_: Exception) { false }) {
                    throw java.io.IOException("post-mismatch verify fault")
                }
                if (f.path == clearedPath && mismatchPublished) {
                    throw java.io.IOException("continuing guard slot read fault")
                }
                if (f.path == failedPath && bodyDeleted &&
                    markerFaultsAfterBodyDelete < 2) {
                    markerFaultsAfterBodyDelete++
                    throw java.io.IOException("marker read fault after body deletion")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opMismatch".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp" ||
                        f.path == failedPath)) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed")) false
                else {
                    val deleted = f.delete()
                    if (deleted && f.path == mainPath.path) bodyDeleted = true
                    deleted
                }
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the mismatch stage must actually have been reached",
            mismatchPublished)
        assertTrue("the body deletion must actually have succeeded", bodyDeleted)
        assertEquals("both staged marker read faults must have fired",
            2, markerFaultsAfterBodyDelete)
        assertFalse("the F: marker must be dropped once its read recovers",
            File(failedPath).exists())
        assertEquals("opA", File(mainPath.path + ".committed").readText())
        val healthy = store(dir).load("job1")
        assertTrue("the failed save must not come back Present, was $healthy",
            healthy !is PendingApprovalLoad.Present)
    }

    @Test fun failedSaveChainRecoveryReadFaultAtEvalKeepsRemediesRunning() {
        // Mandatories 13/21 (round 22), residual 3: body and marker
        // are deleted by the first remedy round while .committed +
        // .recovery survive, and the NEXT evaluation's .recovery
        // read alone fails. Round 21 judged the recovery pair only
        // from a successfully read recovery copy, so the evaluation
        // was risk-free. Round 22 treats the failed recovery read as
        // "could be the complete unrestricted copy": the risk
        // stands, the remedies continue, and the direct S: write
        // (staged to succeed from its second attempt) settles the
        // pair.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val clearedPath = mainPath.path + ".cleared"
        val failedPath = mainPath.path + ".failed"
        val recoveryPath = mainPath.path + ".recovery"
        File(clearedPath).writeBytes("opX".toByteArray())
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var recoveryFaultFired = false
        var directSettledAttempts = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished &&
                    try { f.readBytes().decodeToString() == "opMismatch" }
                    catch (_: Exception) { false }) {
                    throw java.io.IOException("post-mismatch verify fault")
                }
                if (f.path == clearedPath && mismatchPublished) {
                    throw java.io.IOException("continuing guard slot read fault")
                }
                if (f.path == recoveryPath && mismatchPublished &&
                    !File(failedPath).exists() && !recoveryFaultFired) {
                    recoveryFaultFired = true
                    throw java.io.IOException("evaluation recovery read fault")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opMismatch".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else if (f.path == failedPath && mismatchPublished &&
                    String(bytes, Charsets.UTF_8).startsWith("S:")) {
                    directSettledAttempts++
                    if (directSettledAttempts == 1) false
                    else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                }
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed") || f.path.endsWith(".recovery")) false
                else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the mismatch stage must actually have been reached",
            mismatchPublished)
        assertTrue("the evaluation recovery read fault must actually have fired",
            recoveryFaultFired)
        assertFalse(mainPath.exists())
        assertEquals("the second direct S: attempt must settle the pair",
            "S:opA", File(failedPath).readText())
        assertEquals("opA", File(mainPath.path + ".committed").readText())
        assertTrue(File(recoveryPath).exists())
        val healthy = store(dir).load("job1")
        assertTrue("the failed save must not come back Present, was $healthy",
            healthy !is PendingApprovalLoad.Present)
    }

    @Test fun failedSaveChainRecoveryOnlyProgressDoesNotEarlyExitRemedies() {
        // Mandatories 13/21 (round 22), residual 4: the body deletion
        // FAILS in the remedy round, but the commit-evidence deletion
        // retry succeeds for .recovery alone (its second attempt),
        // while .committed=A survives — body + F:A + .committed is
        // still a sendable combination. Round 21's early exit judged
        // "no progress" from the body and marker alone and stopped.
        // Round 22 has no such early exit: the next evaluation sees
        // the still-sendable combination and the remedies continue
        // until the direct S: write (second attempt) settles it.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val clearedPath = mainPath.path + ".cleared"
        val failedPath = mainPath.path + ".failed"
        val recoveryPath = mainPath.path + ".recovery"
        File(clearedPath).writeBytes("opX".toByteArray())
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var recoveryDeleteAttempts = 0
        var directSettledAttempts = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished &&
                    try { f.readBytes().decodeToString() == "opMismatch" }
                    catch (_: Exception) { false }) {
                    throw java.io.IOException("post-mismatch verify fault")
                }
                if (f.path == clearedPath && mismatchPublished) {
                    throw java.io.IOException("continuing guard slot read fault")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opMismatch".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else if (f.path == failedPath && mismatchPublished &&
                    String(bytes, Charsets.UTF_8).startsWith("S:")) {
                    directSettledAttempts++
                    if (directSettledAttempts == 1) false
                    else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                }
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f ->
                when {
                    f.path.endsWith(".committed") -> false
                    f.path == mainPath.path -> false // body deletion fails
                    f.path.endsWith(".recovery") -> {
                        recoveryDeleteAttempts++
                        // Attempt 1 is the chain's own deletion;
                        // attempt 2 is the remedy round's retry —
                        // the state change this test is about.
                        if (recoveryDeleteAttempts <= 1) false else f.delete()
                    }
                    else -> f.delete()
                }
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the mismatch stage must actually have been reached",
            mismatchPublished)
        assertTrue("the recovery deletion retry must actually have " +
            "succeeded in a remedy round (attempts=$recoveryDeleteAttempts)",
            recoveryDeleteAttempts >= 2)
        assertFalse("the recovery copy must be gone", File(recoveryPath).exists())
        assertTrue("the body must still stand (its deletion always failed)",
            mainPath.exists())
        assertEquals("opA", File(mainPath.path + ".committed").readText())
        assertEquals("the continued remedies must settle the operation",
            "S:opA", File(failedPath).readText())
        val healthy = store(dir).load("job1")
        assertTrue("the failed save must not come back Present, was $healthy",
            healthy !is PendingApprovalLoad.Present)
    }

    @Test fun failedSaveChainDirectSettledSurvivesVerifyFaultAndCommitFailure() {
        // Mandatory 18 (round 22, reopened): the round-21 staging
        // with recovery deletion succeeding, plus ONE fault — the
        // confirming read of the direct S:A write fails. Round 21's
        // remedy loop then deleted the body and called
        // deleteFailedMarker() directly, which removed the healthy
        // S:A while .committed=A still stood, destroying the settled
        // evidence. Round 22 routes every marker deletion on the new
        // path through deleteFailedMarkerGuardingSettled(), which
        // refuses to delete an S: whose commit evidence is not
        // confirmed gone.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val clearedPath = mainPath.path + ".cleared"
        val failedPath = mainPath.path + ".failed"
        File(clearedPath).writeBytes("opX".toByteArray())
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var directSettledWritten = false
        var verifyFaultFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished &&
                    try { f.readBytes().decodeToString() == "opMismatch" }
                    catch (_: Exception) { false }) {
                    throw java.io.IOException("post-mismatch verify fault")
                }
                if (f.path == clearedPath && mismatchPublished) {
                    throw java.io.IOException("continuing guard slot read fault")
                }
                if (f.path == failedPath && directSettledWritten && !verifyFaultFired) {
                    verifyFaultFired = true
                    throw java.io.IOException("direct settled verify fault")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opMismatch".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else {
                    val ok = try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                    if (ok && f.path == failedPath && mismatchPublished &&
                        String(bytes, Charsets.UTF_8).startsWith("S:")) {
                        directSettledWritten = true
                    }
                    ok
                }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed")) false
                else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the mismatch stage must actually have been reached",
            mismatchPublished)
        assertTrue("the direct settled write must actually have landed",
            directSettledWritten)
        assertTrue("its confirming read fault must actually have fired",
            verifyFaultFired)
        assertFalse("the body deletion must have succeeded", mainPath.exists())
        assertEquals("the healthy S: marker must survive while commit " +
            "evidence stands", "S:opA", File(failedPath).readText())
        assertEquals("opA", File(mainPath.path + ".committed").readText())
        val healthy = store(dir).load("job1")
        assertTrue("the settled operation must not come back Present, was $healthy",
            healthy !is PendingApprovalLoad.Present)
    }

    @Test fun failedSaveChainProofFromGoneCheckSurvivesLaterMarkerReadFaults() {
        // Mandatory 11 (round 22), residual 1: the round-21
        // re-acquired-proof staging (direct F:A write, confirming
        // read-back fails, both commit evidences revoked, "C:12"
        // standing), plus marker read faults on the acquisitions
        // AFTER the commitChannelsGone check — the re-read the old
        // code used for its proof, and the marker deletion's
        // pre-read. Round 22 returns the complete F:A that
        // commitChannelsGone itself obtained to the caller, so the
        // proof成立 stands on THAT acquisition and the incomplete
        // tombstone is sanitized without depending on the later
        // re-reads.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val failedPath = mainPath.path + ".failed"
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var directWriteSeen = false
        var verifyFaultFired = false
        var postDirectMarkerReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == failedPath && directWriteSeen) {
                    if (!verifyFaultFired) {
                        verifyFaultFired = true
                        throw java.io.IOException("direct-write verify fault")
                    }
                    postDirectMarkerReads++
                    // The staged faults belong to the CHAIN phase —
                    // they fire only while the "C:12" remnant still
                    // stands (i.e. until the propagated proof's
                    // cleanup removes it). Faulting later reads too
                    // would leak into the chain-end evaluation and
                    // change the end state this test is not about.
                    if ((postDirectMarkerReads == 2 || postDirectMarkerReads == 3) &&
                        File(fsPath).exists()) {
                        throw java.io.IOException("post-proof marker read fault")
                    }
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("C:12".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    f.path == failedPath && text.startsWith("F:") && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else {
                    if (f.path == failedPath && mismatchPublished) directWriteSeen = true
                    try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                }
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the incomplete disarm publication must actually " +
            "have been reached", mismatchPublished)
        assertTrue("the direct-write verify fault must actually have fired",
            verifyFaultFired)
        assertTrue("the gone check's own marker acquisition must actually " +
            "have happened (postDirectReads=$postDirectMarkerReads)",
            postDirectMarkerReads >= 1)
        assertFalse(File(mainPath.path + ".committed").exists())
        assertFalse(File(mainPath.path + ".recovery").exists())
        assertFalse("the incomplete tombstone remnant must not survive " +
            "the propagated proven-unsent exit", File(fsPath).exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        assertTrue(store(dir).clearFailedUnsent("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun failedSaveChainSanitizeRetryAtChainEndAfterTransientReadFault() {
        // Mandatory 11 (round 22), residual 2: unsent is PROVEN
        // (direct F:A, both commit evidences revoked) and "C:12"
        // stands, but the cleanup's own read of the tombstone fails
        // transiently — exactly once, at the first tombstone read
        // after the commit evidence is gone. The end-state
        // evaluation afterwards reads the tombstone successfully
        // (and judges its incomplete content fail-closed). Round 22
        // retries the cleanup once more at the very end of the
        // ending sequence, on the strength of the proof established
        // earlier in the run, so the remnant does not strand the
        // proven-unsent operation as permanently Unreadable.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val failedPath = mainPath.path + ".failed"
        val committedPath = mainPath.path + ".committed"
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var directWriteSeen = false
        var verifyFaultFired = false
        var sanitizeFaultFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == failedPath && directWriteSeen && !verifyFaultFired) {
                    verifyFaultFired = true
                    throw java.io.IOException("direct-write verify fault")
                }
                if (f.path == fsPath && mismatchPublished &&
                    !File(committedPath).exists() && !sanitizeFaultFired) {
                    sanitizeFaultFired = true
                    throw java.io.IOException("cleanup tombstone read fault")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("C:12".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    f.path == failedPath && text.startsWith("F:") && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else {
                    if (f.path == failedPath && mismatchPublished) directWriteSeen = true
                    try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                }
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the incomplete disarm publication must actually " +
            "have been reached", mismatchPublished)
        assertTrue("the cleanup's transient read fault must actually " +
            "have fired", sanitizeFaultFired)
        assertFalse(File(mainPath.path + ".committed").exists())
        assertFalse(File(mainPath.path + ".recovery").exists())
        assertFalse("the end-of-sequence cleanup retry must remove the " +
            "incomplete remnant", File(fsPath).exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        assertTrue(store(dir).clearFailedUnsent("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun restrictionSaveRetainsTempEvidenceObtainedByPreClassification() {
        // Mandatory 5 (round 22), residual 1: the pre-classification
        // load() obtains another operation B's complete RESTRICTED
        // temp (.new=B), and the arbitrations' own temp reads
        // (#2–#4) all fail. Round 21's carriedOps collected only
        // marker-channel evidence in save(), so B never reached the
        // refusal judgements and A's restriction overwrote B's temp.
        // Round 22 returns every operation load() obtained, from
        // every channel, to save()'s retention set.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedB = PendingApproval("job1", "opB", "doc1", 3, stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        val tempBytes = PendingApprovalRecord.encode(restrictedB)
        File(mainPath.path + ".new").writeBytes(tempBytes)
        var tempReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == mainPath.path + ".new") {
                    tempReads++
                    if (tempReads in 2..4) {
                        throw java.io.IOException("arbitration temp read fault")
                    }
                }
                f.readBytes()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertFalse("the restriction save must abort on the classification-" +
            "obtained refusal", faulty.save(restrictedA))
        assertTrue("the staged arbitration reads must actually have been " +
            "reached (tempReads=$tempReads)", tempReads >= 2)
        assertTrue("B's restricted temp must survive byte-for-byte",
            File(mainPath.path + ".new").readBytes().contentEquals(tempBytes))
        assertFalse(File(mainPath.path + ".restricted").exists())
        assertEquals("C:opA", File(mainPath.path + ".failed").readText())
        assertEquals(recordA, PendingApprovalRecord.decode(mainPath.readBytes(), "job1"))
    }

    @Test fun restrictionSaveRetainsCommittedEvidenceObtainedByPreClassification() {
        // Mandatory 5 (round 22), residual 2: the pre-classification
        // obtains .committed=B (its first read), and the
        // arbitrations' committed reads (#2–#4) all fail. Round 21
        // lost B, and the pre-write snapshot's recovered read then
        // let A replace .committed=B. Round 22 carries the
        // classification-obtained B into every refusal judgement, so
        // the save aborts before anything is written.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opB".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        var committedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == mainPath.path + ".committed") {
                    committedReads++
                    if (committedReads in 2..4) {
                        throw java.io.IOException("arbitration committed read fault")
                    }
                }
                f.readBytes()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertFalse("the restriction save must abort on the classification-" +
            "obtained refusal", faulty.save(restrictedA))
        assertTrue("the staged arbitration reads must actually have been " +
            "reached (committedReads=$committedReads)", committedReads >= 2)
        assertEquals("B's committed evidence must not be overwritten",
            "opB", File(mainPath.path + ".committed").readText())
        assertEquals("C:opA", File(mainPath.path + ".failed").readText())
        assertEquals(recordA, PendingApprovalRecord.decode(mainPath.readBytes(), "job1"))
        assertFalse(File(mainPath.path + ".restricted").exists())
    }

    @Test fun settledPairConfirmedGoneDoesNotRefuseCurrentRestrictionSave() {
        // Mandatory 6 (round 22, reopened): body A + .committed=A +
        // .recovery=A stand beside an old operation X's confirmed
        // settled pair (C:X marker + .cleared=X). The settlement
        // inside the restriction arbitration cleans X's pair and
        // confirms its evidence gone (targetEvidenceGone), yet round
        // 21's carriedOps still held X and refused A's restriction
        // save. Round 22 aligns the retention exclusion with the
        // settlement exclusion: confirmed-gone evidence refuses
        // nothing, the restriction save succeeds, and the restricted
        // record survives a restart.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opX".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertTrue("the restriction save must succeed once X's evidence " +
            "is confirmed gone", store(dir).save(restrictedA))
        assertEquals("the restriction must survive a restart",
            PendingApprovalLoad.Present(restrictedA), store(dir).load("job1"))
    }

    @Test fun settledBodyWithRestrictedTempReadFaultStaysUnreadable() {
        // Mandatory 19 (round 22), residual: a settled body X with
        // S:X stands beside another operation B's restricted temp,
        // and the temp's FIRST read fails transiently (the file
        // exists). Round 21's public-wrapper None block covered only
        // a KNOWN restricted temp (TempState.Known), and the settled
        // body exit inside loadInternal has no ReadFailed guard of
        // its own, so the load returned None and released the
        // suppression. Round 22 blocks centrally in the wrapper: an
        // EXISTING temp whose read failed may be a restricted
        // record, so the None is converted to Unreadable.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val recordX = PendingApproval("job1", "opX", "doc1", 3)
        val restrictedB = PendingApproval("job1", "opB", "doc1", 3, stateCheckOnly = true)
        mainPath.writeBytes(PendingApprovalRecord.encode(recordX))
        File(mainPath.path + ".failed").writeBytes("S:opX".toByteArray())
        File(mainPath.path + ".new").writeBytes(
            PendingApprovalRecord.encode(restrictedB))
        var tempReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == mainPath.path + ".new") {
                    tempReads++
                    if (tempReads == 1) {
                        throw java.io.IOException("temp first read fault")
                    }
                }
                f.readBytes()
            })
        assertEquals("a settled body must not release the suppression " +
            "while an existing temp's read failed",
            PendingApprovalLoad.Unreadable, faulty.load("job1"))
        assertTrue("the staged temp read fault must actually have fired",
            tempReads >= 1)
        assertTrue("B's restricted temp must survive",
            File(mainPath.path + ".new").exists())
    }

    @Test fun settledMarkerWithRestrictedTempStaysUnreadable() {
        // Mandatory 19 (round 21), residual 2: S:X settled evidence
        // stands beside another operation B's restricted temp, with
        // NO read fault anywhere. Rounds 12–20 checked only a
        // ReadFailed temp on the S: cleanup exit, so the load
        // returned None and released the suppression while B's
        // outcome was undetermined (the very next load, with S:X
        // cleaned up, read the lone restricted temp as Unreadable).
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val restrictedB = PendingApproval("job1", "opB", "doc1", 3, stateCheckOnly = true)
        File(mainPath.path + ".failed").writeBytes("S:opX".toByteArray())
        File(mainPath.path + ".new").writeBytes(
            PendingApprovalRecord.encode(restrictedB))
        assertEquals("the S: cleanup must not release the suppression " +
            "while B's restricted temp stands",
            PendingApprovalLoad.Unreadable, store(dir).load("job1"))
        assertTrue("B's restricted temp must survive",
            File(mainPath.path + ".new").exists())
        // Once B's temp is resolved, the settled remnant settles
        // normally.
        File(mainPath.path + ".new").delete()
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun failedSaveChainLateBodyDeletionSuccessIsReEvaluated() {
        // Mandatories 13/21 (round 23): the round-22 staging, except
        // the BODY deletion fails for the first three remedy rounds
        // and succeeds only on the fourth — the position the old
        // post-loop final block occupied. Round 22 ran that final
        // block's remedies (body deletion, then the guarded marker
        // deletion whose pre-read failed once) and ended WITHOUT
        // evaluating the changed state, so F:opA + .committed=opA
        // survived into an unrestricted Present. Round 23's cycle
        // re-evaluates after every round: the body deletion's
        // success is progress, the next evaluation still sees the
        // body-less F: + .committed risk, the remedies continue,
        // and the marker is dropped once its read recovers.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val clearedPath = mainPath.path + ".cleared"
        val failedPath = mainPath.path + ".failed"
        File(clearedPath).writeBytes("opX".toByteArray())
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var bodyDeleteAttempts = 0
        var bodyDeleted = false
        var markerFaultFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished &&
                    try { f.readBytes().decodeToString() == "opMismatch" }
                    catch (_: Exception) { false }) {
                    throw java.io.IOException("post-mismatch verify fault")
                }
                if (f.path == clearedPath && mismatchPublished) {
                    throw java.io.IOException("continuing guard slot read fault")
                }
                if (f.path == failedPath && bodyDeleted && !markerFaultFired) {
                    markerFaultFired = true
                    throw java.io.IOException("marker read fault right after body deletion")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opMismatch".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp" ||
                        f.path == failedPath)) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f ->
                when {
                    f.path.endsWith(".committed") -> false
                    f.path == mainPath.path -> {
                        bodyDeleteAttempts++
                        if (bodyDeleteAttempts <= 3) false
                        else {
                            val deleted = f.delete()
                            if (deleted) bodyDeleted = true
                            deleted
                        }
                    }
                    else -> f.delete()
                }
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the mismatch stage must actually have been reached",
            mismatchPublished)
        assertTrue("the body deletion must have needed its fourth " +
            "attempt (attempts=$bodyDeleteAttempts)", bodyDeleteAttempts >= 4)
        assertTrue("the staged marker read fault after the body " +
            "deletion must actually have fired", markerFaultFired)
        assertFalse("the body must be gone", mainPath.exists())
        assertFalse("the F: marker must be dropped by a remedy round " +
            "AFTER the body deletion that first made it deletable",
            File(failedPath).exists())
        assertEquals("opA", File(mainPath.path + ".committed").readText())
        val healthy = store(dir).load("job1")
        assertTrue("the failed save must not come back Present, was $healthy",
            healthy !is PendingApprovalLoad.Present)
    }

    @Test fun restrictionSaveRetainsCommittedEvidenceObtainedByGoneCheck() {
        // Mandatory 5 (round 23): the round-22 pre-classification
        // staging one channel over — .committed=B is obtained ONLY
        // by the NEW gone check inside the pre-check arbitration
        // (read #3), while the classification read (#1) and the
        // arbitration's own snapshot read (#2) fail and every later
        // arbitration read (#4–#7) fails too. Round 22 called
        // evidenceGone without the observed collector, so B —
        // obtained by that very check — was dropped, the refusal
        // never fired, and A's restriction overwrote .committed=B
        // at the pre-write snapshot (#8, healthy). Round 23
        // propagates the collector through every gone-check read,
        // so B refuses the save at the pre-check.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opB".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        var committedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == mainPath.path + ".committed") {
                    committedReads++
                    if (committedReads == 1 || committedReads == 2 ||
                        committedReads in 4..7) {
                        throw java.io.IOException("staged committed read fault")
                    }
                }
                f.readBytes()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertFalse("the restriction save must abort on the gone-check-" +
            "obtained refusal", faulty.save(restrictedA))
        assertTrue("the gone check's own read must actually have been " +
            "reached (committedReads=$committedReads)", committedReads >= 3)
        assertEquals("B's committed evidence must not be overwritten",
            "opB", File(mainPath.path + ".committed").readText())
        assertEquals("C:opA", File(mainPath.path + ".failed").readText())
        assertEquals(recordA, PendingApprovalRecord.decode(mainPath.readBytes(), "job1"))
        assertFalse(File(mainPath.path + ".restricted").exists())
    }

    @Test fun settledPairGoneConfirmationSurvivesLaterBodyReadFault() {
        // Mandatory 6 (round 23), first condition: the settled-pair
        // staging of settledPairConfirmedGoneDoesNotRefuseCurrent-
        // RestrictionSave, except the BODY read performed by the
        // internal arbitration's gone re-check (read #5 of the body:
        // classification, the settlement's own body snapshot, the
        // pre-check body read, the internal snapshot, then the gone
        // re-check) fails once. Round 22
        // kept the confirmed-gone exclusion in the pre-check's local
        // filter only, so the internal arbitration's fresh gone
        // check — its .cleared already deleted by the settlement —
        // failed on that one read and X refused A's restriction
        // save again. Round 23 remembers the confirmation for the
        // whole save unit.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opX".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        var bodyReads = 0
        var bodyFaultFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == mainPath.path) {
                    bodyReads++
                    if (bodyReads == 5) {
                        bodyFaultFired = true
                        throw java.io.IOException("gone re-check body read fault")
                    }
                }
                f.readBytes()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertTrue("the restriction save must succeed on the remembered " +
            "confirmed-gone exclusion", faulty.save(restrictedA))
        assertTrue("the staged gone re-check body fault must actually " +
            "have fired (bodyReads=$bodyReads)", bodyFaultFired)
        assertEquals("the restriction must survive a restart",
            PendingApprovalLoad.Present(restrictedA), store(dir).load("job1"))
    }

    @Test fun settledPairGoneConfirmationSurvivesPersistentBodyReadFaults() {
        // Mandatory 6 (round 23), second condition: the same settled
        // pair, but the body reads fail persistently from the
        // internal arbitration on (reads #4–#12: internal snapshot,
        // internal gone re-check, post-check body read, post-check
        // gone re-check, post-rename read-back, and — on the
        // round-22 path — the fallback's own snapshot and gone
        // re-check). Round 22 refused
        // the save at the internal arbitration, and the holder's
        // markRestricted fallback then failed on the same body
        // faults, leaving A UNRESTRICTED on disk. Round 23's
        // remembered exclusion lets the save proceed on the
        // strength of the pre-check's completed settlement, and the
        // restricted record is what a restart restores.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opX".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        var bodyReads = 0
        var bodyFaults = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == mainPath.path) {
                    bodyReads++
                    if (bodyReads in 4..12) {
                        bodyFaults++
                        throw java.io.IOException("persistent body read fault")
                    }
                }
                f.readBytes()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val saved = faulty.save(restrictedA)
        if (!saved) {
            // The holder's fallback, in BoardHolder's real call
            // order (round 24, optional 2): save() failure, then
            // load() re-classification, and only then
            // markRestricted() — BoardHolder.kt's fingerprint
            // branch verifies the restriction is not already durable
            // (and no different operation is Present) from that load
            // before attempting the alternative save.
            val reclassified = faulty.load("job1")
            val alreadyDurable = reclassified is PendingApprovalLoad.Present &&
                reclassified.record.operationId == restrictedA.operationId &&
                reclassified.record.stateCheckOnly
            // Round 26 (optional 3): mirror BoardHolder's real
            // guard — when the re-classification is a DIFFERENT
            // operation's Present, markRestricted is not called at
            // all (BoardHolder.kt's fingerprint branch).
            val differentPresent = reclassified is PendingApprovalLoad.Present &&
                reclassified.record.operationId != restrictedA.operationId
            if (!alreadyDurable && !differentPresent) faulty.markRestricted(restrictedA)
        }
        assertTrue("the staged body faults must actually have fired " +
            "(bodyFaults=$bodyFaults)", bodyFaults >= 3)
        assertEquals("the restricted record — not the unrestricted " +
            "one — must survive a restart",
            PendingApprovalLoad.Present(restrictedA), store(dir).load("job1"))
    }

    @Test fun failedSaveChainTailProofSanitizesIncompleteTombstone() {
        // Mandatory 11 (round 23): the incomplete "C:12" remnant
        // staging, with the marker acquisitions arranged so the
        // unsent proof completes ONLY on the chain's tail path:
        // the direct F:A write's confirming read fails (#1), the
        // commitChannelsGone check's marker read fails (#2), the
        // S: escalation's snapshot obtains the complete F:A (#3),
        // both commit files are confirmed gone at the tail's
        // re-check, the body deletion succeeds, and the marker
        // deletion's own read (#4) obtains the complete F:A while
        // the deletion itself fails. Rounds 15–22 recorded the
        // proof only on the earlier exits, so this tail proof never
        // reached the cleanup and "C:12" stranded the proven-unsent
        // operation as permanently Unreadable.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val failedPath = mainPath.path + ".failed"
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var directWriteSeen = false
        var postDirectMarkerReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == failedPath && directWriteSeen) {
                    postDirectMarkerReads++
                    if (postDirectMarkerReads <= 2) {
                        throw java.io.IOException("post-direct marker read fault")
                    }
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("C:12".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    f.path == failedPath && text.startsWith("F:") && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else {
                    if (f.path == failedPath && mismatchPublished) directWriteSeen = true
                    try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                }
            },
            deleteOp = { f ->
                if (f.path == failedPath) false else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the incomplete disarm publication must actually " +
            "have been reached", mismatchPublished)
        assertTrue("the tail's marker acquisition must actually have " +
            "happened (postDirectReads=$postDirectMarkerReads)",
            postDirectMarkerReads >= 4)
        assertFalse(File(mainPath.path + ".committed").exists())
        assertFalse(File(mainPath.path + ".recovery").exists())
        assertFalse("the incomplete tombstone remnant must not survive " +
            "the tail-propagated proven-unsent exit", File(fsPath).exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        assertTrue(store(dir).clearFailedUnsent("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun loneCommittedWithProvenIncompleteTombstoneIsCleanedUp() {
        // Mandatory 11 (round 23), residual shape: a lone
        // .committed=opA beside a failed-save tombstone whose
        // content is PROVEN INCOMPLETE by its own bytes ("C:12" —
        // a partial disarm publication), with no body, marker,
        // recovery copy, sidecar, settled tombstone or temp. Round
        // 22's loneShape required the tombstone to NAME the
        // operation, so this shape stayed Unreadable forever even
        // though a successful save can never leave proven-
        // incomplete tombstone content behind (its disarm must be
        // confirmed, and every confirmed form reads Absent/Ok).
        // Round 23 cleans the shape up like the armed form.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".failedsave").writeBytes("C:12".toByteArray())
        assertEquals("the mangled remnant shape must clean up to None",
            PendingApprovalLoad.None, store(dir).load("job1"))
        assertFalse(File(mainPath.path + ".committed").exists())
        assertFalse(File(mainPath.path + ".failedsave").exists())
        // Negative control: a lone .committed with NO tombstone at
        // all keeps its suppression — nothing proves that save
        // failed.
        val dir2 = tmp.newFolder()
        val mainPath2 = store(dir2).fileFor("job1")
        File(mainPath2.path + ".committed").writeBytes("opA".toByteArray())
        assertEquals(PendingApprovalLoad.Unreadable, store(dir2).load("job1"))
        assertTrue(File(mainPath2.path + ".committed").exists())
    }

    @Test fun loneCommittedWithForeignArmedTombstoneClearsViaSettledRoute() {
        // Mandatory 11 (round 23), residual shape of the round-22
        // test failedSaveChainBodyDeletedMarkerReadsFailThenRemedies-
        // BreakPair: .committed=opA + .failedsave="opMismatch" (a
        // complete FOREIGN armed form), no body, marker or recovery
        // copy. That tombstone content is, under the round-17 disarm
        // semantics, indistinguishable from a successful disarm, so
        // load() must NOT treat it as failed-save proof (the shape
        // stays Unreadable) — but a cleanup route exists: clear()'s
        // settled route writes this operation's settled evidence
        // over it, and the next load settles the lone commit
        // channel to None.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".failedsave").writeBytes("opMismatch".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        assertEquals("the foreign-armed shape is not failed-save proof",
            PendingApprovalLoad.Unreadable, store(dir).load("job1"))
        assertTrue("clear()'s settled route must reach the shape",
            store(dir).clear("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun failedSaveChainDirectSettledRewriteSkipsHealthySettledMarker() {
        // Mandatory 18 (round 23): the direct S:A write succeeds on
        // its first attempt but its confirming read fails; the
        // guarded marker deletion's pre-read and the next
        // evaluation's marker read fail too, so the remedies cycle
        // reaches the direct write a SECOND time. Round 22's direct
        // write was an in-place writeBytes: the second attempt
        // truncated the healthy S:A before failing. Round 23's
        // pre-write snapshot sees the complete S:A already standing
        // and does not write again.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val clearedPath = mainPath.path + ".cleared"
        val failedPath = mainPath.path + ".failed"
        File(clearedPath).writeBytes("opX".toByteArray())
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var directSettledWritten = false
        var settledWriteAttempts = 0
        var markerReadsAfterDirect = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished &&
                    try { f.readBytes().decodeToString() == "opMismatch" }
                    catch (_: Exception) { false }) {
                    throw java.io.IOException("post-mismatch verify fault")
                }
                if (f.path == clearedPath && mismatchPublished) {
                    throw java.io.IOException("continuing guard slot read fault")
                }
                if (f.path == failedPath && directSettledWritten) {
                    markerReadsAfterDirect++
                    if (markerReadsAfterDirect <= 3) {
                        throw java.io.IOException("post-direct marker read fault")
                    }
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opMismatch".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else if (f.path == failedPath && mismatchPublished &&
                    String(bytes, Charsets.UTF_8).startsWith("S:")) {
                    settledWriteAttempts++
                    val ok = try { f.writeBytes(bytes); true }
                        catch (_: Exception) { false }
                    if (ok) directSettledWritten = true
                    ok
                }
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed")) false
                else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the mismatch stage must actually have been reached",
            mismatchPublished)
        assertTrue("the first direct S: write must actually have landed",
            directSettledWritten)
        assertTrue("the staged post-direct marker read faults must " +
            "actually have fired (reads=$markerReadsAfterDirect)",
            markerReadsAfterDirect >= 3)
        assertEquals("the healthy S: must not be re-written in place " +
            "once it stands", 1, settledWriteAttempts)
        assertFalse("the body deletion must have succeeded", mainPath.exists())
        assertEquals("the healthy S: marker must survive byte-for-byte",
            "S:opA", File(failedPath).readText())
        assertEquals("opA", File(mainPath.path + ".committed").readText())
        val healthy = store(dir).load("job1")
        assertTrue("the settled operation must not come back Present, was $healthy",
            healthy !is PendingApprovalLoad.Present)
    }

    @Test fun settledBodyWithRestrictedTempReadFaultAndUnknownExistenceStaysUnreadable() {
        // Mandatory 19 (round 23): the settled body X + S:X +
        // restricted temp B staging, with the temp's read failing
        // and its EXISTENCE confirmation degrading: variant A —
        // the read's own existence check answers Present, the
        // sampling-time re-check answers Unknown; variant B —
        // every existence check answers Unknown. Round 22's wrapper
        // collapsed the re-check to a Boolean, so Unknown lifted
        // the None block and released the suppression over the
        // standing restricted temp. Round 23 blocks on the
        // ReadFailed fact alone: readRaw returns ReadFailed exactly
        // when absence was NOT confirmed.
        fun runVariant(firstExistencePresent: Boolean) {
            val dir = tmp.newFolder()
            val probe = store(dir)
            val mainPath = probe.fileFor("job1")
            val tempPath = mainPath.path + ".new"
            val recordX = PendingApproval("job1", "opX", "doc1", 3)
            val restrictedB = PendingApproval("job1", "opB", "doc1", 3, stateCheckOnly = true)
            mainPath.writeBytes(PendingApprovalRecord.encode(recordX))
            File(mainPath.path + ".failed").writeBytes("S:opX".toByteArray())
            File(tempPath).writeBytes(PendingApprovalRecord.encode(restrictedB))
            var tempExistenceCalls = 0
            val faulty = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == tempPath) {
                        throw java.io.IOException("temp read fault")
                    }
                    f.readBytes()
                },
                existenceOp = { f ->
                    if (f.path == tempPath) {
                        tempExistenceCalls++
                        if (firstExistencePresent && tempExistenceCalls == 1) true
                        else null
                    } else f.exists()
                })
            assertEquals("a settled body must not release the suppression " +
                "while a read-failed temp's existence is unconfirmed " +
                "(firstExistencePresent=$firstExistencePresent)",
                PendingApprovalLoad.Unreadable, faulty.load("job1"))
            assertTrue("the staged existence checks must actually have " +
                "run (calls=$tempExistenceCalls)", tempExistenceCalls >= 1)
            assertTrue("B's restricted temp must survive", File(tempPath).exists())
        }
        runVariant(firstExistencePresent = true)
        runVariant(firstExistencePresent = false)
    }

    @Test fun failedSaveChainBodyDeletionProgressSurvivesUnknownExistence() {
        // Mandatories 13/21 (round 24): the round-23 late body
        // deletion staging, plus ONE more fault — the body existence
        // check at the START of the fourth remedy round answers
        // Unknown once. Round 23 detected progress only from the
        // existence-set difference: the body is in NEITHER set
        // (Unknown before, Absent after), so the actually-successful
        // body deletion registered as no progress, the cycle ended,
        // and F:opA + .committed=opA was restored as an unrestricted
        // Present. Round 24 counts the deletion's OWN success as
        // progress directly, so the next remedy round runs and
        // drops the marker.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val clearedPath = mainPath.path + ".cleared"
        val failedPath = mainPath.path + ".failed"
        File(clearedPath).writeBytes("opX".toByteArray())
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var bodyDeleteAttempts = 0
        var bodyDeleted = false
        var markerFaultFired = false
        var bodyExistenceAfterThirdAttempt = 0
        var unknownExistenceFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished &&
                    try { f.readBytes().decodeToString() == "opMismatch" }
                    catch (_: Exception) { false }) {
                    throw java.io.IOException("post-mismatch verify fault")
                }
                if (f.path == clearedPath && mismatchPublished) {
                    throw java.io.IOException("continuing guard slot read fault")
                }
                if (f.path == failedPath && bodyDeleted && !markerFaultFired) {
                    markerFaultFired = true
                    throw java.io.IOException("marker read fault right after body deletion")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opMismatch".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp" ||
                        f.path == failedPath)) false
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f ->
                when {
                    f.path.endsWith(".committed") -> false
                    f.path == mainPath.path -> {
                        bodyDeleteAttempts++
                        if (bodyDeleteAttempts <= 3) false
                        else {
                            val deleted = f.delete()
                            if (deleted) bodyDeleted = true
                            deleted
                        }
                    }
                    else -> f.delete()
                }
            },
            existenceOp = { f ->
                // Existence calls for the body after the third failed
                // deletion attempt: (1) round 3's gone() confirmation,
                // (2) round 3's after-snapshot, (3) round 4's
                // before-snapshot — the staged Unknown hits (3).
                if (f.path == mainPath.path && bodyDeleteAttempts >= 3 &&
                    !bodyDeleted) {
                    bodyExistenceAfterThirdAttempt++
                    if (bodyExistenceAfterThirdAttempt == 3) {
                        unknownExistenceFired = true
                        null
                    } else f.exists()
                } else f.exists()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the mismatch stage must actually have been reached",
            mismatchPublished)
        assertTrue("the staged Unknown existence at the fourth round's " +
            "start must actually have fired", unknownExistenceFired)
        assertTrue("the body deletion must have needed its fourth " +
            "attempt (attempts=$bodyDeleteAttempts)", bodyDeleteAttempts >= 4)
        assertFalse("the body must be gone", mainPath.exists())
        assertFalse("the F: marker must be dropped by the remedy round " +
            "AFTER the body deletion whose success the Unknown existence " +
            "tried to hide", File(failedPath).exists())
        assertEquals("opA", File(mainPath.path + ".committed").readText())
        val healthy = store(dir).load("job1")
        assertTrue("the failed save must not come back Present, was $healthy",
            healthy !is PendingApprovalLoad.Present)
    }

    @Test fun restrictionSaveDoesNotOverwriteCommittedEvidenceObtainedAtPreWrite() {
        // Mandatory 5 (round 24): the round-23 gone-check staging
        // pushed one acquisition later — .committed=B fails reads
        // #1–#7 (classification, every arbitration snapshot and gone
        // check), and the FIRST successful acquisition is the final
        // committed refresh's own pre-write read (#8) inside
        // writeCommittedEvidence. Round 23 used that acquisition
        // only as the previous-bytes snapshot and replaced B with A
        // anyway. Round 24 aborts the replacement on the obtained
        // foreign evidence and fails the save on that fact.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opB".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        var committedReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == mainPath.path + ".committed") {
                    committedReads++
                    if (committedReads in 1..7) {
                        throw java.io.IOException("staged committed read fault")
                    }
                }
                f.readBytes()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertFalse("the restriction save must fail on the pre-write-" +
            "obtained foreign evidence", faulty.save(restrictedA))
        assertTrue("the staged reads must actually have run past the " +
            "fault window (committedReads=$committedReads)", committedReads >= 8)
        assertEquals("B's committed evidence must not be overwritten",
            "opB", File(mainPath.path + ".committed").readText())
    }

    @Test fun confirmedGoneClearedOpDoesNotReviveInNamedOpsOnRecoveryReadFault() {
        // Mandatory 6 (round 24): the settled-pair staging (body A,
        // C:opX marker, .committed=opA, .recovery=opA, .cleared=opX)
        // with the review's two added faults — the .cleared=opX
        // deletion FAILS (the tombstone stays), and ONE recovery
        // read after the settlement has deleted the C:opX marker
        // fails transiently (the internal arbitration's snapshot
        // read in the review's tracing). The settlement inside the
        // save confirms X's evidence gone, yet round 23 judged the
        // standing tombstone from the arbitration snapshot alone:
        // evidenceGoneFromSnapshot returned false on the failed
        // recovery read, X re-entered namedOps, and the restriction
        // save was refused as RefusedOtherOperation. Round 24
        // applies the confirmed-gone exclusion on the namedOps side
        // too — a snapshot read failure is not surviving evidence,
        // and no channel in the snapshot reads as X — so the
        // restriction save succeeds and survives a restart.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opX".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        var recoveryReadsAfterMarkerGone = 0
        var recoveryFaultFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == mainPath.path + ".recovery" &&
                    !File(mainPath.path + ".failed").exists()) {
                    recoveryReadsAfterMarkerGone++
                    if (recoveryReadsAfterMarkerGone == 2) {
                        recoveryFaultFired = true
                        throw java.io.IOException("internal snapshot recovery read fault")
                    }
                }
                f.readBytes()
            },
            deleteOp = { f ->
                if (f.path == mainPath.path + ".cleared") false else f.delete()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertTrue("the restriction save must succeed: the confirmed-" +
            "gone X must not revive in namedOps on a recovery read fault",
            faulty.save(restrictedA))
        assertTrue("the staged recovery read fault must actually " +
            "have fired", recoveryFaultFired)
        assertEquals("the restriction must survive a restart",
            PendingApprovalLoad.Present(restrictedA), store(dir).load("job1"))
    }

    @Test fun failedSaveChainEndEvaluationProofSanitizesIncompleteTombstone() {
        // Mandatory 11-1 (round 24): the round-23 tail-proof staging
        // pushed one acquisition later — the tail's deletion
        // pre-read (#4) ALSO fails transiently, and the complete
        // F:opA is first obtained by the end-state EVALUATION (#5)
        // in exhaustChainEndRemedies. Round 23 recorded the proof
        // only on the chain's own exits, so the evaluation's proof
        // never reached the cleanup and "C:12" stranded the
        // proven-unsent operation as permanently Unreadable.
        // Round 24 probes for the proof on the evaluation exit too.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val failedPath = mainPath.path + ".failed"
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var directWriteSeen = false
        var postDirectMarkerReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == failedPath && directWriteSeen) {
                    postDirectMarkerReads++
                    if (postDirectMarkerReads <= 3) {
                        throw java.io.IOException("post-direct marker read fault")
                    }
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("C:12".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    f.path == failedPath && text.startsWith("F:") && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else {
                    if (f.path == failedPath && mismatchPublished) directWriteSeen = true
                    try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                }
            },
            deleteOp = { f ->
                if (f.path == failedPath) false else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the incomplete disarm publication must actually " +
            "have been reached", mismatchPublished)
        assertTrue("the evaluation's marker acquisition must actually " +
            "have happened (postDirectReads=$postDirectMarkerReads)",
            postDirectMarkerReads >= 5)
        assertFalse(File(mainPath.path + ".committed").exists())
        assertFalse(File(mainPath.path + ".recovery").exists())
        assertFalse("the incomplete tombstone remnant must not survive " +
            "the evaluation-propagated proven-unsent exit", File(fsPath).exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        assertTrue(store(dir).clearFailedUnsent("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun failedSaveChainAtomicSettledFactSkipsDirectRewrite() {
        // Mandatory 18 (round 24): the round-23 direct-settled
        // staging pushed one acquisition later — after the first
        // direct S:opA write lands, reads #1 (direct confirming
        // read), #2 (guarded deletion pre-read) and #3 (evaluation)
        // fail; the ATOMIC write's pre-write read (#4) then obtains
        // the complete healthy S:opA, and the DIRECT write's own
        // pre-write read (#5) fails transiently. Round 23 kept the
        // two acquisitions separate, so the direct write re-ran its
        // in-place rewrite and could truncate the healthy marker.
        // Round 24 shares the atomic attempt's obtained fact across
        // the whole write sequence: the direct write is skipped.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val clearedPath = mainPath.path + ".cleared"
        val failedPath = mainPath.path + ".failed"
        File(clearedPath).writeBytes("opX".toByteArray())
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var directSettledWritten = false
        var settledWriteAttempts = 0
        var markerReadsAfterDirect = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished &&
                    try { f.readBytes().decodeToString() == "opMismatch" }
                    catch (_: Exception) { false }) {
                    throw java.io.IOException("post-mismatch verify fault")
                }
                if (f.path == clearedPath && mismatchPublished) {
                    throw java.io.IOException("continuing guard slot read fault")
                }
                if (f.path == failedPath && directSettledWritten) {
                    markerReadsAfterDirect++
                    if (markerReadsAfterDirect in setOf(1, 2, 3, 5)) {
                        throw java.io.IOException("post-direct marker read fault")
                    }
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opMismatch".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else if (f.path == failedPath && mismatchPublished &&
                    String(bytes, Charsets.UTF_8).startsWith("S:")) {
                    settledWriteAttempts++
                    val ok = try { f.writeBytes(bytes); true }
                        catch (_: Exception) { false }
                    if (ok) directSettledWritten = true
                    ok
                }
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed")) false
                else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the mismatch stage must actually have been reached",
            mismatchPublished)
        assertTrue("the first direct S: write must actually have landed",
            directSettledWritten)
        assertTrue("the staged post-direct marker read faults must " +
            "actually have fired (reads=$markerReadsAfterDirect)",
            markerReadsAfterDirect >= 4)
        assertEquals("the healthy S: must not be re-written in place " +
            "once any attempt of the sequence obtained it", 1, settledWriteAttempts)
        assertFalse("the body deletion must have succeeded", mainPath.exists())
        assertEquals("the healthy S: marker must survive byte-for-byte",
            "S:opA", File(failedPath).readText())
        assertEquals("opA", File(mainPath.path + ".committed").readText())
        val healthy = store(dir).load("job1")
        assertTrue("the settled operation must not come back Present, was $healthy",
            healthy !is PendingApprovalLoad.Present)
    }

    @Test fun failedSaveChainAtomicMismatchPublicationRevokesSettledFactAndDirectRepairs() {
        // Mandatories 18/13/21 (round 25): the round-24 staging
        // pushed one stage further — the atomic S: rewrite whose
        // pre-write read (#4) obtains the healthy S:opA PUBLISHES A
        // MISMATCH ("S:12") instead of failing pre-publish, and
        // restoring the previous bytes fails too
        // (PublishedMismatch): the healthy S: the sequence had
        // obtained is GONE. Round 24's remembered fact survived
        // that, so the direct write skipped its repair on the
        // strength of a marker that no longer stood, and the chain
        // ended on the corrupt marker (permanent suppression).
        // Round 25 revokes the remembered fact on a mismatch
        // publication that destroys the previous content: the
        // direct write runs, repairs the marker in place, and the
        // healthy S: stands again.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val clearedPath = mainPath.path + ".cleared"
        val failedPath = mainPath.path + ".failed"
        File(clearedPath).writeBytes("opX".toByteArray())
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var atomicMismatchPublished = false
        var directSettledWritten = false
        var settledWriteAttempts = 0
        var markerReadsAfterDirect = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished &&
                    try { f.readBytes().decodeToString() == "opMismatch" }
                    catch (_: Exception) { false }) {
                    throw java.io.IOException("post-mismatch verify fault")
                }
                if (f.path == clearedPath && mismatchPublished) {
                    throw java.io.IOException("continuing guard slot read fault")
                }
                if (f.path == failedPath && directSettledWritten) {
                    markerReadsAfterDirect++
                    if (markerReadsAfterDirect in setOf(1, 2, 3)) {
                        throw java.io.IOException("post-direct marker read fault")
                    }
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opMismatch".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> when {
                        // Atomic attempts before the first direct
                        // write fail pre-publish, as in round 24.
                        !directSettledWritten -> false
                        // The atomic attempt whose pre-write read
                        // obtained the healthy S: publishes a
                        // mismatch instead; the restore attempt
                        // (previous bytes "S:opA", also an S: write
                        // through this seam) fails as well.
                        !atomicMismatchPublished -> {
                            atomicMismatchPublished = true
                            f.writeBytes("S:12".toByteArray()); true
                        }
                        else -> false
                    }
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else if (f.path == failedPath && mismatchPublished &&
                    String(bytes, Charsets.UTF_8).startsWith("S:")) {
                    settledWriteAttempts++
                    val ok = try { f.writeBytes(bytes); true }
                        catch (_: Exception) { false }
                    if (ok) directSettledWritten = true
                    ok
                }
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed") || f.path.endsWith(".recovery")) false
                else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the mismatch stage must actually have been reached",
            mismatchPublished)
        assertTrue("the first direct S: write must actually have landed",
            directSettledWritten)
        assertTrue("the atomic mismatch publication must actually " +
            "have happened", atomicMismatchPublished)
        assertEquals("the direct write must run its repair once the " +
            "mismatch publication revoked the remembered healthy S:",
            2, settledWriteAttempts)
        assertFalse("the body deletion must have succeeded", mainPath.exists())
        assertEquals("the repaired healthy S: marker must stand",
            "S:opA", File(failedPath).readText())
        val healthy = store(dir).load("job1")
        assertTrue("the failed save must not come back Present, was $healthy",
            healthy !is PendingApprovalLoad.Present)
    }

    @Test fun settledForeignCommitDoesNotBlockIndependentCommitChannelForNewOperation() {
        // Mandatory 5 (round 25): old operation X is SETTLED
        // (.cleared=opX) but its .committed=opX cannot be DELETED.
        // New operation A's C: marker rewrite fails pre-publish, so
        // A's only remaining commit channel is the independent
        // .committed file — whose atomic REPLACEMENT (rename) is
        // still possible. Round 24's pre-write acquisition obtained
        // X, aborted the replacement unconditionally, and applied
        // the settled exception only to the post-hoc refusal
        // judgement, so A failed to save even though the baseline
        // could save it through this channel. Round 25 applies the
        // settled exception at the write stage itself: the settled
        // leftover is replaced, A saves, and the same-ID recovery
        // restores A.
        val dir = tmp.newFolder()
        val mainPath = store(dir).fileFor("job1")
        val committedPath = mainPath.path + ".committed"
        val failedPath = mainPath.path + ".failed"
        // Settle X through real operations, with .committed
        // deletions failing so the settled pair's leftover stands.
        val settleStore = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f.path == committedPath) false else f.delete() })
        val recordX = PendingApproval("job1", "opX", "doc1", 2)
        assertTrue(settleStore.save(recordX))
        settleStore.clear("job1", "opX")
        assertEquals("opX", File(mainPath.path + ".cleared").readText())
        assertEquals("opX", File(committedPath).readText())
        assertFalse(mainPath.exists())
        // New operation A: C: rewrite fails pre-publish, .committed
        // deletions still fail, but the rename replacement works.
        val faulty = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                if (f.path == failedPath && text.startsWith("C:")) false
                else atomicMarkerWrite(f, bytes)
            },
            deleteOp = { f -> if (f.path == committedPath) false else f.delete() })
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue("A must save through the independent .committed " +
            "channel once the settled X exception applies at the " +
            "write stage", faulty.save(recordA))
        assertEquals("the settled leftover must be replaced by A's " +
            "commit evidence", "opA", File(committedPath).readText())
        assertEquals("the same-ID recovery must restore A",
            PendingApprovalLoad.Present(recordA), store(dir).load("job1"))
    }

    @Test fun settledRemnantCommitDoesNotBlockRestrictionSaveAfterNormalSave() {
        // Mandatories 5/6 (round 25): same settled-X configuration
        // as above, but now the .committed replacement is ALSO
        // impossible during A's saves (the marker seam refuses the
        // .committed channel), so .committed=opX survives A's
        // successful NORMAL save (which commits through the C:
        // marker). When A is then restricted (fingerprint_mismatch
        // handling saves it state-check-only), round 24 refused the
        // restriction save forever: every arbitration's settlement
        // of X ended with targetEvidenceGone=false (the deletion
        // kept failing) and X stayed a refusal reason, so the
        // restriction lived only in memory and a restart restored
        // A UNRESTRICTED. Round 25: a CONFIRMED settled pair whose
        // only surviving channels are .committed/.cleared is
        // settled remnant, not live evidence — it does not refuse
        // the restriction save, and the restriction survives a
        // restart.
        val dir = tmp.newFolder()
        val mainPath = store(dir).fileFor("job1")
        val committedPath = mainPath.path + ".committed"
        val settleStore = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f.path == committedPath) false else f.delete() })
        val recordX = PendingApproval("job1", "opX", "doc1", 2)
        assertTrue(settleStore.save(recordX))
        settleStore.clear("job1", "opX")
        assertEquals("opX", File(mainPath.path + ".cleared").readText())
        assertEquals("opX", File(committedPath).readText())
        val faulty = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                if (f.path == committedPath) false
                else atomicMarkerWrite(f, bytes)
            },
            deleteOp = { f -> if (f.path == committedPath) false else f.delete() })
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue("A's normal save must succeed through the C: " +
            "marker channel", faulty.save(recordA))
        assertEquals("the settled leftover must still stand after " +
            "A's normal save", "opX", File(committedPath).readText())
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertTrue("the settled remnant X must not refuse A's " +
            "restriction save", faulty.save(restrictedA))
        assertEquals("the restriction must survive a restart",
            PendingApprovalLoad.Present(restrictedA), store(dir).load("job1"))
    }

    @Test fun settleGoneConfirmationSurvivesFinalRecheckRecoveryFault() {
        // Mandatory 6 (round 25): the round-24 staging with the
        // post-marker-gone .recovery fault moved to the settlement's
        // FINAL re-check (read #3): read #1 is settleConfirmedPair's
        // first evidenceGone (the marker C:opX has just been
        // deleted, X's evidence is confirmed gone), read #2 is
        // deleteClearedIfSafe's own gone check (the .cleared
        // deletion itself fails, as staged), and read #3 — the
        // re-check whose result round 24 returned directly — fails
        // transiently. Round 24 discarded the already-obtained
        // confirmation on that fault, X stayed in settleNamedOps,
        // and the restriction save was refused. Round 25 keeps an
        // obtained gone confirmation for the rest of the
        // settlement: only surviving evidence actually OBTAINED by
        // the re-check (none here — the read failed) can overturn
        // it, so the restriction save succeeds.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opX".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        var recoveryReadsAfterMarkerGone = 0
        var recoveryFaultFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == mainPath.path + ".recovery" &&
                    !File(mainPath.path + ".failed").exists()) {
                    recoveryReadsAfterMarkerGone++
                    if (recoveryReadsAfterMarkerGone == 3) {
                        recoveryFaultFired = true
                        throw java.io.IOException("settlement re-check recovery read fault")
                    }
                }
                f.readBytes()
            },
            deleteOp = { f ->
                if (f.path == mainPath.path + ".cleared") false else f.delete()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertTrue("the restriction save must succeed: the gone " +
            "confirmation obtained by the settlement must survive " +
            "its final re-check's read fault", faulty.save(restrictedA))
        assertTrue("the staged re-check recovery read fault must " +
            "actually have fired", recoveryFaultFired)
        assertEquals("the restriction must survive a restart",
            PendingApprovalLoad.Present(restrictedA), store(dir).load("job1"))
    }

    @Test fun settleGoneExclusionHoldsOnInternalArbitrationRecoveryFault() {
        // Mandatory 6 (round 25): same settled-pair staging, with
        // the post-marker-gone .recovery fault at read #5 — reads
        // #1–#3 are the PRE-check arbitration's settlement (gone
        // confirmation, tombstone-cleanup check, re-check), read
        // #4 is the pre-check arbitration's own snapshot, and read
        // #5 is the INTERNAL arbitration's (markRestrictedDetailed)
        // own snapshot read — its settlement does not re-run here,
        // because the pre-check already deleted the C:opX marker,
        // so settleConfirmedPair returns at its .cleared/commit
        // check before any gone check. (Round 26 comment
        // correction, optional 2: round 25's comment called read
        // #5 the internal settlement's gone check; the fault
        // position itself is unchanged and matches the staged
        // condition.) (The round-24 test injected its
        // fault at read #2, inside the tombstone cleanup — not at
        // an arbitration stage at all.) The exclusion confirmed by
        // the pre-check settlement must hold at the internal stage
        // too: no channel of the internal snapshot names X, and the
        // failed read is not surviving evidence, so the restriction
        // save succeeds and survives a restart.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opX".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opA".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        var recoveryReadsAfterMarkerGone = 0
        var recoveryFaultFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == mainPath.path + ".recovery" &&
                    !File(mainPath.path + ".failed").exists()) {
                    recoveryReadsAfterMarkerGone++
                    if (recoveryReadsAfterMarkerGone == 5) {
                        recoveryFaultFired = true
                        throw java.io.IOException("internal arbitration recovery read fault")
                    }
                }
                f.readBytes()
            },
            deleteOp = { f ->
                if (f.path == mainPath.path + ".cleared") false else f.delete()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertTrue("the restriction save must succeed: the " +
            "confirmed-gone X must stay excluded at the internal " +
            "arbitration stage", faulty.save(restrictedA))
        assertTrue("the staged internal-stage recovery read fault " +
            "must actually have fired (reads=$recoveryReadsAfterMarkerGone)",
            recoveryFaultFired)
        assertEquals("the restriction must survive a restart",
            PendingApprovalLoad.Present(restrictedA), store(dir).load("job1"))
    }

    @Test fun failedSaveChainEvaluationProofSurvivesRecheckFault() {
        // Mandatory 11-1 (round 25): the round-24 staging pushed
        // one acquisition later — direct-F reads #1 (direct
        // confirming read), #2 (commit-gone check), #4 (the chain
        // tail's deletion pre-read) and #6 (the proof re-read after
        // the end-state evaluation) fail transiently; reads #3 (the
        // S: write's pre-read) and #5 succeed. The complete F:opA
        // is first obtained by the end-state EVALUATION itself
        // (read #5). Round 24 recorded the proof only from a fresh
        // re-read after the evaluation, so read #6's fault
        // discarded a proof the evaluation had already completed
        // and "C:12" stranded the proven-unsent operation as
        // permanently Unreadable. (The round-24 test's read #4
        // SUCCEEDED, so its cleanup was reachable through the
        // tail's own proof and never exercised this path.) Round
        // 25 records the proof from the evaluation's own marker
        // acquisition: the cleanup runs and the operation is
        // FailedUnsent, cleanable through the normal entry point.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val failedPath = mainPath.path + ".failed"
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var directWriteSeen = false
        var postDirectMarkerReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == failedPath && directWriteSeen) {
                    postDirectMarkerReads++
                    if (postDirectMarkerReads in setOf(1, 2, 4, 6)) {
                        throw java.io.IOException("post-direct marker read fault")
                    }
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("C:12".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    f.path == failedPath && text.startsWith("F:") && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else {
                    if (f.path == failedPath && mismatchPublished) directWriteSeen = true
                    try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                }
            },
            deleteOp = { f ->
                if (f.path == failedPath) false else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the incomplete disarm publication must actually " +
            "have been reached", mismatchPublished)
        assertTrue("the proof re-read after the evaluation must " +
            "actually have been attempted and failed " +
            "(postDirectReads=$postDirectMarkerReads)",
            postDirectMarkerReads >= 6)
        assertFalse(File(mainPath.path + ".committed").exists())
        assertFalse(File(mainPath.path + ".recovery").exists())
        assertFalse("the incomplete tombstone remnant must not survive " +
            "the evaluation-propagated proven-unsent exit", File(fsPath).exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        assertTrue(store(dir).clearFailedUnsent("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun failedSaveChainUnverifiedSettledPublicationDoesNotSkipDirectRepair() {
        // Mandatories 18/13/21 (round 26): the round-25 staging
        // pushed one stage further — the atomic S: rewrite whose
        // pre-write read obtained F:opA publishes DIFFERENT bytes
        // ("C:opA") and its post-publication read-back FAILS, so
        // the result is PublishedUnverified: the published content
        // was never confirmed. Round 25 remembered that result as
        // a healthy S: anyway, and when the later evaluation and
        // pre-write acquisitions obtained the actual "C:opA", the
        // memory was never revoked, so the direct repair was
        // skipped and the chain ended sendable. Round 26: only a
        // VERIFIED publication may be remembered as a healthy S:,
        // and actual content obtained later that differs revokes
        // the memory — the direct write runs and repairs.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val clearedPath = mainPath.path + ".cleared"
        val failedPath = mainPath.path + ".failed"
        File(clearedPath).writeBytes("opX".toByteArray())
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var unverifiedPublished = false
        var unverifiedReadBackConsumed = false
        var settledWriteAttempts = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished &&
                    try { f.readBytes().decodeToString() == "opMismatch" }
                    catch (_: Exception) { false }) {
                    throw java.io.IOException("post-mismatch verify fault")
                }
                if (f.path == clearedPath && mismatchPublished) {
                    throw java.io.IOException("continuing guard slot read fault")
                }
                f.readBytes()
            },
            markerReadBackOp = { f ->
                if (f.path == failedPath && unverifiedPublished &&
                    !unverifiedReadBackConsumed) {
                    unverifiedReadBackConsumed = true
                    throw java.io.IOException("post-publication read-back fault")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opMismatch".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> when {
                        // The chain's FIRST atomic S: attempt (its
                        // settled escalation) publishes different
                        // bytes ("C:opA"); its read-back
                        // (markerReadBackOp above) fails, so the
                        // outcome is PublishedUnverified. Every later
                        // atomic attempt fails pre-publish, so the
                        // only repair left is the direct write.
                        !unverifiedPublished -> {
                            unverifiedPublished = true
                            f.writeBytes("C:opA".toByteArray()); true
                        }
                        else -> false
                    }
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else if (f.path == failedPath && mismatchPublished &&
                    String(bytes, Charsets.UTF_8).startsWith("S:")) {
                    settledWriteAttempts++
                    try { f.writeBytes(bytes); true }
                        catch (_: Exception) { false }
                }
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed") || f.path.endsWith(".recovery")) false
                else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the unverified publication must actually have happened",
            unverifiedPublished && unverifiedReadBackConsumed)
        assertEquals("the direct repair must run once the unverified " +
            "publication is not remembered as a healthy S: and the " +
            "actual C:opA content revokes any earlier fact",
            1, settledWriteAttempts)
        assertEquals("the repaired healthy S: marker must stand",
            "S:opA", File(failedPath).readText())
        val healthy = store(dir).load("job1")
        assertTrue("the failed save must not come back Present, was $healthy",
            healthy !is PendingApprovalLoad.Present)
    }

    @Test fun settledForeignCommitWithCorruptCMarkerRepairsBeforeSuccess() {
        // Mandatories 5/12/21 (round 26): the round-25 settled-X
        // staging with the C: failure changed to a MISMATCH
        // publication — A's C: rewrite publishes incomplete "C:12"
        // and restoring the previous F: fails (PublishedMismatch),
        // while the independent .committed replacement of the
        // settled X leftover succeeds. Round 25 reported success
        // on the .committed channel alone, but load() classifies
        // the corrupt marker Unreadable, so the POSTed operation
        // could never be recovered under the same id. Round 26
        // repairs the marker channel first (a C: retry here): the
        // save succeeds only in a combination the same-id recovery
        // can actually restore.
        val dir = tmp.newFolder()
        val mainPath = store(dir).fileFor("job1")
        val committedPath = mainPath.path + ".committed"
        val failedPath = mainPath.path + ".failed"
        val settleStore = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f.path == committedPath) false else f.delete() })
        val recordX = PendingApproval("job1", "opX", "doc1", 2)
        assertTrue(settleStore.save(recordX))
        settleStore.clear("job1", "opX")
        assertEquals("opX", File(mainPath.path + ".cleared").readText())
        assertEquals("opX", File(committedPath).readText())
        var cAttempts = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == failedPath && text.startsWith("C:") -> {
                        cAttempts++
                        if (cAttempts == 1) {
                            f.writeBytes("C:12".toByteArray()); true
                        } else atomicMarkerWrite(f, bytes)
                    }
                    // The in-write restore of the previous F: bytes
                    // (an F: write through this seam after the first
                    // C: attempt) fails: PublishedMismatch.
                    f.path == failedPath && text.startsWith("F:") && cAttempts >= 1 -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            deleteOp = { f -> if (f.path == committedPath) false else f.delete() })
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue("A must save once the corrupt marker is repaired " +
            "into a recoverable combination", faulty.save(recordA))
        assertTrue("the C: mismatch publication must actually have " +
            "happened and been retried (cAttempts=$cAttempts)", cAttempts >= 2)
        assertEquals("opA", File(committedPath).readText())
        assertEquals("C:opA", File(failedPath).readText())
        assertEquals("the same-ID recovery must restore A",
            PendingApprovalLoad.Present(recordA), store(dir).load("job1"))
    }

    @Test fun settledPairConfirmationSurvivesInternalArbitrationBodyFaults() {
        // Mandatory 6 (round 26): the settled-X remnant staging
        // (.cleared=opX + undeletable .committed=opX beside body /
        // marker / recovery of A), with body reads failing from
        // the internal arbitration on (reads #4+: internal
        // settlement, internal snapshot, and every later body
        // read). Round 25 kept the pair confirmation in each
        // arbitration's LOCAL variable, so the internal settlement's
        // body fault lost the confirmation the pre-check had
        // already obtained and the restriction save was refused
        // again. Round 26 holds the confirmation (and the obtained
        // body=A fact) for the whole save unit: the restriction is
        // persisted and survives a restart. The holder fallback
        // order is included in its real shape (save, re-classify,
        // and markRestricted only when the re-classification is
        // not a different operation's Present).
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        var bodyReads = 0
        var bodyFaults = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == mainPath.path) {
                    bodyReads++
                    if (bodyReads >= 4) {
                        bodyFaults++
                        throw java.io.IOException("internal arbitration body read fault")
                    }
                }
                f.readBytes()
            },
            deleteOp = { f ->
                if (f.path == mainPath.path + ".committed") false else f.delete()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val saved = faulty.save(restrictedA)
        if (!saved) {
            val reclassified = faulty.load("job1")
            val alreadyDurable = reclassified is PendingApprovalLoad.Present &&
                reclassified.record.operationId == restrictedA.operationId &&
                reclassified.record.stateCheckOnly
            val differentPresent = reclassified is PendingApprovalLoad.Present &&
                reclassified.record.operationId != restrictedA.operationId
            if (!alreadyDurable && !differentPresent) faulty.markRestricted(restrictedA)
        }
        assertTrue("the staged internal body faults must actually " +
            "have fired (bodyFaults=$bodyFaults)", bodyFaults >= 3)
        assertEquals("the restriction must survive a restart",
            PendingApprovalLoad.Present(restrictedA), store(dir).load("job1"))
    }

    @Test fun settledRemnantExclusionDoesNotDiscardTempObtainedByPreClassification() {
        // Mandatory 5 (round 26): the settled-X remnant beside a
        // RESTRICTED temp of X itself (.new=opX, an interrupted
        // restriction update of the settled operation), obtained by
        // the pre-classification (temp read #1) while the
        // arbitrations' temp reads (#2+) fail. Round 25's remnant
        // exclusion compared the arbitration snapshot's null temp
        // id as "not naming X" and subtracted X from every carried
        // set, so A's restriction save replaced X's temp and the
        // restriction evidence was lost. Round 26: the exclusion
        // requires each other channel to have been read
        // SUCCESSFULLY without naming X, and an operation obtained
        // from any channel during this save unit is never excluded.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedX = PendingApproval("job1", "opX", "doc1", 2, stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        val tempBytes = PendingApprovalRecord.encode(restrictedX)
        File(mainPath.path + ".new").writeBytes(tempBytes)
        var tempReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == mainPath.path + ".new") {
                    tempReads++
                    if (tempReads >= 2) {
                        throw java.io.IOException("arbitration temp read fault")
                    }
                }
                f.readBytes()
            },
            deleteOp = { f ->
                if (f.path == mainPath.path + ".committed") false else f.delete()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertFalse("the restriction save must abort: X's temp was " +
            "obtained by the pre-classification and must not be " +
            "excluded as remnant", faulty.save(restrictedA))
        assertTrue("the staged arbitration temp faults must actually " +
            "have fired (tempReads=$tempReads)", tempReads >= 2)
        assertTrue("X's restricted temp must survive byte-for-byte",
            File(mainPath.path + ".new").readBytes().contentEquals(tempBytes))
    }

    @Test fun settledCommitChannelSurvivesTransientClearedReadFaultAtWriteStage() {
        // Mandatory 5 (round 26): the round-25 settled-X staging
        // (C: rewrite fails pre-publish; the independent .committed
        // replacement is possible) with ONE transient fault added —
        // the .cleared read inside writeCommittedEvidence's
        // pre-write settled check fails, so the replacement aborts.
        // Round 25 never revived the aborted commit path even
        // though the save's own outcome judgement then confirmed X
        // settled on a recovered read. Round 26 retries the
        // independent commit write once the settled confirmation
        // recovers within the same save unit.
        val dir = tmp.newFolder()
        val mainPath = store(dir).fileFor("job1")
        val committedPath = mainPath.path + ".committed"
        val clearedPath = mainPath.path + ".cleared"
        val failedPath = mainPath.path + ".failed"
        val settleStore = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f.path == committedPath) false else f.delete() })
        val recordX = PendingApproval("job1", "opX", "doc1", 2)
        assertTrue(settleStore.save(recordX))
        settleStore.clear("job1", "opX")
        assertEquals("opX", File(clearedPath).readText())
        assertEquals("opX", File(committedPath).readText())
        var cAttempted = false
        var clearedFaultFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == clearedPath && cAttempted && !clearedFaultFired) {
                    clearedFaultFired = true
                    throw java.io.IOException("write-stage cleared read fault")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                if (f.path == failedPath && text.startsWith("C:")) {
                    cAttempted = true
                    false
                } else atomicMarkerWrite(f, bytes)
            },
            deleteOp = { f -> if (f.path == committedPath) false else f.delete() })
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue("A must save through the independent .committed " +
            "channel once the settled confirmation recovers",
            faulty.save(recordA))
        assertTrue("the staged write-stage cleared fault must " +
            "actually have fired", clearedFaultFired)
        assertEquals("opA", File(committedPath).readText())
        assertEquals("the same-ID recovery must restore A",
            PendingApprovalLoad.Present(recordA), store(dir).load("job1"))
    }

    @Test fun failedSaveChainEvaluationProofSurvivesCommitGoneRecheckUnknown() {
        // Mandatory 11-1 (round 26): the round-25 evaluation-proof
        // staging with ONE addition — at the evaluation exit's
        // commit-files-gone RE-check, the .committed existence
        // judgement answers Unknown, so the fresh gone check fails
        // even though the chain tail had already ESTABLISHED both
        // commit files gone (that confirmation is what let the
        // tail delete the body at all). Round 25 re-ran the check
        // and discarded the established confirmation. Round 26
        // holds an established gone confirmation until surviving
        // evidence is actually obtained again: the proof stands,
        // the incomplete tombstone is cleaned, and the operation
        // is FailedUnsent, cleanable through the normal entry
        // point.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val failedPath = mainPath.path + ".failed"
        val committedPath = mainPath.path + ".committed"
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var directWriteSeen = false
        var postDirectMarkerReads = 0
        var existenceUnknownFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == failedPath && directWriteSeen) {
                    postDirectMarkerReads++
                    if (postDirectMarkerReads in setOf(1, 2, 4, 6)) {
                        throw java.io.IOException("post-direct marker read fault")
                    }
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("C:12".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    f.path == failedPath && text.startsWith("F:") && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else {
                    if (f.path == failedPath && mismatchPublished) directWriteSeen = true
                    try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                }
            },
            deleteOp = { f ->
                if (f.path == failedPath) false else f.delete()
            },
            existenceOp = { f ->
                if (f.path == committedPath && postDirectMarkerReads >= 5) {
                    existenceUnknownFired = true
                    null
                } else f.exists()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the incomplete disarm publication must actually " +
            "have been reached", mismatchPublished)
        assertTrue("the Unknown existence judgement at the gone " +
            "re-check must actually have fired", existenceUnknownFired)
        assertFalse(File(committedPath).exists())
        assertFalse(File(mainPath.path + ".recovery").exists())
        assertFalse("the incomplete tombstone remnant must not survive " +
            "the established-proof exit", File(fsPath).exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        assertTrue(store(dir).clearFailedUnsent("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun failedSaveChainSettledSeenAtDeletionPreReadSkipsDirectRewrite() {
        // Mandatory 18 (round 26): the round-22 direct-settled
        // staging with the marker reads after the direct S:opA
        // write staged as #1, #3, #4, #5 failing and #2 — a guarded
        // deletion's pre-read — SUCCEEDING with the complete healthy
        // S:opA. Round 25 recorded a healthy S: only from the
        // direct write's own confirming read and from the atomic
        // write's pre-read, so the fact obtained at the deletion
        // pre-read was lost and a later direct attempt re-ran its
        // in-place write over the healthy marker (staged here to
        // truncate it mid-write). Round 26 records a healthy S:
        // from EVERY read path into the same protection: the
        // direct write is never re-attempted.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val clearedPath = mainPath.path + ".cleared"
        val failedPath = mainPath.path + ".failed"
        File(clearedPath).writeBytes("opX".toByteArray())
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var directSettledWritten = false
        var settledWriteAttempts = 0
        var markerReadsAfterDirect = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished &&
                    try { f.readBytes().decodeToString() == "opMismatch" }
                    catch (_: Exception) { false }) {
                    throw java.io.IOException("post-mismatch verify fault")
                }
                if (f.path == clearedPath && mismatchPublished) {
                    throw java.io.IOException("continuing guard slot read fault")
                }
                if (f.path == failedPath && directSettledWritten) {
                    markerReadsAfterDirect++
                    if (markerReadsAfterDirect in setOf(1, 3, 4, 5)) {
                        throw java.io.IOException("post-direct marker read fault")
                    }
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opMismatch".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else if (f.path == failedPath && mismatchPublished &&
                    String(bytes, Charsets.UTF_8).startsWith("S:")) {
                    settledWriteAttempts++
                    if (settledWriteAttempts >= 2) {
                        // A re-attempt would truncate the healthy
                        // marker mid-write — the destruction this
                        // test guards against.
                        f.writeBytes("S:1".toByteArray()); false
                    } else {
                        val ok = try { f.writeBytes(bytes); true }
                            catch (_: Exception) { false }
                        if (ok) directSettledWritten = true
                        ok
                    }
                }
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed")) false
                else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the mismatch stage must actually have been reached",
            mismatchPublished)
        assertTrue("the first direct S: write must actually have landed",
            directSettledWritten)
        assertTrue("the staged post-direct marker reads must actually " +
            "have run (reads=$markerReadsAfterDirect)", markerReadsAfterDirect >= 5)
        assertEquals("the healthy S: obtained at the deletion pre-read " +
            "must protect it from any direct re-write",
            1, settledWriteAttempts)
        assertEquals("the healthy S: marker must survive byte-for-byte",
            "S:opA", File(failedPath).readText())
        assertEquals("opA", File(mainPath.path + ".committed").readText())
        val healthy = store(dir).load("job1")
        assertTrue("the settled operation must not come back Present, was $healthy",
            healthy !is PendingApprovalLoad.Present)
    }

    // ---- Review follow-up 27: rounds for mandatories 5/6/11/12/13/18/21 ----

    @Test fun failedSaveChainStaleProofCannotResurrectAfterUnverifiedAtomicPublication() {
        // Mandatories 13/18/21 (round 27): the round-22 staging
        // (6479: incomplete "C:12" disarm publication, direct F:
        // re-established, both commit files deleted — the unsent
        // proof is established and the first cleanup read fails
        // transiently) combined with the round-26 unverified
        // publication: at the first end-state evaluation BOTH the
        // marker and the tombstone reads fail (risk judged
        // worst-case), and the remedy round's atomic S: attempt
        // then publishes DIFFERENT bytes ("C:opA") whose
        // post-publication read-back fails — PublishedUnverified.
        // Round 26 returned true for that publication, skipped the
        // direct repair, kept the OLD unsent proof alive after the
        // actual "C:opA" was obtained, and the proof-based final
        // cleanup deleted the tombstone: body + "C:opA" restored
        // the failed save as an unrestricted Present. Round 27:
        // PublishedUnverified never skips the direct repair, and
        // actually-obtained different marker content revokes the
        // proof — the marker is repaired to S:opA and no Present
        // can come back after the final cleanup.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val failedPath = mainPath.path + ".failed"
        val committedPath = mainPath.path + ".committed"
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var directWriteSeen = false
        var verifyFaultFired = false
        var sanitizeFaultFired = false
        var evalMarkerFaultFired = false
        var evalFsFaultFired = false
        var unverifiedPublished = false
        var unverifiedReadBackConsumed = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == failedPath && directWriteSeen && !verifyFaultFired) {
                    verifyFaultFired = true
                    throw java.io.IOException("direct-write verify fault")
                }
                if (f.path == fsPath && mismatchPublished &&
                    !File(committedPath).exists() && !sanitizeFaultFired) {
                    sanitizeFaultFired = true
                    throw java.io.IOException("cleanup tombstone read fault")
                }
                if (f.path == failedPath && sanitizeFaultFired &&
                    !evalMarkerFaultFired) {
                    evalMarkerFaultFired = true
                    throw java.io.IOException("evaluation marker read fault")
                }
                if (f.path == fsPath && sanitizeFaultFired &&
                    !evalFsFaultFired) {
                    evalFsFaultFired = true
                    throw java.io.IOException("evaluation tombstone read fault")
                }
                f.readBytes()
            },
            markerReadBackOp = { f ->
                if (f.path == failedPath && unverifiedPublished &&
                    !unverifiedReadBackConsumed) {
                    unverifiedReadBackConsumed = true
                    throw java.io.IOException("post-publication read-back fault")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("C:12".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    f.path == failedPath && text.startsWith("F:") && mismatchPublished -> false
                    text.startsWith("S:") -> when {
                        // The remedy round's atomic S: attempt
                        // publishes a DIFFERENT marker ("C:opA") and
                        // its read-back (markerReadBackOp above)
                        // fails: PublishedUnverified.
                        !unverifiedPublished -> {
                            unverifiedPublished = true
                            f.writeBytes("C:opA".toByteArray()); true
                        }
                        else -> false
                    }
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else {
                    if (f.path == failedPath && mismatchPublished) directWriteSeen = true
                    try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                }
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the incomplete disarm publication must actually " +
            "have been reached", mismatchPublished)
        assertTrue("the cleanup's transient read fault must actually " +
            "have fired", sanitizeFaultFired)
        assertTrue("the evaluation marker/tombstone faults must " +
            "actually have fired (marker=$evalMarkerFaultFired, " +
            "fs=$evalFsFaultFired)", evalMarkerFaultFired && evalFsFaultFired)
        assertTrue("the unverified C: publication must actually " +
            "have happened", unverifiedPublished && unverifiedReadBackConsumed)
        assertEquals("the direct repair must replace the unverified " +
            "C: publication with the healthy S: marker",
            "S:opA", File(failedPath).readText())
        assertFalse("the final cleanup must still remove the " +
            "incomplete tombstone remnant", File(fsPath).exists())
        val healthy = store(dir).load("job1")
        assertTrue("the failed save must not come back as an " +
            "unrestricted Present after the final cleanup, was $healthy",
            healthy !is PendingApprovalLoad.Present)
    }

    @Test fun corruptCMarkerRepairRetryMustBeVerifiedBeforeSuccess() {
        // Mandatories 5/12/21 (round 27): the round-26 staging
        // (8110) pushed one stage further — the C: repair RETRY
        // also publishes corrupt bytes ("C:12") and its
        // post-publication read-back FAILS, so the retry is only
        // PublishedUnverified. Round 26 judged the retry by the
        // ordinary durable() rule (PublishedUnverified counts) and
        // reported success over a marker channel that still held
        // corrupt bytes: the POSTed operation could never be
        // recovered under the same id (Unreadable with and without
        // the body). Round 27: a repair retry for an
        // already-confirmed corrupt marker counts only when its
        // content is CONFIRMED — Verified, a fresh acquisition
        // obtaining the complete C:, or the corrupt marker's
        // removal confirmed absent. Here the removal lands, the
        // save succeeds, and the same-id recovery restores A both
        // with the body present and with the body lost (the
        // .committed + .recovery pair).
        val dir = tmp.newFolder()
        val mainPath = store(dir).fileFor("job1")
        val committedPath = mainPath.path + ".committed"
        val failedPath = mainPath.path + ".failed"
        val settleStore = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f.path == committedPath) false else f.delete() })
        val recordX = PendingApproval("job1", "opX", "doc1", 2)
        assertTrue(settleStore.save(recordX))
        settleStore.clear("job1", "opX")
        assertEquals("opX", File(mainPath.path + ".cleared").readText())
        assertEquals("opX", File(committedPath).readText())
        var cAttempts = 0
        var retryReadBackConsumed = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            markerReadBackOp = { f ->
                if (f.path == failedPath && cAttempts >= 2 &&
                    !retryReadBackConsumed) {
                    retryReadBackConsumed = true
                    throw java.io.IOException("repair retry read-back fault")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    // BOTH the first C: attempt and the repair
                    // retry publish incomplete "C:12".
                    f.path == failedPath && text.startsWith("C:") -> {
                        cAttempts++
                        f.writeBytes("C:12".toByteArray()); true
                    }
                    // The in-write restore of the previous F: bytes
                    // fails: PublishedMismatch on the first attempt.
                    f.path == failedPath && text.startsWith("F:") && cAttempts >= 1 -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            deleteOp = { f -> if (f.path == committedPath) false else f.delete() })
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue("A must save only once the corrupt marker is " +
            "confirmed repaired or removed", faulty.save(recordA))
        assertTrue("both C: attempts must actually have happened " +
            "(cAttempts=$cAttempts)", cAttempts >= 2)
        assertTrue("the retry's read-back fault must actually have " +
            "fired", retryReadBackConsumed)
        assertEquals("opA", File(committedPath).readText())
        assertEquals("the same-ID recovery must restore A with the " +
            "body present", PendingApprovalLoad.Present(recordA),
            store(dir).load("job1"))
        assertTrue("the body deletion for the body-absent half must " +
            "succeed", mainPath.delete())
        assertEquals("the same-ID recovery must restore A with the " +
            "body lost, from the commit pair",
            PendingApprovalLoad.Present(recordA), store(dir).load("job1"))
    }

    @Test fun settledPairConfirmationSurvivesClearedStartReadFaultsInInternalAndFallback() {
        // Mandatory 6 (round 27): the round-26 staging (8164:
        // body / marker / recovery of A beside the settled pair
        // .cleared=opX + undeletable .committed=opX) with the body
        // faults replaced by .cleared faults at the two arbitration
        // START reads — read #6 (the internal arbitration's opening
        // read) and read #9 (the holder fallback's opening read) —
        // each arbitration's own snapshot read recovering. Round 26
        // keyed the remnant exclusion on the fresh clearedForSettle
        // value, so the failed start read (null) lost the pair
        // confirmation the save unit had already established and
        // the restriction was refused at both stages. Round 27:
        // the exclusion stands on the save unit's remembered
        // confirmation whenever the fresh read fails, and the
        // restriction is persisted.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        val clearedPath = mainPath.path + ".cleared"
        var clearedReads = 0
        var clearedFaults = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == clearedPath) {
                    clearedReads++
                    if (clearedReads in setOf(6, 9)) {
                        clearedFaults++
                        throw java.io.IOException("arbitration start cleared read fault")
                    }
                }
                f.readBytes()
            },
            deleteOp = { f ->
                if (f.path == mainPath.path + ".committed") false else f.delete()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val saved = faulty.save(restrictedA)
        if (!saved) {
            val reclassified = faulty.load("job1")
            val alreadyDurable = reclassified is PendingApprovalLoad.Present &&
                reclassified.record.operationId == restrictedA.operationId &&
                reclassified.record.stateCheckOnly
            val differentPresent = reclassified is PendingApprovalLoad.Present &&
                reclassified.record.operationId != restrictedA.operationId
            if (!alreadyDurable && !differentPresent) faulty.markRestricted(restrictedA)
        }
        assertTrue("the staged arbitration-start cleared faults " +
            "must actually have fired (clearedReads=$clearedReads, " +
            "clearedFaults=$clearedFaults)", clearedFaults >= 1)
        assertEquals("the restriction must survive a restart",
            PendingApprovalLoad.Present(restrictedA), store(dir).load("job1"))
    }

    @Test fun settledPairInternalMarkerReadFaultDefersToPostArbitration() {
        // Mandatory 6 (round 27, regression): the same settled
        // pair staging, with .cleared reads healthy and the MARKER
        // faults at read #9 (the internal arbitration's snapshot
        // read) and read #12 (the holder fallback's stage). The
        // settled pair and the complete C:A have both been
        // confirmed before the internal arbitration. The baseline
        // treated the internal marker fault as a plain Failed and
        // let the post-arbitration — its reads recovered — persist
        // the restriction; round 26 turned the same fault into an
        // immediate other-operation refusal (the settled op
        // re-entered through the carried set), so the
        // post-arbitration was never reached. Round 27: a marker
        // acquisition failure inside the internal arbitration,
        // where the only refusal reasons are the already-confirmed
        // settled remnant, defers to the post-arbitration instead
        // of refusing.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        val failedPath = mainPath.path + ".failed"
        var markerReads = 0
        var markerFaults = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == failedPath) {
                    markerReads++
                    if (markerReads in setOf(9, 12)) {
                        markerFaults++
                        throw java.io.IOException("internal arbitration marker read fault")
                    }
                }
                f.readBytes()
            },
            deleteOp = { f ->
                if (f.path == mainPath.path + ".committed") false else f.delete()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        val saved = faulty.save(restrictedA)
        if (!saved) {
            val reclassified = faulty.load("job1")
            val alreadyDurable = reclassified is PendingApprovalLoad.Present &&
                reclassified.record.operationId == restrictedA.operationId &&
                reclassified.record.stateCheckOnly
            val differentPresent = reclassified is PendingApprovalLoad.Present &&
                reclassified.record.operationId != restrictedA.operationId
            if (!alreadyDurable && !differentPresent) faulty.markRestricted(restrictedA)
        }
        assertTrue("the staged internal marker faults must actually " +
            "have fired (markerReads=$markerReads, " +
            "markerFaults=$markerFaults)", markerFaults >= 1)
        assertEquals("the restriction must be persisted once the " +
            "post-arbitration reads recover",
            PendingApprovalLoad.Present(restrictedA), store(dir).load("job1"))
    }

    @Test fun recoveryReadFaultUntilGoneCheckDoesNotExcludeObtainedSettledOp() {
        // Mandatory 5 (round 27): an already-restricted A's
        // restriction re-save beside a settled X whose channels are
        // .committed=X (deletion impossible, replacement possible),
        // .cleared=X and .recovery=X. The .recovery reads fail
        // through the arbitrations' snapshots and recover at the
        // post-arbitration gone confirmation, which actually
        // OBTAINS X from .recovery. Round 26 counted the failed
        // snapshot reads as "does not name X" in the remnant
        // judgement, excluded X, and then filtered even the
        // just-obtained X out of the gone check's observations —
        // A's restriction proceeded and .committed=X was replaced.
        // Round 27: only a successful read can confirm "not
        // naming" for .recovery/.restricted, and evidence obtained
        // after the exclusion decision overturns it — X's evidence
        // is never replaced.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val recordX = PendingApproval("job1", "opX", "doc1", 2)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordX))
        val restrictedA = recordA.copy(stateCheckOnly = true)
        File(mainPath.path + ".restricted").writeBytes(
            PendingApprovalRecord.encode(restrictedA))
        val recoveryPath = mainPath.path + ".recovery"
        val committedPath = mainPath.path + ".committed"
        var recoveryReads = 0
        var recoveryFaults = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == recoveryPath) {
                    recoveryReads++
                    if (recoveryReads <= 4) {
                        recoveryFaults++
                        throw java.io.IOException("recovery read fault")
                    }
                }
                f.readBytes()
            },
            deleteOp = { f ->
                if (f.path == committedPath) false else f.delete()
            })
        assertFalse("the restriction re-save must refuse: X was " +
            "actually obtained from .recovery by the gone " +
            "confirmation and must not be excluded",
            faulty.save(restrictedA))
        assertTrue("the staged recovery faults must actually have " +
            "fired (recoveryReads=$recoveryReads, " +
            "recoveryFaults=$recoveryFaults)", recoveryFaults >= 1)
        assertEquals("X's committed evidence must not be replaced",
            "opX", File(committedPath).readText())
        assertEquals("X's recovery copy must survive",
            recordX, PendingApprovalRecord.decode(
                File(recoveryPath).readBytes(), "job1"))
        assertEquals("C:opA", File(mainPath.path + ".failed").readText())
    }

    @Test fun settledCommitDeletionSuccessDoesNotDiscardTempObtainedByPreClassification() {
        // Mandatory 5 (round 27): the round-26 staging (8222)
        // with X's commit deletion RECOVERED. The pre-classification
        // obtains the restricted temp .new=X (read #1); temp reads
        // #2–#6 fail and #7 recovers. The pre-check settlement now
        // DELETES .committed=X successfully, so evidenceGone(X) —
        // which never looks at the temp channel — confirms X gone
        // and round 26 registered it in confirmedGoneOps, excluding
        // X unconditionally on the settleTargetGone path: A's
        // restriction save then replaced the restricted temp of X
        // the save unit had actually obtained. Round 27: a
        // gone-based exclusion never covers an operation obtained
        // from another channel (temp / sidecar) during this save
        // unit — the save refuses and X's temp survives.
        val dir = tmp.newFolder()
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        val restrictedX = PendingApproval("job1", "opX", "doc1", 2, stateCheckOnly = true)
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        mainPath.writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".failed").writeBytes("C:opA".toByteArray())
        File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
        File(mainPath.path + ".recovery").writeBytes(PendingApprovalRecord.encode(recordA))
        File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
        val tempBytes = PendingApprovalRecord.encode(restrictedX)
        File(mainPath.path + ".new").writeBytes(tempBytes)
        var tempReads = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == mainPath.path + ".new") {
                    tempReads++
                    if (tempReads in 2..6) {
                        throw java.io.IOException("arbitration temp read fault")
                    }
                }
                f.readBytes()
            })
        val restrictedA = recordA.copy(stateCheckOnly = true)
        assertFalse("the restriction save must abort: X's temp was " +
            "obtained by the pre-classification and a commit-file " +
            "deletion cannot exclude it", faulty.save(restrictedA))
        assertTrue("the staged temp faults and the recovery read " +
            "must actually have run (tempReads=$tempReads)",
            tempReads >= 2)
        assertTrue("X's restricted temp must survive byte-for-byte",
            File(mainPath.path + ".new").readBytes().contentEquals(tempBytes))
    }

    @Test fun settledCommitChannelUsableWhenClearedConfirmationRecoversAtFinalJudgement() {
        // Mandatory 5 (round 27): the round-26 staging (8271)
        // pushed two reads further — the .cleared reads fail at
        // the independent commit write stage (read #5, inside
        // writeCommittedEvidence's pre-write settled check) AND at
        // the round-26 retry's settled check (read #6), recovering
        // only at read #7, this save unit's FINAL judgement (the
        // foreign-evidence refusal evaluation). Round 26 evaluated
        // the commit channel only at the write and retry stages,
        // so the save failed with both channels down even though
        // the final judgement confirmed X settled and the
        // replacement was writable. Round 27: the commit path is
        // evaluated at the save unit's final judgement — settled
        // and writable there means the write runs there, and A
        // saves through the independent .committed channel.
        val dir = tmp.newFolder()
        val mainPath = store(dir).fileFor("job1")
        val committedPath = mainPath.path + ".committed"
        val clearedPath = mainPath.path + ".cleared"
        val failedPath = mainPath.path + ".failed"
        val settleStore = FileApprovalPendingStore(dir, "scope",
            deleteOp = { f -> if (f.path == committedPath) false else f.delete() })
        val recordX = PendingApproval("job1", "opX", "doc1", 2)
        assertTrue(settleStore.save(recordX))
        settleStore.clear("job1", "opX")
        assertEquals("opX", File(clearedPath).readText())
        assertEquals("opX", File(committedPath).readText())
        var clearedReads = 0
        var clearedFaults = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == clearedPath) {
                    clearedReads++
                    if (clearedReads in setOf(5, 6)) {
                        clearedFaults++
                        throw java.io.IOException("write-stage cleared read fault")
                    }
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                if (f.path == failedPath && text.startsWith("C:")) false
                else atomicMarkerWrite(f, bytes)
            },
            deleteOp = { f -> if (f.path == committedPath) false else f.delete() })
        val recordA = PendingApproval("job1", "opA", "doc1", 3)
        assertTrue("A must save through the independent .committed " +
            "channel once the settled confirmation recovers at the " +
            "final judgement (clearedReads=$clearedReads, " +
            "clearedFaults=$clearedFaults)", faulty.save(recordA))
        assertTrue("the staged write-stage cleared faults must " +
            "actually have fired (clearedFaults=$clearedFaults)",
            clearedFaults >= 1)
        assertEquals("opA", File(committedPath).readText())
        assertEquals("the same-ID recovery must restore A",
            PendingApprovalLoad.Present(recordA), store(dir).load("job1"))
    }

    @Test fun failedSaveChainProofFromAtomicPreWriteMarkerAcquisitionCleansUp() {
        // Mandatory 11-1 (round 27): the round-26 staging (8323)
        // with the marker fault extended to read #5 — after the
        // direct F:, marker reads #1, #2, #4, #5 and #6 fail and
        // ONLY read #3 succeeds. Read #3 is the atomic S: write's
        // pre-write acquisition inside the chain, and it obtains
        // the complete F:opA. Round 26 used that acquisition only
        // for the healthy-settled memory, so it never combined
        // with the commit-files-gone confirmation the chain had
        // already established (read #2's gone check), the proof
        // was lost, and the incomplete tombstone stranded the
        // proven-unsent operation as permanently Unreadable.
        // Round 27: a complete F:/S: actually obtained on ANY
        // acquisition path completes the proof together with the
        // established gone confirmation — the cleanup runs and
        // the operation is cleanable, never permanently
        // Unreadable.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val failedPath = mainPath.path + ".failed"
        val committedPath = mainPath.path + ".committed"
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var directWriteSeen = false
        var postDirectMarkerReads = 0
        var existenceUnknownFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == failedPath && directWriteSeen) {
                    postDirectMarkerReads++
                    if (postDirectMarkerReads in setOf(1, 2, 4, 5, 6)) {
                        throw java.io.IOException("post-direct marker read fault")
                    }
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("C:12".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    f.path == failedPath && text.startsWith("F:") && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else {
                    if (f.path == failedPath && mismatchPublished) directWriteSeen = true
                    try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                }
            },
            deleteOp = { f ->
                if (f.path == failedPath) false else f.delete()
            },
            existenceOp = { f ->
                if (f.path == committedPath && postDirectMarkerReads >= 5) {
                    existenceUnknownFired = true
                    null
                } else f.exists()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the incomplete disarm publication must actually " +
            "have been reached", mismatchPublished)
        assertTrue("the staged post-direct marker faults must " +
            "actually have run (reads=$postDirectMarkerReads)",
            postDirectMarkerReads >= 6)
        assertFalse(File(committedPath).exists())
        assertFalse(File(mainPath.path + ".recovery").exists())
        assertFalse("the incomplete tombstone remnant must not " +
            "survive: the F: obtained at read #3 completes the " +
            "proof with the established gone confirmation",
            File(fsPath).exists())
        // The marker content is captured BEFORE the healthy load:
        // a load that finds a settled S: remnant legitimately
        // cleans the marker up as part of its own settled
        // bookkeeping, after which the file no longer exists.
        val markerText = File(failedPath).readText()
        assertTrue("the marker must hold the complete F: or the " +
            "settled S: for this operation, was $markerText",
            markerText == "S:opA" || markerText.startsWith("F:"))
        val loaded = store(dir).load("job1")
        assertTrue("the proven-unsent operation must be cleanable, " +
            "never permanently Unreadable or Present, was $loaded",
            loaded is PendingApprovalLoad.None ||
                loaded is PendingApprovalLoad.FailedUnsent)
    }

    @Test fun failedSaveChainProofEstablishedAtEvaluationSurvivesCleanupReadFault() {
        // Mandatory 11-1 (round 27): the round-26 staging (8323)
        // unchanged — the unsent proof is established only at the
        // end-state EVALUATION (read #5 obtains the complete
        // F:opA, the established commit-gone confirmation completes
        // it) — with ONE addition: the .failedsave re-read of the
        // final cleanup that runs immediately on that proof fails
        // transiently, exactly once. Round 26's cleanup returned
        // on that single failed read and the ending sequence then
        // discarded the proof, leaving "C:12" standing as a
        // permanent Unreadable remnant for a proven-unsent
        // operation. Round 27: a cleanup attempt's transient
        // failure never discards an established proof — the
        // cleanup is retried within the ending sequence and
        // completes.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val failedPath = mainPath.path + ".failed"
        val committedPath = mainPath.path + ".committed"
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var directWriteSeen = false
        var postDirectMarkerReads = 0
        var existenceUnknownFired = false
        var cleanupFaultFired = false
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == failedPath && directWriteSeen) {
                    postDirectMarkerReads++
                    if (postDirectMarkerReads in setOf(1, 2, 4, 6)) {
                        throw java.io.IOException("post-direct marker read fault")
                    }
                }
                if (f.path == fsPath && postDirectMarkerReads >= 6 &&
                    !cleanupFaultFired) {
                    cleanupFaultFired = true
                    throw java.io.IOException("final cleanup tombstone read fault")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("C:12".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    f.path == failedPath && text.startsWith("F:") && mismatchPublished -> false
                    text.startsWith("S:") -> false
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else {
                    if (f.path == failedPath && mismatchPublished) directWriteSeen = true
                    try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                }
            },
            deleteOp = { f ->
                if (f.path == failedPath) false else f.delete()
            },
            existenceOp = { f ->
                if (f.path == committedPath && postDirectMarkerReads >= 5) {
                    existenceUnknownFired = true
                    null
                } else f.exists()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the incomplete disarm publication must actually " +
            "have been reached", mismatchPublished)
        assertTrue("the Unknown existence judgement at the gone " +
            "re-check must actually have fired", existenceUnknownFired)
        assertTrue("the final cleanup's transient tombstone read " +
            "fault must actually have fired", cleanupFaultFired)
        assertFalse(File(committedPath).exists())
        assertFalse(File(mainPath.path + ".recovery").exists())
        assertFalse("the incomplete tombstone remnant must not " +
            "survive the retried cleanup on the established proof",
            File(fsPath).exists())
        assertEquals(PendingApprovalLoad.FailedUnsent(record), store(dir).load("job1"))
        assertTrue(store(dir).clearFailedUnsent("job1", "opA"))
        assertEquals(PendingApprovalLoad.None, store(dir).load("job1"))
    }

    @Test fun failedSaveChainUnverifiedMismatchPublicationRepairsCorruptSettledMarker() {
        // Mandatory 18 (round 27): the round-25 staging (7612: a
        // healthy S:opA is obtained at the atomic write's pre-write
        // read, then destroyed) with the destruction changed to an
        // UNVERIFIED publication — the atomic S: attempt publishes
        // incomplete "S:12" and its post-publication read-back
        // fails (PublishedUnverified). Round 26 returned true for
        // that publication and skipped the direct repair; the next
        // evaluation obtained the corrupt "S:12", and because the
        // body and recovery copy were gone it judged "no send
        // risk" and ended — the failed save stayed permanently
        // Unreadable (.failed=S:12, .committed=opA,
        // .failedsave=opMismatch). Round 27: PublishedUnverified
        // never skips the direct repair, and a corrupt marker
        // confirmed beside standing commit evidence is repaired
        // even on a no-risk evaluation exit.
        val dir = tmp.newFolder()
        val probe = store(dir)
        val mainPath = probe.fileFor("job1")
        val fsPath = mainPath.path + ".failedsave"
        val clearedPath = mainPath.path + ".cleared"
        val failedPath = mainPath.path + ".failed"
        File(clearedPath).writeBytes("opX".toByteArray())
        val aside = File(mainPath.path + ".failedsave.disarmed")
        aside.mkdirs()
        File(aside, "blocker").writeBytes(byteArrayOf(1))
        var mismatchPublished = false
        var atomicMismatchPublished = false
        var unverifiedReadBackConsumed = false
        var directSettledWritten = false
        var settledWriteAttempts = 0
        var markerReadsAfterDirect = 0
        val faulty = FileApprovalPendingStore(dir, "scope",
            readOp = { f ->
                if (f.path == fsPath && mismatchPublished &&
                    try { f.readBytes().decodeToString() == "opMismatch" }
                    catch (_: Exception) { false }) {
                    throw java.io.IOException("post-mismatch verify fault")
                }
                if (f.path == clearedPath && mismatchPublished) {
                    throw java.io.IOException("continuing guard slot read fault")
                }
                if (f.path == failedPath && directSettledWritten) {
                    markerReadsAfterDirect++
                    if (markerReadsAfterDirect in setOf(1, 2, 3)) {
                        throw java.io.IOException("post-direct marker read fault")
                    }
                }
                f.readBytes()
            },
            markerReadBackOp = { f ->
                if (f.path == failedPath && atomicMismatchPublished &&
                    !unverifiedReadBackConsumed) {
                    unverifiedReadBackConsumed = true
                    throw java.io.IOException("post-publication read-back fault")
                }
                f.readBytes()
            },
            markerWriteOp = { f, bytes ->
                val text = String(bytes, Charsets.UTF_8)
                when {
                    f.path == fsPath && text.startsWith("C:") -> {
                        mismatchPublished = true
                        f.writeBytes("opMismatch".toByteArray()); true
                    }
                    f.path == fsPath && mismatchPublished -> false
                    text.startsWith("S:") -> when {
                        // Atomic attempts before the first direct
                        // write fail pre-publish, as in round 25.
                        !directSettledWritten -> false
                        // The atomic attempt whose pre-write read
                        // obtained the healthy S: publishes
                        // incomplete "S:12" instead, and its
                        // read-back (markerReadBackOp above) fails:
                        // PublishedUnverified.
                        !atomicMismatchPublished -> {
                            atomicMismatchPublished = true
                            f.writeBytes("S:12".toByteArray()); true
                        }
                        else -> false
                    }
                    else -> atomicMarkerWrite(f, bytes)
                }
            },
            writeOp = { f, bytes ->
                if (mismatchPublished &&
                    (f.path == fsPath || f.path == fsPath + ".tmp")) false
                else if (f.path == failedPath && mismatchPublished &&
                    String(bytes, Charsets.UTF_8).startsWith("S:")) {
                    settledWriteAttempts++
                    val ok = try { f.writeBytes(bytes); true }
                        catch (_: Exception) { false }
                    if (ok) directSettledWritten = true
                    ok
                }
                else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
            },
            deleteOp = { f ->
                if (f.path.endsWith(".committed") || f.path.endsWith(".recovery")) false
                else f.delete()
            })
        val record = PendingApproval("job1", "opA", "doc1", 3)
        assertFalse("the save must report failure", faulty.save(record))
        assertTrue("the mismatch stage must actually have been reached",
            mismatchPublished)
        assertTrue("the first direct S: write must actually have landed",
            directSettledWritten)
        assertTrue("the unverified S:12 publication must actually " +
            "have happened", atomicMismatchPublished && unverifiedReadBackConsumed)
        assertEquals("the direct repair must run once the unverified " +
            "publication is not taken as a completed settled write",
            2, settledWriteAttempts)
        assertFalse("the body deletion must have succeeded", mainPath.exists())
        assertEquals("the repaired healthy S: marker must stand",
            "S:opA", File(failedPath).readText())
        val healthy = store(dir).load("job1")
        assertTrue("the failed save must not come back Present, was $healthy",
            healthy !is PendingApprovalLoad.Present)
    }
}
