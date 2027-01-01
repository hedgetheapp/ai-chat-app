package dev.hedgetheapp.aichat.core.sync

import dev.hedgetheapp.aichat.core.network.ApiClient
import dev.hedgetheapp.aichat.core.session.AtomicCookieStore
import dev.hedgetheapp.aichat.core.session.StoredCookie
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

// End-to-end through WebSyncClient.subscribe, its typed session check, OkHttp's real
// WS listener, and the ordered production gate. A loopback fixture needs no new dependency.
class WebSyncFixLTest {
    private val host = "127.0.0.1"
    private val sessionPath = "/api/auth/get-session"
    private val socketPath = "/api/v1/web-sync/ws"
    private val user = """{"user":{"id":"fixture","email":"fixture@example.invalid"}}"""

    private class Store : AtomicCookieStore() {
        var disk = emptyList<StoredCookie>()
            private set
        @Volatile var reject = false
        val failures = AtomicInteger()
        override suspend fun readRecords(host: String) = disk
        override suspend fun writeRecords(host: String, cookies: List<StoredCookie>) {
            if (reject) {
                failures.incrementAndGet()
                throw IOException("fixture: cannot persist response cookies")
            }
            disk = cookies.toList()
        }
    }

    // Consume the actual request head before writing any bytes. null means a TCP close
    // before a response. Return the observed headers, not information from the client.
    private fun exchange(server: ServerSocket, path: String, code: Int?, body: String = ""):
        Map<String, String> = server.accept().use { peer ->
        peer.soTimeout = 5_000
        val reader = peer.getInputStream().bufferedReader(Charsets.US_ASCII)
        assertEquals("GET $path HTTP/1.1", reader.readLine())
        val headers = mutableMapOf<String, String>()
        while (true) {
            val line = checkNotNull(reader.readLine()) { "EOF in request head" }
            if (line.isEmpty()) break
            headers[line.substringBefore(':').lowercase()] = line.substringAfter(':').trim()
        }
        if (code != null) {
            val bytes = body.toByteArray(Charsets.UTF_8)
            val head = buildString {
                append("HTTP/1.1 $code Fixture\r\nConnection: close\r\n")
                append("Content-Type: application/json\r\nContent-Length: ${bytes.size}\r\n")
                if (code == 401 || code == 403) append("Set-Cookie: sid=ignored; Path=/\r\n")
                append("\r\n")
            }
            peer.getOutputStream().apply {
                write(head.toByteArray(Charsets.US_ASCII)); write(bytes); flush()
            }
        }
        headers
    }

    private fun exercise(authStatus: Int?) {
        ServerSocket(0, 8, InetAddress.getByName(host)).use { server ->
            server.soTimeout = 5_000
            val store = Store()
            runBlocking {
                store.clear(host)
                store.receive(store.begin(host), 200, listOf(StoredCookie("sid", "old", "/",
                    Long.MAX_VALUE, false, false, false)), 0L)
            }
            val client = WebSyncClient(ApiClient("http://$host:${server.localPort}", store))
            val health = LinkedBlockingQueue<Pair<String, WebSyncHealth>>()
            try {
                client.onHealth { id, state -> health.add(id to state) }
                client.subscribe("A")
                exchange(server, sessionPath, 200, user)
                store.reject = true
                val upgrade = exchange(server, socketPath, authStatus)
                assertEquals("websocket", upgrade["upgrade"])
                assertEquals("sid=old", upgrade["cookie"])
                assertEquals("A" to WebSyncHealth.DEGRADED, health.poll(5, TimeUnit.SECONDS))
                if (authStatus == null) {
                    assertEquals(0, store.failures.get())
                    // No subscribe or resume: a real retry must enter the typed check.
                    assertEquals("sid=old", exchange(server, sessionPath, 200, "null")["cookie"])
                } else {
                    assertEquals(1, store.failures.get())
                    assertEquals("old", store.disk.single().value)
                    runBlocking { assertTrue(store.begin(host).cookies.isEmpty()) }
                    // Only subscribe's stopped branch immediately degrades this NEW intent;
                    // no further session response is served that could stop the gate instead.
                    client.subscribe("B")
                    assertEquals("B" to WebSyncHealth.DEGRADED, health.poll(5, TimeUnit.SECONDS))
                    store.reject = false
                    client.resumeAfterAuthentication()
                    assertNull(exchange(server, sessionPath, 200, "null")["cookie"])
                }
            } finally {
                client.disconnect()
                store.reject = false
                runBlocking { store.clear(host) }
            }
        }
    }

    @Test fun rejected401DeletionStopsTheSameLiveClientUntilResume() = exercise(401)
    @Test fun rejected403WriteStopsTheSameLiveClientUntilResume() = exercise(403)
    @Test fun disconnectWithoutAnyResponseRetriesWithoutResume() = exercise(null)
}
