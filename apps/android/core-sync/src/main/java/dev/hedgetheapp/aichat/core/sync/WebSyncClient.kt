package dev.hedgetheapp.aichat.core.sync

import dev.hedgetheapp.aichat.core.network.ApiClient
import dev.hedgetheapp.aichat.core.network.ApiResult
import kotlinx.coroutines.*
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.UUID
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit.MILLISECONDS
import java.util.concurrent.atomic.AtomicBoolean

enum class WebSyncHealth { HEALTHY, DEGRADED }

// Connection state, callbacks and deadlines run on one ordered queue. Network I/O
// is handled by OkHttp / Dispatchers.IO; listeners must not block this queue.
class WebSyncClient(private val apiClient: ApiClient) {
    private val base = apiClient.baseUrl.toHttpUrl()
    private val origin = HttpUrl.Builder().scheme(base.scheme).host(base.host).port(base.port)
        .build().toString().removeSuffix("/")
    private val wsUrl = (if (base.isHttps) "wss://" else "ws://") +
        origin.substringAfter("://") + "/api/v1/web-sync/ws"
    private val upgrade = Request.Builder().url(wsUrl).header("Origin", origin).build()
    private val dead = AtomicBoolean(false)
    private val queue = ScheduledThreadPoolExecutor(1) { task ->
        Thread(task, "AndroidWebSync").apply { isDaemon = true }
    }.apply {
        removeOnCancelPolicy = true
        setExecuteExistingDelayedTasksAfterShutdownPolicy(false)
    }
    private val io = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val desired = linkedSetOf<String>()
    private val acked = mutableSetOf<String>()
    private val health = mutableMapOf<String, WebSyncHealth>()
    private val pending = mutableMapOf<String, String>() // request UUID -> conversation
    private val timers = mutableMapOf<String, ScheduledFuture<*>>()
    private val changes = linkedSetOf<(String) -> Unit>()
    private val states = linkedSetOf<(String, WebSyncHealth) -> Unit>()
    private val backoff = RetryBackoff()
    private var socket: WebSocket? = null
    private var open = false
    private var awaiting = false
    private var missed = 0
    private var ping: ScheduledFuture<*>? = null
    private var retry: ScheduledFuture<*>? = null
    private var checking = false
    private var authStopped = false

    private fun post(work: () -> Unit) {
        if (dead.get()) return
        try {
            queue.execute { if (!dead.get()) work() }
        } catch (_: RejectedExecutionException) {
            // Only shutdown rejects work. In-flight events then belong to a dead client.
        }
    }

    fun subscribe(conversationId: String) = post {
        if (!desired.add(conversationId)) return@post
        if (open) sendSub(conversationId)
        else if (socket == null && retry == null && !checking && !authStopped) connect()
    }

    fun unsubscribe(conversationId: String) = post {
        if (!desired.remove(conversationId)) return@post
        acked.remove(conversationId)
        timers.remove(conversationId)?.cancel(false)
        health.remove(conversationId)
        pending.entries.removeAll { it.value == conversationId }
        if (open) sendText(FrameCodec.subscription(false, UUID.randomUUID().toString(), conversationId))
    }

    fun onChanged(listener: (conversationId: String) -> Unit): () -> Unit {
        post { changes.add(listener) }
        return { post { changes.remove(listener) } }
    }

    fun onHealth(listener: (conversationId: String, health: WebSyncHealth) -> Unit): () -> Unit {
        post { states.add(listener) }
        return { post { states.remove(listener) } }
    }

    private fun setHealth(id: String, value: WebSyncHealth) {
        if (dead.get() || id !in desired || health.put(id, value) == value) return
        for (listener in states.toList()) {
            if (dead.get()) return
            try { listener(id, value) } catch (_: Exception) {}
        }
    }

    private fun connect() {
        if (dead.get() || authStopped || desired.isEmpty() || socket != null) return
        try {
            socket = apiClient.okHttpClient.newWebSocket(upgrade, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) = post {
                    if (socket !== webSocket || open) return@post
                    open = true
                    backoff.reset()
                    startPing(webSocket)
                    for (id in desired.toList()) sendSub(id)
                }
                override fun onMessage(webSocket: WebSocket, text: String) = post {
                    if (socket === webSocket && open) receive(FrameCodec.decode(text))
                }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = post {
                    if (socket === webSocket) {
                        webSocket.close(1000, null)
                        lost(webSocket, cancel = false)
                    }
                }
                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) =
                    post { lost(webSocket, cancel = false) }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
                    post { lost(webSocket, cancel = true) }
            })
        } catch (_: Exception) {
            for (id in desired.toList()) setHealth(id, WebSyncHealth.DEGRADED)
            scheduleRetry()
        }
    }

    private fun sendText(text: String): Boolean {
        val ws = socket ?: return false
        if (!open || dead.get()) return false
        val sent = try { ws.send(text) } catch (_: Exception) { false }
        if (!sent) lost(ws, cancel = true)
        return sent
    }

    private fun sendSub(id: String) {
        val ws = socket ?: return
        if (!open || dead.get()) return
        val req = UUID.randomUUID().toString()
        pending.entries.removeAll { it.value == id }
        pending[req] = id
        if (!sendText(FrameCodec.subscription(true, req, id))) return
        timers.remove(id)?.cancel(false)
        timers[id] = queue.schedule({
            timers.remove(id)
            if (!dead.get() && socket === ws && open && id in desired && id !in acked)
                setHealth(id, WebSyncHealth.DEGRADED)
            // Timeout alone never resends. A matching late ACK may restore HEALTHY.
        }, 5_000L, MILLISECONDS)
    }

    private fun receive(frame: Incoming?) {
        when (frame) {
            Incoming.Pong -> { awaiting = false; missed = 0 }
            is Incoming.Changed -> if (frame.id in desired && frame.id in acked) {
                for (listener in changes.toList()) {
                    if (dead.get()) return
                    try { listener(frame.id) } catch (_: Exception) {}
                }
            }
            is Incoming.Error -> {
                val id = pending[frame.request] ?: return
                if (id !in desired) return
                timers.remove(id)?.cancel(false)
                acked.remove(id)
                setHealth(id, WebSyncHealth.DEGRADED)
            }
            is Incoming.Subscribed -> {
                val ws = socket ?: return
                if (pending[frame.request] != frame.id) return
                pending.remove(frame.request)
                if (frame.id !in desired) return
                if (frame.id in frame.subscriptions) {
                    timers.remove(frame.id)?.cancel(false)
                    acked.add(frame.id)
                    setHealth(frame.id, WebSyncHealth.HEALTHY)
                }
                for (id in desired.toList()) {
                    if (dead.get() || socket !== ws || !open) break
                    if (id in frame.subscriptions) continue
                    acked.remove(id)
                    if (health[id] == WebSyncHealth.HEALTHY) setHealth(id, WebSyncHealth.DEGRADED)
                    sendSub(id)
                }
            }
            null -> Unit
        }
    }

    private fun startPing(ws: WebSocket) {
        ping?.cancel(false)
        awaiting = false
        missed = 0
        ping = queue.scheduleWithFixedDelay({
            if (!dead.get() && socket === ws && open) {
                if (awaiting) missed++
                if (missed >= 2) lost(ws, cancel = true)
                else {
                    awaiting = true
                    sendText("ping")
                }
            }
        }, 30_000L, 30_000L, MILLISECONDS)
    }

    private fun clearConnection() {
        socket = null
        open = false
        ping?.cancel(false)
        ping = null
        timers.values.forEach { it.cancel(false) }
        timers.clear()
        pending.clear()
        acked.clear()
        awaiting = false
        missed = 0
    }

    private fun lost(ws: WebSocket, cancel: Boolean) {
        if (socket !== ws) return
        clearConnection()
        if (cancel) ws.cancel()
        for (id in desired.toList()) setHealth(id, WebSyncHealth.DEGRADED)
        scheduleRetry()
    }

    private fun scheduleRetry() {
        if (dead.get() || authStopped || desired.isEmpty() || retry != null) return
        retry = queue.schedule({
            retry = null
            if (!dead.get() && !authStopped && desired.isNotEmpty() && socket == null && !checking)
                checkSession()
        }, backoff.nextDelayMs(), MILLISECONDS)
    }

    private fun checkSession() {
        checking = true
        io.launch {
            val status = try {
                when (val response = apiClient.getJson("/api/auth/get-session")) {
                    is ApiResult.Ok -> response.status
                    is ApiResult.Err -> response.status
                }
            } catch (e: CancellationException) {
                if (!isActive) throw e else -1
            } catch (_: Exception) { -1 }
            post {
                checking = false
                if (desired.isEmpty() || socket != null || authStopped) return@post
                when {
                    status == 401 || status == 403 -> authStopped = true
                    status in 100..499 -> connect()
                    else -> scheduleRetry() // transport failure or HTTP >= 500
                }
            }
        }
    }

    fun disconnect() {
        if (!dead.compareAndSet(false, true)) return
        io.cancel()
        queue.execute {
            retry?.cancel(false)
            retry = null
            val ws = socket
            clearConnection()
            desired.clear()
            health.clear()
            changes.clear()
            states.clear()
            ws?.close(1000, null)
            queue.shutdown()
        }
    }
}
