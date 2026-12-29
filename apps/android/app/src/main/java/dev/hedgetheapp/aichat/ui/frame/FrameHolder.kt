package dev.hedgetheapp.aichat.ui.frame

import dev.hedgetheapp.aichat.core.model.Conversation
import dev.hedgetheapp.aichat.core.model.Conversations
import dev.hedgetheapp.aichat.core.model.ProjectSummary
import dev.hedgetheapp.aichat.core.model.Projects
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.ui.AppDestination
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.update

internal sealed interface Section<out T> {
    data object Loading : Section<Nothing>
    data object Failed : Section<Nothing>
    data class Ready<T>(val value: T) : Section<T>
}

internal data class FrameState(
    val projects: Section<List<ProjectSummary>> = Section.Loading,
    val conversations: Section<List<Conversation>> = Section.Loading,
    val badge: Int? = null,
    val expired: Boolean = false,
)

internal data class DrawerGroup(val project: ProjectSummary, val conversations: List<Conversation>)
internal data class DrawerGroups(val projects: List<DrawerGroup>, val archived: List<Conversation>)

internal fun groupDrawer(projects: List<ProjectSummary>, conversations: List<Conversation>): DrawerGroups {
    val visible = conversations.filter { it.is_archived == 0 }.groupBy { it.project_id }
    return DrawerGroups(
        projects.map { DrawerGroup(it, visible[it.id].orEmpty()) },
        conversations.filter { it.is_archived != 0 },
    )
}

internal fun rowTitle(conversation: Conversation): String = conversation.title.ifBlank { "（無題）" }

internal fun destinationTitle(
    destination: AppDestination?,
    projects: List<ProjectSummary>,
    conversations: List<Conversation>,
    appName: String,
): String = when (destination) {
    null -> appName
    is AppDestination.Conversation -> conversations.firstOrNull {
        it.is_archived == 0 && it.id == destination.conversationId
    }?.title?.takeIf { it.isNotBlank() } ?: "会話"
    is AppDestination.Board -> projects.firstOrNull { it.id == destination.projectId }
        ?.name?.takeIf { it.isNotBlank() } ?: "ボード"
    is AppDestination.Thread -> "スレッド"
    AppDestination.Tasks -> "タスク"
    AppDestination.Notes -> "ノート"
    AppDestination.Settings -> "設定"
    is AppDestination.SettingsDetail -> destination.category.title
    AppDestination.Outbox -> "送信箱"
}

// All entry points are invoked on the composition's Main scope, never in appScope.
internal class FrameHolder(
    private val listProjects: suspend () -> ApiResult<Projects>,
    private val listConversations: suspend () -> ApiResult<Conversations>,
    private val counts: Flow<Int>,
    private val onAuthExpired: () -> Unit,
) {
    private val mutable = MutableStateFlow(FrameState())
    val state = mutable.asStateFlow()

    private suspend fun <T, R> fetch(
        call: suspend () -> ApiResult<T>,
        value: (T) -> R,
        publish: (Section<R>) -> Unit,
    ) {
        if (mutable.value.expired) return
        publish(Section.Loading)
        val response = try {
            call()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            currentCoroutineContext().ensureActive()
            if (!mutable.value.expired) publish(Section.Failed)
            return
        }
        currentCoroutineContext().ensureActive()
        if (mutable.value.expired) return
        when (response) {
            is ApiResult.Ok -> publish(Section.Ready(value(response.value)))
            is ApiResult.Err -> if (response.kind == HttpKind.AUTH_REQUIRED) {
                expireOnce()
            } else publish(Section.Failed)
        }
    }

    // All callers resume on the frame's Main scope, including optional header reads.
    fun expireOnce() {
        if (mutable.value.expired) return
        mutable.value = FrameState(expired = true)
        onAuthExpired()
    }

    suspend fun projects() = fetch(listProjects, { it.projects }) { section ->
        mutable.update { it.copy(projects = section) }
    }

    suspend fun conversations() = fetch(listConversations, { it.conversations }) { section ->
        mutable.update { it.copy(conversations = section) }
    }

    suspend fun observeBadge() {
        try {
            counts.collect { n -> mutable.update { if (it.expired) it else it.copy(badge = n) } }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            mutable.update { it.copy(badge = null) } // unknown, not zero
        }
    }
}

internal fun <T> Section<T>.readyOrNull(): T? = when (this) {
    is Section.Ready -> value
    else -> null
}
