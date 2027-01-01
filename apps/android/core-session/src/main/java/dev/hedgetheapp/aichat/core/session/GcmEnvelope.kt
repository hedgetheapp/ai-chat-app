package dev.hedgetheapp.aichat.core.session

import java.security.KeyStoreException
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal interface HostKeys {
    /** Read must never create a replacement key. */
    fun existing(host: String): SecretKey?
    fun forWriting(host: String): SecretKey
}

/** v1 envelope: base64(version || fresh 96-bit IV || ciphertext and 128-bit tag). */
internal class GcmEnvelope(private val keys: HostKeys) : SessionCipher {
    override fun seal(host: String, data: ByteArray): String {
        val aes = Cipher.getInstance("AES/GCM/NoPadding")
        aes.init(Cipher.ENCRYPT_MODE, keys.forWriting(host))
        val iv = aes.iv
        check(iv.size == 12)
        aes.updateAAD(aad(host))
        return Base64.getEncoder().encodeToString(byteArrayOf(1) + iv + aes.doFinal(data))
    }

    override fun open(host: String, envelope: String): ByteArray {
        val bytes = Base64.getDecoder().decode(envelope)
        require(bytes.size >= 1 + 12 + 16 && bytes[0] == 1.toByte())
        val key = keys.existing(host) ?: throw KeyStoreException("Session key not available")
        val aes = Cipher.getInstance("AES/GCM/NoPadding")
        aes.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 1, 12))
        aes.updateAAD(aad(host))
        return aes.doFinal(bytes, 13, bytes.size - 13)
    }

    private fun aad(host: String) = "aichat.core.session/v1:${host}".toByteArray(Charsets.UTF_8)
}
