package dev.hedgetheapp.aichat.ui.frame

import androidx.activity.OnBackPressedCallback
import androidx.activity.OnBackPressedDispatcher
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalOnBackPressedDispatcherOwner
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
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
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.res.dimensionResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hedgetheapp.aichat.R
import dev.hedgetheapp.aichat.ui.components.screenHeading
import dev.hedgetheapp.aichat.core.model.SessionUser
import dev.hedgetheapp.aichat.ui.AppDestination
import dev.hedgetheapp.aichat.ui.SettingsCategory
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.settings.AccountScreen
import dev.hedgetheapp.aichat.ui.settings.MembersSettingsScreen
import dev.hedgetheapp.aichat.ui.settings.PreparingScreen
import dev.hedgetheapp.aichat.ui.settings.ProvidersSettingsScreen
import dev.hedgetheapp.aichat.ui.settings.RolesSettingsScreen
import dev.hedgetheapp.aichat.ui.settings.SettingsScreen
import dev.hedgetheapp.aichat.ui.tasks.TasksScreen
import dev.hedgetheapp.aichat.ui.thread.ThreadScreen
import dev.hedgetheapp.aichat.ui.thread.LocalThreadBackIntercept
import dev.hedgetheapp.aichat.ui.threadindex.ThreadIndexScreen
import dev.hedgetheapp.aichat.ui.theme.ChatMotion
import dev.hedgetheapp.aichat.ui.theme.rememberReduceMotionEnabled
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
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
            d is AppDestination.ThreadIndex && destination != d -> ThreadIndexScreen(services, nav.conversationId,
                onAuthExpired,
                onOpenThread = { parentId, rootId -> apply(local.visit(AppDestination.Thread(parentId, rootId))) },
                onBack = { apply(nav.back()) })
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
        // U-35必須6: the drawer is a custom implementation (see DrawerMotion).
        // ModalNavigationDrawer's internal drag/scrim animations cannot take
        // the user-decided 180ms/140ms specs, so every path — ☰ tap, item
        // selection, Back, swipe settle and scrim tap — animates through
        // DrawerMotion.run with the M-01 durations.
        val motion = remember { DrawerMotion() }
        val dragScope = rememberCoroutineScope()
        motion.dragScope = dragScope
        val command = motion.command
        LaunchedEffect(motion, command) {
            if (command != null) motion.run(command)
        }
        // U-35必須7・10: child screens report their back handling / drawer
        // blockage here (note editor, settings edit forms, …).
        val childState = remember { FrameChildState() }
        val appName = stringResource(R.string.app_name)
        val projects = state.projects.readyOrNull().orEmpty()
        val chats = state.conversations.readyOrNull().orEmpty()
        val groups = remember(projects, chats) { groupDrawer(projects, chats) }
        val dest = nav.destination
        val tab = tabFor(dest)
        val vm = if (dest is AppDestination.Conversation) rememberHeaderVm(services, holder) else null
        val imeVisible = WindowInsets.isImeVisible
        var confirmLogout by remember { mutableStateOf(false) }
        fun backTarget(): FrameBackTarget =
            frameBackTarget(motion.ownsBack(), settingsDepth(dest), confirmLogout)

        // Always receive the next Back, including the instant a library drag changes offset
        // before Compose can observe that change. Ownership itself is read at dispatch.
        val backOwner = checkNotNull(LocalOnBackPressedDispatcherOwner.current)
        val dispatcher = backOwner.onBackPressedDispatcher
        val lifecycleOwner = LocalLifecycleOwner.current
        fun dismissConfirmation() { confirmLogout = false }
        val latestConfirmationBack = rememberUpdatedState<() -> Boolean> {
            // The shown dialog has its own window/dispatcher. Only if the frame is still
            // receiving the event while confirmation is being shown, dismiss it identically.
            if (confirmLogout) {
                dismissConfirmation()
                true
            } else false
        }
        val latestDrawerOwned = rememberUpdatedState<() -> Boolean> { motion.ownsBack() }
        val latestDrawerClose = rememberUpdatedState<() -> Unit> { motion.request(DrawerCommand.BackClose) }
        val drawerBack = remember(dispatcher) {
            DrawerPriorityBackCallback(
                dispatcher,
                confirmationBack = { latestConfirmationBack.value() },
                drawerOwned = { latestDrawerOwned.value() },
                closeDrawer = { latestDrawerClose.value() },
            )
        }
        fun requestDrawer(action: DrawerCommand) {
            motion.request(action)
        }
        fun fromDrawer(d: AppDestination) {
            onVisit(d)
            requestDrawer(DrawerCommand.Close)
        }
        // Keep the prior settings fallback below the drawer and host content. Read live state
        // again at dispatch, not the last composition's isOpen flag.
        BackHandler(enabled = settingsDepth(dest) > 0 && !confirmLogout) {
            when (backTarget()) {
                FrameBackTarget.Drawer -> requestDrawer(DrawerCommand.BackClose)
                // U-35必須10: an internal edit form's own back handling
                // (unsaved / saving / confirming) runs before the frame moves.
                FrameBackTarget.Settings -> if (childState.backHandler?.invoke() != true) onBack()
                FrameBackTarget.Host -> Unit
            }
        }
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val width = minOf(maxWidth * 0.74f, dimensionResource(R.dimen.sb_drawer_width))
            val widthPx = with(LocalDensity.current) { width.toPx() }
            SideEffect { motion.widthPx = widthPx }
            // U-35必須7: a child screen (e.g. the note editor) can block the
            // drawer on an otherwise drawer-capable top destination.
            val drawerOn = drawerAvailable(dest) && !childState.drawerBlocked
            val fraction = motion.fraction
            val backCloseInFlight = command?.action == DrawerCommand.BackClose
            Box(Modifier.fillMaxSize()) {
                CompositionLocalProvider(LocalFrameChildState provides childState) {
                Scaffold(topBar = {
                    Column(Modifier.fillMaxWidth().windowInsetsPadding(
                        WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal)
                    )) {
                        Row(Modifier.fillMaxWidth().height(52.dp), verticalAlignment = Alignment.CenterVertically) {
                            if (drawerOn) {
                                IconButton(onClick = { requestDrawer(DrawerCommand.Open) }) {
                                    Icon(LucideIcons.Menu, contentDescription = "メニュー")
                                }
                            } else {
                                // U-35: child screens / full-screen sheets get a back
                                // arrow instead of the drawer handle. U-35必須10:
                                // a child screen's own back handling (edit form
                                // guards) runs before the frame navigates.
                                IconButton(onClick = {
                                    if (childState.backHandler?.invoke() != true) onBack()
                                }) {
                                    Icon(LucideIcons.ArrowLeft, contentDescription = "戻る")
                                }
                            }
                            Row(Modifier.weight(1f).padding(end = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                                // U-36必須11: heading() plus an actual focus
                                // move, so TalkBack starts at the screen title.
                                Text(destinationTitle(dest, projects, chats, appName),
                                    Modifier.weight(1f, fill = false).screenHeading(dest),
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
                                    SettingsCategory.Members -> MembersSettingsScreen(services, onAuthExpired)
                                    SettingsCategory.Roles -> RolesSettingsScreen(services, onAuthExpired)
                                    SettingsCategory.AiConnections -> ProvidersSettingsScreen(services, onAuthExpired)
                                }
                                AppDestination.Notes -> dev.hedgetheapp.aichat.ui.notes.NotesScreen(services, onAuthExpired)
                                AppDestination.Tasks -> TasksScreen(services, onAuthExpired)
                                else -> CompositionLocalProvider(LocalThreadBackIntercept provides drawerBack::consumeTop) {
                                    hostContent(dest)
                                }
                            }
                        }
                    }
                }
                }
                // U-35①: right-swipe to open, starting inside the left-edge
                // band reserved for the system Back gesture (24dp). Only
                // composed while fully closed; unconsumed touches fall
                // through to the content below.
                if (drawerOn && fraction == 0f && !backCloseInFlight) {
                    val edgePx = with(LocalDensity.current) { 24.dp.toPx() }
                    Box(Modifier.fillMaxSize().drawerDragGestures(motion, minStartXPx = edgePx))
                }
                if (fraction > 0f) {
                    // Scrim: a tap closes with the 140ms spec via DrawerMotion.
                    Box(
                        Modifier.fillMaxSize()
                            .background(Color.Black.copy(alpha = 0.32f * fraction))
                            .clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = null,
                            ) { requestDrawer(DrawerCommand.Close) }
                            .drawerDragGestures(motion, active = !backCloseInFlight),
                    )
                    ModalDrawerSheet(
                        modifier = Modifier.width(width)
                            .offset { IntOffset(x = (-widthPx * (1f - fraction)).toInt(), y = 0) }
                            .onSizeChanged { motion.sheetWidthPx = it.width }
                            .drawerDragGestures(motion, active = !backCloseInFlight),
                    ) {
                        DrawerContent(state, groups, dest, appName,
                            onSelectProject = { fromDrawer(AppDestination.Board(it)) },
                            onSelectChat = { fromDrawer(AppDestination.Conversation(it)) },
                            onSettings = { fromDrawer(AppDestination.Settings) },
                            onOpenThreads = { fromDrawer(AppDestination.ThreadIndex) },
                            retryProjects = { projectRequest++ }, retryChats = { conversationRequest++ })
                    }
                }
            }
        }
        // Register above the content just as the previous drawer BackHandler was registered.
        DisposableEffect(lifecycleOwner, drawerBack) {
            dispatcher.addCallback(lifecycleOwner, drawerBack)
            onDispose { drawerBack.remove() }
        }
        if (confirmLogout) AlertDialog(
            onDismissRequest = ::dismissConfirmation,
            title = { Text("ログアウトしますか？") },
            confirmButton = { TextButton(onClick = { confirmLogout = false; onLogout() }) { Text("ログアウト") } },
            dismissButton = { TextButton(onClick = { confirmLogout = false }) { Text("キャンセル") } },
        )
    }
}

// The registered callback itself is the delivery gate. There is no observer or
// render step between library movement and the next Back event.
internal class DrawerPriorityBackCallback(
    private val dispatcher: OnBackPressedDispatcher,
    private val confirmationBack: () -> Boolean,
    private val drawerOwned: () -> Boolean,
    private val closeDrawer: () -> Unit,
) : OnBackPressedCallback(true) {
    fun consumeTop(): Boolean {
        if (confirmationBack()) return true
        if (drawerOwned()) {
            closeDrawer()
            return true
        }
        return false
    }

    override fun handleOnBackPressed() {
        if (consumeTop()) return
        // At the completely closed state, hand this event to the original lower
        // callback or Activity fallback. Temporarily exclude only this callback.
        isEnabled = false
        try {
            dispatcher.onBackPressed()
        } finally {
            isEnabled = true
        }
    }
}

// Identity, rather than just direction, prevents the cancelled opener's cleanup from
// clearing a newer close (including when Back arrived before its effect started).
private enum class DrawerCommand { Open, Close, BackClose }
private class DrawerRequest(val action: DrawerCommand)

/**
 * U-35必須6: custom drawer motion. A single [Animatable] fraction
 * (0 = closed, 1 = open) drives the sheet offset and the scrim alpha, and
 * EVERY transition — ☰ tap, item selection, Back, swipe settle, scrim tap —
 * animates through [run] with the user-decided durations (open 180ms /
 * close 140ms). Material 3's ModalNavigationDrawer could not take those
 * specs for its internal drag/scrim paths, which is why it was replaced.
 */
private class DrawerMotion {
    private val animatable = Animatable(0f)
    val fraction: Float get() = animatable.value
    var command by mutableStateOf<DrawerRequest?>(null)
        private set
    var sheetWidthPx by mutableIntStateOf(0)
    var widthPx: Float = 0f
    var dragScope: CoroutineScope? = null
    private var running: Job? = null
    private var targetOpen: Boolean = false
    private var lastDragDelta: Float = 0f

    fun ownsBack(): Boolean = drawerOwnsBack(
        requested = command != null,
        currentOpen = fraction >= 1f,
        targetOpen = targetOpen,
        animating = animatable.isRunning,
        offsetPx = -sheetWidthPx.toFloat() * (1f - fraction),
        sheetWidthPx = sheetWidthPx,
    )

    // Invoked on the composition's Main thread. Publish the successor before cancelling.
    fun request(action: DrawerCommand) {
        if (command?.action == action) return
        targetOpen = action == DrawerCommand.Open
        command = DrawerRequest(action)
        running?.cancel()
    }

    /** Finger-follow for swipe drags; takes over from any running animation. */
    fun dragBy(deltaPx: Float) {
        if (widthPx <= 0f) return
        lastDragDelta = deltaPx
        val scope = dragScope ?: return
        scope.launch {
            animatable.snapTo((fraction + deltaPx / widthPx).coerceIn(0f, 1f))
        }
    }

    /** Settle after a drag: past halfway (or a clear opening fling) opens. */
    fun settle() {
        val open = fraction > 0.5f || (lastDragDelta > 0f && fraction > 0.35f)
        request(if (open) DrawerCommand.Open else DrawerCommand.Close)
    }

    // A LaunchedEffect owns the operation. Unlike the Material 3 drawer,
    // nothing outside this class can mutate the animatable behind its back:
    // drags go through dragBy (disabled while a BackClose is in flight), so a
    // plain animateTo is sufficient and no retry loop is needed.
    suspend fun run(request: DrawerRequest) {
        if (command !== request) return
        val self = currentCoroutineContext()[Job]
        running = self
        try {
            when (request.action) {
                // U-35: explicit M-01 durations instead of library defaults.
                DrawerCommand.Open -> animatable.animateTo(1f,
                    tween(drawerMillis(opening = true), easing = ChatMotion.Easing))
                DrawerCommand.Close, DrawerCommand.BackClose -> animatable.animateTo(0f,
                    tween(drawerMillis(opening = false), easing = ChatMotion.Easing))
            }
        } finally {
            if (running === self) running = null
            if (command === request) command = null
        }
    }
}

/**
 * Horizontal-drag driver for the custom drawer. Drags starting before
 * [minStartXPx] (the system-Back edge band) are neither consumed nor
 * applied. With [active] = false the modifier is inert (used while a
 * BackClose animation owns the drawer).
 */
private fun Modifier.drawerDragGestures(
    motion: DrawerMotion,
    minStartXPx: Float = 0f,
    active: Boolean = true,
): Modifier {
    if (!active) return this
    return pointerInput(motion, minStartXPx) {
        var applying = false
        detectHorizontalDragGestures(
            onDragStart = { offset -> applying = offset.x >= minStartXPx },
            onDragEnd = { if (applying) motion.settle() },
            onDragCancel = { if (applying) motion.settle() },
        ) { change, dragAmount ->
            if (applying && dragAmount != 0f) {
                change.consume()
                motion.dragBy(dragAmount)
            }
        }
    }
}

internal fun frameSceneMillis(previous: AppDestination?, dest: AppDestination?): Int = when {
    previous == dest -> 0
    settingsDepth(dest) > settingsDepth(previous) -> ChatMotion.OpenMillis
    settingsDepth(dest) < settingsDepth(previous) -> ChatMotion.CloseMillis
    tabFor(dest) != null && tabFor(previous) != null && tabFor(dest) != tabFor(previous) ->
        ChatMotion.MicroMillis // M-01 specifically assigns a 100ms fade to the bottom tabs.
    else -> 0
}

// The outgoing lifecycle is disposed immediately; never cross-compose two live API screens.
@Composable
private fun FrameScene(dest: AppDestination?, content: @Composable () -> Unit) {
    var previous by remember { mutableStateOf(dest) }
    val normal = remember(dest) { frameSceneMillis(previous, dest) }
    val reduced = rememberReduceMotionEnabled()
    val duration = ChatMotion.durationMillis(normal, reduced)
    SideEffect { previous = dest }
    key(dest) {
        val opacity = remember { Animatable(if (duration == 0) 1f else 0f) }
        LaunchedEffect(opacity, duration) {
            if (duration == 0) opacity.snapTo(1f)
            else if (opacity.value != 1f) opacity.animateTo(1f, tween(durationMillis = duration, easing = ChatMotion.Easing))
        }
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
