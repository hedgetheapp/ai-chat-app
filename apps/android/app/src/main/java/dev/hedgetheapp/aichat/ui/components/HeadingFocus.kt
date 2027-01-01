package dev.hedgetheapp.aichat.ui.components

import androidx.compose.foundation.focusable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics

/**
 * U-36必須11: expose a heading and an actual focusable (non-editor) semantic
 * target. Request focus on entry, or when an in-place child editor has
 * returned control to its parent heading. A focusable Text does not open the
 * software keyboard. Input focus and TalkBack accessibility focus are not
 * identical; the resulting reading position must also be checked on device.
 */
fun Modifier.screenHeading(
    focusKey: Any? = Unit,
    requestInitialFocus: Boolean = true,
): Modifier = composed {
    val requester = remember { FocusRequester() }
    LaunchedEffect(focusKey, requestInitialFocus) {
        if (requestInitialFocus) {
            // Wait for the new focus target and child registration/disposal
            // to be applied; a superseded request is cancelled with its effect.
            withFrameNanos { }
            requester.requestFocus()
        }
    }
    this.then(
        Modifier
            .focusRequester(requester)
            .focusProperties { canFocus = true }
            .semantics { heading() }
            .focusable(),
    )
}
