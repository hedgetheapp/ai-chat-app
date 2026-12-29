package dev.hedgetheapp.aichat.ui.outbox

import dev.hedgetheapp.aichat.core.outbox.EntryState
import dev.hedgetheapp.aichat.background.ScheduledOutbox
import dev.hedgetheapp.aichat.core.outbox.OutboxEntry
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn

internal enum class RowAction { RETRY, CANCEL, DISCARD }

internal fun OutboxEntry.permits(action: RowAction): Boolean {
    val unsent = state == EntryState.QUEUED && attemptCount == 0L && !acceptanceUnknown
    return when (action) {
        RowAction.RETRY -> state == EntryState.QUEUED || state == EntryState.FAILED_PERMANENT
        RowAction.CANCEL -> unsent
        RowAction.DISCARD -> unsent || (state == EntryState.FAILED_PERMANENT && !acceptanceUnknown)
    }
}

internal sealed interface OutboxView {
    object Loading : OutboxView
    object ReadError : OutboxView
    data class Ready(val groups: Map<EntryState, List<OutboxEntry>>) : OutboxView {
        // Display only: these rows may have survived a successful new login.
        val hasPausedRows: Boolean get() = !groups[EntryState.PAUSED_AUTH].isNullOrEmpty()
        fun find(id: String): OutboxEntry? =
            groups.values.asSequence().flatten().firstOrNull { it.messageId == id }
    }
}

internal fun snapshot(rows: List<OutboxEntry>) = OutboxView.Ready(rows.groupBy { it.state })

internal class OutboxScreenState(private val engine: ScheduledOutbox, scope: CoroutineScope) {
    val view: StateFlow<OutboxView> = engine.observeEntries()
        .map<List<OutboxEntry>, OutboxView> { snapshot(it) }
        .catch { if (it is CancellationException) throw it else emit(OutboxView.ReadError) }
        .stateIn(scope, SharingStarted.WhileSubscribed(), OutboxView.Loading)

    // UI never removes the item optimistically. Recheck the observed row; DAO
    // checks the live row atomically if the worker claimed it in the meantime.
    suspend fun apply(id: String, action: RowAction) {
        val row = (view.value as? OutboxView.Ready)?.find(id) ?: return
        if (!row.permits(action)) return
        when (action) {
            RowAction.RETRY -> engine.retry(id)
            RowAction.CANCEL -> engine.cancel(id)
            RowAction.DISCARD -> engine.discard(id)
        }
    }
}
