package dev.hedgetheapp.aichat.core.outbox

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class OutboxQuoteMigrationTest {
    // Literal v1 schema from the old two entities, not the v2 schema with the column removed at runtime.
    private val createV1 = """
        CREATE TABLE outbox_entry (
            enqueueSeq INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, messageId TEXT NOT NULL,
            conversationId TEXT NOT NULL, contentMd TEXT NOT NULL, recipientMemberId TEXT NOT NULL,
            jobType TEXT, targetDate TEXT, crossReferenceProjectId TEXT, enqueuedAt INTEGER NOT NULL,
            state TEXT NOT NULL, attemptCount INTEGER NOT NULL, lastAttemptAt INTEGER,
            lastError TEXT, acceptanceUnknown INTEGER NOT NULL, consecutiveTempFailures INTEGER NOT NULL,
            tempFailureStartedAt INTEGER, nextAttemptAt INTEGER, attemptAuthGeneration INTEGER
        )
    """.trimIndent()

    @Test fun opensV1WithProductionMigrationAndKeepsQueuedRetryAndGateRows() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        // This is the isolated Robolectric application's DB, never a device or production DB.
        val name = "ai_chat_app_outbox"
        context.deleteDatabase(name)
        val path = context.getDatabasePath(name)
        path.parentFile?.mkdirs()
        try {
            SQLiteDatabase.openOrCreateDatabase(path, null).use { old ->
                old.execSQL(createV1)
                old.execSQL("CREATE UNIQUE INDEX index_outbox_entry_messageId ON outbox_entry(messageId)")
                old.execSQL("""
                    CREATE TABLE outbox_gate (
                        id INTEGER NOT NULL PRIMARY KEY, authPaused INTEGER NOT NULL, loggedOut INTEGER NOT NULL,
                        authGeneration INTEGER NOT NULL, rateLimitUntil INTEGER NOT NULL, prolongedPaused INTEGER NOT NULL
                    )
                """.trimIndent())
                old.execSQL("""
                    INSERT INTO outbox_entry VALUES
                        (1,'unsent','c','草稿','m',NULL,NULL,NULL,100,'QUEUED',0,NULL,NULL,0,0,NULL,NULL,NULL),
                        (3,'retry','c','再送','m','chat','2026-12-29','p',200,'QUEUED',2,888,'RATE_LIMITED',1,2,800,999,7)
                """.trimIndent())
                old.execSQL("INSERT INTO outbox_gate VALUES (1,0,0,7,999,0)")
                old.version = 1
            }
            // Exercise the same builder and migration registration used in the app.
            val db = OutboxDatabase.open(context)
            try {
                val dao = db.outbox()
                val unsent = dao.find("unsent")!!
                val retry = dao.find("retry")!!
                assertEquals(listOf("m"), unsent.recipientIds())
                assertEquals(listOf("m"), retry.recipientIds())
                assertEquals(OutboxEntry(enqueueSeq = 1L, messageId = "unsent", conversationId = "c",
                    contentMd = "草稿", recipientMemberId = "m", jobType = null, targetDate = null,
                    recipientMemberIdsJson = unsent.recipientMemberIdsJson,
                    crossReferenceProjectId = null, enqueuedAt = 100L), unsent)
                assertEquals(OutboxEntry(enqueueSeq = 3L, messageId = "retry", conversationId = "c",
                    contentMd = "再送", recipientMemberId = "m", jobType = "chat", targetDate = "2026-12-29",
                    recipientMemberIdsJson = retry.recipientMemberIdsJson,
                    crossReferenceProjectId = "p", enqueuedAt = 200L, state = EntryState.QUEUED,
                    attemptCount = 2L, lastAttemptAt = 888L, lastError = "RATE_LIMITED", acceptanceUnknown = true,
                    consecutiveTempFailures = 2, tempFailureStartedAt = 800L, nextAttemptAt = 999L,
                    attemptAuthGeneration = 7L), dao.find("retry"))
                assertNull(dao.find("unsent")!!.quoteMessageId)
                assertNull(dao.find("retry")!!.quoteMessageId)
                // No gate loss or reset; old rows visibly remain and are the only entries.
                val sql = db.openHelper.readableDatabase
                sql.query("SELECT COUNT(*) FROM outbox_entry").use { c ->
                    assertTrue(c.moveToFirst()); assertEquals(2, c.getInt(0))
                }
                sql.query("SELECT id, authPaused, loggedOut, authGeneration, rateLimitUntil, prolongedPaused FROM outbox_gate").use { c ->
                    assertTrue(c.moveToFirst())
                    assertEquals(listOf(1L, 0L, 0L, 7L, 999L, 0L), (0..5).map(c::getLong))
                    assertFalse(c.moveToNext())
                }
                assertEquals(3, sql.version)
            } finally { db.close() }
        } finally { context.deleteDatabase(name) }
    }

    @Test fun enqueueClaimAndManualRetryPreserveDistinctQuoteIdsAndUnquotedNull() = runBlocking {
        val db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext<Context>(),
            OutboxDatabase::class.java).allowMainThreadQueries().build()
        val dao = db.outbox()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val engine = OutboxEngine(dao, MessageSender { error("drive DAO claims deterministically") }, scope)
        try {
            val ids = mutableListOf<String>()
            for (source in listOf("source-a", "source-b", null)) {
                // The same content/recipient must not cause quote ID to be lost, reused, or inferred.
                val id = engine.enqueue("c", NewMessageDraft("same", listOf("m"), quoteMessageId = source))
                ids += id
                val stored = dao.find(id)!!
                assertEquals(source, stored.quoteMessageId)
                assertEquals("same", stored.contentMd)
                val claim = dao.claim(100L)!!
                assertEquals(id, claim.messageId)
                assertEquals(source, claim.quoteMessageId)
                dao.settle(claim, SendOutcome.Failure(HttpKind.CONFLICT, false), 101L)
                assertEquals(EntryState.FAILED_PERMANENT, dao.find(id)!!.state)
                engine.retry(id)
                val retry = dao.claim(102L)!!
                assertEquals(id, retry.messageId)
                assertEquals(2L, retry.attemptCount)
                assertEquals(source, retry.quoteMessageId)
                dao.settle(retry, SendOutcome.Confirmed(id), 103L)
                assertNull(dao.find(id))
            }
            assertEquals(3, ids.distinct().size)
        } finally { engine.stop(); scope.cancel(); db.close() }
    }

    @Test fun opensV2WithProductionMigrationAndKeepsRecipientAndQuote() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val name = "ai_chat_app_outbox"
        context.deleteDatabase(name)
        val path = context.getDatabasePath(name)
        path.parentFile?.mkdirs()
        try {
            SQLiteDatabase.openOrCreateDatabase(path, null).use { old ->
                old.execSQL(createV1)
                old.execSQL("ALTER TABLE outbox_entry ADD COLUMN quoteMessageId TEXT")
                old.execSQL("CREATE UNIQUE INDEX index_outbox_entry_messageId ON outbox_entry(messageId)")
                old.execSQL("""
                    CREATE TABLE outbox_gate (
                        id INTEGER NOT NULL PRIMARY KEY, authPaused INTEGER NOT NULL, loggedOut INTEGER NOT NULL,
                        authGeneration INTEGER NOT NULL, rateLimitUntil INTEGER NOT NULL, prolongedPaused INTEGER NOT NULL
                    )
                """.trimIndent())
                old.execSQL("""
                    INSERT INTO outbox_entry VALUES
                        (1,'unsent','c','草稿','m1',NULL,NULL,NULL,100,'QUEUED',0,NULL,NULL,0,0,NULL,NULL,NULL,'source')
                """.trimIndent())
                old.version = 2
            }
            val db = OutboxDatabase.open(context)
            try {
                val stored = db.outbox().find("unsent")!!
                assertEquals("m1", stored.recipientMemberId)
                assertEquals(listOf("m1"), stored.recipientIds())
                assertEquals("source", stored.quoteMessageId)
                assertEquals(3, db.openHelper.readableDatabase.version)
            } finally { db.close() }
        } finally { context.deleteDatabase(name) }
    }
}
