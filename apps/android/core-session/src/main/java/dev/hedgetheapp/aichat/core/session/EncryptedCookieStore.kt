package dev.hedgetheapp.aichat.core.session

import android.content.Context
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.security.GeneralSecurityException
import java.util.Locale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** Only encrypted envelopes cross the persistence boundary. Hosts are not secrets. */
internal interface EnvelopeStore {
    fun get(host: String): String?
    fun replace(host: String, envelope: String)
    fun remove(host: String)
}

internal interface SessionCipher {
    fun seal(host: String, data: ByteArray): String
    fun open(host: String, envelope: String): ByteArray
}

class EncryptedCookieStore internal constructor(
    private val disk: EnvelopeStore,
    private val cipher: SessionCipher,
) : CookieStore {
    constructor(context: Context) : this(
        PreferenceEnvelopes(context.applicationContext),
        KeystoreSessionCipher(),
    )

    companion object {
        // Multiple store objects in this app process must not race a corrupt-read cleanup
        // against a successful replacement. No lock held while calling client code.
        private val gate = Mutex()
    }

    private fun hostKey(value: String): String =
        value.trim().lowercase(Locale.ROOT).also { require(it.isNotEmpty()) }

    override suspend fun load(host: String): Map<String, String> = withContext(Dispatchers.IO) {
        val key = hostKey(host)
        gate.withLock {
            try {
                val envelope = disk.get(key) ?: return@withLock emptyMap()
                val plain = cipher.open(key, envelope)
                try { CookieBytes.decode(plain) } finally { plain.fill(0) }
            } catch (_: GeneralSecurityException) {
                forgetUnreadable(key)
            } catch (_: IllegalArgumentException) {  // invalid envelope, base64 or payload
                forgetUnreadable(key)
            } catch (_: IOException) {               // truncated payload / inaccessible key
                forgetUnreadable(key)
            } catch (_: ClassCastException) {         // wrong SharedPreferences value type
                forgetUnreadable(key)
            } catch (_: java.security.ProviderException) {
                forgetUnreadable(key)
            }
        }
    }

    private fun forgetUnreadable(key: String): Map<String, String> {
        // Failure to persist an eviction must never authenticate the unreadable session.
        // A value still on disk is checked again after restart. No cookies go to logs.
        try { disk.remove(key) } catch (_: IOException) { }
        return emptyMap()
    }

    override suspend fun save(host: String, cookies: Map<String, String>) = withContext(Dispatchers.IO) {
        val key = hostKey(host)
        gate.withLock {
            if (cookies.isEmpty()) {
                disk.remove(key)
            } else {
                val plain = CookieBytes.encode(cookies)
                try { disk.replace(key, cipher.seal(key, plain)) } finally { plain.fill(0) }
            }
        }
    }

    override suspend fun clear(host: String) = withContext(Dispatchers.IO) {
        val key = hostKey(host)
        gate.withLock { disk.remove(key) }
    }
}

private object CookieBytes {
    // Length-framed fields; no delimiter assumptions about cookie values.
    fun encode(values: Map<String, String>): ByteArray {
        val out = ByteArrayOutputStream()
        DataOutputStream(out).use { stream ->
            stream.writeInt(values.size)
            for ((name, value) in values) {
                stream.writeUTF(name)
                stream.writeUTF(value)
            }
        }
        return out.toByteArray()
    }

    fun decode(bytes: ByteArray): Map<String, String> =
        DataInputStream(ByteArrayInputStream(bytes)).use { src ->
            val n = src.readInt()
            require(n >= 0 && n <= src.available() / 4)
            val result = mutableMapOf<String, String>()
            repeat(n) { require(result.put(src.readUTF(), src.readUTF()) == null) }
            require(src.available() == 0)
            result
        }
}
