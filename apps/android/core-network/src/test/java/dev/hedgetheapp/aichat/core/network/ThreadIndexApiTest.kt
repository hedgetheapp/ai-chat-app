package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.model.ThreadIndex
import dev.hedgetheapp.aichat.core.session.AtomicCookieStore
import dev.hedgetheapp.aichat.core.session.StoredCookie
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class ThreadIndexApiTest {

    private class MemoryStore : AtomicCookieStore() {
        private val rows = mutableMapOf<String, List<StoredCookie>>()
        override suspend fun readRecords(host: String) = rows[host].orEmpty()
        override suspend fun writeRecords(host: String, cookies: List<StoredCookie>) {
            rows[host] = cookies.toList()
        }
    }

    @Test
    fun indexParsesItemsAndUsesThreadIndexView() {
        MockWebServer().use { server ->
            server.start()
            val api = ThreadIndexApi(ApiClient(server.url("/").toString(), MemoryStore()))
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setBody(
                        """
                        {
                          "version": 1,
                          "as_of": "2026-12-29T03:00:00Z",
                          "items": [
                            {
                              "id": "thread-1",
                              "parent_id": "conv-1",
                              "root_id": "msg-1",
                              "title": "First thread",
                              "project_id": "proj-1",
                              "project_name": "Project One",
                              "is_archived": 0,
                              "replies": 3,
                              "updated": "2026-12-29T02:00:00Z",
                              "excerpt": "hello",
                              "sender_type": "ai_member",
                              "sender_member_id": "member-1",
                              "started_at": null,
                              "state": "running",
                              "actors": ["user", "member:member-1"]
                            },
                            {
                              "id": "thread-2",
                              "parent_id": "main-1",
                              "root_id": "msg-9",
                              "title": "",
                              "project_id": null,
                              "project_name": null,
                              "is_archived": 1,
                              "replies": 0,
                              "updated": "2026-12-28T02:00:00Z",
                              "excerpt": null,
                              "sender_type": null,
                              "sender_member_id": null,
                              "started_at": null,
                              "state": "complete",
                              "actors": []
                            }
                          ]
                        }
                        """.trimIndent()
                    )
            )

            val result = runBlocking { api.index() }
            val request = checkNotNull(server.takeRequest(1, TimeUnit.SECONDS))

            assertEquals("GET", request.method)
            assertEquals("/api/v1/conversations?view=thread-index-v1", request.path)

            assertTrue(result is ApiResult.Ok)
            val ok = result as ApiResult.Ok<ThreadIndex>
            assertEquals(200, ok.status)

            val index = ok.value
            assertEquals(1, index.version)
            assertEquals("2026-12-29T03:00:00Z", index.as_of)
            assertEquals(2, index.items.size)

            val first = index.items[0]
            assertEquals("thread-1", first.id)
            assertEquals("conv-1", first.parent_id)
            assertEquals("msg-1", first.root_id)
            assertEquals("First thread", first.title)
            assertEquals("proj-1", first.project_id)
            assertEquals("Project One", first.project_name)
            assertEquals(0, first.is_archived)
            assertEquals(3L, first.replies)
            assertEquals("2026-12-29T02:00:00Z", first.updated)
            assertEquals("hello", first.excerpt)
            assertEquals("ai_member", first.sender_type)
            assertEquals("member-1", first.sender_member_id)
            assertNull(first.started_at)
            assertEquals("running", first.state)
            assertEquals(listOf("user", "member:member-1"), first.actors)

            val second = index.items[1]
            assertEquals("thread-2", second.id)
            assertEquals("main-1", second.parent_id)
            assertEquals("msg-9", second.root_id)
            assertEquals("", second.title)
            assertNull(second.project_id)
            assertNull(second.project_name)
            assertEquals(1, second.is_archived)
            assertEquals(0L, second.replies)
            assertEquals("2026-12-28T02:00:00Z", second.updated)
            assertNull(second.excerpt)
            assertNull(second.sender_type)
            assertNull(second.sender_member_id)
            assertNull(second.started_at)
            assertEquals("complete", second.state)
            assertTrue(second.actors.isEmpty())
        }
    }

    @Test
    fun indexKeepsHttpFailure() {
        MockWebServer().use { server ->
            server.start()
            val api = ThreadIndexApi(ApiClient(server.url("/").toString(), MemoryStore()))
            server.enqueue(MockResponse().setResponseCode(422).setBody("{}"))

            val result = runBlocking { api.index() }

            assertTrue(result is ApiResult.Err)
            val err = result as ApiResult.Err
            assertEquals(422, err.status)
        }
    }

    @Test
    fun indexRejectsUnknownState() {
        MockWebServer().use { server ->
            server.start()
            val api = ThreadIndexApi(ApiClient(server.url("/").toString(), MemoryStore()))
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setBody(
                        """{"version":1,"as_of":"2026-12-29T03:00:00Z","items":[${itemJson("thread-1", "bogus")}]}"""
                    )
            )

            val result = runBlocking { api.index() }

            assertTrue(result is ApiResult.Err)
            val err = result as ApiResult.Err
            assertEquals(HttpKind.UNKNOWN, err.kind)
            assertEquals(200, err.status)
        }
    }

    @Test
    fun indexRejectsDuplicateIds() {
        MockWebServer().use { server ->
            server.start()
            val api = ThreadIndexApi(ApiClient(server.url("/").toString(), MemoryStore()))
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setBody(
                        """{"version":1,"as_of":"2026-12-29T03:00:00Z","items":[${itemJson("thread-1", "complete")},${itemJson("thread-1", "complete")}]}"""
                    )
            )

            val result = runBlocking { api.index() }

            assertTrue(result is ApiResult.Err)
            val err = result as ApiResult.Err
            assertEquals(HttpKind.UNKNOWN, err.kind)
            assertEquals(200, err.status)
        }
    }

    private fun itemJson(id: String, state: String): String =
        """
        {
          "id": "$id",
          "parent_id": "conv-1",
          "root_id": "msg-1",
          "title": "T",
          "project_id": null,
          "project_name": null,
          "is_archived": 0,
          "replies": 0,
          "updated": "2026-12-29T02:00:00Z",
          "excerpt": null,
          "sender_type": null,
          "sender_member_id": null,
          "started_at": null,
          "state": "$state",
          "actors": []
        }
        """.trimIndent()
}
