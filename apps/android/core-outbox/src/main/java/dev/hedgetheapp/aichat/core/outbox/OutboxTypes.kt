package dev.hedgetheapp.aichat.core.outbox

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey
import dev.hedgetheapp.aichat.core.network.HttpKind

// The draft permits multiple recipients, in delivery order.
data class NewMessageDraft(
    val contentMd: String,
    val recipientMemberIds: List<String>,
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
    val recipientMemberIdsJson: String,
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

fun encodeRecipientIds(ids: List<String>): String = buildString {
    append('[')
    ids.forEachIndexed { index, id ->
        if (index > 0) append(',')
        append('"')
        for (c in id) {
            when {
                c == '"' -> append("\\\"")
                c == '\\' -> append("\\\\")
                c < ' ' -> append("\\u").append(c.code.toString(16).padStart(4, '0'))
                else -> append(c)
            }
        }
        append('"')
    }
    append(']')
}

fun decodeRecipientIds(json: String?, fallback: String): List<String> {
    if (json == null) return listOf(fallback)
    var index = 0

    fun skipWhitespace() {
        while (index < json.length && json[index] in " \t\n\r") index++
    }

    fun parseString(): String? {
        if (index >= json.length || json[index] != '"') return null
        index++
        val out = StringBuilder()
        while (index < json.length) {
            val c = json[index++]
            when {
                c == '"' -> return out.toString()
                c == '\\' -> {
                    if (index >= json.length) return null
                    when (json[index++]) {
                        '"' -> out.append('"')
                        '\\' -> out.append('\\')
                        '/' -> out.append('/')
                        'b' -> out.append('\b')
                        'f' -> out.append('\u000C')
                        'n' -> out.append('\n')
                        'r' -> out.append('\r')
                        't' -> out.append('\t')
                        'u' -> {
                            if (index + 4 > json.length) return null
                            var code = 0
                            repeat(4) {
                                val hex = json[index++]
                                val digit = when (hex) {
                                    in '0'..'9' -> hex - '0'
                                    in 'a'..'f' -> hex - 'a' + 10
                                    in 'A'..'F' -> hex - 'A' + 10
                                    else -> return null
                                }
                                code = (code shl 4) or digit
                            }
                            out.append(code.toChar())
                        }
                        else -> return null
                    }
                }
                c < ' ' -> return null
                else -> out.append(c)
            }
        }
        return null
    }

    skipWhitespace()
    if (index >= json.length || json[index] != '[') return listOf(fallback)
    index++
    skipWhitespace()
    val result = mutableListOf<String>()
    if (index < json.length && json[index] == ']') {
        index++
    } else {
        while (true) {
            skipWhitespace()
            result.add(parseString() ?: return listOf(fallback))
            skipWhitespace()
            if (index >= json.length) return listOf(fallback)
            when (json[index++]) {
                ',' -> continue
                ']' -> break
                else -> return listOf(fallback)
            }
        }
    }
    skipWhitespace()
    return if (index == json.length && result.isNotEmpty()) result else listOf(fallback)
}

fun OutboxEntry.recipientIds(): List<String> = decodeRecipientIds(recipientMemberIdsJson, recipientMemberId)
