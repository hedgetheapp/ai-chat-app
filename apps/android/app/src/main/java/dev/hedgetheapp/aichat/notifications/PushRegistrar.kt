package dev.hedgetheapp.aichat.notifications

import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.ui.session.SessionState
import dev.hedgetheapp.aichat.ui.settings.PushSubscriptionDto
import dev.hedgetheapp.aichat.ui.settings.SettingsApi
import dev.hedgetheapp.aichat.ui.settings.isSessionExpiredError
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.takeWhile
import kotlinx.coroutines.sync.Mutex

/** SDK adapter emits the current token on collection, then each onNewToken value. */
internal fun interface PushTokenProvider {
    fun tokens(): Flow<String>
}

internal sealed interface PushRegistration {
    data object Pending : PushRegistration
    data class Registered(val receipt: PushSubscriptionDto) : PushRegistration
    data class CleanupUnknown(val receipt: PushSubscriptionDto) : PushRegistration
    data object Failed : PushRegistration
    data object Unknown : PushRegistration
}

/**
 * One registrar per device/provider and SignedIn instance. Observe on Main with permission,
 * cancel on logout. A single collector processes token generations in order, including cleanup.
 * Receipts are memory-only. After process restart there is no previous ID and no lookup API.
 * Reposting the SDK's current token can recover only that endpoint's receipt.
 */
internal class PushRegistrar(
    private val api: SettingsApi,
    private val provider: PushTokenProvider,
    private val session: NotificationSession,
    private val deviceLabel: String? = null,
) {
    private val registration = MutableStateFlow<PushRegistration>(PushRegistration.Pending)
    val state = registration.asStateFlow()
    private val observing = Mutex()
    private var current: PushSubscriptionDto? = null
    private val pendingDeletes = mutableSetOf<String>()

    fun belongsTo(owner: SessionState.SignedIn) =
        session.active && session.owner === owner

    suspend fun registerAndObserve() {
        if (!session.active || !observing.tryLock()) return
        try {
            provider.tokens()
                .catch { if (session.active) registration.value = PushRegistration.Failed }
                .takeWhile { token -> session.active && register(token) }
                .collect()
        } finally {
            observing.unlock()
        }
    }

    /** Stop the stream on expiry or login change, including between POST and DELETE. */
    private suspend fun register(token: String): Boolean {
        registration.value = PushRegistration.Pending
        val result = api.registerFcmSubscription(token, deviceLabel)
        if (!session.active) return false
        val receipt = when (result) {
            is ApiResult.Ok -> result.value
            is ApiResult.Err -> {
                registration.value = if (result.status in 400..499) PushRegistration.Failed else PushRegistration.Unknown
                if (isSessionExpiredError(result)) {
                    session.onAuthExpired()
                    return false
                }
                return true
            }
        }
        // Endpoint upserts return the same ID on re-emission. Also protect A -> B -> A
        // if deleting A was inconclusive. No token needs to be stored or exposed.
        current?.let { pendingDeletes.add(it.id) }
        current = receipt
        pendingDeletes.remove(receipt.id)
        for (id in pendingDeletes.toList()) {
            val deletion = api.deleteSubscription(id)
            if (!session.active) return false
            when {
                deletion is ApiResult.Ok || deletion is ApiResult.Err && deletion.status == 404 ->
                    pendingDeletes.remove(id)
                isSessionExpiredError(deletion) -> {
                    registration.value = PushRegistration.CleanupUnknown(receipt)
                    session.onAuthExpired()
                    return false
                }
            }
        }
        registration.value = if (pendingDeletes.isEmpty()) PushRegistration.Registered(receipt)
            else PushRegistration.CleanupUnknown(receipt)
        return true
    }
}
