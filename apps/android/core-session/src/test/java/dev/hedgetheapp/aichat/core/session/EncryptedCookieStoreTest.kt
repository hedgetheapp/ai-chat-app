package dev.hedgetheapp.aichat.core.session

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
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

    private fun item(name: String, value: String, path: String = "/",
                     expiry: Long = Long.MAX_VALUE) = StoredCookie(name, value, path, expiry,
        secure = true, httpOnly = true, persistent = true)

    private suspend fun CookieStore.seed(host: String, vararg cookies: StoredCookie) {
        val ticket = begin(host, CookieUse.SIGN_IN)
        receive(ticket, 200, cookies.toList(), 0L)
        finishAuth(ticket)
    }

    @Test fun roundTripPreservesIdentityAndAttributesAcrossStoreRecreation() = runBlocking {
        val data = listOf(item("sid", "fixture-secret", "/app", 20_000),
            item("sid", "second", "/other", 40_000))
        val s = newStore()
        s.seed(a, *data.toTypedArray())
        val first = disk.rows.getValue(a)
        val packed = Base64.getDecoder().decode(first).toString(Charsets.ISO_8859_1)
        assertFalse(packed.contains("fixture-secret"))
        assertFalse(packed.contains("/app"))
        assertEquals(data, newStore().begin("A.EXAMPLE").cookies)
        s.seed(a, *data.toTypedArray())
        assertNotEquals(first, disk.rows.getValue(a))
        assertEquals(data, s.begin(a).cookies)
    }

    @Test fun replaceAndClearAreScopedToOneHost() = runBlocking {
        val s = newStore()
        s.seed(a, item("x", "1"), item("y", "2"))
        s.seed(b, item("z", "3"))
        s.seed(a, item("x", "new"))
        assertEquals(listOf(item("x", "new")), s.begin(a).cookies)
        s.clear(a)
        assertFalse(a in disk.rows)
        assertTrue(s.begin(a).cookies.isEmpty())
        assertEquals(listOf(item("z", "3")), s.begin(b).cookies)
        s.clear(b)
        assertFalse(b in disk.rows)
    }

    @Test fun lostKeyEvictsOnlyItsHostAndANewLoginCanSave() = runBlocking {
        val s = newStore()
        s.seed(a, item("x", "1"))
        s.seed(b, item("x", "2"))
        keys.keys.remove(a)
        assertTrue(s.begin(a).cookies.isEmpty())
        assertFalse(a in disk.rows)
        assertNull(keys.existing(a))
        assertEquals(listOf(item("x", "2")), s.begin(b).cookies)
        s.seed(a, item("x", "fresh"))
        assertEquals(listOf(item("x", "fresh")), s.begin(a).cookies)
    }

    @Test fun invalidTagOrMalformedEnvelopeReturnsEmptyAndEvicts() = runBlocking {
        val s = newStore()
        s.seed(a, item("x", "value"))
        val raw = Base64.getDecoder().decode(disk.rows.getValue(a))
        raw[raw.lastIndex] = (raw.last().toInt() xor 1).toByte()
        disk.rows[a] = Base64.getEncoder().encodeToString(raw)
        assertTrue(s.begin(a).cookies.isEmpty())
        assertFalse(a in disk.rows)
        disk.rows[a] = "not base64!"
        assertTrue(s.begin(a).cookies.isEmpty())
        assertFalse(a in disk.rows)
    }

    @Test fun envelopeForDifferentHostIsNotAccepted() = runBlocking {
        val s = newStore()
        s.seed(a, item("x", "a"))
        keys.keys[b] = keys.keys.getValue(a)
        disk.rows[b] = disk.rows.getValue(a)
        assertTrue(s.begin(b).cookies.isEmpty())
        assertFalse(b in disk.rows)
        assertEquals(listOf(item("x", "a")), s.begin(a).cookies)
    }

    @Test fun readableLegacyEnvelopeIsDiscardedRatherThanBroadened() = runBlocking {
        val plain = ByteArrayOutputStream()
        DataOutputStream(plain).use { it.writeInt(1); it.writeUTF("sid"); it.writeUTF("legacy") }
        disk.rows[a] = GcmEnvelope(keys).seal(a, plain.toByteArray())
        val s = newStore()
        s.seed(b, item("sid", "other"))
        assertTrue(s.begin(a).cookies.isEmpty())
        assertFalse(a in disk.rows)
        assertEquals(listOf(item("sid", "other")), s.begin(b).cookies)
    }

    @Test fun storeObjectsShareEpochAndInFlightLoginIsNotInvalidatedByAnAnonymous401() = runBlocking {
        val one = newStore()
        val two = newStore()
        one.seed(a, item("sid", "old"))
        val obsolete = one.begin(a)
        val login = two.begin(a, CookieUse.SIGN_IN)
        val anonymous = one.begin(a)
        one.receive(anonymous, 401, emptyList(), 0L)
        two.receive(login, 200, listOf(item("sid", "new")), 0L)
        two.finishAuth(login)
        one.receive(obsolete, 401, emptyList(), 1L)
        one.receive(anonymous, 200, listOf(item("sid", "obsolete")), 1L)
        assertEquals(listOf(item("sid", "new")), two.begin(a).cookies)
    }
}
