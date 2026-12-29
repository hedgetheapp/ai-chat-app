package dev.hedgetheapp.aichat.ui.threadindex

import dev.hedgetheapp.aichat.core.model.ThreadIndex
import dev.hedgetheapp.aichat.core.model.ThreadIndexItem
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.ui.conversation.Member
import dev.hedgetheapp.aichat.ui.session.AppServices
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

internal data class ThreadIndexState(
    val loading: Boolean = true,
    val loaded: Boolean = false,
    val items: List<ThreadIndexItem> = emptyList(),
    val asOf: String? = null,
    val members: Map<String, Member> = emptyMap(),
    val chatProjectId: String? = null,
    val chatProjectKnown: Boolean = false,
    val error: String? = null,
)

private sealed class Fetch<out T> {
    data class Success<T>(val value: T) : Fetch<T>()
    data class AuthError(val status: Int, val body: String?) : Fetch<Nothing>()
    data class Failure(val status: Int) : Fetch<Nothing>()
}

internal class ThreadIndexHolder(
    private val index: suspend () -> ApiResult<ThreadIndex>,
    private val members: suspend () -> ApiResult<List<Member>>,
    private val chatProject: suspend () -> ApiResult<String?>,
    private val scope: CoroutineScope,
    private val onAuthExpired: () -> Unit,
) {
    private val _state = MutableStateFlow(ThreadIndexState())
    val state: StateFlow<ThreadIndexState> = _state

    private var inFlight = false
    private var authNotified = false

    fun load() {
        if (inFlight) return
        inFlight = true
        _state.update { it.copy(loading = true) }
        scope.launch {
            try {
                val (indexResult, membersResult, chatResult) = coroutineScope {
                    val indexDeferred = async { fetch { index() } }
                    val membersDeferred = async { fetch { members() } }
                    val chatDeferred = async { fetch { chatProject() } }
                    Triple(indexDeferred.await(), membersDeferred.await(), chatDeferred.await())
                }
                if (indexResult is Fetch.AuthError || membersResult is Fetch.AuthError || chatResult is Fetch.AuthError) {
                    if (!authNotified) {
                        authNotified = true
                        onAuthExpired()
                    }
                    _state.update { it.copy(loading = false) }
                    return@launch
                }
                _state.update { current ->
                    var next = current.copy(loading = false)
                    when (indexResult) {
                        is Fetch.Success -> next = next.copy(
                            items = indexResult.value.items,
                            asOf = indexResult.value.as_of,
                            loaded = true,
                            error = null,
                        )
                        is Fetch.Failure -> next = next.copy(
                            error = if (indexResult.status == 422) {
                                "一覧上限を超えました。部分的な件数は表示しません。"
                            } else {
                                "一覧を取得できません (${indexResult.status})"
                            },
                        )
                        is Fetch.AuthError -> Unit
                    }
                    when (membersResult) {
                        is Fetch.Success -> next = next.copy(members = membersResult.value.associateBy { it.id })
                        is Fetch.Failure -> Unit
                        is Fetch.AuthError -> Unit
                    }
                    when (chatResult) {
                        is Fetch.Success -> next = next.copy(
                            chatProjectId = chatResult.value,
                            chatProjectKnown = true,
                        )
                        is Fetch.Failure -> next = next.copy(chatProjectKnown = false)
                        is Fetch.AuthError -> Unit
                    }
                    next
                }
            } finally {
                inFlight = false
            }
        }
    }

    private suspend fun <T> fetch(block: suspend () -> ApiResult<T>): Fetch<T> {
        return try {
            when (val result = block()) {
                is ApiResult.Ok -> Fetch.Success(result.value)
                is ApiResult.Err -> if (result.kind == HttpKind.AUTH_REQUIRED) {
                    Fetch.AuthError(result.status, result.body)
                } else {
                    Fetch.Failure(result.status)
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Fetch.Failure(0)
        }
    }
}

internal suspend fun resolveChatProjectId(services: AppServices, conversationId: String?): ApiResult<String?> {
    if (conversationId == null) return ApiResult.Ok<String?>(null, 200)
    return when (val result = services.conversationApi.detail(conversationId)) {
        is ApiResult.Ok -> ApiResult.Ok(result.value.project_id, result.status)
        is ApiResult.Err -> result
    }
}
