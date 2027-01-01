package dev.hedgetheapp.aichat.core.outbox

import dev.hedgetheapp.aichat.core.network.HttpKind
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

class OutboxEngine(
    private val dao: OutboxDao,
    private val sender: MessageSender,
    private val scope: CoroutineScope,
) {
    companion object {
        const val MAX_RECIPIENTS = 32
        // Single application process. All instances that can send use this
        // lock, held through network completion AND durable settlement.
        private val senderLock = Mutex()
    }
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private var worker: Job? = null
    private var stopped = false

    suspend fun enqueue(conversationId: String, body: NewMessageDraft): String {
        require(conversationId.isNotBlank() && body.contentMd.isNotBlank() &&
            body.recipientMemberIds.isNotEmpty() && body.recipientMemberIds.all { it.isNotBlank() })
        val ids = body.recipientMemberIds.distinct()
        // Validate the deduplicated count BEFORE persisting: the Worker rejects
        // more than 32 recipients permanently, so an over-limit row would never
        // succeed on retry. Throwing here keeps the caller's draft and selection.
        require(ids.size in 1..MAX_RECIPIENTS) { "recipient count ${ids.size} out of range 1..$MAX_RECIPIENTS" }
        val id = UUID.randomUUID().toString()
        dao.insertNew(OutboxEntry(messageId = id, conversationId = conversationId, contentMd = body.contentMd,
            recipientMemberId = ids.first(), recipientMemberIdsJson = encodeRecipientIds(ids),
            jobType = body.jobType, targetDate = body.targetDate,
            quoteMessageId = body.quoteMessageId,
            crossReferenceProjectId = body.crossReferenceProjectId, enqueuedAt = System.currentTimeMillis()))
        wake.trySend(Unit)
        return id
    }
    suspend fun retry(entryId: String) { dao.manualRetry(entryId); wake.trySend(Unit) }
    suspend fun cancel(entryId: String) { dao.cancelUnsent(entryId); wake.trySend(Unit) }
    suspend fun discard(entryId: String) { dao.discardEligible(entryId); wake.trySend(Unit) }
    fun observeEntries(): Flow<List<OutboxEntry>> = dao.observe()
    suspend fun currentAuthGeneration(): Long = dao.currentAuthGeneration()
    suspend fun notifyLogout() = dao.logout()
    suspend fun notifyReloginSuccess() { dao.relogin(); wake.trySend(Unit) }
    suspend fun resumeProlongedFailure() { dao.resumeProlonged(); wake.trySend(Unit) }

    @Synchronized fun start() {
        if (stopped || worker?.isActive == true) return
        worker = scope.launch {
            while (isActive) {
                val worked = try {
                    senderLock.withLock {
                        ensureActive()
                        dao.recoverOrphans()
                        val row = dao.claim(System.currentTimeMillis()) ?: return@withLock false
                        val result = try {
                            withTimeoutOrNull(15_000L) { sender.send(row) } ?:
                                SendOutcome.Failure(HttpKind.UNKNOWN, true)
                        } catch (e: CancellationException) {
                            currentCoroutineContext().ensureActive()
                            SendOutcome.Failure(HttpKind.UNKNOWN, true)
                        } catch (_: Exception) { SendOutcome.Failure(HttpKind.UNKNOWN, true) }
                        // Don't POST again just because SQLite commit failed.
                        // Retain the outcome and retry only the same CAS settlement.
                        while (true) {
                            try {
                                dao.settle(row, result, System.currentTimeMillis())
                                break
                            } catch (e: CancellationException) { throw e }
                            catch (_: android.database.sqlite.SQLiteException) { delay(5_000L) }
                        }
                        true
                    }
                } catch (e: CancellationException) { throw e }
                catch (_: android.database.sqlite.SQLiteException) { false }
                if (!worked) withTimeoutOrNull(5_000L) { wake.receive() }
                else yield()
            }
        }
    }

    // Terminal for this instance, as in the Web engine. A replacement
    // instance cannot enter claim/recovery until this coroutine unwinds.
    @Synchronized fun stop() { stopped = true; worker?.cancel() }
}
