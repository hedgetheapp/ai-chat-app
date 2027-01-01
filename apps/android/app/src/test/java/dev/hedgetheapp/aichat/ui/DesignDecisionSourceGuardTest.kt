package dev.hedgetheapp.aichat.ui

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Source guards for U-34 / U-36, which are removals: the regression is the
 * banned API coming back, so the test scans the shipped sources.
 */
class DesignDecisionSourceGuardTest {
    private fun mainSrc(relative: String): File {
        var dir: File? = File(System.getProperty("user.dir")).absoluteFile
        while (dir != null) {
            val candidate = File(dir, "src/main/java/dev/hedgetheapp/aichat/$relative")
            if (candidate.exists()) return candidate
            val moduleCandidate = File(dir, "app/src/main/java/dev/hedgetheapp/aichat/$relative")
            if (moduleCandidate.exists()) return moduleCandidate
            dir = dir.parentFile
        }
        throw AssertionError("source not found: $relative from ${System.getProperty("user.dir")}")
    }

    @Test fun u34RightSwipeQuickQuoteIsGone() {
        val conversation = mainSrc("ui/conversation/ConversationScreen.kt").readText()
        assertFalse("U-34: right-swipe quick quote must stay removed",
            conversation.contains("quickQuoteSwipe"))
        assertTrue(conversation.contains("MessageAction.Quote"))
    }

    @Test fun u36SettingsScreensNeverAutoFocus() {
        val settingsDir = mainSrc("ui/settings")
        assertTrue(settingsDir.isDirectory)
        val offenders = settingsDir.listFiles { f -> f.extension == "kt" }.orEmpty()
            .filter { file ->
                val text = file.readText()
                text.contains("FocusRequester") || text.contains("requestFocus()")
            }.map { it.name }
        assertTrue("U-36: settings screens must not auto-focus: $offenders", offenders.isEmpty())
        assertNotNull(mainSrc("ui/settings/MembersSettingsScreen.kt"))
    }
}
