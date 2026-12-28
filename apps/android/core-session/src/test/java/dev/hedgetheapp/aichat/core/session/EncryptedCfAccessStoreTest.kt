package dev.hedgetheapp.aichat.core.session

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.IOException
import java.util.Base64
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class EncryptedCfAccessStoreTest {
    private class MemoryDisk : EnvelopeStore {
        val rows = mutableMapOf<String, String>()
        var failWrite = false
        override fun get(host: String) = rows[host]
        override fun replace(host: String, envelope: String) {
            if (failWrite) throw IOException("test write failure")
            rows[host] = envelope
        }
        override fun remove(host: String) { rows.remove(host) }
    }
    private class MemoryKeys : HostKeys {
        val keys = mutableMapOf<String, SecretKey>()
        override fun existing(host: String) = keys[host]
        override fun forWriting(host: String) = keys.getOrPut(host) {
            KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        }
    }
    private val disk = MemoryDisk()
    private val keys = MemoryKeys()
    private val cipher = GcmEnvelope(keys)
    private val a = "a.example"
    private val b = "b.example"
    private val k = "cf-access:" + a
    private val pair = CfAccessCredentials(" fixture-id ", " fixture-secret ")
    private fun store() = EncryptedCfAccessStore(disk, cipher)

    @Test fun reopensSealedValuesWithoutTrimmingOrCrossingHosts() = runBlocking {
        val s = store()
        s.save(" A.EXAMPLE ", pair)
        val packed = Base64.getDecoder().decode(disk.rows.getValue(k)).toString(Charsets.ISO_8859_1)
        assertFalse(packed.contains(pair.clientId)); assertFalse(packed.contains(pair.clientSecret))
        assertEquals(pair, store().load(a))
        assertNull(store().load(b))
        s.save(b, pair.copy(clientId = "other"))
        s.clear(a)
        assertNull(store().load(a)); assertFalse(k in disk.rows)
        assertEquals("other", store().load(b)?.clientId)
        assertFalse(pair.toString().contains(pair.clientSecret))
    }

    @Test fun cookieDiskKeyAliasAndAadAreDistinct() = runBlocking {
        val cookies = EncryptedCookieStore(disk, cipher)
        cookies.receive(cookies.begin(a), 200,
            listOf(StoredCookie("sid", "cookie-value", "/", Long.MAX_VALUE, false, false, false)), 0L)
        val cookieEnvelope = disk.rows.getValue(a)
        assertNull(store().load(a))
        store().save(a, pair)
        assertNotEquals(keys.keys.getValue(a), keys.keys.getValue(k))
        // Even with identical AES key material and a valid CF-shaped plaintext,
        // a bare-host envelope pasted into the CF disk slot fails the AAD check.
        val plain = cipher.open(k, disk.rows.getValue(k))
        try {
            keys.keys[k] = keys.keys.getValue(a)
            disk.rows[k] = cipher.seal(a, plain)
        } finally { plain.fill(0) }
        assertNull(store().load(a)); assertFalse(k in disk.rows)
        assertEquals(cookieEnvelope, disk.rows[a])
        assertEquals("sid", cookies.begin(a).cookies.single().name)
    }

    @Test fun malformedOrLostKeyEvictsOnlyTheUnreadablePair() = runBlocking {
        store().save(b, pair)
        disk.rows[k] = "broken"
        assertNull(store().load(a)); assertFalse(k in disk.rows)
        store().save(a, pair)
        keys.keys.remove(k)
        assertNull(store().load(a)); assertFalse(k in disk.rows)
        assertEquals(pair, store().load(b))
    }

    @Test fun rejectsUnrecognizedMalformedAndTrailingPayloads() = runBlocking {
        fun payload(format: Int, id: String, secret: String, extra: Boolean): ByteArray {
            val bytes = ByteArrayOutputStream()
            DataOutputStream(bytes).use {
                it.writeInt(format); it.writeUTF(id); it.writeUTF(secret)
                if (extra) it.writeByte(1)
            }
            return bytes.toByteArray()
        }
        for (bad in listOf(payload(-2,"id","secret",false),payload(0x43464131," ","s",false),
            payload(0x43464131,"id","",false),payload(0x43464131,"id","s",true),byteArrayOf(1))) {
            disk.rows[k] = cipher.seal(k, bad)
            assertNull(store().load(a)); assertFalse(k in disk.rows)
        }
    }

    @Test fun invalidSaveAndDiskFailureDoNotReplaceExistingCredentials() = runBlocking {
        val s = store()
        s.save(a, pair)
        for (bad in listOf(pair.copy(clientId = " "), pair.copy(clientSecret = "\t"))) {
            try { s.save(a, bad); fail("expected blank rejection") } catch (_: IllegalArgumentException) {}
        }
        disk.failWrite = true
        try { s.save(a, pair.copy(clientSecret = "changed")); fail("expected I/O failure") }
        catch (_: IOException) {}
        assertEquals(pair, s.load(a))
    }
}
