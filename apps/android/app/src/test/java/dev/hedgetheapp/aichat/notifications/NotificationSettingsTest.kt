package dev.hedgetheapp.aichat.notifications

import dev.hedgetheapp.aichat.core.model.SessionUser
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.core.network.classifyHttpStatus
import dev.hedgetheapp.aichat.ui.session.SessionState
import dev.hedgetheapp.aichat.ui.settings.NotificationSettingsHolder
import dev.hedgetheapp.aichat.ui.settings.NotificationSettingsStore
import dev.hedgetheapp.aichat.ui.settings.SettingsApi
import dev.hedgetheapp.aichat.ui.settings.SettingsJsonClient
import dev.hedgetheapp.aichat.ui.settings.parseFcmSubscription
import dev.hedgetheapp.aichat.ui.settings.parseNotificationPreferences
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.flow.MutableStateFlow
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
    private var pause: CompletableDeferred<Unit>? = null

    private suspend fun send(method: String, path: String, body: JsonElement? = null): ApiResult<JsonElement> {
        requests.add(Request(method, path, body))
        val reply = replies.removeFirst()
        val gate = pause
        pause = null
        if (gate != null) gate.await() else yield()
        return reply
    }

    private fun respond(json: String, status: Int = 200) {
        replies.addLast(ApiResult.Ok(Json.parseToJsonElement(json), status))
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
    private fun login() = SessionState.SignedIn(SessionUser("subject-1", "test@example.invalid"))
    private val sessions = MutableStateFlow<SessionState>(login())
    private fun session() = NotificationSession(sessions.value as SessionState.SignedIn, sessions) { expired = true }
    private lateinit var holder: NotificationSettingsHolder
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

    private suspend fun CoroutineScope.open() {
        holder = NotificationSettingsHolder(api, session(), this)
        respond(original)
        holder.load().join()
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
        val saving = holder.save()
        assertTrue(holder.flow.value.busy)
        assertFalse(holder.flow.value.canSave)
        holder.edit { it.copy(quietStartHhmm = "01:00") }
        holder.save().join()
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
        holder.save().join()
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
        holder.save().join()
        val state = holder.flow.value
        assertNull(state.saved)
        assertNull(state.draft)
        assertFalse(state.canSave)
        assertFalse(state.busy)
        holder.save().join()
        assertEquals(3, requests.size)
        respond(original)
        holder.load().join()
        assertEquals("06:00", holder.flow.value.draft?.quietEndHhmm)
    }

    @Test fun mismatchedPutReceiptRequiresAnotherGet() = runBlocking {
        open()
        holder.edit { it.copy(quietHoursEnabled = true) }
        respond(original)
        respond(original.replace("06:00", "05:45"))
        holder.save().join()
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
            holder.save().join()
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
        holder.save().join()
        assertTrue(expired)
        assertNull(holder.flow.value.saved)
        assertEquals(2, requests.size)
    }

    @Test fun testPushOutcomesKeepUnsavedSettings() = runBlocking {
        open()
        holder.edit { it.copy(quietHoursEnabled = true) }
        val draft = holder.flow.value.draft
        val saved = holder.flow.value.saved
        for ((reply, message) in listOf(
            """{"status":"sent","sent":2,"skipped":1,"failed":1}""" to "配信サービスが2件受理（スキップ 1件・失敗 1件）",
            """{"status":"failed","sent":0,"skipped":0,"failed":2}""" to "送信失敗（スキップ 0件・失敗 2件）",
            """{"status":"noop","sent":0,"skipped":3,"failed":0}""" to "送信なし（スキップ 3件）",
            """{"ok":true}""" to "結果不明",
            """{"status":"sent","sent":1,"skipped":0}""" to "結果不明",
            """{"status":"sent","sent":0,"skipped":1,"failed":0}""" to "結果不明",
            """{"status":"sent","sent":"1","skipped":1,"failed":0}""" to "結果不明",
            """{"status":"noop","sent":0,"skipped":-1,"failed":0}""" to "結果不明",
            """{"status":"other","sent":0,"skipped":0,"failed":0}""" to "結果不明",
        )) {
            respond(reply)
            holder.test().join()
            assertEquals("{}", request("POST", "/test"))
            assertEquals(message, holder.flow.value.message)
            assertTrue(holder.flow.value.canSave)
            assertEquals(saved, holder.flow.value.saved)
            assertEquals(draft, holder.flow.value.draft)
        }
        respond(204)
        holder.test().join()
        assertEquals("結果不明", holder.flow.value.message)
        assertEquals(draft, holder.flow.value.draft)
    }

    @Test fun reentryWaitsForOldPutAndItsVerificationBeforeAllowingNewEdits() = runBlocking {
        val store = NotificationSettingsStore()
        val appScope = this
        fun enter() = checkNotNull(store.bind(session(), appScope, api))
        try {
            val first = enter()
            respond(original)
            first.load().join()
            first.edit { it.copy(quietStartHhmm = "23:45") }
            val put = CompletableDeferred<Unit>()
            pause = put
            respond(503)
            val screen = launch(start = CoroutineStart.UNDISPATCHED) { first.save().join() }
            screen.cancel()
            val next = enter()
            assertSame(first, next)
            next.load().join()
            next.edit { it.copy(quietStartHhmm = "01:00") }
            next.save().join()
            assertEquals(2, requests.size)
            assertTrue(next.flow.value.busy)
            assertFalse(next.flow.value.canSave)

            val check = CompletableDeferred<Unit>()
            pause = check
            respond(original.replace("22:00", "20:30"))
            put.complete(Unit)
            yield()
            assertEquals(3, requests.size)
            assertNull(next.flow.value.saved)
            enter().load().join()
            next.save().join()
            assertEquals(3, requests.size)
            check.complete(Unit)
            yield()
            assertEquals("20:30", next.flow.value.draft?.quietStartHhmm)
            assertFalse(next.flow.value.canSave)
            next.edit { it.copy(quietStartHhmm = "01:00") }
            respond(original.replace("22:00", "01:00"))
            next.save().join()
            assertEquals("01:00", first.flow.value.saved?.preferences?.quietStartHhmm)
            assertEquals(listOf("GET", "PUT", "GET", "PUT"), requests.map { it.method })
        } finally {
            sessions.value = SessionState.SignedOut()
        }
    }

    @Test fun confirmedWriteSurvivesRecreationAndCannotBeResubmitted() = runBlocking {
        val store = NotificationSettingsStore()
        try {
            val first = checkNotNull(store.bind(session(), this, api))
            respond(original)
            first.load().join()
            first.edit { it.copy(quietStartHhmm = "23:45") }
            val gate = CompletableDeferred<Unit>()
            pause = gate
            respond(original.replace("22:00", "23:45"))
            val pending = first.save()
            val recreated = checkNotNull(store.bind(session(), this, api))
            recreated.load().join()
            recreated.save().join()
            assertTrue(recreated.flow.value.busy)
            gate.complete(Unit)
            pending.join()
            assertEquals("23:45", recreated.flow.value.saved?.preferences?.quietStartHhmm)
            recreated.save().join()
            assertEquals(listOf("GET", "PUT"), requests.map { it.method })
        } finally {
            sessions.value = SessionState.SignedOut()
        }
    }

    @Test fun oldPutCannotRefreshOrExpireSameUserAfterRelogin() = runBlocking {
        val store = NotificationSettingsStore()
        try {
            for (status in listOf(503, 401)) {
                val old = checkNotNull(store.bind(session(), this, api))
                respond(original)
                old.load().join()
                old.edit { it.copy(quietHoursEnabled = true) }
                val gate = CompletableDeferred<Unit>()
                pause = gate
                respond(status)
                val pending = old.save()
                sessions.value = login()
                val fresh = checkNotNull(store.bind(session(), this, api))
                assertNotSame(old, fresh)
                respond(original.replace("22:00", "20:30"))
                fresh.load().join()
                val before = requests.size
                gate.complete(Unit)
                pending.join()
                old.load().join()
                assertEquals(before, requests.size)
                assertFalse(expired)
                assertEquals("20:30", fresh.flow.value.saved?.preferences?.quietStartHhmm)
            }
        } finally {
            sessions.value = SessionState.SignedOut()
        }
    }

    @Test fun verificationCannotAdoptAnotherAppUser() = runBlocking {
        open()
        holder.edit { it.copy(quietHoursEnabled = true) }
        respond(503)
        respond(original.replace("user-1", "user-2"))
        holder.save().join()
        assertNull(holder.flow.value.saved)
        assertFalse(holder.flow.value.canSave)
    }

    @Test fun postsInitialAndRotatedTokensAndDeletesByReceiptId() = runBlocking {
        val provider = PushTokenProvider { flowOf("dummy-first", "dummy-next") }
        val registrar = PushRegistrar(api, provider, session(), "test")
        respond(receipt, 201)
        respond(receipt.replace("device-1", "device-2"), 201)
        respond(204)
        registrar.registerAndObserve()
        for (token in listOf("dummy-first", "dummy-next")) {
            val expected = """{"channel":"fcm","endpoint":"$token","device_label":"test"}"""
            assertEquals(Json.parseToJsonElement(expected), Json.parseToJsonElement(request("POST", "/subscriptions")))
        }
        val registered = registrar.state.value as PushRegistration.Registered
        assertEquals("device-2", registered.receipt.id)
        assertNull(registered.receipt.lastUsedAt)
        request("DELETE", "/subscriptions/device-1")
        assertEquals(3, requests.size)
        respond("{}")
        assertTrue(api.deleteSubscription(registered.receipt.id) is ApiResult.Err)
        assertTrue(api.deleteSubscription("..") is ApiResult.Err)
    }

    @Test fun repeatedEndpointUpsertsWithoutDelete() = runBlocking {
        val registrar = PushRegistrar(api, PushTokenProvider { flowOf("dummy-a", "dummy-a") }, session())
        respond(receipt, 201)
        respond(receipt)
        registrar.registerAndObserve()
        assertEquals(listOf("POST", "POST"), requests.map { it.method })
        assertEquals("device-1", (registrar.state.value as PushRegistration.Registered).receipt.id)
    }

    @Test fun failedAndUnknownRegistrationPreservePreviousReceiptUntilConfirmed() = runBlocking {
        var token = "dummy-a"
        val registrar = PushRegistrar(api, PushTokenProvider { flowOf(token) }, session())
        respond(receipt)
        registrar.registerAndObserve()
        token = "dummy-b"
        respond(409)
        registrar.registerAndObserve()
        assertEquals(PushRegistration.Failed, registrar.state.value)
        respond("""{"id":"device-2"}""")
        registrar.registerAndObserve()
        assertEquals(PushRegistration.Unknown, registrar.state.value)
        assertEquals(listOf("POST", "POST", "POST"), requests.map { it.method })
        respond(receipt.replace("device-1", "device-2"))
        respond(204)
        registrar.registerAndObserve()
        assertEquals("$path/subscriptions/device-1", requests.last().path)
        assertEquals("DELETE", requests.last().method)
    }

    @Test fun unconfirmedDeleteIsVisibleAndRetriedWith404AsAlreadyAbsent() = runBlocking {
        var token = "dummy-a"
        val registrar = PushRegistrar(api, PushTokenProvider { flowOf(token) }, session())
        respond(receipt)
        registrar.registerAndObserve()
        token = "dummy-b"
        val second = receipt.replace("device-1", "device-2")
        respond(second)
        respond(503)
        registrar.registerAndObserve()
        assertEquals("device-2", (registrar.state.value as PushRegistration.CleanupUnknown).receipt.id)
        respond(second)
        respond(404)
        registrar.registerAndObserve()
        assertEquals("device-2", (registrar.state.value as PushRegistration.Registered).receipt.id)
        assertEquals(List(2) { "$path/subscriptions/device-1" },
            requests.filter { it.method == "DELETE" }.map { it.path })
    }

    @Test fun returningToPreviousEndpointNeverDeletesReactivatedReceipt() = runBlocking {
        val provider = PushTokenProvider { flowOf("dummy-a", "dummy-b", "dummy-a") }
        val registrar = PushRegistrar(api, provider, session())
        respond(receipt)
        respond(receipt.replace("device-1", "device-2"))
        respond(503)
        respond(receipt)
        respond(204)
        registrar.registerAndObserve()
        assertEquals("device-1", (registrar.state.value as PushRegistration.Registered).receipt.id)
        assertEquals(listOf("device-1", "device-2"),
            requests.filter { it.method == "DELETE" }.map { it.path.substringAfterLast('/') })
    }

    @Test fun loginChangeDuringRotationPreventsOldDeleteAndFurtherPosts() = runBlocking {
        var tokens = flowOf("dummy-a")
        val registrar = PushRegistrar(api, PushTokenProvider { tokens }, session())
        respond(receipt)
        registrar.registerAndObserve()
        tokens = flowOf("dummy-b", "dummy-c")
        val gate = CompletableDeferred<Unit>()
        pause = gate
        respond(receipt.replace("device-1", "device-2"))
        val old = launch(start = CoroutineStart.UNDISPATCHED) { registrar.registerAndObserve() }
        sessions.value = login()
        val fresh = PushRegistrar(api, PushTokenProvider { flowOf("dummy-x") }, session())
        respond(receipt.replace("device-1", "device-3"))
        fresh.registerAndObserve()
        gate.complete(Unit)
        old.join()
        registrar.registerAndObserve()
        assertEquals(listOf("POST", "POST", "POST"), requests.map { it.method })
        assertEquals("device-3", (fresh.state.value as PushRegistration.Registered).receipt.id)
        assertFalse(expired)
    }

    @Test fun expiryDuringDeleteStopsFurtherRegistrations() = runBlocking {
        val provider = PushTokenProvider { flowOf("dummy-a", "dummy-b", "dummy-c") }
        val registrar = PushRegistrar(api, provider, session())
        respond(receipt)
        respond(receipt.replace("device-1", "device-2"))
        respond(401)
        registrar.registerAndObserve()
        assertTrue(expired)
        assertTrue(registrar.state.value is PushRegistration.CleanupUnknown)
        assertEquals(listOf("POST", "POST", "DELETE"), requests.map { it.method })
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
        val registrar = PushRegistrar(api, PushTokenProvider { flowOf("dummy-first", "dummy-next") }, session())
        respond(401)
        registrar.registerAndObserve()
        assertTrue(expired)
        assertEquals(PushRegistration.Failed, registrar.state.value)
        assertEquals(1, requests.size)
    }

    @Test fun tokenProviderFailureDoesNotRegister() = runBlocking {
        val registrar = PushRegistrar(api, PushTokenProvider { flow { error("unavailable") } }, session())
        registrar.registerAndObserve()
        assertEquals(PushRegistration.Failed, registrar.state.value)
        assertTrue(requests.isEmpty())
    }
}
