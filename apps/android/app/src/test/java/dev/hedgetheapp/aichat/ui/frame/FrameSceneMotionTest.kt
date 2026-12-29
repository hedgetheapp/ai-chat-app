package dev.hedgetheapp.aichat.ui.frame

import dev.hedgetheapp.aichat.ui.AppDestination
import dev.hedgetheapp.aichat.ui.SettingsCategory
import dev.hedgetheapp.aichat.ui.theme.ChatMotion
import org.junit.Assert.assertEquals
import org.junit.Test

class FrameSceneMotionTest {
    @Test fun bottomTabsUseTheSpecific100msRuleNotTheOverlayOpenRule() {
        assertEquals(100, frameSceneMillis(AppDestination.Tasks, AppDestination.Notes))
        assertEquals(0, frameSceneMillis(AppDestination.Notes, AppDestination.Notes))
        assertEquals(0, ChatMotion.durationMillis(frameSceneMillis(AppDestination.Tasks, AppDestination.Notes), true))
    }
    @Test fun settingsEnterAndReturnRemainDirectional() {
        val detail = AppDestination.SettingsDetail(SettingsCategory.Account)
        assertEquals(180, frameSceneMillis(AppDestination.Settings, detail))
        assertEquals(140, frameSceneMillis(detail, AppDestination.Settings))
    }
}
