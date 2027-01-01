package dev.hedgetheapp.aichat.core.outbox

import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class OutboxEngineTest {
    private lateinit var db: OutboxDatabase
    private lateinit var dao: OutboxDao
    private lateinit var scope: CoroutineScope
    private val draft = NewMessageDraft("本文 > 引用", listOf("m1"), "chat", "2026-12-28", "p2")
    @Before fun setUp() {
        db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext(), OutboxDatabase::class.java)
            .allowMainThreadQueries().build()
        dao = db.outbox()
        scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    }
    @After fun tearDown() { runBlocking { scope.coroutineContext[Job]!!.cancelAndJoin() }; db.close() }
    private suspend fun awaitRow(id: String, condition: (OutboxEntry?) -> Boolean) =
        withTimeout(8000L) {
            dao.observe().first { rows -> condition(rows.find { it.messageId == id }) }
        }

    @Test fun insertBeforeNetwork_confirmedDeletes() = runBlocking {
        val observed = CompletableDeferred<OutboxEntry?>()
        val engine = OutboxEngine(dao, MessageSender { row ->
            observed.complete(dao.find(row.messageId))
            SendOutcome.Confirmed(row.messageId)
        }, scope)
        val id = engine.enqueue("c", draft)
        assertEquals(EntryState.QUEUED, dao.find(id)?.state)
        engine.start()
        assertEquals(EntryState.SENDING, withTimeout(8000L) { observed.await() }?.state)
        awaitRow(id) { it == null }
        Unit
    }

    @Test fun permanentFailureRetained_manualRetryPreservesIdentityAndPayload() = runBlocking {
        val seen = CopyOnWriteArrayList<OutboxEntry>()
        val engine = OutboxEngine(dao, MessageSender { e ->
            seen.add(e)
            if (seen.size == 1) SendOutcome.Failure(HttpKind.CONFLICT, false) else SendOutcome.Confirmed(e.messageId)
        }, scope)
        val id = engine.enqueue("c", draft)
        engine.start()
        awaitRow(id) { it?.state == EntryState.FAILED_PERMANENT }
        engine.retry(id)
        awaitRow(id) { it == null }
        assertEquals(2, seen.size)
        val a = seen[0]; val b = seen[1]
        assertEquals(listOf(a.messageId,a.conversationId,a.contentMd,a.recipientMemberId,a.jobType,a.targetDate,a.crossReferenceProjectId),
            listOf(b.messageId,b.conversationId,b.contentMd,b.recipientMemberId,b.jobType,b.targetDate,b.crossReferenceProjectId))
        assertEquals(2L,b.attemptCount)
    }

    @Test fun competingEngines_retryCancelDiscardCannotTouchInflight() = runBlocking {
        val entered = CompletableDeferred<Unit>(); val release = CompletableDeferred<Unit>()
        val calls = AtomicInteger()
        val sender = MessageSender { e -> calls.incrementAndGet(); entered.complete(Unit); release.await(); SendOutcome.Confirmed(e.messageId) }
        val a = OutboxEngine(dao,sender,scope); val b = OutboxEngine(dao,sender,scope)
        val id = a.enqueue("c", draft)
        a.start(); withTimeout(8000L) { entered.await() }
        b.start(); b.retry(id); a.cancel(id); b.discard(id)
        assertEquals(EntryState.SENDING,dao.find(id)?.state)
        release.complete(Unit)
        awaitRow(id) { it == null }
        assertEquals(1,calls.get())
    }

    @Test fun noSendForExplicitlyCancelledUnsent() = runBlocking {
        val engine = OutboxEngine(dao, MessageSender { error("should not send") }, scope)
        val id = engine.enqueue("c", draft)
        engine.cancel(id)
        assertNull(dao.find(id))
    }

    @Test fun mismatchedReceiptIsNotConfirmation() = runBlocking {
        val engine = OutboxEngine(dao, MessageSender { SendOutcome.Confirmed("another") }, scope)
        val id = engine.enqueue("c", draft)
        engine.start()
        awaitRow(id) { it?.lastError == "invalid_ack" && it.acceptanceUnknown }
        engine.discard(id)
        assertNotNull(dao.find(id))
    }

    @Test fun authPauseRequiresReloginAndDoesNotLoseRow() = runBlocking {
        val calls = AtomicInteger()
        val engine = OutboxEngine(dao, MessageSender { e ->
            if (calls.incrementAndGet()==1) SendOutcome.Failure(HttpKind.AUTH_REQUIRED,false)
            else SendOutcome.Confirmed(e.messageId)
        },scope)
        val id = engine.enqueue("c",draft); engine.start()
        awaitRow(id) { it?.state == EntryState.PAUSED_AUTH }
        engine.retry(id)
        assertEquals(EntryState.PAUSED_AUTH,dao.find(id)?.state)
        engine.notifyReloginSuccess()
        awaitRow(id) { it == null }
        assertEquals(2,calls.get())
    }

    @Test fun orphanClaimRepostsSameIdOnlyAfterRecovery() = runBlocking {
        val seen = CompletableDeferred<OutboxEntry>()
        val engine = OutboxEngine(dao, MessageSender { seen.complete(it); SendOutcome.Confirmed(it.messageId) }, scope)
        val id = engine.enqueue("c",draft)
        // Simulate process loss after the durable claim, before settlement.
        assertEquals(id,dao.claim(1L)?.messageId)
        engine.start()
        val retry = withTimeout(8000L) { seen.await() }
        assertEquals(id,retry.messageId); assertTrue(retry.acceptanceUnknown)
        assertEquals(2L,retry.attemptCount)
        awaitRow(id) { it == null }
        Unit
    }

    @Test fun exponentialAndGlobalRateLimitSurviveManualRetry() = runBlocking {
        val engine = OutboxEngine(dao, MessageSender { error("manual DAO clock") }, scope)
        val id = engine.enqueue("c",draft)
        val first = dao.claim(10_000L)!!
        dao.settle(first,SendOutcome.Failure(HttpKind.RATE_LIMITED,true),10_000L)
        engine.retry(id)
        assertNull(dao.claim(10_999L))
        val second = dao.claim(11_000L)!!
        assertEquals(id,second.messageId)
        dao.settle(second,SendOutcome.Failure(HttpKind.SERVER_ERROR,true),11_000L)
        val third = dao.claim(12_000L)!!
        dao.settle(third,SendOutcome.Failure(HttpKind.SERVER_ERROR,true),12_000L)
        assertNull(dao.claim(13_999L))
        assertEquals(id,dao.claim(14_000L)?.messageId)
    }
    @Test fun enqueueRejectsMoreThan32DistinctRecipientsBeforePersisting() = runBlocking {
        val engine = OutboxEngine(dao, MessageSender { error("should not send") }, scope)
        val tooMany = (1..33).map { "m$it" }
        try {
            engine.enqueue("c", draft.copy(recipientMemberIds = tooMany))
            fail("33 distinct recipients must be rejected before persisting")
        } catch (expected: IllegalArgumentException) {
            // The caller keeps its draft and selection; nothing was stored.
        }
        assertTrue(dao.observe().first().isEmpty())
        // Exactly 32 is accepted, and duplicates are removed before counting.
        val atLimit = engine.enqueue("c", draft.copy(recipientMemberIds = tooMany.drop(1) + "m2"))
        assertEquals(32, dao.find(atLimit)!!.recipientIds().size)
    }
    @Test fun enqueueStoresFirstRecipientAndDeduplicatesInOrder() = runBlocking {
        val engine = OutboxEngine(dao, MessageSender { error("should not send") }, scope)
        val id = engine.enqueue("c", draft.copy(recipientMemberIds = listOf("m2", "m1", "m2", "m3", "m1")))
        val stored = dao.find(id)!!
        assertEquals("m2", stored.recipientMemberId)
        assertEquals(listOf("m2", "m1", "m3"), stored.recipientIds())
    }
}
