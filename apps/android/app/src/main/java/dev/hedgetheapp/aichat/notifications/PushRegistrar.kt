package dev.hedgetheapp.aichat.notifications

import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.ui.settings.PushSubscriptionDto
import dev.hedgetheapp.aichat.ui.settings.SettingsApi
import dev.hedgetheapp.aichat.ui.settings.isSessionExpiredError
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.map

/** SDK adapter emits the current token on collection, then each onNewToken value. */
internal fun interface PushTokenProvider {
    fun tokens(): Flow<String>
}

internal sealed interface PushRegistration {
    data object Pending : PushRegistration
    data class Registered(val receipt: PushSubscriptionDto) : PushRegistration
    data object Failed : PushRegistration
}

/**
 * Run once per signed-in session with notification permission. Cancel on sign-out.
 * Only receipts reach the UI. The SDK owns token storage and renewal.
 */
internal class PushRegistrar(
    private val api: SettingsApi,
    private val provider: PushTokenProvider,
    private val deviceLabel: String? = null,
) {
    private val registration = MutableStateFlow<PushRegistration>(PushRegistration.Pending)
    val state = registration.asStateFlow()

    suspend fun registerAndObserve(onAuthExpired: () -> Unit) {
        val expired = provider.tokens()
            .catch { registration.value = PushRegistration.Failed }
            .map { token ->
                registration.value = PushRegistration.Pending
                val result = api.registerFcmSubscription(token, deviceLabel)
                registration.value = when (result) {
                    is ApiResult.Ok -> PushRegistration.Registered(result.value)
                    is ApiResult.Err -> PushRegistration.Failed
                }
                result
            }
            .firstOrNull(::isSessionExpiredError)
        if (expired != null) onAuthExpired()
    }
}
