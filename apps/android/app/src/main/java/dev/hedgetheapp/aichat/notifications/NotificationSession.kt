package dev.hedgetheapp.aichat.notifications

import dev.hedgetheapp.aichat.ui.session.SessionState
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first

/** Check on Main before each HTTP call and after each suspension, including a same-user relogin. */
internal class NotificationSession(
    val owner: SessionState.SignedIn,
    private val sessions: StateFlow<SessionState>,
    private val expire: (SessionState.SignedIn) -> Unit,
) {
    val active: Boolean get() = sessions.value === owner

    fun onAuthExpired() {
        if (active) expire(owner)
    }

    suspend fun awaitEnd() {
        sessions.first { it !== owner }
    }
}
