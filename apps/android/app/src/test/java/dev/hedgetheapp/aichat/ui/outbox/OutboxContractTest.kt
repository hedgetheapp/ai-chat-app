package dev.hedgetheapp.aichat.ui.outbox

import dev.hedgetheapp.aichat.core.model.PostMessageReceipt
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.core.outbox.EntryState
import dev.hedgetheapp.aichat.core.outbox.OutboxEntry
import dev.hedgetheapp.aichat.core.outbox.SendOutcome
import dev.hedgetheapp.aichat.ui.session.Send401Generation
import dev.hedgetheapp.aichat.ui.session.SendAuthCheck
import dev.hedgetheapp.aichat.ui.session.monitorSend401
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class OutboxContractTest {
    private fun parse(s: String) = Json.parseToJsonElement(s)
    private val id = "same-id"
    private val ack = parse("""{"ack":true,"message_id":"same-id","job_ids":["a"],"server_seq":1,"turn_seq":3}""").jsonObject
    private fun field(key: String, value: String) = JsonObject(ack + (key to parse(value)))
    private val entry = OutboxEntry(messageId = id, conversationId = "c/1", contentMd = "  本文\n",
        recipientMemberId = "m", recipientMemberIdsJson = "[\"m\"]",
        jobType = null, targetDate = null, crossReferenceProjectId = null,
        enqueuedAt = 42L)
    private val unknown = SendOutcome.Failure(HttpKind.UNKNOWN, true)

    @Test fun exactAckOnly() {
        assertTrue(isValidSaveAck(ack, id, 1))
        assertFalse(isValidSaveAck(ack, "other", 1))
        for (raw in listOf("null", "[]", "true", "{}", "\"ok\"")) {
            assertFalse(isValidSaveAck(parse(raw), id, 1))
        }
        for (key in ack.keys) assertFalse(isValidSaveAck(JsonObject(ack - key), id, 1))
        for (raw in listOf("false", "\"true\"", "1", "null", "{}")) {
            assertFalse(isValidSaveAck(field("ack", raw), id, 1))
        }
        assertFalse(isValidSaveAck(field("message_id", "1"), "1", 1))
        assertFalse(isValidSaveAck(field("message_id", "null"), "null", 1))
        assertFalse(isValidSaveAck(field("message_id", "\"SAME-ID\""), id, 1))
    }

    @Test fun jobIdsMustAllBeNonemptyStrings() {
        for ((raw, count) in listOf("[]" to 0, """["a","b"]""" to 2, """[" "]""" to 1)) {
            assertTrue(raw, isValidSaveAck(field("job_ids", raw), id, count))
        }
        for (raw in listOf("null", "{}", "\"id\"", """[""]""", "[1]", "[null]", "[true]", "[{}]")) {
            assertFalse(raw, isValidSaveAck(field("job_ids", raw), id, 1))
        }
    }

    @Test fun bothSequencesUseJavascriptSafeIntegers() {
        for (key in listOf("server_seq", "turn_seq")) {
            for (raw in listOf("1", "1.0", "1e0", "9007199254740991")) {
                assertTrue("$key=$raw", isValidSaveAck(field(key, raw), id, 1))
            }
            for (raw in listOf("-1", "0", "0.5", "1.5", "\"1\"", "true", "null",
                "9007199254740992", "9007199254740993", "1e300", "1e9999")) {
                assertFalse("$key=$raw", isValidSaveAck(field(key, raw), id, 1))
            }
        }
    }

    @Test fun payloadReflectsOnlyImmutablePersistedFields() {
        val base = parse("""{"message_id":"same-id","content_md":"  本文\n","recipients":[{"member_id":"m"}]}""").jsonObject
        for (mask in 0..7) {
            val job = if ((mask and 1) != 0) "" else null
            val date = if ((mask and 2) != 0) "2026-12-27" else null
            val project = if ((mask and 4) != 0) "p" else null
            val persisted = entry.copy(jobType = job, targetDate = date, crossReferenceProjectId = project)
            val expected = buildJsonObject {
                base.forEach { (key, value) -> put(key, value) }
                if (job != null) put("job_type", job)
                if (date != null) put("target_date", date)
                if (project != null) put("cross_reference_project_id", project)
            }
            assertEquals(expected, fixedPayload(persisted))
            assertEquals(expected, fixedPayload(persisted.copy(attemptCount = 9,
                state = EntryState.SENDING, acceptanceUnknown = true, lastError = "UNKNOWN")))
        }
    }

    @Test fun resultMapping() {
        fun ok(body: JsonElement, status: Int = 200) =
            receiptOutcome(id, 1, ApiResult.Ok(PostMessageReceipt(body), status))
        assertEquals(SendOutcome.Confirmed(id), ok(ack, 201))
        assertEquals(unknown, ok(ack, 500))
        for (bad in listOf(JsonNull, parse("[]"), JsonObject(ack - "job_ids"), field("ack", "\"true\""),
            field("message_id", "\"old\""), field("turn_seq", "0"))) {
            assertEquals(unknown, ok(bad))
        }
        val retryable = setOf(HttpKind.UNKNOWN, HttpKind.RATE_LIMITED, HttpKind.SERVER_ERROR)
        for (kind in HttpKind.values()) {
            assertEquals(SendOutcome.Failure(kind, kind in retryable),
                receiptOutcome(id, 1, ApiResult.Err(kind, 0, null)))
        }
    }

    @Test fun actionsRespectDeliveryHistory() {
        fun allowed(row: OutboxEntry) = RowAction.values().filter { row.permits(it) }.toSet()
        assertEquals(RowAction.values().toSet(), allowed(entry))
        val retry = setOf(RowAction.RETRY)
        assertEquals(retry, allowed(entry.copy(attemptCount = 1)))
        assertEquals(retry, allowed(entry.copy(acceptanceUnknown = true)))
        for (state in listOf(EntryState.SENDING, EntryState.PAUSED_AUTH)) {
            assertTrue(allowed(entry.copy(state = state)).isEmpty())
        }
        val failed = entry.copy(state = EntryState.FAILED_PERMANENT, attemptCount = 4)
        assertEquals(retry + RowAction.DISCARD, allowed(failed))
        assertEquals(retry, allowed(failed.copy(acceptanceUnknown = true)))
    }

    @Test fun snapshotShowsPausedRowsWithoutInferringTheCurrentSession() {
        val stale = entry.copy(lastError = HttpKind.AUTH_REQUIRED.name)
        val second = entry.copy(messageId = "two")
        val paused = entry.copy(messageId = "three", state = EntryState.PAUSED_AUTH)
        assertFalse(snapshot(emptyList()).hasPausedRows)
        assertFalse(snapshot(listOf(stale)).hasPausedRows)
        val view = snapshot(listOf(stale, paused, second))
        assertTrue(view.hasPausedRows)
        assertEquals(listOf(stale, second), view.groups[EntryState.QUEUED])
        assertEquals(paused, view.find("three"))
        assertNull(view.find("missing"))
    }

    private fun pausedSend(generation: Long = 1L) = entry.copy(attemptCount = 1, attemptAuthGeneration = generation,
        state = EntryState.PAUSED_AUTH, lastError = HttpKind.AUTH_REQUIRED.name)

    @Test fun current401WhileInConversationExpiresOnceWithoutOpeningOutbox() = runBlocking {
        val signed = Any()
        var current: Any? = signed
        var checks = 0
        var notices = 0
        val paused = pausedSend()
        // A root observer is running; there is no OutboxScreen or screen callback.
        val rows = flow {
            emit(listOf(paused))
            emit(listOf(paused, entry.copy(messageId = "unrelated")))
        }
        monitorSend401(rows, { current === signed }, { 1L }, {
            checks++
            SendAuthCheck.EXPIRED
        }, { notices++; current = null })
        assertEquals(1, checks)
        assertEquals(1, notices)
        assertNull(current)
    }

    @Test fun failedRotationNeverAdoptsOldGateEvenAfterScreenRecreation() = runBlocking {
        withTimeout(5_000) {
            val old = pausedSend(7L)
            var reads = 0
            val generation = Send401Generation({ reads++; 7L }, needsRotation = true)
            val resumeStarted = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            val resume = launch {
                try {
                    generation.rotate {
                        resumeStarted.complete(Unit)
                        release.await()
                        throw IllegalStateException("fake Room rollback")
                    }
                    fail("resume should fail")
                } catch (_: IllegalStateException) { /* the DB is still at 7 */ }
            }
            var checks = 0
            var notices = 0
            suspend fun openRootAndOutbox() {
                monitorSend401(flowOf(listOf(old)), { true }, generation::current,
                    { checks++; SendAuthCheck.EXPIRED }, { notices++ })
                assertTrue(snapshot(listOf(old)).hasPausedRows)
            }
            resumeStarted.await()
            val watching = launch(start = CoroutineStart.UNDISPATCHED) { openRootAndOutbox() }
            kotlinx.coroutines.yield()
            assertEquals(0, checks)
            assertEquals(0, notices)
            release.complete(Unit)
            resume.join()
            watching.join()
            openRootAndOutbox() // new root collector, same authenticated identity
            assertEquals(0, reads)
            assertEquals(0, checks)
            assertEquals(0, notices)
        }
    }

    @Test fun replayOfOnlyOldPausesAfterSuccessfulRotationNeverChecks() = runBlocking {
        var durable = 7L
        val generation = Send401Generation({ durable }, needsRotation = true)
        generation.rotate { durable = 8L }
        var checks = 0
        var notices = 0
        repeat(2) {
            monitorSend401(flowOf(listOf(pausedSend(7L))), { true }, generation::current,
                { checks++; SendAuthCheck.EXPIRED }, { notices++ })
        }
        assertEquals(0, checks)
        assertEquals(0, notices)
    }

    @Test fun mixedRowsOnlyCheckCurrentAndNotifyOnceAfterExpiredConfirmation() = runBlocking {
        withTimeout(5_000) {
            val old = pausedSend(7L)
            val now = pausedSend(8L).copy(messageId = "current")
            val generation = Send401Generation({ 8L }, needsRotation = false)
            val started = CompletableDeferred<Unit>()
            val answer = CompletableDeferred<SendAuthCheck>()
            var checks = 0
            var notices = 0
            val observer = launch {
                val rows = flow {
                    emit(listOf(old))
                    assertEquals(0, checks)
                    emit(listOf(old, now))
                    // Changing only old rows must not cancel or duplicate the GET.
                    emit(listOf(old.copy(attemptCount = 2), now))
                }
                monitorSend401(rows, { true }, generation::current, {
                    checks++
                    started.complete(Unit)
                    answer.await()
                }, { notices++ })
            }
            started.await()
            assertEquals(0, notices)
            answer.complete(SendAuthCheck.EXPIRED)
            observer.join()
            assertEquals(1, checks)
            assertEquals(1, notices)
        }
    }

    @Test fun oldInFlightRecheckCannotExpireNewLoginEvenWithSameAccount() = runBlocking {
        withTimeout(5_000) {
            val old = Any()
            val fresh = Any()
            var current: Any? = old
            val started = CompletableDeferred<Unit>()
            val response = CompletableDeferred<SendAuthCheck>()
            val observer = launch {
                monitorSend401(flowOf(listOf(pausedSend())), { current === old }, { 1L }, {
                    started.complete(Unit)
                    response.await()
                }, { current = null })
            }
            started.await()
            current = fresh
            response.complete(SendAuthCheck.EXPIRED)
            observer.join()
            assertSame(fresh, current)
        }
    }

    @Test fun rotatedGenerationDropsLateExpiredResult() = runBlocking {
        withTimeout(5_000) {
            var currentGeneration = 1L
            val started = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            var notices = 0
            val observer = launch {
                monitorSend401(flowOf(listOf(pausedSend(1L))), { true }, { currentGeneration }, {
                    started.complete(Unit)
                    release.await()
                    SendAuthCheck.EXPIRED
                }, { notices++ })
            }
            started.await()
            currentGeneration = 2L
            release.complete(Unit)
            observer.join()
            assertEquals(0, notices)
        }
    }

    @Test fun requeuedOld401OrMissingClaimIsNotAnExpirationSignal() = runBlocking {
        val paused = pausedSend()
        monitorSend401(flowOf(listOf(
            paused.copy(state = EntryState.QUEUED),
            paused.copy(attemptAuthGeneration = null),
            paused.copy(lastError = HttpKind.FORBIDDEN.name),
        )), { true }, { 1L }, { fail("unexpected check"); SendAuthCheck.EXPIRED }, { fail("unexpected expiration") })
    }

    @Test fun reloginRollbackStillResumesWebSyncOnceWithoutCheckingStale401() = runBlocking {
        withTimeout(5_000) {
            var reads = 0
            var checks = 0
            var resumes = 0
            var failures = 0
            val gate = Send401Generation({ reads++; 7L }, needsRotation = true)
            gate.resumeAfterRelogin(
                advance = { throw IllegalStateException("Room rollback") },
                resumeWebSync = { resumes++ },
                reportRotationFailure = { failures++ },
            )
            monitorSend401(flowOf(listOf(pausedSend(7L))), { true }, gate::current,
                { checks++; SendAuthCheck.VALID }, { fail("unexpected expiration") })
            assertEquals(1, failures)
            assertEquals(1, resumes)
            assertEquals(0, reads)
            assertEquals(0, checks)
        }
    }

    @Test fun reloginCommitResumesWebSyncOnceAndChecksOnlyCurrent401() = runBlocking {
        withTimeout(5_000) {
            var durable = 7L
            var checks = 0
            var resumes = 0
            val gate = Send401Generation({ durable }, needsRotation = true)
            gate.resumeAfterRelogin(
                advance = { durable = 8L },
                resumeWebSync = { assertEquals(8L, durable); resumes++ },
                reportRotationFailure = { fail("unexpected rollback") },
            )
            suspend fun observe(generation: Long) {
                monitorSend401(flowOf(listOf(pausedSend(generation))), { true }, gate::current,
                    { checks++; SendAuthCheck.VALID }, { fail("unexpected expiration") })
            }
            observe(7L)
            assertEquals(0, checks)
            observe(8L)
            assertEquals(1, checks)
            assertEquals(1, resumes)
        }
    }

    @Test fun reloginRotationCancellationPropagatesWithoutResumeOr401Check() = runBlocking {
        withTimeout(5_000) {
            var reads = 0
            var checks = 0
            var resumes = 0
            val gate = Send401Generation({ reads++; 7L }, needsRotation = true)
            val cancelled = CancellationException("cancel rotation")
            try {
                gate.resumeAfterRelogin(
                    advance = { throw cancelled },
                    resumeWebSync = { resumes++ },
                    reportRotationFailure = { fail("cancellation is not an outbox failure") },
                )
                fail("rotation cancellation swallowed")
            } catch (caught: CancellationException) {
                assertSame(cancelled, caught)
            }
            monitorSend401(flowOf(listOf(pausedSend(7L))), { true }, gate::current,
                { checks++; SendAuthCheck.VALID }, { fail("unexpected expiration") })
            assertEquals(0, resumes)
            assertEquals(0, reads)
            assertEquals(0, checks)
        }
    }
}
    @Test fun jobCountMustMatchRecipientsForConfirmation() {
        val multi = entry.copy(recipientMemberIdsJson = "[\"m\",\"a\"]")
        assertEquals(unknown, receiptOutcome(multi, ApiResult.Ok(PostMessageReceipt(ack), 200)))
        val twoJobs = field("job_ids", """["a","b"]""")
        assertEquals(SendOutcome.Confirmed(id),
            receiptOutcome(multi, ApiResult.Ok(PostMessageReceipt(twoJobs), 200)))
        assertEquals(unknown, receiptOutcome(entry, ApiResult.Ok(PostMessageReceipt(twoJobs), 200)))
    }

