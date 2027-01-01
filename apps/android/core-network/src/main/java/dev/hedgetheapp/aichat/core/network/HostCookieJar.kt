package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.session.CfAccessStore
import dev.hedgetheapp.aichat.core.session.CookieExchange
import dev.hedgetheapp.aichat.core.session.CookieStore
import dev.hedgetheapp.aichat.core.session.CookieUse
import dev.hedgetheapp.aichat.core.session.StoredCookie
import java.io.IOException
import kotlinx.coroutines.runBlocking
import okhttp3.Cookie
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.Response

private const val ACCESS_COOKIE = "CF_Authorization"

internal fun HttpUrl.sameOrigin(other: HttpUrl): Boolean =
    scheme == other.scheme && host == other.host && port == other.port

// Unique to a single synchronous ApiClient Call. Not an HTTP header or shared store state.
internal class BoundExchange(val value: CookieExchange) {
    var cookiePersistenceFailed: Boolean = false
        private set

    fun markCookiePersistenceFailed() { cookiePersistenceFailed = true }
}

internal fun cookieUse(method: String, url: HttpUrl): CookieUse = when {
    method != "POST" -> CookieUse.REQUEST
    url.encodedPath == "/api/auth/sign-in/email" -> CookieUse.SIGN_IN
    url.encodedPath == "/api/auth/sign-out" -> CookieUse.SIGN_OUT
    else -> CookieUse.REQUEST
}

/** A CookieJar callback gets a URL, not a Call. Carry one local ticket across proceed()
 * instead, including raw OkHttp calls and WebSocket handshakes. The stock jar stays disabled.
 */
internal class HostCookieJar(
    private val base: HttpUrl,
    private val store: CookieStore,
    private val now: () -> Long = System::currentTimeMillis,
    private val cfAccessStore: CfAccessStore?,
) : Interceptor {
    constructor(base: HttpUrl, store: CookieStore, now: () -> Long = System::currentTimeMillis) :
        this(base, store, now, null)

    private val origin = base.newBuilder().encodedPath("/").build().toString().removeSuffix("/")

    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val url = request.url
        if (!url.sameOrigin(base) || url.username.isNotEmpty() || url.password.isNotEmpty())
            throw IOException("Outside configured API origin")
        val use = cookieUse(request.method, url)
        val bound = request.tag(BoundExchange::class.java)
        val exchange = bound?.value ?: runBlocking { store.begin(base.host, use) }
        check(exchange.host == base.host && exchange.use == use)
        try {
            val builder = request.newBuilder().removeHeader("Cookie").header("Accept", "application/json")
            if (request.method in setOf("POST", "PUT", "PATCH", "DELETE")) builder.header("Origin", origin)
            val credentials = cfAccessStore?.let { runBlocking { it.load(base.host) } }
            if (credentials != null) {
                // Never propagate OkHttp's invalid-header exception: it can echo the value.
                try {
                    builder.header("CF-Access-Client-Id", credentials.clientId)
                    builder.header("CF-Access-Client-Secret", credentials.clientSecret)
                } catch (_: IllegalArgumentException) {
                    throw IOException("Invalid Access credential header")
                }
            }
            val header = cookieHeader(exchange, url, now(), omitAccessCookie = credentials != null)
            if (header.isNotEmpty()) builder.header("Cookie", header)
            val response = chain.proceed(builder.build())
            try {
                // A 401 wins over every Set-Cookie in the very same response.
                val updates = if (response.code == 401 || use == CookieUse.SIGN_OUT) emptyList() else
                    Cookie.parseAll(url, response.headers).filter {
                        (!it.secure || url.isHttps) && (credentials == null || it.name != ACCESS_COOKIE)
                    }.map {
                        StoredCookie(it.name, it.value, it.path, it.expiresAt, it.secure, it.httpOnly, it.persistent)
                    }
                val receivedAt = now()
                try {
                    runBlocking { store.receive(exchange, response.code, updates, receivedAt) }
                } catch (failure: IOException) {
                    if (bound != null) {
                        // The synchronous caller consumes both outcomes before parsing any success.
                        bound.markCookiePersistenceFailed()
                    } else {
                        // Only an already rejected WS upgrade can pass here. OkHttp rejects
                        // non-101 and calls onFailure with this original response. Do not
                        // swallow failures on successful upgrades or ordinary raw requests.
                        val deniedUpgrade = request.method == "GET" &&
                            "websocket".equals(request.header("Upgrade"), ignoreCase = true) &&
                            (response.code == 401 || response.code == 403)
                        if (!deniedUpgrade) throw failure
                    }
                }
                return response
            } catch (t: Throwable) {
                response.close()
                throw t
            }
        } finally {
            // No stale finally may clear a later sign-in. Also covers failed/cancelled handshakes.
            if (bound == null && use != CookieUse.REQUEST) runBlocking { store.finishAuth(exchange) }
        }
    }

    internal fun cookieHeader(exchange: CookieExchange, url: HttpUrl, at: Long, omitAccessCookie: Boolean = false): String {
        if (exchange.host != base.host || !url.sameOrigin(base)) return ""
        return exchange.cookies.asSequence().filter { c ->
            (!omitAccessCookie || c.name != ACCESS_COOKIE) && c.expiresAt > at && (!c.secure || url.isHttps) &&
                (url.encodedPath == c.path || (url.encodedPath.startsWith(c.path) &&
                    (c.path.endsWith("/") || url.encodedPath.getOrNull(c.path.length) == '/')))
        }.sortedByDescending { it.path.length }.joinToString("; ") { "${it.name}=${it.value}" }
    }
}
