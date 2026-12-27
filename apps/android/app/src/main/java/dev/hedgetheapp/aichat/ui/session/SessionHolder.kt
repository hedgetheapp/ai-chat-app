package dev.hedgetheapp.aichat.ui.session

import dev.hedgetheapp.aichat.core.model.SessionUser
import dev.hedgetheapp.aichat.core.model.SessionView
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.core.outbox.EntryState
import dev.hedgetheapp.aichat.core.outbox.OutboxEntry
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.retryWhen
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement

sealed interface SessionState {
    data object Checking : SessionState
    data class SignedOut(val notice: String? = null) : SessionState
    class SignedIn(val user: SessionUser) : SessionState
    data class CheckFailed(val message: String) : SessionState
}

/** Commands are enqueued on the supplied serial UI dispatcher (Main.immediate in app). */
class SessionHolder(
    private val scope: CoroutineScope,
    signIn: suspend (String, String) -> ApiResult<JsonElement>,
    private val fetchSession: suspend () -> ApiResult<SessionView?>,
    private val signOutFn: suspend () -> Unit,
    private val onRelogin: suspend () -> Unit,
    private val onLogout: suspend () -> Unit,
    // Unwired callers have no generation evidence; never guess one.
    private val currentAuthGeneration: suspend () -> Long? = { null },
    private val afterOutboxRelogin: suspend () -> Unit = {},
) {
    private val authenticate = signIn
    private val _state = MutableStateFlow<SessionState>(SessionState.Checking)
    val state: StateFlow<SessionState> = _state.asStateFlow()
    private val _submitting = MutableStateFlow(false)
    val submitting: StateFlow<Boolean> = _submitting.asStateFlow()
    private val outboxTransitions = Mutex()
    private val _outboxNotice = MutableStateFlow<String?>(null)
    val outboxNotice = _outboxNotice.asStateFlow()
    private var busy = false
    // Kept across CheckFailed -> retry, not across a terminal signed-out outcome.
    private var resumeOutbox = false
    private var send401Generation: Send401Generation? = null

    /** Idempotent on composition/Activity re-entry. Failed checks require an explicit retry. */
    fun ensureStarted() {
        if (state.value === SessionState.Checking) start()
    }

    fun start() {
        scope.launch {
            if (busy || (state.value !== SessionState.Checking && state.value !is SessionState.CheckFailed)) return@launch
            busy = true
            _state.value = SessionState.Checking
            try { checkSession() } finally { busy = false }
        }
    }

    fun signIn(email: String, password: String) {
        scope.launch {
            if (busy || state.value !is SessionState.SignedOut || email.isBlank() || password.isEmpty()) return@launch
            busy = true
            _submitting.value = true
            _state.value = SessionState.SignedOut()
            try {
                val response = try {
                    authenticate(email.trim(), password)
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) {
                    _state.value = SessionState.SignedOut(NETWORK)
                    return@launch
                }
                when (response) {
                    is ApiResult.Err -> _state.value = SessionState.SignedOut(when (response.kind) {
                        HttpKind.AUTH_REQUIRED -> "メールアドレスまたはパスワードが違います"
                        HttpKind.RATE_LIMITED -> "試行が多すぎます。しばらく待ってから再度お試しください"
                        HttpKind.FORBIDDEN -> "このアカウントでは利用できません"
                        else -> NETWORK
                    })
                    is ApiResult.Ok -> {
                        resumeOutbox = true
                        _state.value = SessionState.Checking // credential entry leaves composition
                        checkSession()
                    }
                }
            } finally {
                _submitting.value = false
                busy = false
            }
        }
    }

    private suspend fun checkSession() {
        val reply = try { fetchSession() }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) {
                _state.value = SessionState.CheckFailed(CHECK)
                return
            }
        when (reply) {
            is ApiResult.Err -> {
                if (reply.kind == HttpKind.AUTH_REQUIRED) signedOutAfterCheck()
                else _state.value = SessionState.CheckFailed(CHECK)
            }
            is ApiResult.Ok -> {
                val user = reply.value?.user
                if (user == null) {
                    signedOutAfterCheck()
                    return
                }
                val signed = SessionState.SignedIn(user)
                // Publish the new identity with its own gate, never the old login's
                // generation while Room rotation is pending or has rolled back.
                val generation = Send401Generation(currentAuthGeneration, resumeOutbox)
                send401Generation = generation
                _state.value = signed
                _outboxNotice.value = null
                if (resumeOutbox) {
                    resumeOutbox = false
                    // Outbox health is not authentication. Order transitions even if
                    // sign-out follows immediately while the Room operation is suspended.
                    fun reportFailure() {
                        if (state.value === signed) _outboxNotice.value =
                            "ログイン済みですが、送信箱を再開できませんでした。送信箱の状態を確認してください"
                    }
                    scope.launch(start = CoroutineStart.UNDISPATCHED) {
                        try {
                            outboxTransitions.withLock {
                                generation.resumeAfterRelogin(onRelogin, afterOutboxRelogin, ::reportFailure)
                            }
                        }
                        catch (cancelled: CancellationException) { throw cancelled }
                        catch (_: Exception) {
                            reportFailure()
                        }
                    }
                }
            }
        }
    }

    private fun signedOutAfterCheck() {
        _state.value = SessionState.SignedOut(if (resumeOutbox) "ログイン状態を確認できませんでした。再度ログインしてください" else null)
        resumeOutbox = false
    }

    fun signOut() {
        scope.launch {
            if (busy || state.value !is SessionState.SignedIn) return@launch
            busy = true
            _state.value = SessionState.Checking // dispose protected UI and stale navigation now
            var notice: String? = null
            try {
                try { signOutFn() } // AuthApi owns clearing the cookie in finally
                catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { notice = "ログアウトの完了を確認できませんでした" }
            } finally {
                try {
                    withContext(NonCancellable) { outboxTransitions.withLock { onLogout() } }
                } catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { notice = "送信箱のログアウト処理を確認できませんでした" }
                finally {
                    resumeOutbox = false
                    _outboxNotice.value = null
                    _state.value = SessionState.SignedOut(notice)
                    busy = false
                }
            }
        }
    }

    /** Root-only read. Reuse the same authenticated session endpoint as the startup check.
     * Checking failed/anonymous are distinct: a transport error does not sign anyone out.
     */
    internal suspend fun watchSend401(expected: SessionState.SignedIn, entries: Flow<List<OutboxEntry>>) {
        if (state.value !== expected) return
        val generation = send401Generation ?: return
        monitorSend401(entries, { state.value === expected }, generation::current, {
            when (val reply = fetchSession()) {
                is ApiResult.Err -> if (reply.kind == HttpKind.AUTH_REQUIRED) SendAuthCheck.EXPIRED
                    else SendAuthCheck.UNKNOWN
                is ApiResult.Ok -> if (reply.value?.user == null) SendAuthCheck.EXPIRED
                    else SendAuthCheck.VALID
            }
        }, { onAuthExpired(expected) })
    }

    /** No cookie manipulation here. Old screens cannot expire a later login for the same user. */
    fun onAuthExpired(expected: SessionState.SignedIn? = state.value as? SessionState.SignedIn) {
        scope.launch {
            if (expected != null && state.value === expected) {
                _outboxNotice.value = null
                resumeOutbox = false
                _state.value = SessionState.SignedOut("セッションの有効期限が切れました。再度ログインしてください")
            }
        }
    }

    private companion object {
        const val NETWORK = "通信エラーが発生しました。接続を確認してください"
        const val CHECK = "セッションを確認できませんでした。接続を確認して再試行してください"
    }
}

internal enum class SendAuthCheck { VALID, EXPIRED, UNKNOWN }

/** One per SignedIn identity, shared by all collectors, including replacement screens. */
internal class Send401Generation(
    private val read: suspend () -> Long?,
    needsRotation: Boolean,
) {
    private val ready = CompletableDeferred<Boolean>().apply { if (!needsRotation) complete(true) }

    suspend fun rotate(advance: suspend () -> Unit) {
        var committed = false
        try {
            advance()
            committed = true
        } finally {
            // On rollback or cancellation the DB can still report the PREVIOUS
            // login's generation. It must never authorize checks for this login.
            ready.complete(committed)
        }
    }

    /** Called under the existing transition lock. A Room failure closes the send gate
     * in rotate's finally, but is not evidence against WebSync's own session check. */
    suspend fun resumeAfterRelogin(
        advance: suspend () -> Unit,
        resumeWebSync: suspend () -> Unit,
        reportRotationFailure: () -> Unit,
    ) {
        try {
            rotate(advance)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            reportRotationFailure()
        }
        currentCoroutineContext().ensureActive()
        resumeWebSync()
    }

    suspend fun current(): Long? = if (ready.await()) read() else null
}

/** A settled POST 401 for this login can request a session check; only that check can expire it. */
internal suspend fun monitorSend401(
    entries: Flow<List<OutboxEntry>>,
    stillCurrent: () -> Boolean,
    currentGeneration: suspend () -> Long?,
    check: suspend () -> SendAuthCheck,
    expire: () -> Unit,
) {
    // This observer belongs to one SignedIn object, not to an account ID or screen.
    var notified = false
    entries.map { rows ->
        val settled = rows.filter { it.state == EntryState.PAUSED_AUTH &&
            it.lastError == HttpKind.AUTH_REQUIRED.name && it.attemptAuthGeneration != null }
        val generation = if (settled.isNotEmpty() && stillCurrent()) currentGeneration() else null
        settled.mapNotNull { row ->
            if (generation != null && row.attemptAuthGeneration == generation)
                Triple(row.messageId, row.attemptCount, generation) else null
        }.toSet()
    }.retryWhen { cause, _ ->
        if (cause !is Exception || cause is CancellationException) false
        else { delay(5_000); true }
    }.distinctUntilChanged().collectLatest { failures ->
        if (failures.isEmpty() || notified) return@collectLatest
        val generation = failures.first().third // all keys passed the same generation filter
        var retryMs = 1_000L
        while (stillCurrent()) {
            val result = try {
                // A retry after UNKNOWN is a new GET, not permission carried by the old GET.
                if (currentGeneration() != generation || !stillCurrent()) return@collectLatest
                val checked = check()
                if (!stillCurrent()) return@collectLatest
                if (checked == SendAuthCheck.EXPIRED && currentGeneration() != generation)
                    return@collectLatest
                checked
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { SendAuthCheck.UNKNOWN }
            if (!stillCurrent()) return@collectLatest
            when (result) {
                SendAuthCheck.VALID -> return@collectLatest
                SendAuthCheck.EXPIRED -> {
                    notified = true
                    expire() // SessionHolder additionally checks identity on the serial UI scope.
                    return@collectLatest
                }
                SendAuthCheck.UNKNOWN -> {
                    delay(retryMs)
                    retryMs = minOf(retryMs * 2, 30_000L)
                }
            }
        }
    }
}
