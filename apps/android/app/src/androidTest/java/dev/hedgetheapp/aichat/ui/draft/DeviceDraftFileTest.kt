package dev.hedgetheapp.aichat.ui.draft

import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.util.UUID
import java.util.concurrent.Executor
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class DeviceDraftFileTest {
    @Test fun freshReaderHasOnlyThisAccountOriginAndKindAndClearIsDurable() = runBlocking {
        val root = File(InstrumentationRegistry.getInstrumentation().targetContext.noBackupFilesDir,
            "au12-test-" + UUID.randomUUID()).also { check(it.mkdir()) }
        val io = Executor { it.run() }
        try {
            fun path(env: String, who: String, vararg parts: String) =
                DeviceDrafts.path(root, env, who, parts.toList())
            val ids = listOf(path("prod", "u", "conversation", "r"),
                path("prod", "u", "thread", "p", "r"), path("prod", "u", "thread", "p", "other"),
                path("prod", "u", "thread", "other-parent", "r"),
                path("prod", "other-account", "thread", "p", "r"),
                path("staging", "u", "thread", "p", "r"),
                path("prod", "u", "thread", "p/r", "s"), path("prod", "u", "thread", "p", "r/s"))
            assertEquals(ids.size, ids.toSet().size)
            val writer = DraftEditor(DeviceDrafts.openFile(ids[1], io)) { true }
            val expected = DraftData("一行目\n二行目", listOf("member"))
            assertTrue(writer.change(expected))
            assertTrue(writer.version.written.await())
            val fresh = DraftEditor(DeviceDrafts.openFile(ids[1], io)) { true }
            assertEquals(expected, fresh.version.data)
            ids.filterNot { it == ids[1] }.forEach {
                assertEquals(DraftData(), DeviceDrafts.openFile(it, io).current.data)
            }
            assertTrue(checkNotNull(fresh.clearAccepted(fresh.version)).written.await())
            assertFalse(ids[1].exists())
            assertEquals(DraftData(), DeviceDrafts.openFile(ids[1], io).current.data)
        } finally { root.deleteRecursively() }
    }
}
