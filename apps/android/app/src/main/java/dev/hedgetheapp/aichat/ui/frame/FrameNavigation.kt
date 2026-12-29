package dev.hedgetheapp.aichat.ui.frame

import dev.hedgetheapp.aichat.core.model.Conversation
import dev.hedgetheapp.aichat.core.model.ProjectSummary
import dev.hedgetheapp.aichat.ui.AppDestination

internal enum class FrameTab(val label: String) {
    Conversation("会話"), Tasks("タスク"), Board("ボード"), Notes("ノート"),
}

internal fun tabFor(d: AppDestination?): FrameTab? = when (d) {
    null, is AppDestination.Conversation -> FrameTab.Conversation
    AppDestination.Tasks -> FrameTab.Tasks
    is AppDestination.Board -> FrameTab.Board
    AppDestination.Notes -> FrameTab.Notes
    AppDestination.Settings, is AppDestination.SettingsDetail, AppDestination.Outbox,
    is AppDestination.Thread -> null
}

internal fun settingsDepth(d: AppDestination?): Int = when (d) {
    AppDestination.Settings -> 1
    is AppDestination.SettingsDetail, AppDestination.Outbox -> 2
    else -> 0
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
