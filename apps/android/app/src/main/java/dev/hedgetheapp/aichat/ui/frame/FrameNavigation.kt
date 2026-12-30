package dev.hedgetheapp.aichat.ui.frame

import dev.hedgetheapp.aichat.core.model.Conversation
import dev.hedgetheapp.aichat.core.model.ProjectSummary
import dev.hedgetheapp.aichat.ui.AppDestination
import dev.hedgetheapp.aichat.ui.theme.ChatMotion

internal enum class FrameTab(val label: String) {
    Conversation("会話"), Tasks("タスク"), Board("ボード"), Notes("ノート"),
}

internal fun tabFor(d: AppDestination?): FrameTab? = when (d) {
    null, is AppDestination.Conversation -> FrameTab.Conversation
    AppDestination.Tasks -> FrameTab.Tasks
    is AppDestination.Board -> FrameTab.Board
    AppDestination.Notes -> FrameTab.Notes
    AppDestination.Settings, is AppDestination.SettingsDetail, AppDestination.Outbox,
    is AppDestination.Thread, AppDestination.ThreadIndex -> null
}

// U-35: the drawer exists only on the four top screens (bottom tab visible).
// Child screens and full-screen sheets show a back arrow instead.
internal fun drawerAvailable(d: AppDestination?): Boolean = tabFor(d) != null

// U-35 / M-01: drawer animation durations (open 180ms / close 140ms).
internal fun drawerMillis(opening: Boolean): Int =
    if (opening) ChatMotion.OpenMillis else ChatMotion.CloseMillis

internal fun settingsDepth(d: AppDestination?): Int = when (d) {
    AppDestination.Settings -> 1
    is AppDestination.SettingsDetail, AppDestination.Outbox -> 2
    else -> 0
}

// Pure dispatch rules used by both callback levels; no Android or Compose clock required.
internal enum class FrameBackTarget { Drawer, Settings, Host }

internal fun drawerOwnsBack(
    requested: Boolean, currentOpen: Boolean, targetOpen: Boolean, animating: Boolean,
    offsetPx: Float, sheetWidthPx: Int,
): Boolean = requested || currentOpen || targetOpen || animating ||
    (sheetWidthPx > 0 && offsetPx.isFinite() && offsetPx > -sheetWidthPx.toFloat())

internal fun frameBackTarget(drawerOwned: Boolean, depth: Int, confirmationVisible: Boolean): FrameBackTarget =
    when {
        confirmationVisible -> FrameBackTarget.Host // the dialog owns its own Back
        drawerOwned -> FrameBackTarget.Drawer
        depth > 0 -> FrameBackTarget.Settings
        else -> FrameBackTarget.Host
    }

// One immutable snapshot per signed-in session. Leaving a tab doesn't forget the last chat.
internal data class FrameNavigation(
    val destination: AppDestination? = null,
    val conversationId: String? = null,
    private val returnFromSettings: AppDestination? = null,
) {
    fun visit(d: AppDestination?): FrameNavigation {
        if (d == destination) return this
        val id = when (d) {
            is AppDestination.Conversation -> d.conversationId
            is AppDestination.Thread -> d.parentConversationId
            else -> conversationId
        }
        val origin = when {
            settingsDepth(d) == 0 -> null
            settingsDepth(destination) == 0 -> destination
            else -> returnFromSettings
        }
        return FrameNavigation(d, id, origin)
    }

    fun withMain(id: String): FrameNavigation {
        if (id.isBlank() || conversationId != null) return this
        return copy(conversationId = id, destination = destination ?: AppDestination.Conversation(id))
    }

    fun back(): FrameNavigation = when (destination) {
        // U-35: the frame back arrow on thread child screens returns to the parent chat.
        // U-35必須9: with no main conversation loaded yet there is no parent to
        // return to; fall back to the top state (destination null), where the
        // drawer and bottom tabs are available again, instead of dead-ending.
        is AppDestination.Thread, AppDestination.ThreadIndex ->
            conversationId?.let { visit(AppDestination.Conversation(it)) } ?: visit(null)
        is AppDestination.SettingsDetail, AppDestination.Outbox -> visit(AppDestination.Settings)
        AppDestination.Settings -> visit(returnFromSettings ?: conversationId?.let { AppDestination.Conversation(it) })
        else -> this
    }

    fun target(tab: FrameTab, projects: List<ProjectSummary>, chats: List<Conversation>): AppDestination? =
        when (tab) {
            FrameTab.Conversation -> conversationId?.let { AppDestination.Conversation(it) }
            FrameTab.Tasks -> AppDestination.Tasks
            FrameTab.Notes -> AppDestination.Notes
            FrameTab.Board -> {
                val parent = chats.firstOrNull { it.id == conversationId }?.project_id
                val project = projects.firstOrNull { it.id == parent } ?: projects.firstOrNull()
                project?.let { AppDestination.Board(it.id) } ?: destination
            }
        }
}
