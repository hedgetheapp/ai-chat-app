package dev.hedgetheapp.aichat.ui.frame

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.dimensionResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import dev.hedgetheapp.aichat.R
import dev.hedgetheapp.aichat.core.model.SessionUser
import dev.hedgetheapp.aichat.ui.AppDestination
import dev.hedgetheapp.aichat.ui.session.AppServices
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

// The fixed S-A entry has only one session-exit callback.
@Composable
fun AppFrame(
    services: AppServices,
    user: SessionUser,
    destination: AppDestination?,
    onSelectConversation: (String) -> Unit,
    onSelectBoard: (String) -> Unit,
    onOpenOutbox: () -> Unit,
    onLogout: () -> Unit,
    content: @Composable () -> Unit,
) = AppFrame(services, user, destination, onSelectConversation, onSelectBoard, onOpenOutbox,
    onLogout = onLogout, onAuthExpired = onLogout, content = content)

// Optional explicit session-expiry route when the root distinguishes expiry from manual logout.
@Composable
fun AppFrame(
    services: AppServices,
    user: SessionUser,
    destination: AppDestination?,
    onSelectConversation: (String) -> Unit,
    onSelectBoard: (String) -> Unit,
    onOpenOutbox: () -> Unit,
    onLogout: () -> Unit,
    onAuthExpired: () -> Unit,
    content: @Composable () -> Unit,
) = AppFrame(services, user, destination, onSelectConversation, onSelectBoard, onOpenOutbox,
    onLogout, onAuthExpired, onAccessSettings = null, content = content)

// Optional explicit session-expiry route when the root distinguishes expiry from manual logout.
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AppFrame(
    services: AppServices,
    user: SessionUser,
    destination: AppDestination?,
    onSelectConversation: (String) -> Unit,
    onSelectBoard: (String) -> Unit,
    onOpenOutbox: () -> Unit,
    onLogout: () -> Unit,
    onAuthExpired: () -> Unit,
    onAccessSettings: (() -> Unit)?,
    content: @Composable () -> Unit,
) {
    key(services, user.id) {
        val latestExpiry = rememberUpdatedState(onAuthExpired)
        val holder = remember {
            FrameHolder(
                { services.projectsApi.list() },
                { services.conversationApi.list() },
                services.outboxEngine.observeEntries().map { it.size },
                { latestExpiry.value() },
            )
        }
        val state by holder.state.collectAsState()
        if (state.expired) {
            Text("セッションの有効期限が切れました", style = MaterialTheme.typography.bodyMedium)
        } else {
            var projectRequest by remember { mutableIntStateOf(0) }
            var conversationRequest by remember { mutableIntStateOf(0) }
            LaunchedEffect(projectRequest) { holder.projects() }
            LaunchedEffect(conversationRequest) { holder.conversations() }
            LaunchedEffect(holder) { holder.observeBadge() }
            val drawer = rememberDrawerState(DrawerValue.Closed)
            val uiScope = rememberCoroutineScope()
            val appName = stringResource(R.string.app_name)
            val projects = state.projects.readyOrNull().orEmpty()
            val conversations = state.conversations.readyOrNull().orEmpty()
            val groups = remember(projects, conversations) { groupDrawer(projects, conversations) }
            val title = destinationTitle(destination, projects, conversations, appName)
            var confirmLogout by remember { mutableStateOf(false) }
            BackHandler(enabled = drawer.isOpen && !confirmLogout) {
                uiScope.launch { drawer.close() }
            }
            // Navigate immediately. Closing is visual, not a precondition for navigation.
            fun select(action: () -> Unit) {
                action()
                uiScope.launch { drawer.close() }
            }
            BoxWithConstraints(Modifier.fillMaxSize()) {
                val width = minOf(maxWidth * DrawerWidthFraction, dimensionResource(R.dimen.sb_drawer_width))
                ModalNavigationDrawer(
                    drawerState = drawer,
                    drawerContent = {
                        ModalDrawerSheet(modifier = Modifier.width(width)) {
                            DrawerContent(
                                state, groups, destination, user.email,
                                onSelectProject = { select { onSelectBoard(it) } },
                                onSelectChat = { select { onSelectConversation(it) } },
                                onOutbox = { select(onOpenOutbox) },
                                onLogout = { confirmLogout = true },
                                retryProjects = { projectRequest++ },
                                retryChats = { conversationRequest++ },
                                onAccessSettings = onAccessSettings?.let { open -> { select(open) } },
                            )
                        }
                    },
                ) {
                    Scaffold(topBar = {
                        TopAppBar(
                            navigationIcon = {
                                TextButton(onClick = { uiScope.launch { drawer.open() } }) { Text("メニュー") }
                            },
                            title = { Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                            actions = {
                                TextButton(onClick = onOpenOutbox) {
                                    BadgedBox(badge = { CountBadge(state.badge) }) { Text("送信箱") }
                                }
                            },
                        )
                    }) { insets ->
                        Box(Modifier.fillMaxSize().padding(insets).consumeWindowInsets(insets)) { content() }
                    }
                }
            }
            if (confirmLogout) AlertDialog(
                onDismissRequest = { confirmLogout = false },
                title = { Text("ログアウトしますか？") },
                confirmButton = { TextButton(onClick = { confirmLogout = false; onLogout() }) { Text("ログアウト") } },
                dismissButton = { TextButton(onClick = { confirmLogout = false }) { Text("キャンセル") } },
            )
        }
    }
}

private const val DrawerWidthFraction = 0.74f // U-15: cap width at 74% of the available frame

@Composable
internal fun CountBadge(count: Int?) {
    if (count != null && count > 0) {
        Badge(modifier = Modifier.semantics { contentDescription = "未送信 ${count}件" }) { Text(count.toString()) }
    }
}
