package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.session.CookieStore
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.runBlocking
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

private val jsonType = "application/json".toMediaType()
private val mutating = setOf("POST", "PUT", "PATCH", "DELETE")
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

class ApiClient(baseUrl: String, cookieStore: CookieStore) {
    private val base = baseUrl.toHttpUrl().also {
        require(it.username.isEmpty() && it.password.isEmpty() && it.query == null && it.fragment == null)
    }
    val baseUrl: String = base.toString().removeSuffix("/")
    private val origin = base.newBuilder().encodedPath("/").build().toString().removeSuffix("/")
    private val jar = HostCookieJar(base, cookieStore)

    val okHttpClient: OkHttpClient = OkHttpClient.Builder()
        .cookieJar(jar)
        // Do not forward a sign-in POST or Cookie/Origin headers via a redirect.
        .followRedirects(false)
        .followSslRedirects(false)
        .addInterceptor { chain ->
            val request = chain.request()
            if (!request.url.sameOrigin(base) || request.url.username.isNotEmpty() ||
                request.url.password.isNotEmpty()) throw IOException("Outside configured API origin")
            val builder = request.newBuilder().header("Accept", "application/json")
            if (request.method in mutating) builder.header("Origin", origin)
            val response = chain.proceed(builder.build())
            if (response.code == 401) {
                // BridgeInterceptor already processed Set-Cookie; clear before parsing any body.
                try {
                    runBlocking { jar.clear() }
                } catch (error: Exception) {
                    response.close()
                    throw error
                }
            }
            response
        }
        .build()

    internal suspend fun clearSession() = withContext(NonCancellable + Dispatchers.IO) { jar.clear() }

    suspend fun getJson(path: String): ApiResult<JsonElement> = send("GET", path, null)
    suspend fun postJson(path: String, body: JsonElement?): ApiResult<JsonElement> = send("POST", path, body)
    suspend fun putJson(path: String, body: JsonElement?): ApiResult<JsonElement> = send("PUT", path, body)
    suspend fun deleteJson(path: String): ApiResult<JsonElement> = send("DELETE", path, null)

    private suspend fun send(method: String, path: String, body: JsonElement?): ApiResult<JsonElement> =
        withContext(Dispatchers.IO) {
            val target = base.resolve(path)
            if (target == null || !target.sameOrigin(base) ||
                target.username.isNotEmpty() || target.password.isNotEmpty()) {
                return@withContext ApiResult.Err(HttpKind.UNKNOWN, -1, null)
            }
            val payload = when {
                body != null -> body.toString().encodeToByteArray().toRequestBody(jsonType)
                // OkHttp requires a RequestBody for POST/PUT. No JSON "null" or content type.
                method == "POST" || method == "PUT" -> ByteArray(0).toRequestBody(null)
                else -> null
            }
            val request = Request.Builder().url(target).method(method, payload).build()
            try {
                okHttpClient.newCall(request).execute().use { response ->
                    val status = response.code
                    val raw = response.body?.string().orEmpty()
                    val parsed = try {
                        if (!raw.hasValidControls()) null
                        else Json.parseToJsonElement(raw).takeIf { it.validLiterals() }
                    } catch (_: SerializationException) {
                        null
                    }
                    if (parsed == null) ApiResult.Err(HttpKind.UNKNOWN, status, raw)
                    else when (val kind = classifyHttpStatus(status)) {
                        HttpKind.OK -> ApiResult.Ok(parsed, status)
                        else -> ApiResult.Err(kind, status, raw)
                    }
                }
            } catch (_: IOException) {
                ApiResult.Err(HttpKind.UNKNOWN, -1, null)
            }
        }
}
