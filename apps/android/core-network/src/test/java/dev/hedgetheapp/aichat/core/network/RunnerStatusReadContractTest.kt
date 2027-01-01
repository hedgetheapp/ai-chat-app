package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.session.AtomicCookieStore
import dev.hedgetheapp.aichat.core.session.StoredCookie
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.*
import org.junit.Test

/** Freeze the existing transport distinction consumed by the Android header; no real VM called. */
class RunnerStatusReadContractTest {
    private class Store : AtomicCookieStore() {
        private val rows = mutableMapOf<String, List<StoredCookie>>()
        override suspend fun readRecords(host: String) = rows[host].orEmpty()
        override suspend fun writeRecords(host: String, cookies: List<StoredCookie>) {
            rows[host] = cookies.toList()
        }
    }

    private val path = "/api/v1/runner/status"
    private fun vmBody() = """{"judged_at":"2026-01-01T00:00:00Z","online_window_sec":150,"runners":[]}"""

    private fun read(response: MockResponse): ApiResult<kotlinx.serialization.json.JsonElement> =
        MockWebServer().use { server ->
            server.start()
            server.enqueue(response)
            val client = ApiClient(server.url("/").toString(), Store())
            runBlocking { client.getJson(path) }
        }

    @Test fun successHeadersButBodyTransportFailsHaveNoCompleteRawBody() {
        // MockWebServer sends the response head with Content-Length, then shuts the socket
        // midway through its body. OkHttp cannot return a completed response.body.string().
        val result = read(MockResponse().setResponseCode(200)
            .setBody(vmBody() + " ".repeat(8192))
            .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY)) as ApiResult.Err
        assertEquals(HttpKind.UNKNOWN, result.kind)
        assertEquals(200, result.status)
        assertNull(result.rawBody)
        assertFalse(result.cookiePersistenceFailed)
    }

    @Test fun completelyReadInvalidOrEmptyJsonKeepsRawBodyEvenWhenEmpty() {
        for (body in listOf("{", "")) {
            val result = read(MockResponse().setResponseCode(200).setBody(body)) as ApiResult.Err
            assertEquals(HttpKind.UNKNOWN, result.kind)
            assertEquals(200, result.status)
            assertEquals(body, result.rawBody)
            assertFalse(result.cookiePersistenceFailed)
        }
        assertTrue(read(MockResponse().setResponseCode(200).setBody(vmBody())) is ApiResult.Ok<*>)
    }

    @Test fun responseHeadStillDetermines404And401() {
        val absent = read(MockResponse().setResponseCode(404).setBody("{}")) as ApiResult.Err
        assertEquals(HttpKind.NOT_FOUND, absent.kind)
        val unauthorized = read(MockResponse().setResponseCode(401).setBody(" ".repeat(8192))
            .setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY)) as ApiResult.Err
        assertEquals(401, unauthorized.status)
        assertEquals(HttpKind.AUTH_REQUIRED, unauthorized.kind)
    }
}
