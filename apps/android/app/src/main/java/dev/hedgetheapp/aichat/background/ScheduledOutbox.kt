package dev.hedgetheapp.aichat.background

import dev.hedgetheapp.aichat.core.outbox.NewMessageDraft
import dev.hedgetheapp.aichat.core.outbox.OutboxEngine

// The app exposes only this facade. The raw engine and DAO stay inside AppServices.
internal class ScheduledOutbox(
    private val engine: OutboxEngine,
    private val schedule: OutboxWorkSchedule,
) {
    suspend fun enqueue(conversationId: String, body: NewMessageDraft): String =
        schedule.beforeWrite { engine.enqueue(conversationId, body) }

    suspend fun retry(entryId: String) = schedule.beforeWrite { engine.retry(entryId) }

    // None of these operations can create an outbox row.
    suspend fun cancel(entryId: String) = engine.cancel(entryId)
    suspend fun discard(entryId: String) = engine.discard(entryId)
    fun observeEntries() = engine.observeEntries()
    fun start() = engine.start()
}
