package dev.hedgetheapp.aichat.ui.frame

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue

/**
 * U-35必須7・10: state that a child screen inside the frame reports upward.
 *
 * - [backHandler]: while a child screen (note editor, settings edit form,
 *   disable confirmation, …) is showing, the frame's back arrow and the
 *   settings-level system Back delegate to the child's own back handling
 *   (unsaved / saving / confirming guards included) instead of navigating
 *   the frame directly. Returning true means the child consumed the press.
 * - [drawerBlocked]: a child screen of a drawer-capable top destination
 *   (e.g. the S18 note editor inside Notes) forbids the drawer exactly like
 *   a standalone child destination does.
 */
internal class FrameChildState {
    var backHandler: (() -> Boolean)? by mutableStateOf(null)
    var drawerBlocked: Boolean by mutableStateOf(false)
}

internal val LocalFrameChildState = compositionLocalOf<FrameChildState?> { null }

/**
 * Registers [backHandler] (and optionally blocks the drawer) for as long as
 * the calling composable is in the composition. The latest lambda is always
 * invoked, and disposal unregisters only this registration.
 */
@Composable
internal fun RegisterFrameChild(backHandler: () -> Boolean, blockDrawer: Boolean = false) {
    val child = LocalFrameChildState.current ?: return
    val latest = rememberUpdatedState(backHandler)
    DisposableEffect(child, blockDrawer) {
        val handler: () -> Boolean = { latest.value() }
        child.backHandler = handler
        if (blockDrawer) child.drawerBlocked = true
        onDispose {
            if (child.backHandler === handler) child.backHandler = null
            if (blockDrawer) child.drawerBlocked = false
        }
    }
}
