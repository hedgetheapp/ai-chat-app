package dev.hedgetheapp.aichat.ui.components

import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics

/**
 * U-36必須11: `semantics { heading() }` alone only labels the node as a
 * heading; it does not move the screen reader's initial focus. This modifier
 * additionally makes the heading a focus target and requests focus when the
 * screen (identified by [focusKey]) opens, so TalkBack starts reading from
 * the screen heading. It never requests input focus for editing and never
 * shows the software keyboard.
 */
fun Modifier.screenHeading(focusKey: Any? = Unit): Modifier = composed {
    val requester = remember { FocusRequester() }
    LaunchedEffect(focusKey) { requester.requestFocus() }
    this.then(
        Modifier
            .focusRequester(requester)
            .focusProperties { canFocus = true }
            .semantics { heading() },
    )
}
