package dev.hedgetheapp.aichat.core.outbox

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey
import dev.hedgetheapp.aichat.core.network.HttpKind

// The web draft permits exactly one recipient, not an arbitrary mutable list.
data class NewMessageDraft(
    val contentMd: String,
    val recipientMemberId: String,
    val jobType: String? = null,
    val targetDate: String? = null,
    val crossReferenceProjectId: String? = null,
    val quoteMessageId: String? = null,
)

enum class EntryState { QUEUED, SENDING, PAUSED_AUTH, FAILED_PERMANENT }

// Flatten the immutable wire payload in the row. Neither claim nor retry writes
// any of these fields. MessageSender must POST messageId as request.message_id.
@Entity(tableName = "outbox_entry", indices = [Index(value = ["messageId"], unique = true)])
data class OutboxEntry(
    @PrimaryKey(autoGenerate = true) val enqueueSeq: Long = 0L,
    val messageId: String,
    val conversationId: String,
    val contentMd: String,
    val recipientMemberId: String,
    val jobType: String?,
    val targetDate: String?,
    val crossReferenceProjectId: String?,
    val enqueuedAt: Long,
    val state: EntryState = EntryState.QUEUED,
    val attemptCount: Long = 0,
    val lastAttemptAt: Long? = null,
    val lastError: String? = null,
    val acceptanceUnknown: Boolean = false,
    val consecutiveTempFailures: Int = 0,
    val tempFailureStartedAt: Long? = null,
    val nextAttemptAt: Long? = null,
    val attemptAuthGeneration: Long? = null,
    val quoteMessageId: String? = null,
)

@Entity(tableName = "outbox_gate")
data class OutboxGate(
    @PrimaryKey val id: Int = 1,
    val authPaused: Boolean = false,
    val loggedOut: Boolean = false,
    val authGeneration: Long = 1,
    val rateLimitUntil: Long = 0,
    val prolongedPaused: Boolean = false,
)

fun interface MessageSender {
    suspend fun send(entry: OutboxEntry): SendOutcome
}

sealed interface SendOutcome {
    // Return this only after the server confirmed THIS exact message ID.
    data class Confirmed(val serverMessageId: String) : SendOutcome
    data class Failure(val kind: HttpKind, val retryable: Boolean) : SendOutcome
}
