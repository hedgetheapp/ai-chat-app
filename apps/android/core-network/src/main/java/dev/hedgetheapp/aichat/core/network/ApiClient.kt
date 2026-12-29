package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.session.CfAccessStore
import dev.hedgetheapp.aichat.core.session.CookieStore
import dev.hedgetheapp.aichat.core.session.CookieUse
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

private val jsonType = "application/json".toMediaType()
// Existing F3 wrappers discard exactly these three response bodies. cancel and messages never match.
private val bodylessJobAction = Regex("""/api/v1/jobs/[^/]+/(?:approve|reject|confirm-handoff)""")
private val number = Regex("""-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?""")

// JsonElement also represents raw unquoted literals. A bare word is not JSON.
private fun JsonElement.validLiterals(): Boolean = when (this) {
    is JsonObject -> values.all { it.validLiterals() }
    is JsonArray -> all { it.validLiterals() }
    is JsonPrimitive -> isString || content == "null" || content == "true" ||
        content == "false" || number.matches(content)
}

// Some tree readers accept literal control bytes inside quoted strings. JSON never does.
private fun String.hasValidControls(): Boolean {
    var quoted = false
    var escaped = false
    for (ch in this) {
        if (ch < ' ' && (quoted || (ch != '\n' && ch != '\r' && ch != '\t'))) return false
        if (escaped) escaped = false
        else if (quoted && ch == '\\') escaped = true
        else if (ch == '"') quoted = !quoted
    }
    return !quoted && !escaped
}

class ApiClient(baseUrl: String, private val cookieStore: CookieStore, cfAccessStore: CfAccessStore? = null) {
    private val base = baseUrl.toHttpUrl().also {
        require(it.username.isEmpty() && it.password.isEmpty() && it.query == null && it.fragment == null)
    }
    val baseUrl: String = base.toString().removeSuffix("/")
    val okHttpClient: OkHttpClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .addInterceptor(HostCookieJar(base, cookieStore, cfAccessStore = cfAccessStore))
        .build()

    suspend fun getJson(path: String) = json("GET", path, null)
    suspend fun putJson(path: String, body: JsonElement?) = json("PUT", path, body)
    suspend fun patchJson(path: String, body: JsonElement?) = json("PATCH", path, body)
    suspend fun deleteJson(path: String) = json("DELETE", path, null)

    suspend fun postJson(path: String, body: JsonElement?): ApiResult<JsonElement> {
        val url = base.resolve(path)
        if (url != null && url.sameOrigin(base) && bodylessJobAction.matches(url.encodedPath))
            return postIgnoringBody(path, body).asLegacyBodylessResult()
        return json("POST", path, body)
    }

    // For endpoints whose success body is evidence the caller must verify
    // (U-28 approve: status + successor_job_id). Bypasses the legacy
    // body-discarding job-action contract above; error bodies still surface
    // through ApiResult.Err.rawBody via send().
    suspend fun postJsonReadingBody(path: String, body: JsonElement?): ApiResult<JsonElement> =
        json("POST", path, body)

    // Explicit body-discarding contract. Never use this to acknowledge a submitted message.
    internal suspend fun postIgnoringBody(path: String, body: JsonElement?): ApiResult<Unit> =
        send("POST", path, body) { ApiResult.Ok(Unit, it.code) }

    private suspend fun json(method: String, path: String, body: JsonElement?): ApiResult<JsonElement> =
        send(method, path, body) { response ->
            val raw = response.body?.string().orEmpty()
            val parsed = try {
                if (!raw.hasValidControls() || raw.isBlank()) null
                else Json.parseToJsonElement(raw).takeIf { it.validLiterals() }
            } catch (_: SerializationException) { null }
            if (parsed == null) ApiResult.Err(HttpKind.UNKNOWN, response.code, raw)
            else ApiResult.Ok(parsed, response.code)
        }

    private suspend fun <T> send(method: String, path: String, body: JsonElement?,
                                 success: (Response) -> ApiResult<T>): ApiResult<T> {
        val target = base.resolve(path)
        if (target == null || !target.sameOrigin(base) ||
            target.username.isNotEmpty() || target.password.isNotEmpty())
            return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        val use = cookieUse(method, target)
        // Capture BEFORE dispatching/scheduling HTTP. An old queued call never acquires
        // credentials from a later login. Logout invalidates locally even if HTTP is cancelled.
        val exchange = try {
            if (use == CookieUse.REQUEST) cookieStore.begin(base.host, use)
            else withContext(NonCancellable) { cookieStore.begin(base.host, use) }
        } catch (_: IOException) { return ApiResult.Err(HttpKind.UNKNOWN, -1, null) }
        try {
            return withContext(Dispatchers.IO) {
                val payload = when {
                    body != null -> body.toString().encodeToByteArray().toRequestBody(jsonType)
                    method == "POST" || method == "PUT" -> ByteArray(0).toRequestBody(null)
                    else -> null
                }
                val bound = BoundExchange(exchange)
                val request = Request.Builder().url(target).method(method, payload)
                    .tag(BoundExchange::class.java, bound).build()
                okHttpClient.newCall(request).execute().use { response ->
                    val status = response.code
                    val kind = classifyHttpStatus(status)
                    if (kind != HttpKind.OK) {
                        // The response head is authoritative even if reading diagnostics fails.
                        val diagnostic = try { response.body?.string() } catch (_: IOException) { null }
                        ApiResult.Err(kind, status, diagnostic, bound.cookiePersistenceFailed)
                    } else if (bound.cookiePersistenceFailed) {
                        // An HTTP 2xx does not commit a local session. Do not run any success decoder.
                        ApiResult.Err(HttpKind.UNKNOWN, status, null, cookiePersistenceFailed = true)
                    } else try { success(response) } catch (_: IOException) {
                        ApiResult.Err(HttpKind.UNKNOWN, status, null)
                    }
                }
            }
        } catch (_: IOException) {
            return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        } finally {
            if (use != CookieUse.REQUEST) withContext(NonCancellable) { cookieStore.finishAuth(exchange) }
        }
    }
}

// Source-compatible wrappers whose public value type is still JsonElement. Not a parser or receipt.
internal fun ApiResult<Unit>.asLegacyBodylessResult(): ApiResult<JsonElement> = when (this) {
    is ApiResult.Err -> this
    is ApiResult.Ok -> ApiResult.Ok(kotlinx.serialization.json.JsonNull, status)
}
