package dev.hedgetheapp.aichat.ui.outbox

import dev.hedgetheapp.aichat.core.model.PostMessageReceipt
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.core.outbox.EntryState
import dev.hedgetheapp.aichat.core.outbox.OutboxEntry
import dev.hedgetheapp.aichat.core.outbox.SendOutcome
import dev.hedgetheapp.aichat.ui.session.SendAuthCheck
import dev.hedgetheapp.aichat.ui.session.monitorSend401
import kotlinx.coroutines.CompletableDeferred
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
    private val ack = parse("""{"ack":true,"message_id":"same-id","job_ids":[],"server_seq":1,"turn_seq":3}""").jsonObject
    private fun field(key: String, value: String) = JsonObject(ack + (key to parse(value)))
    private val entry = OutboxEntry(messageId = id, conversationId = "c/1", contentMd = "  本文\n",
        recipientMemberId = "m", jobType = null, targetDate = null, crossReferenceProjectId = null,
        enqueuedAt = 42L)
    private val unknown = SendOutcome.Failure(HttpKind.UNKNOWN, true)

    @Test fun exactAckOnly() {
        assertTrue(isValidSaveAck(ack, id))
        assertFalse(isValidSaveAck(ack, "other"))
        for (raw in listOf("null", "[]", "true", "{}", "\"ok\"")) {
            assertFalse(isValidSaveAck(parse(raw), id))
        }
        for (key in ack.keys) assertFalse(isValidSaveAck(JsonObject(ack - key), id))
        for (raw in listOf("false", "\"true\"", "1", "null", "{}")) {
            assertFalse(isValidSaveAck(field("ack", raw), id))
        }
        assertFalse(isValidSaveAck(field("message_id", "1"), "1"))
        assertFalse(isValidSaveAck(field("message_id", "null"), "null"))
        assertFalse(isValidSaveAck(field("message_id", "\"SAME-ID\""), id))
    }

    @Test fun jobIdsMustAllBeNonemptyStrings() {
        for (raw in listOf("[]", """["a","b"]""", """[" "]""")) {
            assertTrue(raw, isValidSaveAck(field("job_ids", raw), id))
        }
        for (raw in listOf("null", "{}", "\"id\"", """["a",""]""", "[1]", "[null]", "[true]", "[{}]")) {
            assertFalse(raw, isValidSaveAck(field("job_ids", raw), id))
        }
    }

    @Test fun bothSequencesUseJavascriptSafeIntegers() {
        for (key in listOf("server_seq", "turn_seq")) {
            for (raw in listOf("1", "1.0", "1e0", "9007199254740991")) {
                assertTrue("$key=$raw", isValidSaveAck(field(key, raw), id))
            }
            for (raw in listOf("-1", "0", "0.5", "1.5", "\"1\"", "true", "null",
                "9007199254740992", "9007199254740993", "1e300", "1e9999")) {
                assertFalse("$key=$raw", isValidSaveAck(field(key, raw), id))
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
            receiptOutcome(id, ApiResult.Ok(PostMessageReceipt(body), status))
        assertEquals(SendOutcome.Confirmed(id), ok(ack, 201))
        assertEquals(unknown, ok(ack, 500))
        for (bad in listOf(JsonNull, parse("[]"), JsonObject(ack - "job_ids"), field("ack", "\"true\""),
            field("message_id", "\"old\""), field("turn_seq", "0"))) {
            assertEquals(unknown, ok(bad))
        }
        val retryable = setOf(HttpKind.UNKNOWN, HttpKind.RATE_LIMITED, HttpKind.SERVER_ERROR)
        for (kind in HttpKind.values()) {
            assertEquals(SendOutcome.Failure(kind, kind in retryable),
                receiptOutcome(id, ApiResult.Err(kind, 0, null)))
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

    private fun pausedSend() = entry.copy(attemptCount = 1, attemptAuthGeneration = 0,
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
        monitorSend401(rows, { current === signed }, {
            checks++
            SendAuthCheck.EXPIRED
        }, { notices++; current = null })
        assertEquals(1, checks)
        assertEquals(1, notices)
        assertNull(current)
    }

    @Test fun newLoginSurvivesPausedRowBeforeAndAfterResumeFailure() = runBlocking {
        withTimeout(5_000) {
            val signed = Any()
            var current: Any? = signed // new login already published, same account
            val paused = pausedSend()
            val releaseResume = CompletableDeferred<Unit>()
            var resumeFailed = false
            val resume = launch {
                try {
                    releaseResume.await()
                    throw IllegalStateException("fake Room failure")
                } catch (_: IllegalStateException) { resumeFailed = true }
            }
            var checks = 0
            suspend fun openRootAndOutbox() {
                // Simulate a fresh collector too, not only repeated Compose rendering.
                monitorSend401(flowOf(listOf(paused)), { current === signed }, {
                    checks++
                    SendAuthCheck.VALID
                }, { current = null })
                assertTrue(snapshot(listOf(paused)).hasPausedRows)
                assertSame(signed, current)
            }
            openRootAndOutbox()
            releaseResume.complete(Unit)
            resume.join()
            assertTrue(resumeFailed)
            openRootAndOutbox()
            assertEquals(2, checks)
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
                monitorSend401(flowOf(listOf(pausedSend())), { current === old }, {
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

    @Test fun requeuedOld401OrMissingClaimIsNotAnExpirationSignal() = runBlocking {
        val paused = pausedSend()
        monitorSend401(flowOf(listOf(
            paused.copy(state = EntryState.QUEUED),
            paused.copy(attemptAuthGeneration = null),
            paused.copy(lastError = HttpKind.FORBIDDEN.name),
        )), { true }, { error("unexpected check") }, { fail("unexpected expiration") })
    }
}
