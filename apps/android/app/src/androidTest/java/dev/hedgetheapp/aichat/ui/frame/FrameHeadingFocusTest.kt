package dev.hedgetheapp.aichat.ui.frame

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import dev.hedgetheapp.aichat.ui.AppDestination
import dev.hedgetheapp.aichat.ui.SettingsCategory
import dev.hedgetheapp.aichat.ui.components.screenHeading
import org.junit.Rule
import org.junit.Test

class FrameHeadingFocusTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun headingIsFocusableAndRequestsAgainAfterEditorSaveAndReturnAtSameDestination() {
        ui.setContent {
            MaterialTheme {
                val child = remember { FrameChildState() }
                var editing by remember { mutableStateOf(false) }
                // Exactly the same destination object/key is used through
                // list -> edit -> list. Registration/disposal changes only
                // which visible heading should request focus.
                val destination = remember {
                    AppDestination.SettingsDetail(SettingsCategory.Members)
                }
                Column {
                    FrameHeading(
                        title = "Members",
                        focusKey = destination,
                        childState = child,
                        modifier = Modifier.testTag("list-heading"),
                    )
                    CompositionLocalProvider(LocalFrameChildState provides child) {
                        if (editing) {
                            RegisterFrameChild(backHandler = { editing = false; true })
                            Text(
                                "Edit member",
                                Modifier.testTag("editor-heading")
                                    .screenHeading(focusKey = "same-member"),
                            )
                            Button(
                                modifier = Modifier.testTag("save"),
                                onClick = { editing = false },
                            ) { Text("Save") }
                            Button(
                                modifier = Modifier.testTag("return"),
                                onClick = { child.backHandler?.invoke() },
                            ) { Text("Return") }
                        } else {
                            Button(
                                modifier = Modifier.testTag("open-editor"),
                                onClick = { editing = true },
                            ) { Text("Open") }
                        }
                    }
                }
            }
        }
        val heading = SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading)
        fun assertListFocus() {
            ui.onNodeWithTag("list-heading").assert(heading).assertIsFocused()
        }
        fun assertEditorFocus() {
            ui.onNodeWithTag("editor-heading").assert(heading).assertIsFocused()
            ui.onNodeWithTag("list-heading").assertIsNotFocused()
        }

        // This checks the real semantics and Compose focus target, not
        // TalkBack's separate accessibility focus or spoken utterances.
        assertListFocus()
        ui.onNodeWithTag("open-editor").performTouchInput { click() }
        assertEditorFocus()
        ui.onNodeWithTag("save").performTouchInput { click() }
        ui.onNodeWithTag("editor-heading").assertDoesNotExist()
        assertListFocus()
        ui.onNodeWithTag("open-editor").performTouchInput { click() }
        assertEditorFocus()
        ui.onNodeWithTag("return").performTouchInput { click() }
        ui.onNodeWithTag("editor-heading").assertDoesNotExist()
        assertListFocus()
    }
}
