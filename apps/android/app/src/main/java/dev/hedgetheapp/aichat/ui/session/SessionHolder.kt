package dev.hedgetheapp.aichat.ui.session

import dev.hedgetheapp.aichat.core.model.SessionUser
import dev.hedgetheapp.aichat.core.model.SessionView
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.core.outbox.EntryState
import dev.hedgetheapp.aichat.core.outbox.OutboxEntry
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.retryWhen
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
                _state.value = signed
                _outboxNotice.value = null
                if (resumeOutbox) {
                    resumeOutbox = false
                    // Outbox health is not authentication. Order transitions even if
                    // sign-out follows immediately while the Room operation is suspended.
                    scope.launch(start = CoroutineStart.UNDISPATCHED) {
                        try { outboxTransitions.withLock { onRelogin() } }
                        catch (cancelled: CancellationException) { throw cancelled }
                        catch (_: Exception) {
                            if (state.value === signed) _outboxNotice.value =
                                "ログイン済みですが、送信箱を再開できませんでした。送信箱の状態を確認してください"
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
        monitorSend401(entries, { state.value === expected }, {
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

/**
 * Only a settled POST 401 is a wake-up to recheck, never proof about the live cookie.
 * claim/settle record the attempt generation; a late failed claim requeued by settle
 * cannot trigger this path. On relogin, an old PAUSED_AUTH row may still pass the
 * filter if resume is delayed/failed: the current-session GET decides, not the row.
 */
internal suspend fun monitorSend401(
    entries: Flow<List<OutboxEntry>>,
    stillCurrent: () -> Boolean,
    check: suspend () -> SendAuthCheck,
    expire: () -> Unit,
) {
    // This observer belongs to one SignedIn object, not to an account ID or screen.
    var notified = false
    entries.map { rows ->
        rows.mapNotNull { row ->
            if (row.state == EntryState.PAUSED_AUTH && row.lastError == HttpKind.AUTH_REQUIRED.name) {
                row.attemptAuthGeneration?.let { Triple(row.messageId, row.attemptCount, it) }
            } else null
        }.toSet()
    }.retryWhen { cause, _ ->
        if (cause !is Exception || cause is CancellationException) false
        else { delay(5_000); true }
    }.distinctUntilChanged().collectLatest { failures ->
        if (failures.isEmpty() || notified) return@collectLatest
        var retryMs = 1_000L
        while (stillCurrent()) {
            val result = try { check() }
                catch (e: CancellationException) { throw e }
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
