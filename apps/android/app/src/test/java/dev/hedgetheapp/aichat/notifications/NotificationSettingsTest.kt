package dev.hedgetheapp.aichat.notifications

import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.core.network.classifyHttpStatus
import dev.hedgetheapp.aichat.ui.settings.NotificationSettingsHolder
import dev.hedgetheapp.aichat.ui.settings.SettingsApi
import dev.hedgetheapp.aichat.ui.settings.SettingsJsonClient
import dev.hedgetheapp.aichat.ui.settings.parseFcmSubscription
import dev.hedgetheapp.aichat.ui.settings.parseNotificationPreferences
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import org.junit.Assert.*
import org.junit.Test

class NotificationSettingsTest {
    private data class Request(val method: String, val path: String, val body: JsonElement?)
    private val requests = mutableListOf<Request>()
    private val replies = ArrayDeque<ApiResult<JsonElement>>()
    private var inspected = 0

    private suspend fun send(method: String, path: String, body: JsonElement? = null): ApiResult<JsonElement> {
        requests.add(Request(method, path, body))
        yield() // keep the request in flight until the next dispatch
        return replies.removeFirst()
    }

    private fun respond(json: String) {
        replies.addLast(ApiResult.Ok(Json.parseToJsonElement(json), 200))
    }

    private fun respond(status: Int) {
        // ApiClient returns UNKNOWN for an empty JSON success body.
        val kind = if (status == 204) HttpKind.UNKNOWN else classifyHttpStatus(status)
        replies.addLast(ApiResult.Err(kind, status, ""))
    }

    private val api = SettingsApi(SettingsJsonClient(
        getJson = { send("GET", it) },
        putJson = { path, body -> send("PUT", path, body) },
        postJson = { path, body -> send("POST", path, body) },
        patchJson = { _, _ -> error("Unexpected PATCH") },
        deleteJson = { send("DELETE", it) },
    ))
    private var expired = false
    private val holder by lazy { NotificationSettingsHolder(api) { expired = true } }
    private val path = "/api/v1/notifications"
    private val original = """
        {"user_id":"user-1","updated_at":"2027-01-01T00:00:00Z","quiet_hours_enabled":false,
         "quiet_start_hhmm":"22:00","quiet_end_hhmm":"06:00","timezone":"Europe/Paris",
         "notify_approval_waiting":false,"notify_critical_error":true}
    """.trimIndent()
    private val receipt = """
        {"id":"device-1","channel":"fcm","device_label":"test","created_at":"2027-01-01T09:00:00+09:00",
         "last_used_at":null}
    """.trimIndent()

    private fun request(method: String, route: String): String {
        val request = requests[inspected++]
        assertEquals(method, request.method)
        assertEquals(path + route, request.path)
        return request.body.toString()
    }

    private suspend fun open() {
        respond(original)
        holder.load()
        request("GET", "/preferences")
        assertEquals("user-1", holder.flow.value.saved?.userId)
        assertFalse(holder.flow.value.canSave)
    }

    @Test fun savesOnlySixFieldsAndGuardsAgainstDoubleSubmit() = runBlocking {
        open()
        holder.edit { it.copy(
            quietHoursEnabled = true, quietStartHhmm = "23:45", quietEndHhmm = "07:05",
            notifyApprovalWaiting = true, notifyCriticalError = false,
        ) }
        val expected = """
            {"quiet_hours_enabled":true,"quiet_start_hhmm":"23:45","quiet_end_hhmm":"07:05",
             "timezone":"Europe/Paris","notify_approval_waiting":true,"notify_critical_error":false}
        """.trimIndent()
        val response = expected.dropLast(1) + ""","user_id":"user-1","updated_at":"2027-01-02T00:00:00Z"}"""
        respond(response)
        val saving = launch(start = CoroutineStart.UNDISPATCHED) { holder.save() }
        assertTrue(holder.flow.value.busy)
        assertFalse(holder.flow.value.canSave)
        holder.edit { it.copy(quietStartHhmm = "01:00") }
        holder.save()
        saving.join()
        assertEquals(Json.parseToJsonElement(expected), Json.parseToJsonElement(request("PUT", "/preferences")))
        assertEquals(2, requests.size)
        val state = holder.flow.value
        assertEquals("2027-01-02T00:00:00Z", state.saved?.updatedAt)
        assertEquals("23:45", state.draft?.quietStartHhmm)
        assertEquals(state.saved?.preferences, state.draft)
        assertFalse(state.canSave)
        assertFalse(state.busy)
    }

    @Test fun failedPutUsesNewServerValuesInsteadOfDraftOrOldReceipt() = runBlocking {
        open()
        holder.edit { it.copy(quietStartHhmm = "23:30") }
        respond(503)
        respond(original.replace("22:00", "20:00"))
        holder.save()
        request("PUT", "/preferences")
        request("GET", "/preferences")
        val state = holder.flow.value
        assertEquals("20:00", state.draft?.quietStartHhmm)
        assertEquals(state.saved?.preferences, state.draft)
        assertFalse(state.canSave)
        assertNotNull(state.message)
    }

    @Test fun invalidPutReceiptAndFailedRefreshBlockResendUntilReload() = runBlocking {
        open()
        holder.edit { it.copy(quietEndHhmm = "08:45") }
        respond("""{"ok":true}""")
        respond(500)
        holder.save()
        val state = holder.flow.value
        assertNull(state.saved)
        assertNull(state.draft)
        assertFalse(state.canSave)
        assertFalse(state.busy)
        holder.save()
        assertEquals(3, requests.size)
        respond(original)
        holder.load()
        assertEquals("06:00", holder.flow.value.draft?.quietEndHhmm)
    }

    @Test fun mismatchedPutReceiptRequiresAnotherGet() = runBlocking {
        open()
        holder.edit { it.copy(quietHoursEnabled = true) }
        respond(original)
        respond(original.replace("06:00", "05:45"))
        holder.save()
        request("PUT", "/preferences")
        request("GET", "/preferences")
        assertEquals(false, holder.flow.value.saved?.preferences?.quietHoursEnabled)
        assertEquals("05:45", holder.flow.value.draft?.quietEndHhmm)
    }

    @Test fun rejectsInvalidHoursAndNonBooleanWireValues() = runBlocking {
        open()
        for (invalid in listOf("7:00", "24:00", "00:60", "09:", "０９:００")) {
            assertNull(parseNotificationPreferences(Json.parseToJsonElement(original.replace("22:00", invalid))))
            holder.edit { it.copy(quietStartHhmm = invalid) }
            holder.save()
        }
        assertEquals(1, requests.size)
        for (invalid in listOf("1", "\"true\"", "null")) {
            assertNull(parseNotificationPreferences(Json.parseToJsonElement(original.replace("true", invalid))))
        }
    }

    @Test fun authExpiryDoesNotCommitOrFetchUnderAnotherLogin() = runBlocking {
        open()
        holder.edit { it.copy(quietHoursEnabled = true) }
        respond(401)
        holder.save()
        assertTrue(expired)
        assertNull(holder.flow.value.saved)
        assertEquals(2, requests.size)
    }

    @Test fun testNotificationLeavesUnsavedSettingsAlone() = runBlocking {
        open()
        holder.edit { it.copy(quietHoursEnabled = true) }
        respond("""{"ok":true}""")
        holder.test()
        assertEquals("{}", request("POST", "/test"))
        assertTrue(holder.flow.value.canSave)
        assertEquals(false, holder.flow.value.saved?.preferences?.quietHoursEnabled)
        assertEquals(true, holder.flow.value.draft?.quietHoursEnabled)
    }

    @Test fun postsInitialAndRotatedTokensAndDeletesByReceiptId() = runBlocking {
        val provider = PushTokenProvider { flowOf("dummy-first", "dummy-next") }
        val registrar = PushRegistrar(api, provider, "test")
        respond(receipt)
        respond(receipt.replace("device-1", "device-2"))
        registrar.registerAndObserve { fail("Unexpected expiry") }
        for (token in listOf("dummy-first", "dummy-next")) {
            val expected = """{"channel":"fcm","endpoint":"$token","device_label":"test"}"""
            assertEquals(Json.parseToJsonElement(expected), Json.parseToJsonElement(request("POST", "/subscriptions")))
        }
        val registered = registrar.state.value as PushRegistration.Registered
        assertEquals("device-2", registered.receipt.id)
        assertNull(registered.receipt.lastUsedAt)
        respond(204)
        assertTrue(api.deleteSubscription(registered.receipt.id) is ApiResult.Ok)
        request("DELETE", "/subscriptions/device-2")
        assertTrue(api.deleteSubscription("..") is ApiResult.Err)
    }

    @Test fun validatesFcmReceiptAndOmitsAbsentLabel() = runBlocking {
        val minimal = receipt.replace("\"device_label\":\"test\",", "")
        respond(minimal)
        assertTrue(api.registerFcmSubscription("dummy-token") is ApiResult.Ok)
        assertEquals(Json.parseToJsonElement("""{"channel":"fcm","endpoint":"dummy-token"}"""),
            Json.parseToJsonElement(request("POST", "/subscriptions")))
        assertNull(parseFcmSubscription(Json.parseToJsonElement(receipt.replace("fcm", "web_push"))))
        assertNull(parseFcmSubscription(Json.parseToJsonElement(receipt.replace("last_used_at", "wrong_key"))))
        assertTrue(api.registerFcmSubscription(" ") is ApiResult.Err)
        assertEquals(1, requests.size)
    }

    @Test fun stopsSendingTokensWhenLoginExpires() = runBlocking {
        val registrar = PushRegistrar(api, PushTokenProvider { flowOf("dummy-first", "dummy-next") })
        respond(401)
        registrar.registerAndObserve { expired = true }
        assertTrue(expired)
        assertEquals(PushRegistration.Failed, registrar.state.value)
        assertEquals(1, requests.size)
    }

    @Test fun tokenProviderFailureDoesNotRegister() = runBlocking {
        val registrar = PushRegistrar(api, PushTokenProvider { flow { error("unavailable") } })
        registrar.registerAndObserve { fail("Unexpected expiry") }
        assertEquals(PushRegistration.Failed, registrar.state.value)
        assertTrue(requests.isEmpty())
    }
}
