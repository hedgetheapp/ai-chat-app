package dev.hedgetheapp.aichat.core.session

import android.content.Context
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.io.UTFDataFormatException
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

data class CfAccessCredentials(val clientId: String, val clientSecret: String) {
    override fun toString() = "CfAccessCredentials([REDACTED])"
}

interface CfAccessStore {
    suspend fun load(host: String): CfAccessCredentials?
    suspend fun save(host: String, credentials: CfAccessCredentials)
    suspend fun clear(host: String)
}

class EncryptedCfAccessStore internal constructor(
    private val disk: EnvelopeStore,
    private val cipher: SessionCipher,
) : CfAccessStore {
    constructor(context: Context) : this(
        PreferenceEnvelopes(context.applicationContext), KeystoreSessionCipher(),
    )

    private companion object {
        const val FORMAT = 0x43464131 // CFA1
        val gate = Mutex() // a failing old read must not evict a concurrent replacement
        fun key(host: String): String {
            val canonical = host.trim().lowercase(Locale.ROOT)
            require(canonical.isNotEmpty())
            return "cf-access:" + canonical
        }
    }

    override suspend fun load(host: String): CfAccessCredentials? = withContext(Dispatchers.IO) {
        val k = key(host)
        gate.withLock {
            try {
                val envelope = disk.get(k) ?: return@withLock null
                val plain = cipher.open(k, envelope)
                try {
                    DataInputStream(ByteArrayInputStream(plain)).use { input ->
                        require(input.readInt() == FORMAT)
                        val id = input.readUTF()
                        val secret = input.readUTF()
                        require(id.isNotBlank() && secret.isNotBlank() && input.available() == 0)
                        CfAccessCredentials(id, secret)
                    }
                } finally { plain.fill(0) }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Same fail-closed read/evict contract as session cookies.
                try { disk.remove(k) } catch (e: CancellationException) { throw e }
                catch (_: Exception) { /* cleanup is best effort */ }
                null
            }
        }
    }

    override suspend fun save(host: String, credentials: CfAccessCredentials) {
        require(credentials.clientId.isNotBlank() && credentials.clientSecret.isNotBlank()) {
            "Both Access credentials are required"
        }
        val k = key(host)
        withContext(Dispatchers.IO) {
            gate.withLock {
                val buffer = object : ByteArrayOutputStream() { fun wipe() = buf.fill(0) }
                try {
                    DataOutputStream(buffer).use { out ->
                        out.writeInt(FORMAT)
                        out.writeUTF(credentials.clientId)
                        out.writeUTF(credentials.clientSecret)
                    }
                    val plain = buffer.toByteArray()
                    try { disk.replace(k, cipher.seal(k, plain)) } finally { plain.fill(0) }
                } catch (_: UTFDataFormatException) {
                    // Some JDKs include part of the input string in the encoding error.
                    throw IOException("Access credential cannot be encoded")
                } finally { buffer.wipe() }
            }
        }
    }

    override suspend fun clear(host: String) = withContext(Dispatchers.IO) {
        gate.withLock { disk.remove(key(host)) }
    }
}
