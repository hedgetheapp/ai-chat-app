package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.session.CookieStore
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class ApiClientTest {
    private class MemoryStore : CookieStore {
        val values = mutableMapOf<String, Map<String, String>>()
        override suspend fun load(host: String) = values[host].orEmpty()
        override suspend fun save(host: String, cookies: Map<String, String>) { values[host] = cookies }
        override suspend fun clear(host: String) { values.remove(host) }
    }

    @Test fun authRoundTripAndLogout() {
        MockWebServer().use { server ->
            server.start()
            val base = server.url("/")
            val store = MemoryStore()
            val auth = AuthApi(ApiClient(base.toString(), store))
            val origin = base.toString().removeSuffix("/")
            server.enqueue(MockResponse().setBody("{}").addHeader("Set-Cookie", "sid=s1; Path=/"))
            server.enqueue(MockResponse().setBody("{}").addHeader("Set-Cookie", "other=ok; Path=/"))
            server.enqueue(MockResponse().setResponseCode(503).setBody("{}"))
            runBlocking {
                assertTrue(auth.signInEmail("fixture@example.invalid", "dummy") is ApiResult.Ok<*>)
                assertTrue(auth.getSession() is ApiResult.Ok<*>)
                assertEquals(mapOf("sid" to "s1", "other" to "ok"), store.load(base.host))
                assertEquals(ApiResult.Err(HttpKind.SERVER_ERROR, 503, "{}"), auth.signOut())
                assertTrue(store.load(base.host).isEmpty())
            }
            val signIn = checkNotNull(server.takeRequest(1, TimeUnit.SECONDS))
            assertEquals("/api/auth/sign-in/email", signIn.path)
            assertEquals(origin, signIn.getHeader("Origin"))
            assertEquals("application/json", signIn.getHeader("Accept"))
            assertEquals("application/json", signIn.getHeader("Content-Type"))
            assertEquals(buildJsonObject { put("email", "fixture@example.invalid"); put("password", "dummy") },
                Json.parseToJsonElement(signIn.body.readUtf8()))
            val session = checkNotNull(server.takeRequest(1, TimeUnit.SECONDS))
            assertEquals("/api/auth/get-session", session.path)
            assertNull(session.getHeader("Origin"))
            assertEquals("sid=s1", session.getHeader("Cookie"))
            val logout = checkNotNull(server.takeRequest(1, TimeUnit.SECONDS))
            assertEquals("/api/auth/sign-out", logout.path)
            assertEquals(origin, logout.getHeader("Origin"))
            assertEquals(0L, logout.bodySize)
            assertNull(logout.getHeader("Content-Type"))
        }
    }

    @Test fun badBodyDoesNotHideSessionExpirySideEffect() {
        MockWebServer().use { server ->
            server.start()
            val base = server.url("/")
            val store = MemoryStore()
            val client = ApiClient(base.toString(), store)
            server.enqueue(MockResponse().setResponseCode(401).setBody("not-json"))
            server.enqueue(MockResponse().setBody("null"))
            runBlocking {
                store.save(base.host, mapOf("sid" to "stale"))
                store.save("elsewhere.invalid", mapOf("sid" to "separate"))
                assertEquals(ApiResult.Err(HttpKind.UNKNOWN, 401, "not-json"), client.getJson("/expired"))
                assertTrue(store.load(base.host).isEmpty())
                assertEquals("separate", store.load("elsewhere.invalid")["sid"])
                assertEquals(ApiResult.Ok(JsonNull, 200), client.getJson("/valid-null"))
            }
        }
    }

    @Test fun scopedTransportDoesNotFollowRedirectAndAllWriteMethodsCarryOrigin() {
        MockWebServer().use { server -> MockWebServer().use { other ->
            server.start()
            other.start()
            val base = server.url("/")
            val origin = base.toString().removeSuffix("/")
            val client = ApiClient(base.toString(), MemoryStore())
            for (method in listOf("POST", "PUT", "PATCH", "DELETE")) {
                server.enqueue(MockResponse().setBody("{}"))
                val body = if (method == "DELETE") null else ByteArray(0).toRequestBody()
                client.okHttpClient.newCall(Request.Builder().url(base).method(method, body).build())
                    .execute().use { assertEquals(200, it.code) }
                assertEquals(origin, checkNotNull(server.takeRequest(1, TimeUnit.SECONDS)).getHeader("Origin"))
            }
            server.enqueue(MockResponse().setResponseCode(307).addHeader("Location", other.url("/x")).setBody("{}"))
            runBlocking {
                assertEquals(ApiResult.Err(HttpKind.UNKNOWN, 307, "{}"), client.postJson("/redirect", JsonNull))
                assertEquals(ApiResult.Err(HttpKind.UNKNOWN, -1, null), client.getJson(other.url("/x").toString()))
            }
            assertEquals(0, other.requestCount)
        } }
    }
}
