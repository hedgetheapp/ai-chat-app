package dev.hedgetheapp.aichat.core.outbox

import androidx.room.*
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.coroutines.flow.Flow

@Dao
abstract class OutboxDao {
    @Insert(onConflict = OnConflictStrategy.ABORT)
    abstract suspend fun insertNew(entry: OutboxEntry)
    @Update protected abstract suspend fun updateRow(entry: OutboxEntry)
    @Query("SELECT * FROM outbox_entry WHERE messageId=:id") abstract suspend fun find(id: String): OutboxEntry?
    @Query("SELECT * FROM outbox_entry ORDER BY enqueueSeq") abstract fun observe(): Flow<List<OutboxEntry>>
    @Query("SELECT * FROM outbox_gate WHERE id=1") protected abstract suspend fun readGate(): OutboxGate?
    // Observe gate-only changes, including relogin/resume without entry changes.
    @Query("SELECT * FROM outbox_gate WHERE id=1") abstract fun observeWorkGate(): Flow<OutboxGate?>
    // Same initial generation as claim(); the read never creates or updates the gate.
    suspend fun currentAuthGeneration(): Long = (readGate() ?: OutboxGate()).authGeneration
    @Insert(onConflict = OnConflictStrategy.REPLACE) protected abstract suspend fun putGate(gate: OutboxGate)
    @Query("SELECT * FROM outbox_entry WHERE state='QUEUED' ORDER BY enqueueSeq LIMIT 1")
    protected abstract suspend fun head(): OutboxEntry?

    // Only called under the process-wide sender mutex, after the previous
    // send coroutine (including cancellation/unwind) has actually returned.
    @Query("UPDATE outbox_entry SET state='QUEUED', acceptanceUnknown=1, lastError='leader_takeover', nextAttemptAt=NULL WHERE state='SENDING'")
    abstract suspend fun recoverOrphans(): Int

    @Transaction open suspend fun claim(now: Long): OutboxEntry? {
        val gate = readGate() ?: OutboxGate()
        if (gate.loggedOut || gate.authPaused || gate.prolongedPaused || gate.rateLimitUntil > now) return null
        val row = head() ?: return null
        if ((row.nextAttemptAt ?: 0L) > now) return null
        val claimed = row.copy(state = EntryState.SENDING, attemptCount = row.attemptCount + 1,
            lastAttemptAt = now, attemptAuthGeneration = gate.authGeneration, nextAttemptAt = null)
        updateRow(claimed)
        return claimed
    }

    @Query("DELETE FROM outbox_entry WHERE messageId=:id AND attemptCount=:attempt AND state='SENDING'")
    protected abstract suspend fun deleteConfirmed(id: String, attempt: Long): Int
    @Transaction open suspend fun settle(row: OutboxEntry, outcome: SendOutcome, now: Long) {
        val live = find(row.messageId) ?: return
        if (live.state != EntryState.SENDING || live.attemptCount != row.attemptCount) return
        if (outcome is SendOutcome.Confirmed && outcome.serverMessageId == live.messageId) {
            check(deleteConfirmed(live.messageId, live.attemptCount) == 1)
            return
        }
        val f = outcome as? SendOutcome.Failure
        val kind = f?.kind ?: HttpKind.UNKNOWN
        val err = if (f == null) "invalid_ack" else kind.name
        val uncertain = live.acceptanceUnknown || kind == HttpKind.UNKNOWN || kind == HttpKind.SERVER_ERROR
        var gate = readGate() ?: OutboxGate()
        if (kind == HttpKind.AUTH_REQUIRED) {
            // A late old-session 401 must not re-pause a newer login.
            val pause = live.attemptAuthGeneration == gate.authGeneration
            if (pause) putGate(gate.copy(authPaused = true))
            updateRow(live.copy(state = if (pause) EntryState.PAUSED_AUTH else EntryState.QUEUED,
                lastError = err, acceptanceUnknown = uncertain, nextAttemptAt = null))
            return
        }
        val temporary = f == null || f.retryable
        if (!temporary) {
            updateRow(live.copy(state = EntryState.FAILED_PERMANENT, lastError = err,
                acceptanceUnknown = uncertain, nextAttemptAt = null))
            return
        }
        val count = (live.consecutiveTempFailures + 1).coerceAtMost(1000)
        val since = live.tempFailureStartedAt ?: now
        val next = now + minOf(30_000L, 1_000L shl (count - 1).coerceAtMost(20))
        if (kind == HttpKind.RATE_LIMITED) gate = gate.copy(rateLimitUntil = maxOf(gate.rateLimitUntil, next))
        if (now - since >= 600_000L) gate = gate.copy(prolongedPaused = true)
        putGate(gate)
        updateRow(live.copy(state = EntryState.QUEUED, lastError = err, acceptanceUnknown = uncertain,
            consecutiveTempFailures = count, tempFailureStartedAt = since, nextAttemptAt = next))
    }

    // Cancel only before any send started. Explicit discard also accepts a
    // definite permanent rejection, never an ambiguous/active delivery.
    @Query("DELETE FROM outbox_entry WHERE messageId=:id AND state='QUEUED' AND attemptCount=0")
    abstract suspend fun cancelUnsent(id: String): Int
    @Query("DELETE FROM outbox_entry WHERE messageId=:id AND ((state='QUEUED' AND attemptCount=0) OR (state='FAILED_PERMANENT' AND acceptanceUnknown=0))")
    abstract suspend fun discardEligible(id: String): Int

    @Transaction open suspend fun manualRetry(id: String) {
        val row = find(id) ?: return
        if (row.state !in setOf(EntryState.QUEUED, EntryState.FAILED_PERMANENT)) return
        // Retry is not evidence of a new login, nor permission to skip 429.
        updateRow(row.copy(state = EntryState.QUEUED,
            nextAttemptAt = if (row.lastError == HttpKind.RATE_LIMITED.name) row.nextAttemptAt else null,
            consecutiveTempFailures = 0, tempFailureStartedAt = null))
        // Prolonged pause must be resumed explicitly, independently of auth.
    }
    @Transaction open suspend fun logout() {
        putGate((readGate() ?: OutboxGate()).copy(loggedOut = true))
    }
    @Query("UPDATE outbox_entry SET state='QUEUED', attemptAuthGeneration=NULL, nextAttemptAt=NULL WHERE state='PAUSED_AUTH'")
    protected abstract suspend fun requeuePaused()
    @Transaction open suspend fun relogin() {
        val old = readGate() ?: OutboxGate()
        putGate(old.copy(authPaused = false, loggedOut = false, authGeneration = old.authGeneration + 1))
        requeuePaused()
    }
    @Query("UPDATE outbox_entry SET consecutiveTempFailures=0, tempFailureStartedAt=NULL, nextAttemptAt=CASE WHEN lastError='RATE_LIMITED' THEN nextAttemptAt ELSE NULL END WHERE state='QUEUED'")
    protected abstract suspend fun clearFailureSeries()
    @Transaction open suspend fun resumeProlonged() {
        putGate((readGate() ?: OutboxGate()).copy(prolongedPaused = false))
        clearFailureSeries()
    }
}

// Add only a nullable payload column: old rows remain intact (NULL = no quotation).
internal val OUTBOX_MIGRATION_1_2 = object : Migration(1, 2) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE outbox_entry ADD COLUMN quoteMessageId TEXT")
    }
}

// Add the multi-recipient JSON column and backfill it from the legacy single recipient.
// The backfill runs in Kotlin (not json_array) so it works on SQLite builds without JSON1.
internal val OUTBOX_MIGRATION_2_3 = object : Migration(2, 3) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE outbox_entry ADD COLUMN recipientMemberIdsJson TEXT NOT NULL DEFAULT '[]'")
        val updates = mutableListOf<Pair<String, String>>()
        db.query("SELECT messageId, recipientMemberId FROM outbox_entry").use { cursor ->
            while (cursor.moveToNext()) {
                updates += cursor.getString(0) to encodeRecipientIds(listOf(cursor.getString(1)))
            }
        }
        for ((messageId, json) in updates) {
            db.execSQL(
                "UPDATE outbox_entry SET recipientMemberIdsJson = ? WHERE messageId = ?",
                arrayOf<Any>(json, messageId),
            )
        }
    }
}

@Database(entities = [OutboxEntry::class, OutboxGate::class], version = 3, exportSchema = false)
abstract class OutboxDatabase : RoomDatabase() {
    abstract fun outbox(): OutboxDao
    companion object {
        // Application owns this RoomDatabase; do not recreate/clear on stop.
        fun open(context: android.content.Context): OutboxDatabase =
            Room.databaseBuilder(context.applicationContext, OutboxDatabase::class.java, "ai_chat_app_outbox")
                .addMigrations(OUTBOX_MIGRATION_1_2, OUTBOX_MIGRATION_2_3)
                .build()
    }
}
