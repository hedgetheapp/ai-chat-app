package dev.hedgetheapp.aichat.ui.frame

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.res.dimensionResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hedgetheapp.aichat.R
import dev.hedgetheapp.aichat.core.model.SessionUser
import dev.hedgetheapp.aichat.ui.AppDestination
import dev.hedgetheapp.aichat.ui.SettingsCategory
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.settings.AccountScreen
import dev.hedgetheapp.aichat.ui.settings.PreparingScreen
import dev.hedgetheapp.aichat.ui.settings.SettingsScreen
import dev.hedgetheapp.aichat.ui.thread.ThreadScreen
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

// Source-compatible entry for hosts with the original three navigation callbacks.
@Composable
fun AppFrame(
    services: AppServices, user: SessionUser, destination: AppDestination?,
    onSelectConversation: (String) -> Unit, onSelectBoard: (String) -> Unit,
    onOpenOutbox: () -> Unit, onLogout: () -> Unit, onAuthExpired: () -> Unit,
    onAccessSettings: (() -> Unit)?, content: @Composable () -> Unit,
): Unit = key(services, user.id) {
    var lastHost by remember { mutableStateOf(destination) }
    var local by remember { mutableStateOf(FrameNavigation().visit(destination)) }
    val nav = when {
        destination == lastHost -> local
        lastHost == null && destination is AppDestination.Conversation && local.conversationId == null ->
            local.withMain(destination.conversationId)
        else -> local.visit(destination)
    }
    SideEffect { if (lastHost != destination) { local = nav; lastHost = destination } }
    fun apply(next: FrameNavigation) {
        local = next
        if (next.destination != destination) when (val d = next.destination) {
            is AppDestination.Conversation -> onSelectConversation(d.conversationId)
            is AppDestination.Board -> onSelectBoard(d.projectId)
            AppDestination.Outbox -> onOpenOutbox()
            else -> Unit
        }
    }
    NavigationFrame(services, user, nav, { apply(local.visit(it)) }, { apply(local.back()) },
        onLogout, onAuthExpired, onAccessSettings) { d ->
        // The legacy host has no callback for restoring a thread after it opened Outbox.
        // Use the real thread, not the host's now-outdated Outbox content, in that one case.
        when {
            d is AppDestination.Thread && destination != d -> ThreadScreen(services, d.parentConversationId,
                d.rootMessageId, onAuthExpired, onBack = { apply(local.visit(AppDestination.Conversation(d.parentConversationId))) })
            d == null && destination != null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text("ドロワーから会話を選んでください")
            }
            else -> content()
        }
    }
}

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
internal fun NavigationFrame(
    services: AppServices, user: SessionUser, nav: FrameNavigation,
    onVisit: (AppDestination?) -> Unit, onBack: () -> Unit,
    onLogout: () -> Unit, onAuthExpired: () -> Unit, onAccessSettings: (() -> Unit)?,
    hostContent: @Composable (AppDestination?) -> Unit,
): Unit = key(services, user.id) {
    val latestExpiry = rememberUpdatedState(onAuthExpired)
    val holder = remember {
        FrameHolder({ services.projectsApi.list() }, { services.conversationApi.list() },
            services.outboxEngine.observeEntries().map { it.size }, { latestExpiry.value() })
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
        val scope = rememberCoroutineScope()
        val appName = stringResource(R.string.app_name)
        val projects = state.projects.readyOrNull().orEmpty()
        val chats = state.conversations.readyOrNull().orEmpty()
        val groups = remember(projects, chats) { groupDrawer(projects, chats) }
        val dest = nav.destination
        val tab = tabFor(dest)
        val vm = if (dest is AppDestination.Conversation) rememberHeaderVm(services, holder::expireOnce) else null
        val imeVisible = WindowInsets.isImeVisible
        var confirmLogout by remember { mutableStateOf(false) }
        fun fromDrawer(d: AppDestination) {
            onVisit(d)
            scope.launch { drawer.close() }
        }
        BackHandler(enabled = settingsDepth(dest) > 0 && !drawer.isOpen && !confirmLogout, onBack = onBack)
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val width = minOf(maxWidth * 0.74f, dimensionResource(R.dimen.sb_drawer_width))
            ModalNavigationDrawer(drawerState = drawer, drawerContent = {
                ModalDrawerSheet(modifier = Modifier.width(width)) {
                    DrawerContent(state, groups, dest, appName,
                        onSelectProject = { fromDrawer(AppDestination.Board(it)) },
                        onSelectChat = { fromDrawer(AppDestination.Conversation(it)) },
                        onSettings = { fromDrawer(AppDestination.Settings) },
                        retryProjects = { projectRequest++ }, retryChats = { conversationRequest++ })
                }
            }) {
                Scaffold(topBar = {
                    Column {
                        Row(Modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top))
                            .height(52.dp), verticalAlignment = Alignment.CenterVertically) {
                            IconButton(onClick = { scope.launch { drawer.open() } }) {
                                Icon(LucideIcons.Menu, contentDescription = "メニュー")
                            }
                            Row(Modifier.weight(1f).padding(end = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text(destinationTitle(dest, projects, chats, appName), Modifier.weight(1f, fill = false),
                                    maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleMedium)
                                if (vm != null) VmDot(vm)
                            }
                            if (dest is AppDestination.Conversation) {
                                val source = headerSource(dest.conversationId, chats)
                                if (source != null) key(dest.conversationId, source) {
                                    HeaderMembers(services, source, holder::expireOnce)
                                }
                            }
                        }
                        vm?.warning?.let { VmWarning(it) }
                    }
                }, bottomBar = {
                    if (tab != null && !imeVisible) TabBar(tab) { t ->
                        if (t != tab) onVisit(nav.target(t, projects, chats))
                    }
                }) { insets ->
                    Box(Modifier.fillMaxSize().padding(insets).consumeWindowInsets(insets)) {
                        FrameScene(dest) {
                            when (dest) {
                                AppDestination.Settings -> SettingsScreen(state.badge, onVisit)
                                is AppDestination.SettingsDetail -> when (dest.category) {
                                    SettingsCategory.Account -> AccountScreen(user.email, { confirmLogout = true }, onAccessSettings)
                                    else -> PreparingScreen()
                                }
                                AppDestination.Notes, AppDestination.Tasks -> PreparingScreen()
                                else -> hostContent(dest)
                            }
                        }
                    }
                }
            }
        }
        BackHandler(enabled = drawer.isOpen && !confirmLogout) { scope.launch { drawer.close() } }
        if (confirmLogout) AlertDialog(
            onDismissRequest = { confirmLogout = false },
            title = { Text("ログアウトしますか？") },
            confirmButton = { TextButton(onClick = { confirmLogout = false; onLogout() }) { Text("ログアウト") } },
            dismissButton = { TextButton(onClick = { confirmLogout = false }) { Text("キャンセル") } },
        )
    }
}

// The outgoing lifecycle is disposed immediately; never cross-compose two live API screens.
@Composable
private fun FrameScene(dest: AppDestination?, content: @Composable () -> Unit) {
    var previous by remember { mutableStateOf(dest) }
    val duration = remember(dest) {
        when {
            dest == previous -> 0
            settingsDepth(dest) > settingsDepth(previous) -> 180
            settingsDepth(dest) < settingsDepth(previous) -> 140
            tabFor(dest) != null && tabFor(previous) != null && tabFor(dest) != tabFor(previous) -> 100
            else -> 0
        }
    }
    SideEffect { previous = dest }
    key(dest) {
        val opacity = remember { Animatable(if (duration == 0) 1f else 0f) }
        LaunchedEffect(opacity) { if (duration > 0) opacity.animateTo(1f, tween(duration)) }
        Box(Modifier.fillMaxSize().graphicsLayer { alpha = opacity.value }) { content() }
    }
}

@Composable
private fun TabBar(selected: FrameTab, onTab: (FrameTab) -> Unit) {
    Column(Modifier.fillMaxWidth().background(Color(0xFFF6F8FC)).navigationBarsPadding()) {
        Box(Modifier.height(60.dp).fillMaxWidth()) {
            HorizontalDivider(thickness = 1.dp, color = Color(0xFFE3E7ED))
            Row(Modifier.fillMaxSize().selectableGroup()) {
                FrameTab.values().forEach { tab ->
                    val active = tab == selected
                    val tint = if (active) Color(0xFF041E49) else Color(0xFF444746)
                    Column(Modifier.weight(1f).fillMaxHeight()
                        .selectable(active, role = Role.Tab, onClick = { onTab(tab) }),
                        verticalArrangement = Arrangement.Center, horizontalAlignment = Alignment.CenterHorizontally) {
                        Box(Modifier.size(52.dp, 28.dp)
                            .background(if (active) Color(0xFFD3E3FD) else Color.Transparent, CircleShape),
                            contentAlignment = Alignment.Center) {
                            val icon = when (tab) {
                                FrameTab.Conversation -> LucideIcons.MessageSquare
                                FrameTab.Tasks -> LucideIcons.Check
                                FrameTab.Board -> LucideIcons.Folder
                                FrameTab.Notes -> LucideIcons.FileText
                            }
                            Icon(icon, null, Modifier.size(20.dp), tint = tint)
                        }
                        Text(tab.label, fontSize = 11.sp, lineHeight = 14.sp, color = tint, maxLines = 1)
                    }
                }
            }
        }
    }
}

@Composable
internal fun CountBadge(count: Int?) {
    if (count != null && count > 0) {
        Badge(modifier = Modifier.semantics { contentDescription = "未送信 ${count}件" }) { Text(count.toString()) }
    }
}
