package dev.hedgetheapp.aichat.core.session

import java.util.Base64
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class EncryptedCookieStoreTest {
    private class MemoryDisk : EnvelopeStore {
        val rows = mutableMapOf<String, String>()
        override fun get(host: String) = rows[host]
        override fun replace(host: String, envelope: String) { rows[host] = envelope }
        override fun remove(host: String) { rows.remove(host) }
    }

    private class MemoryKeys : HostKeys {
        val keys = mutableMapOf<String, SecretKey>()
        override fun existing(host: String) = keys[host]
        override fun forWriting(host: String) = keys.getOrPut(host) {
            KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        }
    }

    private val a = "a.example"
    private val b = "b.example"
    private val disk = MemoryDisk()
    private val keys = MemoryKeys()
    private fun newStore() = EncryptedCookieStore(disk, GcmEnvelope(keys))

    @Test fun roundTripUsesOnlyEnvelopesAndFreshIv() = runBlocking {
        val data = mapOf("session" to "fixture-cookie-value-never-persist-in-clear", "other" to "hello/世界")
        val s = newStore()
        s.save(a, data)
        val first = disk.rows.getValue(a)
        val packed = Base64.getDecoder().decode(first).toString(Charsets.ISO_8859_1)
        assertFalse(packed.contains(data.getValue("session")))
        assertEquals(data, newStore().load("A.EXAMPLE"))
        s.save(a, data)
        assertNotEquals(first, disk.rows.getValue(a))
        assertEquals(data, s.load(a))
    }

    @Test fun replaceAndClearAreScopedToOneHost() = runBlocking {
        val s = newStore()
        s.save(a, mapOf("x" to "1", "y" to "2"))
        s.save(b, mapOf("z" to "3"))
        s.save(a, mapOf("x" to "new"))
        assertEquals(mapOf("x" to "new"), s.load(a))
        s.clear(a)
        assertFalse(a in disk.rows)
        assertTrue(s.load(a).isEmpty())
        assertEquals(mapOf("z" to "3"), s.load(b))
        s.save(b, emptyMap())
        assertFalse(b in disk.rows)
    }

    @Test fun lostKeyEvictsOnlyItsHostAndANewLoginCanSave() = runBlocking {
        val s = newStore()
        s.save(a, mapOf("x" to "1"))
        s.save(b, mapOf("x" to "2"))
        keys.keys.remove(a)
        assertTrue(s.load(a).isEmpty())
        assertFalse(a in disk.rows)
        assertNull(keys.existing(a))
        assertEquals(mapOf("x" to "2"), s.load(b))
        s.save(a, mapOf("x" to "fresh"))
        assertEquals(mapOf("x" to "fresh"), s.load(a))
    }

    @Test fun invalidTagOrMalformedEnvelopeReturnsEmptyAndEvicts() = runBlocking {
        val s = newStore()
        s.save(a, mapOf("x" to "value"))
        val raw = Base64.getDecoder().decode(disk.rows.getValue(a))
        raw[raw.lastIndex] = (raw.last().toInt() xor 1).toByte()
        disk.rows[a] = Base64.getEncoder().encodeToString(raw)
        assertTrue(s.load(a).isEmpty())
        assertFalse(a in disk.rows)
        disk.rows[a] = "not base64!"
        assertTrue(s.load(a).isEmpty())
        assertFalse(a in disk.rows)
    }

    @Test fun envelopeForDifferentHostIsNotAccepted() = runBlocking {
        val s = newStore()
        s.save(a, mapOf("x" to "a"))
        // Reuse the test key deliberately to isolate host binding (AAD).
        keys.keys[b] = keys.keys.getValue(a)
        disk.rows[b] = disk.rows.getValue(a)
        assertTrue(s.load(b).isEmpty())
        assertFalse(b in disk.rows)
        assertEquals(mapOf("x" to "a"), s.load(a))
    }
}
