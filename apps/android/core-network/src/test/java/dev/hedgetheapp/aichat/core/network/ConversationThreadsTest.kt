package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.session.AtomicCookieStore
import dev.hedgetheapp.aichat.core.session.StoredCookie
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Test

class ConversationThreadsTest {
    private class MemoryStore : AtomicCookieStore() {
        private val rows = mutableMapOf<String, List<StoredCookie>>()
        override suspend fun readRecords(host: String) = rows[host].orEmpty()
        override suspend fun writeRecords(host: String, cookies: List<StoredCookie>) {
            rows[host] = cookies.toList()
        }
    }

    @Test fun threadsReadsChildrenUsingParentFilter() {
        MockWebServer().use { server ->
            server.start()
            val api = ConversationApi(ApiClient(server.url("/").toString(), MemoryStore()))
            val child = """
                {
                  "id": "thread-1", "scope_type": "thread", "project_id": null,
                  "parent_conversation_id": "parent-1", "root_message_id": "msg-1",
                  "title": "First thread", "reply_count": 0, "last_server_seq": 0,
                  "last_turn_seq": 0, "last_message_at": null, "is_archived": 0,
                  "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z"
                }
            """.trimIndent()
            server.enqueue(MockResponse().setBody("""{"conversations": [$child], "items": [$child]}"""))

            val result = runBlocking { api.threads("parent-1") }
            val request = checkNotNull(server.takeRequest(1, TimeUnit.SECONDS))
            assertEquals("GET", request.method)
            assertEquals("/api/v1/conversations?parent_conversation_id=parent-1", request.path)
            when (result) {
                is ApiResult.Ok -> {
                    assertEquals(200, result.status)
                    assertEquals(listOf("thread-1"), result.value.threads.map { it.id })
                }
                is ApiResult.Err -> throw AssertionError("Expected threads, got HTTP ${result.status}")
            }
            assertEquals(1, server.requestCount)
        }
    }

    @Test fun threadsKeepsHttpFailure() {
        MockWebServer().use { server ->
            server.start()
            val api = ConversationApi(ApiClient(server.url("/").toString(), MemoryStore()))
            server.enqueue(MockResponse().setResponseCode(503).setBody("{}"))
            assertEquals(ApiResult.Err(HttpKind.SERVER_ERROR, 503, "{}"),
                runBlocking { api.threads("parent-1") })
        }
    }
}
