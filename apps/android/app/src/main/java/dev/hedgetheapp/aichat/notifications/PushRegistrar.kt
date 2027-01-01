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

/** A wired caller shows Checking until bind returns. Only a verified registrar has device details. */
internal sealed interface PushBinding {
    data object Unconfigured : PushBinding
    data object Checking : PushBinding
    data object Unverified : PushBinding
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
 * Bind through processStore on Main for each SignedIn instance. Observe on Main with
 * permission and cancel on logout. Only subscription records survive a login change.
 * After process restart there is no previous ID, operation history or lookup API.
 */
internal class PushRegistrar private constructor(
    private val api: SettingsApi,
    private val provider: PushTokenProvider,
    private val session: NotificationSession,
    private val deviceLabel: String?,
    private val subscriptions: Subscriptions,
) : PushBinding {
    companion object {
        val processStore = Store()
    }

    /** One store per installation/FCM provider. Never retain a session, API client or UI flow. */
    class Store {
        private val byAppUser = mutableMapOf<String, Subscriptions>()

        /** Discard null results from an ended session. An active login can fail verification. */
        suspend fun bind(
            api: SettingsApi,
            provider: PushTokenProvider,
            session: NotificationSession,
            deviceLabel: String? = null,
        ): PushBinding? {
            if (!session.active) return null
            // Subscription receipts omit user_id. Resolve it under this login before
            // accessing any prior record, even when the login subject looks identical.
            val preferences = api.notificationPreferences()
            if (!session.active) return null
            val userId = when (preferences) {
                is ApiResult.Ok -> preferences.value.userId
                is ApiResult.Err -> {
                    if (isSessionExpiredError(preferences)) session.onAuthExpired()
                    return if (session.active) PushBinding.Unverified else null
                }
            }
            val subscriptions = byAppUser.getOrPut(userId) { Subscriptions() }
            return PushRegistrar(api, provider, session, deviceLabel, subscriptions)
        }
    }

    private class Subscriptions {
        var generation = 0L
        var current: PushSubscriptionDto? = null
        // Count attempts per digest. Never retain the replayable token.
        val unresolvedPosts = mutableMapOf<List<Byte>, Int>()
        // Only unsent or explicitly rejected deletes may be attempted. An ambiguous
        // DELETE can still remove the row after an upsert returns the very same ID.
        val pendingDeletes = mutableSetOf<String>()
        val unresolvedDeletes = mutableSetOf<String>()
    }

    // A rebind also retires a previous observer within the same login. Its in-flight
    // operations were recorded before suspension and stay unresolved on handoff.
    private val generation = ++subscriptions.generation
    private val active get() = session.active && generation == subscriptions.generation
    private val registration = MutableStateFlow<PushRegistration>(PushRegistration.Pending)
    val state = registration.asStateFlow()
    private val observing = Mutex()
    private val unresolvedPosts = subscriptions.unresolvedPosts
    private val pendingDeletes = subscriptions.pendingDeletes
    private val unresolvedDeletes = subscriptions.unresolvedDeletes

    init {
        publish(confirmed = false, fallback = PushRegistration.Pending)
    }

    fun belongsTo(owner: SessionState.SignedIn) =
        active && session.owner === owner

    suspend fun registerAndObserve() {
        if (!active || !observing.tryLock()) return
        try {
            provider.tokens()
                .catch { if (active) publish(confirmed = false) }
                .takeWhile { token -> active && register(token) }
                .collect()
        } finally {
            if (active && registration.value == PushRegistration.Pending) publish(confirmed = false)
            observing.unlock()
        }
    }

    private fun publish(confirmed: Boolean, fallback: PushRegistration = PushRegistration.Failed) {
        val receipt = subscriptions.current
        val cleanupUnknown = pendingDeletes.isNotEmpty() || unresolvedDeletes.isNotEmpty()
        registration.value = when {
            unresolvedPosts.isNotEmpty() ->
                PushRegistration.Unknown(receipt, confirmed, unresolvedPosts.values.sum(), cleanupUnknown)
            cleanupUnknown && receipt != null ->
                PushRegistration.CleanupUnknown(receipt, receipt.id in unresolvedDeletes)
            confirmed && receipt != null -> PushRegistration.Registered(receipt)
            else -> fallback
        }
    }

    /** Stop the stream on expiry or login change, including between POST and DELETE. */
    private suspend fun register(token: String): Boolean {
        if (token.isBlank() || deviceLabel?.isBlank() == true) {
            publish(confirmed = false)
            return true
        }
        registration.value = PushRegistration.Pending
        if (!active) return false
        val fingerprint = MessageDigest.getInstance("SHA-256").digest(token.trim().toByteArray()).toList()
        // Include this POST before suspending in case its response is lost to cancellation.
        val previous = unresolvedPosts[fingerprint] ?: 0
        unresolvedPosts[fingerprint] = previous + 1
        val result = api.registerFcmSubscription(token, deviceLabel)
        if (!active) return false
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
        subscriptions.current?.let { if (it.id !in unresolvedDeletes) pendingDeletes.add(it.id) }
        subscriptions.current = receipt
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
            if (!active) return false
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
