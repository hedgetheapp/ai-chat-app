package dev.hedgetheapp.aichat.ui

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.res.stringResource
import dev.hedgetheapp.aichat.BuildConfig
import dev.hedgetheapp.aichat.R
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.ui.board.BoardScreen
import dev.hedgetheapp.aichat.ui.cfaccess.CfAccessGate
import dev.hedgetheapp.aichat.ui.cfaccess.CfAccessSettingsScreen
import dev.hedgetheapp.aichat.ui.conversation.ConversationScreen
import dev.hedgetheapp.aichat.ui.frame.FrameNavigation
import dev.hedgetheapp.aichat.ui.frame.NavigationFrame
import dev.hedgetheapp.aichat.ui.login.LoginScreen
import dev.hedgetheapp.aichat.ui.outbox.OutboxScreen
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.session.SessionHolder
import dev.hedgetheapp.aichat.ui.session.SessionState
import dev.hedgetheapp.aichat.ui.theme.AiChatTheme
import dev.hedgetheapp.aichat.ui.thread.ThreadScreen
import dev.hedgetheapp.aichat.ui.threadindex.ThreadIndexScreen
import kotlinx.coroutines.CancellationException

sealed interface AppDestination {
    data class Conversation(val conversationId: String) : AppDestination
    data class Board(val projectId: String) : AppDestination
    data class Thread(val parentConversationId: String, val rootMessageId: String) : AppDestination
    data object ThreadIndex : AppDestination
    data object Tasks : AppDestination
    data object Notes : AppDestination
    data object Settings : AppDestination
    data class SettingsDetail(val category: SettingsCategory) : AppDestination
    data object Outbox : AppDestination
}

enum class SettingsCategory(val title: String) {
    Members("メンバー"), Roles("役割"), AiConnections("AI接続"), Account("アカウント"),
}

private enum class AccessGateState { Checking, Required, Ready }

@Composable
fun AppRoot(services: AppServices) {
    val holder = remember(services) { services.sessionHolder }
    val state by holder.state.collectAsState()
    val url = BuildConfig.API_BASE_URL
    val host = remember(url) { CfAccessGate.targetHost(url) }
    val production = remember(url) { CfAccessGate.isProduction(url) }
    var gate by remember(services, url) { mutableStateOf(AccessGateState.Checking) }
    var managing by remember(services, url) { mutableStateOf(false) }
    var checking by remember(services, url) { mutableStateOf(true) }
    var locked by remember(services, url) { mutableStateOf(false) }
    var saved by remember(services, url) { mutableStateOf(false) }
    var revision by remember(services, url) { mutableIntStateOf(0) }
    // While closing a management dialog, keep it over the original destination until the
    // fresh local read settles. Closing unchanged must not recreate a signed-in screen.
    fun refresh(afterSave: Boolean) {
        if (checking) return
        saved = afterSave
        checking = true
        if (!managing) gate = AccessGateState.Checking
        revision++
    }
    LaunchedEffect(services, url, revision) {
        val present = production && try {
            services.cfAccessStore.load(host) != null
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            false
        }
        val required = CfAccessGate.requiresSetup(url, present)
        gate = if (required) AccessGateState.Required else AccessGateState.Ready
        managing = false
        checking = false
        locked = false
        if (!required) {
            // ensureStarted is idempotent; CheckFailed specifically requires an explicit retry.
            val retryFailed = saved && holder.state.value is SessionState.CheckFailed
            holder.ensureStarted()
            if (retryFailed) holder.start()
        }
        saved = false
    }
    val openSettings: (() -> Unit)? = if (production) ({ managing = true }) else null
    AiChatTheme {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
            SafeAppContents {
                when (gate) {
                    AccessGateState.Checking -> SessionSplash()
                    AccessGateState.Required -> CfAccessSettingsScreen(
                        host = host, store = services.cfAccessStore, configured = false,
                        onFinished = ::refresh,
                    )
                    AccessGateState.Ready -> when (val s = state) {
                        SessionState.Checking -> SessionSplash()
                        is SessionState.CheckFailed -> Centered {
                            Text(s.message, style = MaterialTheme.typography.bodyMedium)
                            Button(onClick = holder::start) { Text("再試行") }
                            openSettings?.let { TextButton(onClick = it) { Text("本番接続の設定") } }
                        }
                        is SessionState.SignedOut -> {
                            // Do not put credentials in rememberSaveable/Bundle, disk or process services.
                            var email by remember { mutableStateOf("") }
                            var password by remember { mutableStateOf("") }
                            val sending by holder.submitting.collectAsState()
                            Column(Modifier.fillMaxSize()) {
                                Box(Modifier.fillMaxWidth().weight(1f)) {
                                    LoginScreen(holder, s, email, password, { email = it }, { password = it }, sending)
                                }
                                openSettings?.let {
                                    TextButton(onClick = it, modifier = Modifier.align(Alignment.CenterHorizontally)) {
                                        Text("本番接続の設定")
                                    }
                                }
                            }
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
                                Box(Modifier.fillMaxWidth().weight(1f)) { SignedInFrame(services, s, holder, openSettings) }
                            }
                        }
                    }
                }
                if (managing && gate == AccessGateState.Ready) {
                    Dialog(
                        onDismissRequest = { if (!locked && !checking) refresh(false) },
                        properties = DialogProperties(usePlatformDefaultWidth = false, dismissOnClickOutside = false),
                    ) {
                        Surface(Modifier.fillMaxSize()) {
                            if (checking) SessionSplash() else CfAccessSettingsScreen(
                                host = host, store = services.cfAccessStore, configured = true,
                                onFinished = ::refresh, onBusy = { locked = it }, onClose = { refresh(false) },
                            )
                        }
                    }
                }
            }
        }
    }
}

/** Paint the Surface edge-to-edge; lay out interactive content inside the safe drawing area.
 * windowInsetsPadding also consumes the applied sides for descendants, including Scaffold.
 */
@Composable
internal fun SafeAppContents(insets: WindowInsets = WindowInsets.safeDrawing, content: @Composable BoxScope.() -> Unit) {
    Box(Modifier.fillMaxSize().windowInsetsPadding(insets), content = content)
}

@Composable
private fun SessionSplash() = Centered {
    Text(stringResource(R.string.app_name), style = MaterialTheme.typography.titleLarge)
    CircularProgressIndicator()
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
private fun SignedInFrame(services: AppServices, session: SessionState.SignedIn, holder: SessionHolder,
                          onAccessSettings: (() -> Unit)?) {
    var nav by remember { mutableStateOf(FrameNavigation()) }
    val expire = remember(holder, session) { { holder.onAuthExpired(session) } }

    // U-24: a note chip tap posts the note id; bring the notes tab forward and
    // let NotesScreen consume the request and open the editor (S18).
    val noteOpen by services.noteOpenRequest.collectAsState()
    LaunchedEffect(noteOpen) {
        if (noteOpen != null) nav = nav.visit(AppDestination.Notes)
    }

    LaunchedEffect(services, session) {
        val main = try { services.conversationApi.main() }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { return@LaunchedEffect } // keep the drawer available
        if (holder.state.value !== session) return@LaunchedEffect
        when (main) {
            is ApiResult.Ok -> { nav = nav.withMain(main.value.id) }
            is ApiResult.Err -> if (main.kind == HttpKind.AUTH_REQUIRED) expire()
        }
        Unit
    }

    NavigationFrame(
        services = services, user = session.user, nav = nav,
        onVisit = { nav = nav.visit(it) }, onBack = { nav = nav.back() },
        onLogout = { holder.signOut() }, onAuthExpired = expire, onAccessSettings = onAccessSettings,
    ) { d ->
        when (d) {
            is AppDestination.Conversation -> ConversationScreen(services, d.conversationId, expire,
                onOpenThread = { nav = nav.visit(AppDestination.Thread(d.conversationId, it)) },
                onOpenBoard = { projectId -> nav = nav.visit(AppDestination.Board(projectId)) })
            is AppDestination.Board -> BoardScreen(services, d.projectId, expire,
                onOpenJobConversation = { nav = nav.visit(AppDestination.Conversation(it)) })
            is AppDestination.Thread -> ThreadScreen(services, d.parentConversationId, d.rootMessageId,
                expire, onBack = { nav = nav.visit(AppDestination.Conversation(d.parentConversationId)) })
            AppDestination.ThreadIndex -> ThreadIndexScreen(services, nav.conversationId, expire,
                onOpenThread = { parentId, rootId -> nav = nav.visit(AppDestination.Thread(parentId, rootId)) },
                onBack = { nav.conversationId?.let { nav = nav.visit(AppDestination.Conversation(it)) } })
            AppDestination.Outbox -> OutboxScreen(services, onRelogin = expire)
            null -> Centered { Text("ドロワーから会話を選んでください", style = MaterialTheme.typography.bodyMedium) }
            AppDestination.Tasks, AppDestination.Notes, AppDestination.Settings,
            is AppDestination.SettingsDetail -> error("Frame-owned destination reached host content")
        }
    }
}
