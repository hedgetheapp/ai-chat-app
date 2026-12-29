package dev.hedgetheapp.aichat.ui.notes

import dev.hedgetheapp.aichat.core.network.ApiClient
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.session.AtomicCookieStore
import dev.hedgetheapp.aichat.core.session.StoredCookie
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Required 24: an AI proposal can carry a placeholder document id such
 * as "." or "..". Resolving its name must degrade to the fallback
 * display, never throw out of NotesApi.segment into the conversation
 * screen.
 */
class NoteIdValidationTest {

    private class MemoryStore : AtomicCookieStore() {
        override suspend fun readRecords(host: String): List<StoredCookie> = emptyList()
        override suspend fun writeRecords(host: String, cookies: List<StoredCookie>) = Unit
    }

    @Test
    fun fetchableNoteIdRejectsPathSegments() {
        assertFalse(isFetchableNoteId("."))
        assertFalse(isFetchableNoteId(".."))
        assertFalse(isFetchableNoteId(""))
        assertFalse(isFetchableNoteId("   "))
        assertTrue(isFetchableNoteId("01a2c13e-5f00-7000-8000-000000000001"))
        assertTrue(isFetchableNoteId("doc-1"))
    }

    @Test
    fun detailOfInvalidIdReturnsErrorInsteadOfThrowing() {
        // The base URL is never contacted for an invalid id: detail()
        // must return an Err for "." / ".." rather than the
        // IllegalArgumentException segment() would throw.
        val api = NotesApi(ApiClient("http://127.0.0.1:9/", MemoryStore()))
        runBlocking {
            for (bad in listOf(".", "..", "")) {
                val result = api.detail(bad)
                assertTrue("expected Err for '$bad'", result is ApiResult.Err)
            }
        }
    }
}
