package dev.hedgetheapp.aichat.ui.session

import dev.hedgetheapp.aichat.core.model.SessionUser
import dev.hedgetheapp.aichat.core.model.SessionView
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

class SessionHolderTest {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
    private val user = SessionUser("sample-user", "person@example.invalid")
    private val active = ApiResult.Ok(SessionView(user), 200)
    private val empty: ApiResult<SessionView?> = ApiResult.Ok(null, 200)
    private fun err(k: HttpKind, code: Int) = ApiResult.Err(k, code, null)

    private fun holder(
        session: suspend () -> ApiResult<SessionView?> = { empty },
        login: suspend (String, String) -> ApiResult<JsonElement> = { _, _ -> ApiResult.Ok(JsonNull, 200) },
        logout: suspend () -> Unit = {},
        resumed: suspend () -> Unit = {},
        paused: suspend () -> Unit = {},
    ) = SessionHolder(scope, login, session, logout, resumed, paused)

    @After fun close() { scope.cancel() }

    @Test fun existingSession() {
        val h = holder(session = { active })
        assertSame(SessionState.Checking, h.state.value)
        h.start()
        assertEquals(user, (h.state.value as SessionState.SignedIn).user)
    }

    @Test fun noSession() {
        val h = holder()
        h.start()
        assertEquals(SessionState.SignedOut(), h.state.value)
    }

    @Test fun expiredAtStartupIsNotCredentialRejection() {
        val h = holder(session = { err(HttpKind.AUTH_REQUIRED, 401) })
        h.start()
        assertEquals(SessionState.SignedOut(), h.state.value)
    }

    @Test fun checkFailureIsRetryableWithoutRepostingCredentials() {
        var calls = 0
        val h = holder(session = { if (++calls == 1) err(HttpKind.SERVER_ERROR, 503) else active })
        h.start()
        assertTrue(h.state.value is SessionState.CheckFailed)
        h.ensureStarted() // replacing an Activity is not an explicit retry
        assertEquals(1, calls)
        h.start()
        assertEquals(user, (h.state.value as SessionState.SignedIn).user)
        assertEquals(2, calls)
    }

    @Test fun loginConfirmsUserBeforeResumingOutbox() {
        val events = mutableListOf<String>()
        var reads = 0
        val h = holder(session = {
            events.add("session")
            if (++reads == 1) empty else active
        }, login = { e, p ->
            assertEquals("person@example.invalid", e)
            assertEquals(" sample input ", p) // intentional spaces are preserved
            events.add("login")
            ApiResult.Ok(JsonNull, 200)
        }, resumed = { events.add("resume") })
        h.start()
        h.signIn(" person@example.invalid ", " sample input ")
        assertEquals(listOf("session", "login", "session", "resume"), events)
        assertEquals(user, (h.state.value as SessionState.SignedIn).user)
        assertFalse(h.submitting.value)
    }

    @Test fun loginErrorHasTheRightNoticeForEveryReason() {
        val cases = listOf(
            Triple(HttpKind.AUTH_REQUIRED, 401, "メールアドレスまたはパスワードが違います"),
            Triple(HttpKind.RATE_LIMITED, 429, "試行が多すぎます。しばらく待ってから再度お試しください"),
            Triple(HttpKind.FORBIDDEN, 403, "このアカウントでは利用できません"),
            Triple(HttpKind.SERVER_ERROR, 502, "通信エラーが発生しました。接続を確認してください"),
        )
        for ((kind, code, expected) in cases) {
            var reads = 0
            val h = holder(session = { reads++; empty }, login = { _, _ -> err(kind, code) })
            h.start()
            h.signIn("sample", "input")
            assertEquals(SessionState.SignedOut(expected), h.state.value)
            assertFalse(h.submitting.value)
            assertEquals(1, reads)
        }
    }

    @Test fun heldRequestRejectsSecondTapAndBlankInput() {
        val gate = CompletableDeferred<Unit>()
        var calls = 0
        val h = holder(login = { _, _ ->
            calls++
            gate.await()
            err(HttpKind.FORBIDDEN, 403)
        })
        h.start()
        h.signIn(" ", "input")
        h.signIn("sample", "")
        assertEquals(0, calls)
        h.signIn("sample", "input")
        assertTrue(h.submitting.value)
        h.signIn("sample", "input")
        assertEquals(1, calls)
        gate.complete(Unit)
        assertFalse(h.submitting.value)
        assertEquals(SessionState.SignedOut("このアカウントでは利用できません"), h.state.value)
    }

    @Test fun failedPostLoginCheckRetriesOnlyFetchAndThenResumes() {
        var reads = 0
        var logins = 0
        var resumes = 0
        val h = holder(session = {
            when (++reads) {
                1 -> empty
                2 -> err(HttpKind.SERVER_ERROR, 503)
                else -> active
            }
        }, login = { _, _ -> logins++; ApiResult.Ok(JsonNull, 200) }, resumed = { resumes++ })
        h.start()
        h.signIn("sample", "input")
        assertTrue(h.state.value is SessionState.CheckFailed)
        assertEquals(0, resumes)
        h.start()
        assertEquals(user, (h.state.value as SessionState.SignedIn).user)
        assertEquals(1, resumes)
        assertEquals(1, logins)
    }

    @Test fun logoutHidesProtectedUiAndCompletesBeforeNextLogin() {
        val gate = CompletableDeferred<Unit>()
        val calls = mutableListOf<String>()
        val h = holder(session = { active }, logout = { calls.add("logout"); gate.await() },
            paused = { calls.add("pause") })
        h.start()
        val original = h.state.value as SessionState.SignedIn
        h.signOut()
        h.ensureStarted()
        h.signOut()
        h.onAuthExpired(original)
        assertSame(SessionState.Checking, h.state.value)
        gate.complete(Unit)
        assertEquals(listOf("logout", "pause"), calls)
        assertEquals(SessionState.SignedOut(), h.state.value)
    }

    @Test fun outboxFailureDoesNotInvalidateConfirmedLogin() {
        var reads = 0
        val h = holder(session = { if (++reads == 1) empty else active }, resumed = { throw java.io.IOException() })
        h.start()
        h.signIn("sample", "input")
        assertEquals(user, (h.state.value as SessionState.SignedIn).user)
        assertNotNull(h.outboxNotice.value)
    }

    @Test fun outboxTransitionsStayInOrderAcrossImmediateLogout() {
        val gate = CompletableDeferred<Unit>()
        var reads = 0
        val calls = mutableListOf<String>()
        val h = holder(session = { if (++reads == 1) empty else active },
            resumed = { calls.add("resume-start"); gate.await(); calls.add("resume-end") },
            paused = { calls.add("pause") })
        h.start()
        h.signIn("sample", "input")
        assertTrue(h.state.value is SessionState.SignedIn)
        h.signOut()
        assertSame(SessionState.Checking, h.state.value)
        gate.complete(Unit)
        assertEquals(listOf("resume-start", "resume-end", "pause"), calls)
        assertEquals(SessionState.SignedOut(), h.state.value)
    }

    @Test fun logoutStillNotifiesOutboxOnNetworkFailure() {
        var paused = false
        val h = holder(session = { active }, logout = { throw java.io.IOException() }, paused = { paused = true })
        h.start()
        h.signOut()
        assertTrue(paused)
        assertTrue(h.state.value is SessionState.SignedOut)
    }

    @Test fun expiredSessionDoesNotLetOldCallbackSignOutTheNewLogin() {
        val h = holder(session = { active })
        h.start()
        val previous = h.state.value as SessionState.SignedIn
        h.onAuthExpired()
        assertEquals(SessionState.SignedOut("セッションの有効期限が切れました。再度ログインしてください"), h.state.value)
        h.signIn("sample", "input")
        val latest = h.state.value as SessionState.SignedIn
        assertNotSame(previous, latest)
        h.onAuthExpired(previous)
        assertSame(latest, h.state.value)
    }
}
