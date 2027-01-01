package dev.hedgetheapp.aichat.core.session

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import java.io.IOException
import java.security.KeyStore
import java.security.UnrecoverableKeyException
import java.util.Base64
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

internal class PreferenceEnvelopes(context: Context) : EnvelopeStore {
    private val prefs = context.getSharedPreferences("aichat.session.envelopes.v1", Context.MODE_PRIVATE)
    override fun get(host: String): String? = prefs.getString(host, null)
    override fun replace(host: String, envelope: String) {
        if (!prefs.edit().putString(host, envelope).commit()) throw IOException("Session write failed")
    }
    override fun remove(host: String) {
        if (!prefs.edit().remove(host).commit()) throw IOException("Session removal failed")
    }
}

internal class KeystoreSessionCipher : SessionCipher {
    private val keys = AndroidHostKeys()
    private val gcm = GcmEnvelope(keys)
    override fun open(host: String, envelope: String): ByteArray = gcm.open(host, envelope)

    override fun seal(host: String, data: ByteArray): String = try {
        gcm.seal(host, data)
    } catch (_: KeyPermanentlyInvalidatedException) {
        keys.remove(host)
        gcm.seal(host, data)
    } catch (_: UnrecoverableKeyException) {
        keys.remove(host)
        gcm.seal(host, data)
    }
}

private class AndroidHostKeys : HostKeys {
    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private fun alias(host: String) = "aichat.session.v1." +
        Base64.getUrlEncoder().withoutPadding().encodeToString(host.toByteArray(Charsets.UTF_8))

    override fun existing(host: String): SecretKey? = store().getKey(alias(host), null) as? SecretKey

    override fun forWriting(host: String): SecretKey = existing(host) ?: run {
        val spec = KeyGenParameterSpec.Builder(
            alias(host), KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .setKeySize(256)
            .build()
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            .apply { init(spec) }.generateKey()
    }

    fun remove(host: String) { store().deleteEntry(alias(host)) }
}
