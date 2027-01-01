package dev.hedgetheapp.aichat.notifications

import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.ui.session.SessionState
import dev.hedgetheapp.aichat.ui.settings.PushSubscriptionDto
import dev.hedgetheapp.aichat.ui.settings.SettingsApi
import dev.hedgetheapp.aichat.ui.settings.isNotificationRejection
import dev.hedgetheapp.aichat.ui.settings.isSessionExpiredError
import java.security.MessageDigest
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
    data class CleanupUnknown(val receipt: PushSubscriptionDto, val currentAtRisk: Boolean) : PushRegistration
    data object Failed : PushRegistration
    data class Unknown(
        val lastConfirmed: PushSubscriptionDto?,
        val currentConfirmed: Boolean,
        val unresolvedCount: Int,
        val cleanupUnknown: Boolean,
    ) : PushRegistration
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
    // Count attempts per digest for this registrar's lifetime. Never retain a
    // replayable token or expose the digest in registration state.
    private val unresolvedPosts = mutableMapOf<List<Byte>, Int>()
    // Only unsent or explicitly rejected deletes may be attempted. An ambiguous
    // DELETE can still remove the row after an upsert returns the very same ID.
    private val pendingDeletes = mutableSetOf<String>()
    private val unresolvedDeletes = mutableSetOf<String>()

    fun belongsTo(owner: SessionState.SignedIn) =
        session.active && session.owner === owner

    suspend fun registerAndObserve() {
        if (!session.active || !observing.tryLock()) return
        try {
            provider.tokens()
                .catch { if (session.active) publish(confirmed = false) }
                .takeWhile { token -> session.active && register(token) }
                .collect()
        } finally {
            if (session.active && registration.value == PushRegistration.Pending) publish(confirmed = false)
            observing.unlock()
        }
    }

    private fun publish(confirmed: Boolean) {
        val receipt = current
        val cleanupUnknown = pendingDeletes.isNotEmpty() || unresolvedDeletes.isNotEmpty()
        registration.value = when {
            unresolvedPosts.isNotEmpty() ->
                PushRegistration.Unknown(receipt, confirmed, unresolvedPosts.values.sum(), cleanupUnknown)
            cleanupUnknown && receipt != null ->
                PushRegistration.CleanupUnknown(receipt, receipt.id in unresolvedDeletes)
            confirmed && receipt != null -> PushRegistration.Registered(receipt)
            else -> PushRegistration.Failed
        }
    }

    /** Stop the stream on expiry or login change, including between POST and DELETE. */
    private suspend fun register(token: String): Boolean {
        if (token.isBlank() || deviceLabel?.isBlank() == true) {
            publish(confirmed = false)
            return true
        }
        registration.value = PushRegistration.Pending
        val fingerprint = MessageDigest.getInstance("SHA-256").digest(token.trim().toByteArray()).toList()
        // Include this POST before suspending in case its response is lost to cancellation.
        val previous = unresolvedPosts[fingerprint] ?: 0
        unresolvedPosts[fingerprint] = previous + 1
        val result = api.registerFcmSubscription(token, deviceLabel)
        if (!session.active) return false
        // POSTs are serialized. A receipt or rejection settles only this attempt.
        // An earlier upsert can still insert a new row after this receipt is deleted.
        if (result is ApiResult.Ok || result is ApiResult.Err && result.isNotificationRejection()) {
            if (previous == 0) unresolvedPosts.remove(fingerprint)
            else unresolvedPosts[fingerprint] = previous
        }
        val receipt = when (result) {
            is ApiResult.Ok -> result.value
            is ApiResult.Err -> {
                publish(confirmed = false)
                if (isSessionExpiredError(result)) {
                    session.onAuthExpired()
                    return false
                }
                return true
            }
        }
        current?.let { if (it.id !in unresolvedDeletes) pendingDeletes.add(it.id) }
        current = receipt
        pendingDeletes.remove(receipt.id)
        if (receipt.id in unresolvedDeletes) {
            // No versioned DELETE or lookup. Keep the previous working subscription.
            publish(confirmed = false)
            return true
        }
        for (id in pendingDeletes.toList()) {
            pendingDeletes.remove(id)
            unresolvedDeletes.add(id)
            val deletion = api.deleteSubscription(id)
            if (!session.active) return false
            if (deletion is ApiResult.Ok || deletion is ApiResult.Err && deletion.isNotificationRejection()) {
                unresolvedDeletes.remove(id)
                if (deletion is ApiResult.Err && deletion.status != 404) pendingDeletes.add(id)
            }
            if (isSessionExpiredError(deletion)) {
                publish(confirmed = false)
                session.onAuthExpired()
                return false
            }
        }
        publish(confirmed = true)
        return true
    }
}
