package dev.hedgetheapp.aichat.core.sync

import dev.hedgetheapp.aichat.core.network.ApiClient
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.core.network.TypedSessionApi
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

// All methods below (apart from the pure response classifier) run on the client's queue.
internal enum class SessionDecision { CONNECT, STOP, RETRY }

internal fun <T : Any> sessionDecision(result: ApiResult<T?>, hasUser: (T) -> Boolean): SessionDecision =
    when (result) {
        is ApiResult.Ok -> when {
            result.status !in 200..299 -> SessionDecision.RETRY
            result.value?.let(hasUser) == true -> SessionDecision.CONNECT
            else -> SessionDecision.STOP
        }
        is ApiResult.Err -> when {
            result.kind == HttpKind.AUTH_REQUIRED || result.kind == HttpKind.FORBIDDEN ||
                result.status == 401 || result.status == 403 -> SessionDecision.STOP
            else -> SessionDecision.RETRY
        }
    }

internal class WebSyncSessionGate {
    var generation = 0L
        private set
    private var checking = false
    var stopped = false
        private set

    fun begin(): Long? {
        if (checking || stopped) return null
        checking = true
        return generation
    }

    fun finish(epoch: Long, decision: SessionDecision,
               connect: (Long) -> Unit, stop: () -> Unit, retry: () -> Unit) {
        // A stale completion must not even release the new check's single-flight flag.
        if (epoch != generation || !checking) return
        checking = false
        if (stopped) return
        when (decision) {
            SessionDecision.CONNECT -> connect(epoch)
            SessionDecision.STOP -> { stopped = true; stop() }
            SessionDecision.RETRY -> retry()
        }
    }

    // Both the login and the specific socket within that login must still match.
    // Only an onFailure callback supplies a handshake status.
    fun socketEvent(epoch: Long, sameSocket: Boolean, failureStatus: Int? = null, apply: () -> Unit) {
        if (epoch != generation || !sameSocket || stopped) return
        if (failureStatus == 401 || failureStatus == 403) stopped = true
        apply()
    }

    fun resume(resetTransport: () -> Unit, recheck: () -> Unit) {
        generation++
        checking = false
        stopped = false
        resetTransport()
        recheck()
    }
}

// Socket-scoped, cleared before replacing a socket. A snapshot cannot confirm
// a conversation on behalf of a different outstanding request.
internal class WebSyncSubscriptions {
    private val pending = mutableMapOf<String, String>() // conversation -> request
    private val confirmed = linkedSetOf<String>()
    private val repairUsed = mutableSetOf<String>()

    fun start(id: String, request: String): Boolean {
        if (id in pending || id in confirmed) return false
        pending[id] = request
        return true
    }

    fun isPending(id: String, request: String) = pending[id] == request
    fun acceptsChanged(id: String) = id in confirmed

    fun forget(id: String) {
        pending.remove(id)
        confirmed.remove(id)
        repairUsed.remove(id)
    }

    fun clear() {
        pending.clear()
        confirmed.clear()
        repairUsed.clear()
    }

    fun error(request: String?): String? {
        val id = pending.entries.firstOrNull { it.value == request }?.key ?: return null
        pending.remove(id)
        return id
    }

    fun acknowledge(
        request: String?, id: String, snapshot: Collection<String>,
        cancelTimer: (String) -> Unit, health: (String, WebSyncHealth) -> Unit,
        repair: (String) -> Unit
    ) {
        if (request == null || !isPending(id, request)) return
        pending.remove(id)
        cancelTimer(id)

        // Only a previously confirmed member or this answered request can be missing.
        val missing = confirmed.filterNot { it in snapshot }.toMutableList()
        for (lost in missing) confirmed.remove(lost)
        if (id in snapshot) {
            confirmed.add(id)
            // Signals the caller to refetch, including changes before its own ACK.
            health(id, WebSyncHealth.HEALTHY)
        } else {
            missing.add(id)
        }
        for (lost in missing) health(lost, WebSyncHealth.DEGRADED)
        // Commit the budget before calling out. A send failure can clear the socket.
        val repairs = missing.filter { repairUsed.add(it) }
        for (lost in repairs) repair(lost)
    }
}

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
    private val subscriptions = WebSyncSubscriptions()
    private val sessionApi = TypedSessionApi(apiClient)
    private val sessionGate = WebSyncSessionGate()
    private val health = mutableMapOf<String, WebSyncHealth>()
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
        else if (sessionGate.stopped) setHealth(conversationId, WebSyncHealth.DEGRADED)
        else checkSession()
    }

    fun unsubscribe(conversationId: String) = post {
        if (!desired.remove(conversationId)) return@post
        subscriptions.forget(conversationId)
        timers.remove(conversationId)?.cancel(false)
        health.remove(conversationId)
        if (open) sendText(FrameCodec.subscription(false, UUID.randomUUID().toString(), conversationId))
    }

    /** Call after sign-in/re-authentication; recovery never skips the typed check. */
    fun resumeAfterAuthentication() = post {
        sessionGate.resume(resetTransport = {
            retry?.cancel(false)
            retry = null
            val old = socket
            clearConnection() // forget socket-scoped ACKs, not subscription intent
            old?.cancel()
            if (old != null) markDegraded()
            backoff.reset()
        }, recheck = ::checkSession)
    }

    fun onChanged(listener: (conversationId: String) -> Unit): () -> Unit {
        post { changes.add(listener) }
        return { post { changes.remove(listener) } }
    }

    /** On HEALTHY, refetch this conversation to cover the window before its matching ACK. */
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

    private fun connect(epoch: Long) {
        if (dead.get() || epoch != sessionGate.generation || sessionGate.stopped ||
            desired.isEmpty() || socket != null) return
        try {
            socket = apiClient.okHttpClient.newWebSocket(upgrade, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) = post {
                    sessionGate.socketEvent(epoch, socket === webSocket) {
                        if (!open) {
                            open = true
                            backoff.reset()
                            startPing(webSocket)
                            for (id in desired.toList()) sendSub(id)
                        }
                    }
                }
                override fun onMessage(webSocket: WebSocket, text: String) = post {
                    sessionGate.socketEvent(epoch, socket === webSocket) {
                        if (open) receive(FrameCodec.decode(text))
                    }
                }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = post {
                    sessionGate.socketEvent(epoch, socket === webSocket) {
                        webSocket.close(1000, null)
                        lost(webSocket, cancel = false)
                    }
                }
                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) =
                    post {
                        sessionGate.socketEvent(epoch, socket === webSocket) {
                            lost(webSocket, cancel = false)
                        }
                    }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
                    post {
                        sessionGate.socketEvent(epoch, socket === webSocket, response?.code) {
                            lost(webSocket, cancel = true)
                        }
                    }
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
        if (!open || dead.get() || id !in desired) return
        val req = UUID.randomUUID().toString()
        if (!subscriptions.start(id, req)) return
        if (!sendText(FrameCodec.subscription(true, req, id))) return
        timers.remove(id)?.cancel(false)
        timers[id] = queue.schedule({
            if (!dead.get() && socket === ws && open && id in desired && subscriptions.isPending(id, req)) {
                timers.remove(id)
                setHealth(id, WebSyncHealth.DEGRADED)
            }
            // Timeout alone never resends. A matching late ACK may restore HEALTHY.
        }, 5_000L, MILLISECONDS)
    }

    private fun receive(frame: Incoming?) {
        when (frame) {
            Incoming.Pong -> { awaiting = false; missed = 0 }
            is Incoming.Changed -> if (frame.id in desired && subscriptions.acceptsChanged(frame.id)) {
                for (listener in changes.toList()) {
                    if (dead.get()) return
                    try { listener(frame.id) } catch (_: Exception) {}
                }
            }
            is Incoming.Error -> {
                val id = subscriptions.error(frame.request) ?: return
                if (id !in desired) return
                timers.remove(id)?.cancel(false)
                setHealth(id, WebSyncHealth.DEGRADED)
            }
            is Incoming.Subscribed -> {
                val ws = socket ?: return
                if (frame.id !in desired) return
                subscriptions.acknowledge(frame.request, frame.id, frame.subscriptions,
                    cancelTimer = { id -> timers.remove(id)?.cancel(false); Unit },
                    health = ::setHealth,
                    repair = { id -> if (!dead.get() && socket === ws && open) sendSub(id) })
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
        subscriptions.clear()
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
        if (dead.get() || sessionGate.stopped || desired.isEmpty() || retry != null) return
        val epoch = sessionGate.generation
        retry = queue.schedule({
            if (!dead.get() && epoch == sessionGate.generation) {
                retry = null
                checkSession()
            }
        }, backoff.nextDelayMs(), MILLISECONDS)
    }

    private fun markDegraded() {
        for (id in desired.toList()) setHealth(id, WebSyncHealth.DEGRADED)
    }

    private fun checkSession() {
        if (dead.get() || desired.isEmpty() || socket != null || retry != null) return
        val epoch = sessionGate.begin() ?: return
        io.launch {
            val decision = try {
                sessionDecision(sessionApi.session()) { session -> session.user != null }
            } catch (e: CancellationException) {
                if (!isActive) throw e else SessionDecision.RETRY
            } catch (_: Exception) { SessionDecision.RETRY }
            post {
                sessionGate.finish(epoch, decision, connect = ::connect, stop = ::markDegraded,
                    retry = { markDegraded(); scheduleRetry() })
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
