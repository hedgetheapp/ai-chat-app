package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.session.*
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import okhttp3.Request
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class CfAccessNetworkTest {
    private val fixture = CfAccessCredentials("fixture-id", "fixture-secret")
    private class Access(private var value: CfAccessCredentials?) : CfAccessStore {
        val hosts = mutableListOf<String>()
        override suspend fun load(host: String): CfAccessCredentials? { hosts.add(host); return value }
        override suspend fun save(host: String, credentials: CfAccessCredentials) { value = credentials }
        override suspend fun clear(host: String) { value = null }
    }
    private class Cookies : AtomicCookieStore() {
        private val values = mutableMapOf<String, List<StoredCookie>>()
        override suspend fun readRecords(host: String) = values[host].orEmpty()
        override suspend fun writeRecords(host: String, cookies: List<StoredCookie>) { values[host] = cookies }
    }
    private fun MockWebServer.next() = checkNotNull(takeRequest(3, TimeUnit.SECONDS))

    @Test fun credentialsReplaceBothHeadersAndExcludeOnlyTheAccessCookie() {
        MockWebServer().use { server ->
            server.start()
            val url = server.url("/")
            val cookies = Cookies()
            val cf = Access(fixture)
            val api = ApiClient(url.toString(), cookies, cf)
            runBlocking {
                cookies.receive(cookies.begin(url.host), 200, listOf(
                    StoredCookie("CF_Authorization","old","/", Long.MAX_VALUE,false,false,false),
                    StoredCookie("sid","s1","/", Long.MAX_VALUE,false,false,false)), 0)
            }
            server.enqueue(MockResponse().setBody("{}").addHeader("Set-Cookie", "CF_Authorization=new; Path=/")
                .addHeader("Set-Cookie","sid=s2; Path=/"))
            server.enqueue(MockResponse().setBody("{}"))
            val req = Request.Builder().url(url).addHeader("CF-Access-Client-Id","old-id")
                .addHeader("CF-Access-Client-Secret","old-secret").build()
            api.okHttpClient.newCall(req).execute().use { assertEquals(200, it.code) }
            val first = server.next()
            assertEquals(listOf(fixture.clientId), first.headers.values("CF-Access-Client-Id"))
            assertEquals(listOf(fixture.clientSecret), first.headers.values("CF-Access-Client-Secret"))
            assertEquals("sid=s1", first.getHeader("Cookie"))
            runBlocking {
                // Old disk record is not refreshed or replayed. Ordinary cookies still merge.
                assertEquals("old", cookies.begin(url.host).cookies.single { it.name == "CF_Authorization" }.value)
                assertTrue(api.getJson("/next") is ApiResult.Ok<*>)
            }
            assertEquals("sid=s2", server.next().getHeader("Cookie"))
            assertEquals(listOf(url.host, url.host), cf.hosts)
        }
    }

    @Test fun signInSendsHeadersButNeverStoresANewAccessCookie() {
        MockWebServer().use { server ->
            server.start()
            val url = server.url("/")
            val cookies = Cookies()
            server.enqueue(MockResponse().setBody("{}").addHeader("Set-Cookie","CF_Authorization=new; Path=/")
                .addHeader("Set-Cookie","sid=app; Path=/"))
            val api = ApiClient(url.toString(), cookies, Access(fixture))
            runBlocking {
                assertTrue(api.postJson("/api/auth/sign-in/email", null) is ApiResult.Ok<*>)
                assertEquals(listOf("sid"), cookies.begin(url.host).cookies.map { it.name })
            }
            val request = server.next()
            assertEquals(fixture.clientId, request.getHeader("CF-Access-Client-Id"))
            assertEquals(fixture.clientSecret, request.getHeader("CF-Access-Client-Secret"))
        }
    }

    @Test fun absentStoreAndEmptyStoreKeepTheOldCookieContract() {
        for (store in listOf(null, Access(null))) MockWebServer().use { server ->
            server.start()
            val cookies = Cookies()
            val url = server.url("/")
            val api = ApiClient(url.toString(), cookies, store)
            server.enqueue(MockResponse().setBody("{}").addHeader("Set-Cookie","CF_Authorization=keep; Path=/"))
            server.enqueue(MockResponse().setBody("{}"))
            runBlocking {
                assertTrue(api.getJson("/first") is ApiResult.Ok<*>)
                assertEquals("keep", cookies.begin(url.host).cookies.single().value)
                assertTrue(api.getJson("/second") is ApiResult.Ok<*>)
            }
            val first = server.next(); val second = server.next()
            for (r in listOf(first, second)) {
                assertNull(r.getHeader("CF-Access-Client-Id")); assertNull(r.getHeader("CF-Access-Client-Secret"))
            }
            assertEquals("CF_Authorization=keep", second.getHeader("Cookie"))
        }
    }

    @Test fun websocketHandshakeUsesSameHeaders() {
        MockWebServer().use { server ->
            server.start()
            server.enqueue(MockResponse().setResponseCode(403))
            val client = ApiClient(server.url("/").toString(), Cookies(), Access(fixture))
            val ws = client.okHttpClient.newWebSocket(Request.Builder().url(server.url("/ws")).build(),
                object : WebSocketListener() {})
            try {
                val r = server.next()
                assertEquals("websocket", r.getHeader("Upgrade"))
                assertEquals(fixture.clientId, r.getHeader("CF-Access-Client-Id"))
                assertEquals(fixture.clientSecret, r.getHeader("CF-Access-Client-Secret"))
            } finally { ws.cancel() }
        }
    }

    @Test fun invalidHeaderValueBecomesFixedMessageWithoutCauseAndSendsNothing() {
        MockWebServer().use { server ->
            server.start()
            val url = server.url("/")
            val bad = CfAccessCredentials("fixture-id", "bad\nsecret")
            val api = ApiClient(url.toString(), Cookies(), Access(bad))
            try {
                api.okHttpClient.newCall(Request.Builder().url(url).build()).execute().close()
                fail("unexpected success")
            } catch (e: java.io.IOException) {
                // Fixed wording only: no chained cause, and the rejected value never leaks
                // through the exception (OkHttp's own message would embed it).
                assertEquals("Invalid Access credential header", e.message)
                assertNull(e.cause)
                assertFalse(e.toString().contains("bad"))
            }
            assertEquals(0, server.requestCount)
        }
    }

    @Test fun externalOriginRejectedBeforeAccessLookup() {
        MockWebServer().use { here -> MockWebServer().use { other ->
            here.start(); other.start()
            val access = Access(fixture)
            val api = ApiClient(here.url("/").toString(), Cookies(), access)
            try {
                api.okHttpClient.newCall(Request.Builder().url(other.url("/")).build()).execute().close()
                fail("unexpected cross-origin call")
            } catch (_: java.io.IOException) {}
            assertTrue(access.hosts.isEmpty())
            assertEquals(0, other.requestCount)
        } }
    }
}
