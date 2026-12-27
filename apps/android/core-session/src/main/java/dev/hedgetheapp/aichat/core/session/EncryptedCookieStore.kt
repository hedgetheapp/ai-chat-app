package dev.hedgetheapp.aichat.core.session

import android.content.Context
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.security.GeneralSecurityException
import kotlinx.coroutines.Dispatchers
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
) : AtomicCookieStore() {
    constructor(context: Context) : this(
        PreferenceEnvelopes(context.applicationContext),
        KeystoreSessionCipher(),
    )

    override suspend fun readRecords(host: String): List<StoredCookie> = withContext(Dispatchers.IO) {
        try {
            val envelope = disk.get(host) ?: return@withContext emptyList()
            val plain = cipher.open(host, envelope)
            try { CookieBytes.decode(plain) } finally { plain.fill(0) }
        } catch (_: GeneralSecurityException) {
            forgetUnreadable(host)
        } catch (_: IllegalArgumentException) {
            forgetUnreadable(host)
        } catch (_: IOException) {
            forgetUnreadable(host)
        } catch (_: ClassCastException) {
            forgetUnreadable(host)
        } catch (_: java.security.ProviderException) {
            forgetUnreadable(host)
        }
    }

    private fun forgetUnreadable(host: String): List<StoredCookie> {
        try { disk.remove(host) } catch (_: IOException) { }
        return emptyList()
    }

    override suspend fun writeRecords(host: String, cookies: List<StoredCookie>) = withContext(Dispatchers.IO) {
        if (cookies.isEmpty()) disk.remove(host)
        else {
            val plain = CookieBytes.encode(cookies)
            try { disk.replace(host, cipher.seal(host, plain)) } finally { plain.fill(0) }
        }
    }
}

private object CookieBytes {
    // Negative discriminator: cannot be a valid record count of the old name/value format.
    private const val FORMAT_V2 = -2

    fun encode(values: List<StoredCookie>): ByteArray {
        val buffer = ByteArrayOutputStream()
        DataOutputStream(buffer).use { out ->
            out.writeInt(FORMAT_V2)
            out.writeInt(values.size)
            for (c in values) {
                out.writeUTF(c.name)
                out.writeUTF(c.value)
                out.writeUTF(c.path)
                out.writeLong(c.expiresAt)
                out.writeBoolean(c.secure)
                out.writeBoolean(c.httpOnly)
                out.writeBoolean(c.persistent)
            }
        }
        return buffer.toByteArray()
    }

    fun decode(bytes: ByteArray): List<StoredCookie> =
        DataInputStream(ByteArrayInputStream(bytes)).use { src ->
            require(src.readInt() == FORMAT_V2) { "Unsupported session payload" }
            val count = src.readInt()
            require(count in 0..(src.available() / 17))
            val ids = mutableSetOf<Pair<String, String>>()
            val result = ArrayList<StoredCookie>(count)
            repeat(count) {
                val c = StoredCookie(src.readUTF(), src.readUTF(), src.readUTF(), src.readLong(),
                    src.readBoolean(), src.readBoolean(), src.readBoolean())
                require(c.name.isNotBlank() && c.path.startsWith("/") && ids.add(c.name to c.path))
                result.add(c)
            }
            require(src.available() == 0)
            result
        }
}
