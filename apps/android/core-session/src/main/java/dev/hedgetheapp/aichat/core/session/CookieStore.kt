package dev.hedgetheapp.aichat.core.session

import java.util.Locale
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** The enclosing host is canonical and host-only. No parent-domain cookies are emitted. */
data class StoredCookie(
    val name: String,
    val value: String,
    val path: String,
    val expiresAt: Long,
    val secure: Boolean,
    val httpOnly: Boolean,
    val persistent: Boolean,
)

enum class CookieUse { REQUEST, SIGN_IN, SIGN_OUT }

class CookieExchange internal constructor(
    val host: String,
    val generation: Long,
    val use: CookieUse,
    val cookies: List<StoredCookie>,
)

interface CookieStore {
    suspend fun begin(host: String, use: CookieUse = CookieUse.REQUEST): CookieExchange
    suspend fun receive(exchange: CookieExchange, status: Int, updates: List<StoredCookie>, now: Long)
    suspend fun finishAuth(exchange: CookieExchange)
    suspend fun clear(host: String)
}

/** One app process, one host namespace. Different clients/store instances share the same gate
 * and epoch, including when Android reconstructs a repository. No network I/O under the gate.
 * In-flight calls cannot survive process death; only cookie records need persistence.
 */
abstract class AtomicCookieStore : CookieStore {
    private class State(var generation: Long = 0, var owner: CookieUse = CookieUse.REQUEST,
                        var unavailable: Boolean = false) {
        fun advance(owner: CookieUse) {
            generation = Math.addExact(generation, 1L)
            this.owner = owner
        }
    }
    private companion object {
        val gate = Mutex()
        val states = mutableMapOf<String, State>()
        fun key(host: String) = host.trim().lowercase(Locale.ROOT).also { require(it.isNotEmpty()) }
    }

    protected abstract suspend fun readRecords(host: String): List<StoredCookie>
    protected abstract suspend fun writeRecords(host: String, cookies: List<StoredCookie>)

    private suspend fun replace(key: String, state: State, cookies: List<StoredCookie>) {
        // Do not re-expose a previous on-disk value after a failed disk update in this process.
        state.unavailable = true
        writeRecords(key, cookies)
        state.unavailable = false
    }

    final override suspend fun begin(host: String, use: CookieUse): CookieExchange = gate.withLock {
        val k = key(host)
        val s = states.getOrPut(k) { State() }
        val before = if (s.unavailable || use == CookieUse.SIGN_IN || s.owner != CookieUse.REQUEST)
            emptyList() else readRecords(k).toList()
        if (use != CookieUse.REQUEST) {
            s.advance(use)
            replace(k, s, emptyList())
        }
        // Logout alone keeps a private copy for its outbound request; disk is already empty.
        CookieExchange(k, s.generation, use, before)
    }

    final override suspend fun receive(exchange: CookieExchange, status: Int,
                                       updates: List<StoredCookie>, now: Long) {
        gate.withLock {
            val k = exchange.host
            val s = states[k] ?: return@withLock
            if (s.generation != exchange.generation || s.owner != exchange.use) return@withLock
            if (exchange.use == CookieUse.SIGN_OUT) return@withLock
            if (status == 401 || (exchange.use == CookieUse.SIGN_IN && status !in 200..299)) {
                s.advance(CookieUse.REQUEST)
                replace(k, s, emptyList())
                return@withLock
            }
            if (exchange.use == CookieUse.SIGN_IN) s.advance(CookieUse.REQUEST)
            if (updates.isEmpty()) return@withLock
            val next = linkedMapOf<Pair<String, String>, StoredCookie>()
            if (!s.unavailable) for (cookie in readRecords(k)) {
                if (cookie.expiresAt > now) next[cookie.name to cookie.path] = cookie
            }
            for (cookie in updates) {
                val id = cookie.name to cookie.path
                if (cookie.expiresAt <= now) next.remove(id) else next[id] = cookie
            }
            replace(k, s, next.values.toList())
        }
    }

    final override suspend fun finishAuth(exchange: CookieExchange) {
        if (exchange.use == CookieUse.REQUEST) return
        gate.withLock {
            val s = states[exchange.host] ?: return@withLock
            if (s.generation == exchange.generation && s.owner == exchange.use) {
                s.advance(CookieUse.REQUEST)
                // begin() already evicted disk; no exchange in this phase can repopulate it.
            }
        }
    }

    final override suspend fun clear(host: String) {
        gate.withLock {
            val k = key(host)
            val s = states.getOrPut(k) { State() }
            s.advance(CookieUse.REQUEST)
            replace(k, s, emptyList())
        }
    }
}
