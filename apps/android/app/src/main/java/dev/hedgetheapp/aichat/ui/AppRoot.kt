package dev.hedgetheapp.aichat.ui

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import dev.hedgetheapp.aichat.R
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.ui.board.BoardScreen
import dev.hedgetheapp.aichat.ui.conversation.ConversationScreen
import dev.hedgetheapp.aichat.ui.frame.AppFrame
import dev.hedgetheapp.aichat.ui.login.LoginScreen
import dev.hedgetheapp.aichat.ui.outbox.OutboxScreen
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.session.SessionHolder
import dev.hedgetheapp.aichat.ui.session.SessionState
import dev.hedgetheapp.aichat.ui.theme.AiChatTheme
import dev.hedgetheapp.aichat.ui.thread.ThreadScreen
import kotlinx.coroutines.CancellationException

sealed interface AppDestination {
    data class Conversation(val conversationId: String) : AppDestination
    data class Board(val projectId: String) : AppDestination
    data class Thread(val parentConversationId: String, val rootMessageId: String) : AppDestination
    data object Outbox : AppDestination
}

@Composable
fun AppRoot(services: AppServices) {
    val holder = remember(services) { services.sessionHolder }
    val state by holder.state.collectAsState()
    LaunchedEffect(holder) { holder.ensureStarted() }
    AiChatTheme {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
            Box(Modifier.fillMaxSize().safeDrawingPadding()) {
                when (val s = state) {
                    SessionState.Checking -> Centered {
                        Text(stringResource(R.string.app_name), style = MaterialTheme.typography.titleLarge)
                        CircularProgressIndicator()
                    }
                    is SessionState.CheckFailed -> Centered {
                        Text(s.message, style = MaterialTheme.typography.bodyMedium)
                        Button(onClick = holder::start) { Text("再試行") }
                    }
                    is SessionState.SignedOut -> {
                        // Do not put credentials in rememberSaveable/Bundle, disk or process services.
                        var email by remember { mutableStateOf("") }
                        var password by remember { mutableStateOf("") }
                        val sending by holder.submitting.collectAsState()
                        LoginScreen(holder, s, email, password, { email = it }, { password = it }, sending)
                    }
                    is SessionState.SignedIn -> key(s) {
                        // Independent of destination. Room replays settled failures after UI absence.
                        LaunchedEffect(holder, services.outboxEngine, s) {
                            holder.watchSend401(s, services.outboxEngine.observeEntries())
                        }
                        val notice by holder.outboxNotice.collectAsState()
                        Column(Modifier.fillMaxSize()) {
                            notice?.let { Text(it, color = MaterialTheme.colorScheme.error,
                                style = MaterialTheme.typography.bodyMedium) }
                            Box(Modifier.fillMaxWidth().weight(1f)) { SignedInFrame(services, s, holder) }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun Centered(content: @Composable ColumnScope.() -> Unit) {
    Column(
        Modifier.fillMaxSize().padding(ButtonDefaults.ContentPadding),
        verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally,
        content = content,
    )
}

@Composable
private fun SignedInFrame(services: AppServices, session: SessionState.SignedIn, holder: SessionHolder) {
    var destination by remember { mutableStateOf<AppDestination?>(null) }
    val expire = remember(holder, session) { { holder.onAuthExpired(session) } }

    LaunchedEffect(services, session) {
        val main = try { services.conversationApi.main() }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { return@LaunchedEffect } // keep the drawer available
        if (holder.state.value !== session) return@LaunchedEffect
        when (main) {
            is ApiResult.Ok -> if (destination == null && main.value.id.isNotBlank()) {
                destination = AppDestination.Conversation(main.value.id)
            }
            is ApiResult.Err -> if (main.kind == HttpKind.AUTH_REQUIRED) expire()
        }
        Unit
    }

    AppFrame(
        services = services, user = session.user, destination = destination,
        onSelectConversation = { destination = AppDestination.Conversation(it) },
        onSelectBoard = { destination = AppDestination.Board(it) },
        onOpenOutbox = { destination = AppDestination.Outbox },
        onLogout = { holder.signOut() },
        onAuthExpired = expire,
        content = {
            when (val d = destination) {
                is AppDestination.Conversation -> key(d) {
                    ConversationScreen(services, d.conversationId, expire, onOpenThread = { rootMessageId ->
                        destination = AppDestination.Thread(d.conversationId, rootMessageId)
                    })
                }
                is AppDestination.Board -> key(d) {
                    BoardScreen(services, d.projectId, expire, onOpenJobConversation = {
                        destination = AppDestination.Conversation(it)
                    })
                }
                is AppDestination.Thread -> key(d) {
                    ThreadScreen(services, d.parentConversationId, d.rootMessageId, expire, onBack = {
                        destination = AppDestination.Conversation(d.parentConversationId)
                    })
                }
                AppDestination.Outbox -> OutboxScreen(services, onRelogin = expire)
                null -> Centered { Text("ドロワーから会話を選んでください", style = MaterialTheme.typography.bodyMedium) }
            }
        },
    )
}
