package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.session.CookieStore
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl

internal fun HttpUrl.sameOrigin(other: HttpUrl): Boolean =
    scheme == other.scheme && host == other.host && port == other.port

/** CookieJar has synchronous hooks; these run on OkHttp / API I/O threads.
 * One shared client per session keeps read–merge–save and clear ordered.
 * F6 stores only names/values. Never persist or reconstruct a broader domain.
 */
internal class HostCookieJar(private val base: HttpUrl, private val store: CookieStore) : CookieJar {
    private val lock = Mutex()

    override fun loadForRequest(url: HttpUrl): List<Cookie> {
        if (!url.sameOrigin(base)) return emptyList()
        return runBlocking {
            lock.withLock {
                store.load(base.host).map { (name, value) ->
                    Cookie.Builder().name(name).value(value).hostOnlyDomain(base.host).path("/")
                        .apply { if (url.isHttps) secure() }.build()
                }
            }
        }
    }

    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        if (!url.sameOrigin(base) || cookies.isEmpty()) return
        runBlocking {
            lock.withLock {
                val next = store.load(base.host).toMutableMap()
                val now = System.currentTimeMillis()
                for (cookie in cookies) {
                    // OkHttp has already checked the Domain attribute; keep at most this host.
                    if (cookie.secure && !url.isHttps) continue
                    if (cookie.expiresAt <= now) next.remove(cookie.name)
                    else next[cookie.name] = cookie.value
                }
                if (next.isEmpty()) store.clear(base.host) else store.save(base.host, next)
            }
        }
    }

    suspend fun clear() = lock.withLock { store.clear(base.host) }
}
