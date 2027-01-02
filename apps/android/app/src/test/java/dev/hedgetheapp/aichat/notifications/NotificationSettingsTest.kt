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
import dev.hedgetheapp.aichat.ui.settings.pushRegistrationLabel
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
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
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

    private val api = settingsApi { send("GET", it) }
    private fun settingsApi(get: suspend (String) -> ApiResult<JsonElement>) = SettingsApi(SettingsJsonClient(
        getJson = get,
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
        holder = NotificationSettingsHolder(api, session(), this, mutableSetOf())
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

    @Test fun ambiguousPutShowsNewServerValuesReadOnlyEvenAfterSuccessfulGet() = runBlocking {
        open()
        holder.edit { it.copy(quietStartHhmm = "23:30") }
        respond(503)
        respond(original.replace("22:00", "20:00"))
        holder.save().join()
        request("PUT", "/preferences")
        request("GET", "/preferences")
        val state = holder.flow.value
        assertEquals("20:00", state.draft?.quietStartHhmm)
        assertNull(state.saved)
        assertFalse(state.canSave)
        assertNotNull(state.message)
        holder.edit { it.copy(quietStartHhmm = "01:00") }
        holder.save().join()
        assertEquals(state, holder.flow.value)
        assertEquals(3, requests.size)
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
        assertNull(holder.flow.value.saved)
        assertEquals(false, holder.flow.value.draft?.quietHoursEnabled)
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
            respond(400) // Definitive rejection. A 5xx cannot authorize a subsequent PUT.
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
        try {
            for (status in listOf(503, 401)) {
                val store = NotificationSettingsStore()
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
                assertNull(fresh.flow.value.saved)
                assertFalse(fresh.flow.value.canSave)
                val before = requests.size
                gate.complete(Unit)
                pending.join()
                old.load().join()
                assertEquals(before, requests.size)
                assertFalse(expired)
                assertNull(fresh.flow.value.saved)
                respond(original.replace("22:00", "20:30"))
                fresh.load().join()
                assertEquals(status == 401, fresh.flow.value.saved != null)
                assertEquals("20:30", fresh.flow.value.draft?.quietStartHhmm)
            }
        } finally {
            sessions.value = SessionState.SignedOut()
        }
    }

    @Test fun sameUserReloginRequiresReadStartedAfterOldPutSettles() = runBlocking {
        for (delayRead in listOf(false, true)) {
            val store = NotificationSettingsStore()
            val applyOld = CompletableDeferred<Unit>()
            val finishRead = CompletableDeferred<Unit>()
            var row = Json.parseToJsonElement(original).jsonObject
            var puts = 0
            var reads = 0
            val server = SettingsApi(SettingsJsonClient(
                getJson = {
                    val snapshot = row
                    if (++reads == 2 && delayRead) finishRead.await()
                    ApiResult.Ok(snapshot, 200)
                },
                putJson = { _, body ->
                    if (++puts == 1) applyOld.await()
                    row = JsonObject(row + checkNotNull(body).jsonObject)
                    ApiResult.Ok(row, 200)
                },
                postJson = { _, _ -> error("Unexpected POST") },
                patchJson = { _, _ -> error("Unexpected PATCH") },
                deleteJson = { error("Unexpected DELETE") },
            ))
            try {
                sessions.value = login()
                val old = checkNotNull(store.bind(session(), this, server))
                old.load().join()
                old.edit { it.copy(quietStartHhmm = "23:45") }
                val pending = old.save()
                sessions.value = SessionState.SignedOut()
                sessions.value = login()
                val fresh = checkNotNull(store.bind(session(), this, server))
                val read = fresh.load()
                fresh.edit { it.copy(quietStartHhmm = "01:00") }
                fresh.save().join()
                assertEquals(1, puts)
                assertNull(fresh.flow.value.saved)
                assertEquals("22:00", row.getValue("quiet_start_hhmm").jsonPrimitive.content)

                applyOld.complete(Unit)
                pending.join()
                finishRead.complete(Unit)
                read.join()
                assertEquals(2, reads)
                assertEquals("22:00", fresh.flow.value.draft?.quietStartHhmm)
                assertNull(fresh.flow.value.saved)
                fresh.edit { it.copy(quietStartHhmm = "01:00") }
                fresh.save().join()
                assertEquals(1, puts)

                fresh.load().join()
                assertEquals("23:45", fresh.flow.value.saved?.preferences?.quietStartHhmm)
                fresh.edit { it.copy(quietStartHhmm = "01:00") }
                fresh.save().join()
                assertEquals(2, puts)
                assertEquals("01:00", row.getValue("quiet_start_hhmm").jsonPrimitive.content)
                assertEquals("01:00", fresh.flow.value.saved?.preferences?.quietStartHhmm)
            } finally {
                applyOld.complete(Unit)
                finishRead.complete(Unit)
                sessions.value = SessionState.SignedOut()
            }
        }
    }

    @Test fun lostPutBlocksOnlyItsAppUserAcrossLogins() = runBlocking {
        val store = NotificationSettingsStore()
        try {
            val old = checkNotNull(store.bind(session(), this, api))
            respond(original)
            old.load().join()
            old.edit { it.copy(quietStartHhmm = "23:45") }
            respond(-1)
            respond(original)
            old.save().join()
            sessions.value = login()
            val other = checkNotNull(store.bind(session(), this, api))
            val otherRow = original.replace("user-1", "user-2")
            respond(otherRow)
            other.load().join()
            other.edit { it.copy(quietStartHhmm = "01:00") }
            respond(otherRow.replace("22:00", "01:00"))
            other.save().join()
            assertEquals("01:00", other.flow.value.saved?.preferences?.quietStartHhmm)

            sessions.value = login()
            val fresh = checkNotNull(store.bind(session(), this, api))
            respond(original.replace("22:00", "23:45"))
            fresh.load().join()
            assertNull(fresh.flow.value.saved)
            fresh.edit { it.copy(quietStartHhmm = "01:00") }
            fresh.save().join()
            assertEquals(2, requests.count { it.method == "PUT" })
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

    private val pushStore = PushRegistrar.Store()

    private suspend fun bindRegistrar(
        provider: PushTokenProvider,
        deviceLabel: String? = null,
        userId: String = "user-1",
    ): PushRegistrar {
        val client = settingsApi {
            assertEquals("$path/preferences", it)
            ApiResult.Ok(Json.parseToJsonElement(original.replace("user-1", userId)), 200)
        }
        return pushStore.bind(client, provider, session(), deviceLabel) as PushRegistrar
    }

    @Test fun postsInitialAndRotatedTokensAndDeletesByReceiptId() = runBlocking {
        val provider = PushTokenProvider { flowOf("dummy-first", "dummy-next") }
        val registrar = bindRegistrar(provider, "test")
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
        val registrar = bindRegistrar(PushTokenProvider { flowOf("dummy-a", "dummy-a") })
        respond(receipt, 201)
        respond(receipt)
        registrar.registerAndObserve()
        assertEquals(listOf("POST", "POST"), requests.map { it.method })
        assertEquals("device-1", (registrar.state.value as PushRegistration.Registered).receipt.id)
    }

    @Test fun failedAndUnknownRegistrationPreservePreviousReceiptUntilConfirmed() = runBlocking {
        var token = "dummy-a"
        val registrar = bindRegistrar(PushTokenProvider { flowOf(token) })
        respond(receipt)
        registrar.registerAndObserve()
        token = "dummy-b"
        respond(409)
        registrar.registerAndObserve()
        assertEquals(PushRegistration.Failed, registrar.state.value)
        respond("""{"id":"device-2"}""")
        registrar.registerAndObserve()
        val unknown = registrar.state.value as PushRegistration.Unknown
        assertEquals("device-1", unknown.lastConfirmed?.id)
        assertFalse(unknown.currentConfirmed)
        assertEquals(listOf("POST", "POST", "POST"), requests.map { it.method })
        respond(receipt.replace("device-1", "device-2"))
        respond(204)
        registrar.registerAndObserve()
        assertEquals("$path/subscriptions/device-1", requests.last().path)
        assertEquals("DELETE", requests.last().method)
        val recovered = registrar.state.value as PushRegistration.Unknown
        assertEquals("device-2", recovered.lastConfirmed?.id)
        assertTrue(recovered.currentConfirmed)
        assertEquals(1, recovered.unresolvedCount)
    }

    @Test fun rejectedPostLeavesNoUncertaintyAfterSuccessfulRetry() = runBlocking {
        val registrar = bindRegistrar(PushTokenProvider { flowOf("dummy-a") })
        respond(409)
        registrar.registerAndObserve()
        assertEquals(PushRegistration.Failed, registrar.state.value)
        respond(receipt, 201)
        registrar.registerAndObserve()
        assertEquals("device-1", (registrar.state.value as PushRegistration.Registered).receipt.id)
        assertEquals(listOf("POST", "POST"), requests.map { it.method })
    }

    @Test fun rejectedDeleteCanBeRetriedWith404AsAlreadyAbsent() = runBlocking {
        var token = "dummy-a"
        val registrar = bindRegistrar(PushTokenProvider { flowOf(token) })
        respond(receipt)
        registrar.registerAndObserve()
        token = "dummy-b"
        val second = receipt.replace("device-1", "device-2")
        respond(second)
        respond(403)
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
        val registrar = bindRegistrar(provider)
        respond(receipt)
        respond(receipt.replace("device-1", "device-2"))
        respond(503)
        respond(receipt)
        registrar.registerAndObserve()
        val state = registrar.state.value as PushRegistration.CleanupUnknown
        assertEquals("device-1", state.receipt.id)
        assertTrue(state.currentAtRisk)
        assertEquals(listOf("device-1"),
            requests.filter { it.method == "DELETE" }.map { it.path.substringAfterLast('/') })
    }

    @Test fun definitivelyRejectedDeleteAllowsSafeReactivation() = runBlocking {
        val provider = PushTokenProvider { flowOf("dummy-a", "dummy-b", "dummy-a") }
        val registrar = bindRegistrar(provider)
        respond(receipt)
        respond(receipt.replace("device-1", "device-2"))
        respond(403)
        respond(receipt)
        respond(204)
        registrar.registerAndObserve()
        assertEquals("device-1", (registrar.state.value as PushRegistration.Registered).receipt.id)
        assertEquals(listOf("device-1", "device-2"),
            requests.filter { it.method == "DELETE" }.map { it.path.substringAfterLast('/') })
    }

    /** Same endpoint upserts the same row. A lost reply and a delayed mutation are independent. */
    private inner class SubscriptionServer {
        val rows = mutableMapOf<String, String>()
        val posts = mutableListOf<String>()
        val deletes = mutableListOf<String>()
        var losePostReply = false
        var delayPost = false
        var delayDelete = false
        private var delayedEndpoint: String? = null
        private var delayedId: String? = null
        private var sequence = 0
        private var token = ""
        private fun upsert(endpoint: String) = rows.getOrPut(endpoint) { "device-${++sequence}" }

        private val client = SettingsApi(SettingsJsonClient(
            getJson = {
                assertEquals("$path/preferences", it)
                ApiResult.Ok(Json.parseToJsonElement(original), 200)
            },
            putJson = { _, _ -> error("Unexpected PUT") },
            patchJson = { _, _ -> error("Unexpected PATCH") },
            postJson = { _, body ->
                val endpoint = checkNotNull(body).jsonObject.getValue("endpoint").jsonPrimitive.content
                posts.add(endpoint)
                if (delayPost) {
                    check(delayedEndpoint == null)
                    delayedEndpoint = endpoint
                    ApiResult.Err(HttpKind.UNKNOWN, -1, null)
                } else {
                    val status = if (endpoint in rows) 200 else 201
                    val id = upsert(endpoint)
                    if (losePostReply) ApiResult.Err(HttpKind.UNKNOWN, -1, null)
                    else ApiResult.Ok(Json.parseToJsonElement(receipt.replace("device-1", id)), status)
                }
            },
            deleteJson = { path ->
                val id = path.substringAfterLast('/')
                deletes.add(id)
                if (delayDelete) {
                    check(delayedId == null)
                    delayedId = id
                    ApiResult.Err(HttpKind.UNKNOWN, -1, null)
                } else {
                    check(rows.values.remove(id))
                    ApiResult.Err(HttpKind.UNKNOWN, 204, "")
                }
            },
        ))
        private lateinit var observer: PushRegistrar
        val state get() = observer.state.value

        suspend fun bind() {
            observer = pushStore.bind(client, PushTokenProvider { flowOf(token) }, session()) as PushRegistrar
        }

        suspend fun register(endpoint: String) {
            if (!::observer.isInitialized) bind()
            token = endpoint
            observer.registerAndObserve()
        }

        fun applyDelayedPost() {
            upsert(checkNotNull(delayedEndpoint))
            delayedEndpoint = null
        }

        fun applyDelayedDelete() {
            check(rows.values.remove(checkNotNull(delayedId)))
            delayedId = null
        }
    }

    @Test fun lostPostRemainsUnresolvedEvenAfterRecoveringItsExistingReceipt() = runBlocking {
        val server = SubscriptionServer()
        server.register("dummy-a")
        server.losePostReply = true
        server.register("dummy-b")
        assertEquals(setOf("dummy-a", "dummy-b"), server.rows.keys)
        assertTrue(server.deletes.isEmpty())
        val lostId = server.rows.getValue("dummy-b")
        server.losePostReply = false
        server.register("dummy-c")
        val state = server.state as PushRegistration.Unknown
        assertEquals(server.rows.getValue("dummy-c"), state.lastConfirmed?.id)
        assertEquals(1, state.unresolvedCount)
        assertFalse(state.cleanupUnknown)
        assertFalse(state.toString().contains("dummy-"))
        assertEquals(setOf("dummy-b", "dummy-c"), server.rows.keys)
        server.register("dummy-b")
        val recovered = server.state as PushRegistration.Unknown
        assertEquals(lostId, recovered.lastConfirmed?.id)
        assertTrue(recovered.currentConfirmed)
        assertEquals(1, recovered.unresolvedCount)
        assertFalse(recovered.cleanupUnknown)
        assertEquals(mapOf("dummy-b" to lostId), server.rows)
    }

    @Test fun delayedPostCanRecreateDeletedEndpointAfterSuccessfulRetryAndRotation() = runBlocking {
        val server = SubscriptionServer()
        server.delayPost = true
        server.register("dummy-a")
        assertTrue(server.rows.isEmpty())
        val lost = server.state as PushRegistration.Unknown
        assertNull(lost.lastConfirmed)
        assertFalse(lost.currentConfirmed)
        assertEquals(1, lost.unresolvedCount)

        server.delayPost = false
        server.register("dummy-a")
        val firstId = server.rows.getValue("dummy-a")
        val recovered = server.state as PushRegistration.Unknown
        assertTrue(recovered.currentConfirmed)
        assertEquals(firstId, recovered.lastConfirmed?.id)
        assertEquals(1, recovered.unresolvedCount)
        assertFalse(recovered.cleanupUnknown)

        server.register("dummy-b")
        val secondId = server.rows.getValue("dummy-b")
        assertEquals(mapOf("dummy-b" to secondId), server.rows)
        assertEquals(listOf(firstId), server.deletes)
        val rotated = server.state as PushRegistration.Unknown
        assertTrue(rotated.currentConfirmed)
        assertEquals(secondId, rotated.lastConfirmed?.id)
        assertEquals(1, rotated.unresolvedCount)
        assertFalse(rotated.cleanupUnknown)

        server.applyDelayedPost()
        assertNotEquals(firstId, server.rows.getValue("dummy-a"))
        assertEquals(secondId, server.rows.getValue("dummy-b"))
        assertEquals(rotated, server.state)
        assertEquals(listOf("dummy-a", "dummy-a", "dummy-b"), server.posts)
    }

    @Test fun rejectedReEmissionDoesNotClearAnyEarlierUnknownPost() = runBlocking {
        var token = "dummy-b"
        val registrar = bindRegistrar(PushTokenProvider { flowOf(token) })
        for ((endpoint, status) in listOf("dummy-b" to -1, "dummy-c" to 503, "dummy-b" to -1, "dummy-b" to 409)) {
            token = endpoint
            respond(status)
            registrar.registerAndObserve()
        }
        assertEquals(3, (registrar.state.value as PushRegistration.Unknown).unresolvedCount)
        respond(receipt)
        registrar.registerAndObserve()
        val recovered = registrar.state.value as PushRegistration.Unknown
        assertEquals(3, recovered.unresolvedCount)
        assertTrue(recovered.currentConfirmed)
        assertEquals("device-1", recovered.lastConfirmed?.id)
        assertTrue(requests.none { it.method == "DELETE" })
    }

    @Test fun recoveringLostPostDoesNotClearAnUnrelatedDelayedDelete() = runBlocking {
        val server = SubscriptionServer()
        server.register("dummy-a")
        val firstId = server.rows.getValue("dummy-a")
        server.losePostReply = true
        server.register("dummy-b")
        server.losePostReply = false
        server.delayDelete = true
        server.register("dummy-c")
        val both = server.state as PushRegistration.Unknown
        assertTrue(both.cleanupUnknown)
        assertEquals(1, both.unresolvedCount)
        assertEquals(listOf(firstId), server.deletes)
        server.delayDelete = false
        val thirdId = server.rows.getValue("dummy-c")
        server.register("dummy-b")
        val recovered = server.state as PushRegistration.Unknown
        assertTrue(recovered.cleanupUnknown)
        assertTrue(recovered.currentConfirmed)
        assertEquals(1, recovered.unresolvedCount)
        assertEquals(server.rows.getValue("dummy-b"), recovered.lastConfirmed?.id)
        assertEquals(listOf(firstId, thirdId), server.deletes)
    }

    @Test fun lateDeleteCanRemoveReactivatedEndpointWithoutFalseConfirmationOrRetry() = runBlocking {
        val server = SubscriptionServer()
        server.register("dummy-a")
        val firstId = server.rows.getValue("dummy-a")
        server.delayDelete = true
        server.register("dummy-b")
        assertFalse((server.state as PushRegistration.CleanupUnknown).currentAtRisk)
        server.delayDelete = false
        server.register("dummy-b")
        assertEquals(listOf(firstId), server.deletes)
        server.register("dummy-a")
        val state = server.state as PushRegistration.CleanupUnknown
        assertTrue(state.currentAtRisk)
        assertEquals(firstId, state.receipt.id)
        server.applyDelayedDelete()
        assertEquals(setOf("dummy-b"), server.rows.keys)
        assertEquals(state, server.state)
        server.register("dummy-b")
        assertTrue(server.state is PushRegistration.CleanupUnknown)
        assertEquals(listOf(firstId), server.deletes)
    }

    @Test fun sameUserReloginKeepsUnknownPostsAfterRecoveringReceipt() = runBlocking {
        val server = SubscriptionServer()
        server.losePostReply = true
        server.register("dummy-a")
        server.register("dummy-a")
        val id = server.rows.getValue("dummy-a")
        sessions.value = login()
        server.bind()
        val inherited = server.state as PushRegistration.Unknown
        assertFalse(inherited.currentConfirmed)
        assertEquals(2, inherited.unresolvedCount)
        server.losePostReply = false
        server.register("dummy-a")
        val recovered = server.state as PushRegistration.Unknown
        assertEquals(id, recovered.lastConfirmed?.id)
        assertTrue(recovered.currentConfirmed)
        assertEquals(2, recovered.unresolvedCount)
        assertEquals(List(3) { "dummy-a" }, server.posts)
        assertTrue(server.deletes.isEmpty())
    }

    @Test fun sameUserReloginKeepsReactivatedReceiptAtRiskOfLateDelete() = runBlocking {
        val server = SubscriptionServer()
        server.register("dummy-a")
        val firstId = server.rows.getValue("dummy-a")
        server.delayDelete = true
        server.register("dummy-b")
        server.delayDelete = false
        server.register("dummy-a")
        assertTrue((server.state as PushRegistration.CleanupUnknown).currentAtRisk)
        sessions.value = login()
        server.bind()
        assertTrue((server.state as PushRegistration.CleanupUnknown).currentAtRisk)
        server.register("dummy-a")
        val fresh = server.state as PushRegistration.CleanupUnknown
        assertEquals(firstId, fresh.receipt.id)
        assertTrue(fresh.currentAtRisk)
        server.applyDelayedDelete()
        assertEquals(setOf("dummy-b"), server.rows.keys)
        assertEquals(fresh, server.state)
        assertEquals(listOf(firstId), server.deletes)
    }

    @Test fun sameUserReloginRetriesOnlyDefinitivelyRejectedCleanupAfterConfirmation() = runBlocking {
        val old = bindRegistrar(PushTokenProvider { flowOf("dummy-a", "dummy-b") })
        val second = receipt.replace("device-1", "device-2")
        respond(receipt)
        respond(second)
        respond(403)
        old.registerAndObserve()
        sessions.value = login()
        val fresh = bindRegistrar(PushTokenProvider { flowOf("dummy-b") })
        assertTrue(fresh.state.value is PushRegistration.CleanupUnknown)
        respond(409)
        fresh.registerAndObserve()
        assertTrue(fresh.state.value is PushRegistration.CleanupUnknown)
        assertEquals(1, requests.count { it.method == "DELETE" })
        respond(second)
        respond(404)
        fresh.registerAndObserve()
        assertTrue(fresh.state.value is PushRegistration.Registered)
        assertEquals(List(2) { "$path/subscriptions/device-1" },
            requests.filter { it.method == "DELETE" }.map { it.path })
    }

    @Test fun lateDelete401CannotExpireNewLoginOrClearInheritedRisk() = runBlocking {
        val old = bindRegistrar(PushTokenProvider { flowOf("dummy-a", "dummy-b", "dummy-c") })
        respond(receipt)
        respond(receipt.replace("device-1", "device-2"))
        respond(401)
        val gate = CompletableDeferred<Unit>()
        val rotation = launch(start = CoroutineStart.UNDISPATCHED) { old.registerAndObserve() }
        yield() // The second POST has started. Hold the following DELETE.
        pause = gate
        yield()
        assertEquals(listOf("POST", "POST", "DELETE"), requests.map { it.method })
        sessions.value = login()
        val fresh = bindRegistrar(PushTokenProvider { flowOf("dummy-a") })
        respond(receipt)
        fresh.registerAndObserve()
        val inherited = fresh.state.value as PushRegistration.CleanupUnknown
        assertTrue(inherited.currentAtRisk)
        gate.complete(Unit)
        rotation.join()
        assertFalse(expired)
        assertEquals(inherited, fresh.state.value)
        sessions.value = login()
        val next = bindRegistrar(PushTokenProvider { flowOf("dummy-a") })
        assertEquals(inherited, next.state.value)
        assertEquals(listOf("POST", "POST", "DELETE", "POST"), requests.map { it.method })
    }

    @Test fun sameLoginSubjectWithDifferentAppUserDoesNotShareSubscriptionRecords() = runBlocking {
        val old = bindRegistrar(PushTokenProvider { flowOf("dummy-a", "dummy-b", "dummy-c") })
        respond(receipt)
        respond(-1)
        respond(receipt.replace("device-1", "device-3"))
        respond(503)
        old.registerAndObserve()
        val previous = old.state.value as PushRegistration.Unknown
        assertTrue(previous.cleanupUnknown)
        sessions.value = login()
        val other = bindRegistrar(PushTokenProvider { flowOf("dummy-x") }, userId = "user-2")
        assertEquals(PushRegistration.Pending, other.state.value)
        respond(receipt.replace("device-1", "device-4"))
        other.registerAndObserve()
        assertEquals("device-4", (other.state.value as PushRegistration.Registered).receipt.id)
        assertEquals(1, requests.count { it.method == "DELETE" })
        sessions.value = login()
        val returning = bindRegistrar(PushTokenProvider { flowOf("dummy-c") })
        val inherited = returning.state.value as PushRegistration.Unknown
        assertTrue(inherited.cleanupUnknown)
        assertEquals(1, inherited.unresolvedCount)
        assertEquals("device-3", inherited.lastConfirmed?.id)
    }

    @Test fun failedIdentityReadStaysUnverifiedAfterSettingsLoadUntilSameUserRebinds() = runBlocking {
        val provider = PushTokenProvider { flowOf("dummy-a") }
        val old = bindRegistrar(provider)
        respond(-1)
        old.registerAndObserve()
        assertEquals(1, (old.state.value as PushRegistration.Unknown).unresolvedCount)

        sessions.value = login()
        val fresh = session()
        respond(503)
        val failed = checkNotNull(pushStore.bind(api, provider, fresh))
        assertEquals(PushBinding.Unverified, failed)
        holder = NotificationSettingsHolder(api, fresh, this, mutableSetOf())
        respond(original)
        holder.load().join()
        assertNotNull(holder.flow.value.draft)
        assertEquals("user-1", holder.flow.value.saved?.userId)
        assertEquals("登録状態未確認", pushRegistrationLabel(failed, fresh.owner) {
            error("Unverified binding cannot read subscription details")
        })

        respond(original)
        val recovered = pushStore.bind(api, provider, fresh) as PushRegistrar
        assertEquals(1, (recovered.state.value as PushRegistration.Unknown).unresolvedCount)
        assertEquals("登録未確認（1件）", pushRegistrationLabel(recovered, fresh.owner) { it.state.value })
        assertEquals(listOf("POST", "GET", "GET", "GET"), requests.map { it.method })
        assertFalse(expired)
    }

    @Test fun failedIdentityReadHidesDeleteDetailsUntilSameUserRebinds() = runBlocking {
        val old = bindRegistrar(PushTokenProvider { flowOf("dummy-a", "dummy-b", "dummy-a") })
        respond(receipt)
        respond(receipt.replace("device-1", "device-2"))
        respond(-1)
        respond(receipt)
        old.registerAndObserve()
        assertTrue((old.state.value as PushRegistration.CleanupUnknown).currentAtRisk)

        sessions.value = login()
        val fresh = session()
        val provider = PushTokenProvider { flowOf("dummy-a") }
        holder = NotificationSettingsHolder(api, fresh, this, mutableSetOf())
        respond(original)
        holder.load().join()
        assertNotNull(holder.flow.value.draft)
        respond(503)
        val failed = checkNotNull(pushStore.bind(api, provider, fresh))
        assertEquals("登録状態未確認", pushRegistrationLabel(failed, fresh.owner) { error("No verified owner") })
        respond(original)
        val recovered = pushStore.bind(api, provider, fresh) as PushRegistrar
        assertEquals("現行登録の解除未確認", pushRegistrationLabel(recovered, fresh.owner) { it.state.value })
        assertEquals(listOf("POST", "POST", "DELETE", "POST", "GET", "GET", "GET"), requests.map { it.method })
    }

    @Test fun unverifiedLoginCannotDisplayAnotherUsersReceiptOrUnknownCount() = runBlocking {
        val old = bindRegistrar(PushTokenProvider { flowOf("dummy-a", "dummy-b") })
        respond(receipt)
        respond(503)
        old.registerAndObserve()
        val previous = old.state.value as PushRegistration.Unknown
        assertEquals("device-1", previous.lastConfirmed?.id)
        assertEquals(1, previous.unresolvedCount)

        sessions.value = login()
        val other = session()
        holder = NotificationSettingsHolder(api, other, this, mutableSetOf())
        respond(original.replace("user-1", "user-2"))
        holder.load().join()
        assertEquals("user-2", holder.flow.value.saved?.userId)
        val provider = PushTokenProvider { error("Unverified login must not collect tokens") }
        respond(-1)
        respond("{}")
        val offline = checkNotNull(pushStore.bind(api, provider, other))
        val malformed = checkNotNull(pushStore.bind(api, provider, other))
        assertEquals(PushBinding.Unverified, offline)
        assertEquals(PushBinding.Unverified, malformed)
        for (binding in listOf(old, offline, malformed)) {
            assertEquals("登録状態未確認", pushRegistrationLabel(binding, other.owner) {
                error("Must not read another user's registration")
            })
        }
        assertEquals(listOf("POST", "POST", "GET", "GET", "GET"), requests.map { it.method })
        assertFalse(expired)
    }

    @Test fun unconfiguredSdkAndIdentityCheckHaveDistinctLabels() {
        val owner = session().owner
        assertEquals("未設定", pushRegistrationLabel(PushBinding.Unconfigured, owner) { error("No SDK") })
        assertEquals("本人確認中", pushRegistrationLabel(PushBinding.Checking, owner) { error("Still checking") })
    }

    @Test fun staleIdentityReadCannotBindOrExpireNewLogin() = runBlocking {
        val provider = PushTokenProvider { error("No token collection without a verified user") }
        for (status in listOf(200, 401)) {
            val gate = CompletableDeferred<Unit>()
            pause = gate
            if (status == 200) respond(original) else respond(status)
            val old = launch(start = CoroutineStart.UNDISPATCHED) {
                assertNull(pushStore.bind(api, provider, session()))
            }
            sessions.value = login()
            gate.complete(Unit)
            old.join()
        }
        respond(503)
        assertEquals(PushBinding.Unverified, pushStore.bind(api, provider, session()))
        assertEquals(List(3) { "GET" }, requests.map { it.method })
        assertFalse(expired)
    }

    @Test fun loginChangeDuringRotationPreventsOldDeleteAndFurtherPosts() = runBlocking {
        var tokens = flowOf("dummy-a")
        val registrar = bindRegistrar(PushTokenProvider { tokens })
        respond(receipt)
        registrar.registerAndObserve()
        tokens = flowOf("dummy-b", "dummy-c")
        val gate = CompletableDeferred<Unit>()
        pause = gate
        respond(receipt.replace("device-1", "device-2"))
        val old = launch(start = CoroutineStart.UNDISPATCHED) { registrar.registerAndObserve() }
        sessions.value = login()
        val fresh = bindRegistrar(PushTokenProvider { flowOf("dummy-x") })
        respond(receipt.replace("device-1", "device-3"))
        respond(204)
        fresh.registerAndObserve()
        // Only the new login may retire the last confirmed receipt.
        assertEquals(listOf("POST", "POST", "POST", "DELETE"), requests.map { it.method })
        assertEquals("$path/subscriptions/device-1", requests.last().path)
        val inherited = fresh.state.value as PushRegistration.Unknown
        assertEquals("device-3", inherited.lastConfirmed?.id)
        assertEquals(1, inherited.unresolvedCount)
        gate.complete(Unit)
        old.join()
        registrar.registerAndObserve()
        assertEquals(4, requests.size)
        assertEquals(inherited, fresh.state.value)
        sessions.value = login()
        val next = bindRegistrar(PushTokenProvider { flowOf("dummy-x") })
        assertEquals(inherited.copy(currentConfirmed = false), next.state.value)
        assertFalse(expired)
    }

    @Test fun expiryDuringDeleteStopsFurtherRegistrations() = runBlocking {
        val provider = PushTokenProvider { flowOf("dummy-a", "dummy-b", "dummy-c") }
        val registrar = bindRegistrar(provider)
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
        val registrar = bindRegistrar(PushTokenProvider { flowOf("dummy-first", "dummy-next") })
        respond(401)
        registrar.registerAndObserve()
        assertTrue(expired)
        assertEquals(PushRegistration.Failed, registrar.state.value)
        assertEquals(1, requests.size)
    }

    @Test fun tokenProviderFailureDoesNotRegister() = runBlocking {
        val registrar = bindRegistrar(PushTokenProvider { flow { error("unavailable") } })
        registrar.registerAndObserve()
        assertEquals(PushRegistration.Failed, registrar.state.value)
        assertTrue(requests.isEmpty())
    }
}
