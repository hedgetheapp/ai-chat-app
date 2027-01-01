package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.session.*
import java.io.IOException
import java.util.concurrent.CountDownLatch
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.launch
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.RecordedRequest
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
    private class MemoryStore : AtomicCookieStore() {
        private val rows = mutableMapOf<String, List<StoredCookie>>()
        var rejectWrite: (List<StoredCookie>) -> Boolean = { false }
        fun persisted(host: String) = rows[host].orEmpty()
        override suspend fun readRecords(host: String) = persisted(host)
        override suspend fun writeRecords(host: String, cookies: List<StoredCookie>) {
            if (rejectWrite(cookies)) throw IOException("synthetic store write rejected")
            rows[host] = cookies.toList()
        }
        suspend fun values(host: String) = begin(host).cookies.associate { it.name to it.value }
        suspend fun seed(host: String, name: String, value: String) {
            receive(begin(host), 200, listOf(StoredCookie(name, value, "/", Long.MAX_VALUE,
                false, false, false)), 0L)
        }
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
                assertEquals(mapOf("sid" to "s1", "other" to "ok"), store.values(base.host))
                assertEquals(ApiResult.Err(HttpKind.SERVER_ERROR, 503, "{}"), auth.signOut())
                assertTrue(store.values(base.host).isEmpty())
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
                store.seed(base.host, "sid", "stale")
                store.seed("elsewhere.invalid", "sid", "separate")
                assertEquals(ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, "not-json"), client.getJson("/expired"))
                assertTrue(store.values(base.host).isEmpty())
                assertEquals("separate", store.values("elsewhere.invalid")["sid"])
                assertEquals(ApiResult.Ok(JsonNull, 200), client.getJson("/valid-null"))
            }
        }
    }

    @Test fun failed401DeletionKeepsAuthStopAndNeverResendsTheOldCookie() {
        MockWebServer().use { server ->
            server.start()
            val base = server.url("/")
            val store = MemoryStore()
            val client = ApiClient(base.toString(), store)
            server.enqueue(MockResponse().setResponseCode(401).setBody("not-json")
                .addHeader("Set-Cookie", "sid=ignored; Path=/"))
            server.enqueue(MockResponse().setBody("{}"))
            runBlocking {
                store.seed(base.host, "sid", "old")
                try {
                    store.rejectWrite = { it.isEmpty() }
                    assertEquals(ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, "not-json",
                        cookiePersistenceFailed = true), client.getJson("/expired"))
                    // Failure really left the old record on fake disk, but begin() cannot expose it.
                    assertEquals("old", store.persisted(base.host).single().value)
                    assertTrue(store.begin(base.host).cookies.isEmpty())
                    assertTrue(client.getJson("/next") is ApiResult.Ok<*>)
                    assertEquals("sid=old", checkNotNull(server.takeRequest(1, TimeUnit.SECONDS)).getHeader("Cookie"))
                    assertNull(checkNotNull(server.takeRequest(1, TimeUnit.SECONDS)).getHeader("Cookie"))
                } finally {
                    store.rejectWrite = { false }
                    store.clear(base.host)
                }
            }
        }
    }

    // Observe RealWebSocket's actual onFailure, not a reconstructed Response or ApiResult.
    @Test fun rawHandshakePreservesOnlyAnObservedAuthRefusalAcrossAFailedWrite() {
        for (status in listOf(401, 403, 503, null)) {
            MockWebServer().use { server ->
                server.start()
                val base = server.url("/")
                val store = MemoryStore()
                val client = ApiClient(base.toString(), store)
                val failedWrites = java.util.concurrent.atomic.AtomicInteger()
                val outcome = java.util.concurrent.CompletableFuture<Int?>()
                runBlocking { store.clear(base.host); store.seed(base.host, "sid", "old") }
                try {
                    store.rejectWrite = { failedWrites.incrementAndGet(); true }
                    if (status == null) {
                        server.dispatcher = object : Dispatcher() {
                            override fun dispatch(request: RecordedRequest) = MockResponse()
                                .setSocketPolicy(okhttp3.mockwebserver.SocketPolicy.DISCONNECT_AFTER_REQUEST)
                        }
                    } else server.enqueue(MockResponse().setResponseCode(status)
                        .addHeader("Set-Cookie", "sid=ignored; Path=/"))
                    val ws = client.okHttpClient.newWebSocket(
                        Request.Builder().url(server.url("/api/v1/web-sync/ws")).build(),
                        object : okhttp3.WebSocketListener() {
                            override fun onOpen(webSocket: okhttp3.WebSocket, response: okhttp3.Response) {
                                outcome.completeExceptionally(AssertionError("unexpected upgrade"))
                            }
                            override fun onFailure(webSocket: okhttp3.WebSocket, t: Throwable,
                                                   response: okhttp3.Response?) {
                                outcome.complete(response?.code)
                            }
                        })
                    try {
                        val actual = outcome.get(5, TimeUnit.SECONDS)
                        assertEquals(if (status == 401 || status == 403) status else null, actual)
                        val request = checkNotNull(server.takeRequest(1, TimeUnit.SECONDS))
                        assertEquals("websocket", request.getHeader("Upgrade"))
                        assertEquals("sid=old", request.getHeader("Cookie"))
                        assertEquals(if (status == null) 0 else 1, failedWrites.get())
                        if (status != null) {
                            assertEquals("old", store.persisted(base.host).single().value)
                            runBlocking { assertTrue(store.begin(base.host).cookies.isEmpty()) }
                        }
                    } finally { ws.cancel() }
                } finally {
                    store.rejectWrite = { false }
                    runBlocking { store.clear(base.host) }
                }
            }
        }
    }

    @Test fun ordinaryRawGetStillFailsClosedOnAnUnpersisted401() {
        MockWebServer().use { server ->
            server.start()
            val base = server.url("/")
            val store = MemoryStore()
            val client = ApiClient(base.toString(), store)
            runBlocking { store.clear(base.host); store.seed(base.host, "sid", "old") }
            try {
                store.rejectWrite = { it.isEmpty() }
                server.enqueue(MockResponse().setResponseCode(401))
                try {
                    client.okHttpClient.newCall(Request.Builder().url(base).build()).execute().use {
                        fail("an ordinary unbound GET must not return a response on failed deletion")
                    }
                } catch (expected: IOException) {
                    assertEquals("synthetic store write rejected", expected.message)
                }
                runBlocking { assertTrue(store.begin(base.host).cookies.isEmpty()) }
            } finally {
                store.rejectWrite = { false }
                runBlocking { store.clear(base.host) }
            }
        }
    }

    @Test fun failedCookieWritePreserves429AndDoesNotCommitA2xxSignIn() {
        MockWebServer().use { server ->
            server.start()
            val base = server.url("/")
            val store = MemoryStore()
            val client = ApiClient(base.toString(), store)
            server.enqueue(MockResponse().setResponseCode(429).setBody("busy")
                .addHeader("Set-Cookie", "limit=fixture; Path=/"))
            server.enqueue(MockResponse().setBody("{}").addHeader("Set-Cookie", "sid=new; Path=/"))
            runBlocking {
                try {
                    // Let sign-in begin() clear disk; fail the *response* write, not the request.
                    store.rejectWrite = { it.isNotEmpty() }
                    assertEquals(ApiResult.Err(HttpKind.RATE_LIMITED, 429, "busy",
                        cookiePersistenceFailed = true), client.getJson("/limited"))
                    assertEquals(ApiResult.Err(HttpKind.UNKNOWN, 200, null, cookiePersistenceFailed = true),
                        client.postJson("/api/auth/sign-in/email", null))
                    assertEquals(2, server.requestCount)
                    assertTrue(store.begin(base.host).cookies.isEmpty())
                } finally {
                    store.rejectWrite = { false }
                    store.clear(base.host)
                }
            }
        }
    }

    @Test fun ordinary401And429NeedNeitherJsonNorABody() {
        MockWebServer().use { server ->
            server.start()
            val client = ApiClient(server.url("/").toString(), MemoryStore())
            runBlocking {
                for ((status, kind) in listOf(401 to HttpKind.AUTH_REQUIRED, 429 to HttpKind.RATE_LIMITED)) {
                    for (body in listOf("", "not-json")) {
                        server.enqueue(MockResponse().setResponseCode(status).setBody(body))
                        assertEquals(ApiResult.Err(kind, status, body, cookiePersistenceFailed = false),
                            client.getJson("/status"))
                    }
                }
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

    // A latch gates response HEADERS, not the body: cookie changes and finally must run late.
    private fun race(oldLogout: Boolean, laterLogout: Boolean, oldCode: Int) {
        MockWebServer().use { server ->
            val entered = CountDownLatch(1)
            val release = CountDownLatch(1)
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path
                    if (path == "/delayed" || (oldLogout && path == "/api/auth/sign-out")) {
                        entered.countDown()
                        if (!release.await(10, TimeUnit.SECONDS)) return MockResponse().setResponseCode(500)
                        return MockResponse().setResponseCode(oldCode).setBody("{}")
                            .addHeader("Set-Cookie", "sid=late; Path=/")
                    }
                    if (path == "/api/auth/sign-in/email") return MockResponse().setBody("{}")
                        .addHeader("Set-Cookie", "sid=fresh; Path=/")
                    return MockResponse().setResponseCode(204)
                }
            }
            server.start()
            val base = server.url("/")
            val store = MemoryStore()
            val client = ApiClient(base.toString(), store)
            val auth = AuthApi(client)
            runBlocking {
                store.seed(base.host, "sid", "old")
                val delayed = async(Dispatchers.IO) {
                    if (oldLogout) auth.signOut() else client.getJson("/delayed")
                }
                try {
                    assertTrue(entered.await(10, TimeUnit.SECONDS))
                    if (laterLogout) assertEquals(ApiResult.Ok(JsonNull, 204), auth.signOut())
                    else assertTrue(auth.signInEmail("fixture@example.invalid", "dummy") is ApiResult.Ok<*>)
                } finally { release.countDown() }
                val result = delayed.await()
                if (oldCode == 401) assertEquals(ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, "{}"), result)
                else assertTrue(result is ApiResult.Ok<*>)
                assertEquals(if (laterLogout) emptyMap<String,String>() else mapOf("sid" to "fresh"),
                    store.values(base.host))
            }
        }
    }

    @Test fun old401CannotEraseNewLogin() = race(false, false, 401)
    @Test fun oldSetCookieCannotResurrectAfterLogout() = race(false, true, 200)
    @Test fun oldLogoutFinallyCannotEraseNewLogin() = race(true, false, 200)

    @Test fun cancelledLogoutCannotLeaveAnOldSessionBehind() {
        MockWebServer().use { server ->
            server.start()
            val base = server.url("/")
            val store = MemoryStore()
            val auth = AuthApi(ApiClient(base.toString(), store))
            runBlocking {
                store.seed(base.host, "sid", "old")
                val job = launch(start = CoroutineStart.UNDISPATCHED) {
                    currentCoroutineContext().cancel()
                    auth.signOut()
                }
                job.join()
                assertTrue(job.isCancelled)
                assertTrue(store.values(base.host).isEmpty())
            }
            assertEquals(0, server.requestCount)
        }
    }

    @Test fun statusBeforeBodyAndNarrowBodylessContracts() {
        MockWebServer().use { server ->
            server.start()
            val client = ApiClient(server.url("/").toString(), MemoryStore())
            server.enqueue(MockResponse().setResponseCode(429))
            server.enqueue(MockResponse().setResponseCode(401))
            runBlocking {
                assertEquals(ApiResult.Err(HttpKind.RATE_LIMITED, 429, ""), client.getJson("/x"))
                assertEquals(ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, ""), client.getJson("/x"))
                for (suffix in listOf("approve", "reject", "confirm-handoff")) {
                    server.enqueue(MockResponse().setResponseCode(204))
                    assertEquals(ApiResult.Ok(JsonNull, 204), client.postJson("/api/v1/jobs/42/" + suffix, null))
                }
                for (path in listOf("/api/v1/conversations/c/messages", "/api/v1/jobs/42/cancel")) {
                    server.enqueue(MockResponse().setResponseCode(204))
                    assertEquals(ApiResult.Err(HttpKind.UNKNOWN, 204, ""), client.postJson(path, null))
                }
            }
        }
    }

    @Test fun newClientStillSelectsByPathExpiryAndCookieIdentity() {
        MockWebServer().use { server ->
            server.start()
            val base = server.url("/")
            val store = MemoryStore()
            val client = ApiClient(base.toString(), store)
            server.enqueue(MockResponse().setBody("{}")
                .addHeader("Set-Cookie", "sid=root; Path=/")
                .addHeader("Set-Cookie", "sid=scoped; Path=/private; Max-Age=60; HttpOnly"))
            runBlocking {
                assertTrue(client.getJson("/private/login") is ApiResult.Ok<*>)
                val saved = store.begin(base.host)
                val scoped = saved.cookies.single { it.path == "/private" }
                assertTrue(scoped.httpOnly && scoped.persistent)
                val rebuilt = HostCookieJar(base, store)
                assertEquals("sid=scoped; sid=root", rebuilt.cookieHeader(saved, base.resolve("/private/x")!!, scoped.expiresAt - 1))
                assertEquals("sid=root", rebuilt.cookieHeader(saved, base.resolve("/private")!!, scoped.expiresAt))
                assertEquals("sid=root", rebuilt.cookieHeader(saved, base.resolve("/private2")!!, scoped.expiresAt - 1))
                server.enqueue(MockResponse().setBody("{}").addHeader("Set-Cookie", "sid=gone; Path=/private; Max-Age=0"))
                val newClient = ApiClient(base.toString(), store)
                assertTrue(newClient.getJson("/private") is ApiResult.Ok<*>)
                server.takeRequest(1, TimeUnit.SECONDS)
                assertEquals("sid=scoped; sid=root", checkNotNull(server.takeRequest(1, TimeUnit.SECONDS)).getHeader("Cookie"))
                assertEquals(mapOf("sid" to "root"), store.values(base.host))
            }
        }
    }
}
