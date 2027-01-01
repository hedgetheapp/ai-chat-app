package dev.hedgetheapp.aichat.ui.thread

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.findViewTreeLifecycleOwner
import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.ui.composer.Composer
import dev.hedgetheapp.aichat.ui.composer.ComposerRecipient
import dev.hedgetheapp.aichat.ui.conversation.ActionPanel
import dev.hedgetheapp.aichat.ui.conversation.Member
import dev.hedgetheapp.aichat.ui.conversation.MessageAction
import dev.hedgetheapp.aichat.ui.conversation.MessageActionSheet
import dev.hedgetheapp.aichat.ui.conversation.QuoteCard
import dev.hedgetheapp.aichat.ui.conversation.QuotePresentation
import dev.hedgetheapp.aichat.ui.conversation.QuotePreviewBar
import dev.hedgetheapp.aichat.ui.conversation.bubbleHold
import dev.hedgetheapp.aichat.ui.conversation.copyWholeMessage
import dev.hedgetheapp.aichat.ui.conversation.nextPanel
import dev.hedgetheapp.aichat.ui.conversation.quotePresentation
import dev.hedgetheapp.aichat.ui.conversation.MemberColor
import dev.hedgetheapp.aichat.ui.conversation.MessageBody
import dev.hedgetheapp.aichat.ui.conversation.confirmationBinding
import dev.hedgetheapp.aichat.ui.notes.NoteCandidate
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatMotion
import dev.hedgetheapp.aichat.ui.theme.rememberReduceMotionEnabled
import java.text.BreakIterator
import java.time.DateTimeException
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect

internal val LocalThreadBackIntercept = staticCompositionLocalOf<() -> Boolean> { { false } }

// Registration order can change on destination changes or during subcomposition.
// Always test the live frame ownership even if the thread callback was registered last.
@Composable
internal fun ThreadSystemBack(onBack: () -> Unit) {
    val intercept = LocalThreadBackIntercept.current
    BackHandler { if (!intercept()) onBack() }
}

@Composable
fun ThreadScreen(
    services: AppServices,
    parentConversationId: String,
    rootMessageId: String,
    onAuthExpired: () -> Unit,
    onBack: () -> Unit,
) {
    key(services, parentConversationId, rootMessageId) {
        ThreadSystemBack(onBack)
        val scope = rememberCoroutineScope()
        val expired by rememberUpdatedState(onAuthExpired)
        val holder = remember {
            ThreadHolder(services, parentConversationId, rootMessageId, scope) { expired() }
        }
        val owner = checkNotNull(LocalView.current.findViewTreeLifecycleOwner())
        DisposableEffect(holder, owner) {
            val observer = LifecycleEventObserver { _, event ->
                when (event) {
                    Lifecycle.Event.ON_START -> holder.start()
                    Lifecycle.Event.ON_STOP, Lifecycle.Event.ON_DESTROY -> holder.stop()
                    else -> Unit
                }
            }
            owner.lifecycle.addObserver(observer)
            if (owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) holder.start()
            onDispose { owner.lifecycle.removeObserver(observer); holder.stop() }
        }
        val state by holder.state.collectAsState()
        // U-24: `/` note candidates are the notes of the parent conversation's project.
        var noteCandidates by remember(parentConversationId) { mutableStateOf<List<NoteCandidate>>(emptyList()) }
        LaunchedEffect(parentConversationId) {
            val segment = java.net.URLEncoder.encode(parentConversationId, "UTF-8").replace("+", "%20")
            val projectId = when (val r = services.apiClient.getJson("/api/v1/conversations/" + segment)) {
                is ApiResult.Ok -> confirmationBinding(parentConversationId, r.value)?.projectId
                is ApiResult.Err -> null
            }
            if (projectId != null) {
                val listed = services.notesApi.listProject(projectId)
                if (listed is ApiResult.Ok) {
                    noteCandidates = listed.value.map {
                        NoteCandidate(it.id, it.title, it.is_pinned_context, it.is_favorite)
                    }
                }
            }
        }
        val reduced = rememberReduceMotionEnabled()
        val memberNames = remember(state.members, state.displayMembers) {
            state.members.associate { it.id to it.name } + state.displayMembers.mapValues { it.value.name }
        }
        // U-34: long-press action panel, shared with the main conversation.
        var panel by remember { mutableStateOf<ActionPanel?>(null) }
        val panelTarget = panel?.let { threadQuoteSource(state.root, state.replies, it.id) }
        LaunchedEffect(panel, panelTarget) { if (panel != null && panelTarget == null) panel = null }
        // U-34: quote jump + 600ms flash highlight, same as the main conversation.
        var jumpSerial by remember { mutableStateOf(0L) }
        var jump by remember { mutableStateOf<Pair<String, Long>?>(null) }
        var flashing by remember { mutableStateOf<Pair<String, Long>?>(null) }
        val flashAlpha = remember { Animatable(0f) }
        val requestJump: (String) -> Unit = { id ->
            if (threadQuoteSource(holder.state.value.root, holder.state.value.replies, id) != null) {
                jumpSerial += 1
                jump = id to jumpSerial
            }
        }
        val active = state.members.filterNot { it.archived }
        val threadMembers = remember(state.members) { state.members.associateBy { it.id } }
        val replies = state.replies
        val relations = state.replyRelations
        val ordered = remember(replies) { replies.asReversed() }
        val zone = ZoneId.systemDefault()

        // Logical item 0 is the visible end of the conversation, independent of page prepends.
        // Keep explicit following intent; automatic remeasure is NOT a user scroll.
        val list = rememberLazyListState()
        var following by remember(list) {
            mutableStateOf(atThreadTail(list.firstVisibleItemIndex, list.firstVisibleItemScrollOffset))
        }
        var automatic by remember { mutableStateOf(false) }
        var seenTail by remember { mutableStateOf<String?>(null) }
        val tail = ordered.firstOrNull()?.id
        LaunchedEffect(list) {
            var manual = false
            snapshotFlow {
                ScrollObservation(list.isScrollInProgress, automatic,
                    atThreadTail(list.firstVisibleItemIndex, list.firstVisibleItemScrollOffset))
            }.collect { event ->
                if (event.scrolling && !event.automatic) manual = true
                if (manual && !event.automatic) {
                    following = event.atTail
                    if (!event.scrolling) manual = false
                }
            }
        }
        // Also latch the user's explicit drag, even if a layout change and a short
        // gesture happen in the same frame. The scroll observer covers fling/accessibility.
        LaunchedEffect(list) {
            list.interactionSource.interactions.collect { interaction ->
                when (interaction) {
                    is DragInteraction.Start -> following = false
                    is DragInteraction.Stop, is DragInteraction.Cancel -> {
                        if (!automatic) following = atThreadTail(list.firstVisibleItemIndex,
                            list.firstVisibleItemScrollOffset)
                    }
                    else -> Unit
                }
            }
        }
        LaunchedEffect(list, tail) {
            val follow = shouldFollowThreadTail(seenTail, tail, following, list.isScrollInProgress)
            seenTail = tail
            if (follow) {
                automatic = true
                try {
                    list.scrollToItem(0)
                } finally { automatic = false }
            }
        }
        val latestOrdered by rememberUpdatedState(ordered)
        val latestReduced by rememberUpdatedState(reduced)
        LaunchedEffect(jump) {
            val request = jump ?: return@LaunchedEffect
            flashing = null
            flashAlpha.snapTo(0f)
            var reached = holder.state.value.root?.id == request.first
            if (!reached) {
                for (attempt in 0..1) {
                    val index = threadQuoteJumpIndex(latestOrdered, request.first) ?: break
                    if (index >= list.layoutInfo.totalItemsCount) {
                        withFrameNanos { }
                        continue
                    }
                    if (latestReduced) list.scrollToItem(index) else list.animateScrollToItem(index)
                    reached = list.layoutInfo.visibleItemsInfo.any { it.key == "message:" + request.first }
                    if (reached) break
                }
            }
            if (reached && threadQuoteSource(holder.state.value.root,
                    holder.state.value.replies, request.first) != null) {
                flashing = request
                flashAlpha.snapTo(1f)
                try {
                    if (latestReduced) delay(600L) else flashAlpha.animateTo(0f,
                        tween(600, easing = ChatMotion.Easing))
                } finally {
                    if (flashing == request) flashing = null
                }
            }
        }
        Column(Modifier.fillMaxSize().imePadding()) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = onBack) { Text("戻る") }
                Text("スレッド", style = MaterialTheme.typography.titleLarge)
            }
            state.root?.let { root ->
                // Outside the LazyColumn: the origin remains visible while replies scroll.
                var expanded by remember(root.id) { mutableStateOf(false) }
                val meta = rowMeta(root, zone, ReplyRelation.UNKNOWN)
                val member = meta.memberId?.let(state.displayMembers::get)
                val origin = threadOrigin(meta, member?.name, meta.memberId?.let(threadMembers::get)?.name,
                    root.content_md)
                Surface(
                    onClick = { expanded = true },
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp)
                        .bubbleHold(root.id) { panel = ActionPanel(root.id) },
                    shape = RoundedCornerShape(10.dp),
                    border = BorderStroke(1.dp, ChatColor.Border),
                    color = if (flashing?.first == root.id)
                        Color(0xFFE8F0FE).copy(alpha = flashAlpha.value) else ChatColor.Chrome,
                    contentColor = ChatColor.Foreground,
                ) {
                    Column(Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                        verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(origin.title, fontSize = 11.sp, fontWeight = FontWeight.Bold,
                            color = ChatColor.SubtleForeground)
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(origin.speaker, Modifier.weight(1f), style = MaterialTheme.typography.titleSmall,
                                maxLines = 1, overflow = TextOverflow.Ellipsis)
                            ClockLabel(origin.time)
                        }
                        Text(origin.body, maxLines = origin.previewMaxLines, overflow = TextOverflow.Ellipsis,
                            style = MaterialTheme.typography.bodyMedium)
                    }
                }
                if (expanded) AlertDialog(onDismissRequest = { expanded = false },
                    title = { Text(origin.title) },
                    text = { Text(origin.body, Modifier.verticalScroll(rememberScrollState())) },
                    confirmButton = { TextButton(onClick = { expanded = false }) { Text("閉じる") } })
            }
            if (state.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            state.failure?.let {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(it, Modifier.weight(1f), color = MaterialTheme.colorScheme.error)
                    TextButton(onClick = holder::retry) { Text("再試行") }
                }
            }
            LazyColumn(Modifier.fillMaxWidth().weight(1f), state = list, reverseLayout = true,
                contentPadding = PaddingValues(horizontal = 12.dp)) {
                if (state.resetFor == null) itemsIndexed(ordered, key = { _, m -> "message:" + m.id }) { index, message ->
                    // In reverseLayout, the preceding message in reading order is index + 1.
                    val older = ordered.getOrNull(index + 1)
                    val here = rowMeta(message, zone, relations[message.id] ?: ReplyRelation.UNKNOWN)
                    val before = older?.let { rowMeta(it, zone, relations[it.id] ?: ReplyRelation.UNKNOWN) }
                    val sameDay = here.day != null && here.day == before?.day
                    val continuation = threadContinuation(here, before)
                    Column(Modifier.fillMaxWidth()) {
                        if (here.day != null && !sameDay) {
                            DatePill(here.day, Modifier.align(Alignment.CenterHorizontally))
                        } else if (older != null) {
                            Spacer(Modifier.height(if (continuation) 6.dp else 12.dp))
                        }
                        val replyQuote = message.quote_message_id?.let { qid ->
                            quotePresentation(qid,
                                threadQuoteSource(state.root, state.replies, qid), memberNames)
                        }
                        Reply(message, here, here.memberId?.let(state.displayMembers::get),
                            here.memberId?.let(threadMembers::get)?.name, continuation,
                            openActions = { panel = ActionPanel(message.id) },
                            quote = replyQuote,
                            quoteColor = palette(replyQuote?.memberId?.let(state.displayMembers::get)?.theme_color).name,
                            onQuoteJump = requestJump,
                            flash = if (flashing?.first == message.id) flashAlpha.value else 0f,
                            onNoteOpen = { services.noteOpenRequest.value = it })
                    }
                }
                if (state.ready && replies.isEmpty()) item(key = "control:empty") { Text("まだ返信はありません") }
                // After the messages in reverseLayout = above them, keeping the older action
                // on the oldest side. Message keys remain stable as anything is prepended.
                if (state.resetFor == null && state.more) item(key = "control:older") {
                    TextButton(onClick = holder::older, enabled = state.ready && !state.paging) {
                        Text(if (state.paging) "読み込み中" else "過去の返信を読む")
                    }
                }
            }
            state.sendNotice?.let { Text(it, style = MaterialTheme.typography.labelMedium) }
            if (state.archived) Text("アーカイブ済みのため送信できません")
            // U-34: a user-authored root legitimately has no origin recipient;
            // recipients are picked in the composer (default: all). Only a
            // non-user root whose sender cannot be resolved blocks sending.
            if (state.ready && state.rootRecipient == null && state.root?.sender_type != "user") {
                Text("起点メンバーを特定できないか、送信不可のため送信できません",
                    color = MaterialTheme.colorScheme.error)
            }
            val quotePreview = state.quote?.let { quotePresentation(it.id, it, memberNames) }
            Composer(
                value = state.draft, onValueChange = holder::edit, editable = true,
                recipients = active.map { ComposerRecipient(it.id, it.name.ifBlank { it.id }) },
                selectedIds = state.effectiveRecipientIds,
                canPick = state.canPick, onToggle = holder::choose, onSelectAll = holder::chooseAll,
                sendEnabled = state.canSend, sending = state.sending, onSend = holder::send,
                modifier = Modifier.padding(horizontal = 12.dp),
                quotePreview = {
                    QuotePreviewBar(quotePreview,
                        palette(quotePreview?.memberId?.let(state.displayMembers::get)?.theme_color).name,
                        reduced, true, holder::clearQuote)
                },
                noteCandidates = noteCandidates,
            )
        }
        // U-34: the same long-press action sheet as the main conversation,
        // minus the "start a thread" action (already inside a thread).
        val shownPanel = panel
        if (shownPanel != null && panelTarget != null) {
            val context = LocalContext.current
            key(shownPanel.id, shownPanel.selecting) {
                MessageActionSheet(shownPanel.selecting, panelTarget.content_md,
                    dismiss = { if (panel == shownPanel) panel = null },
                    choose = choose@{ action ->
                        if (panel != shownPanel) return@choose
                        val current = threadQuoteSource(holder.state.value.root,
                            holder.state.value.replies, shownPanel.id)
                        if (current == null) { panel = null; return@choose }
                        panel = nextPanel(shownPanel, action)
                        when (action) {
                            MessageAction.Quote -> holder.selectQuote(current.id)
                            MessageAction.Copy -> copyWholeMessage(context, current.content_md)
                            else -> Unit
                        }
                    },
                    actions = listOf(MessageAction.Quote, MessageAction.Copy, MessageAction.Select))
            }
        }
    }
}

internal data class RowMeta(val self: Boolean, val memberId: String?, val day: LocalDate?,
    val time: String?, val relation: ReplyRelation)
private val clockFormat = DateTimeFormatter.ofPattern("HH:mm", Locale.ROOT)
private val dayFormat = DateTimeFormatter.ofPattern("uuuu年M月d日（E）", Locale.JAPANESE)

internal fun rowMeta(message: Message, zone: ZoneId, relation: ReplyRelation): RowMeta {
    val self = message.sender_type == "user"
    val memberId = if (self) null else message.sender_member_id?.takeIf { it.isNotBlank() }
    val local = try { OffsetDateTime.parse(message.created_at).atZoneSameInstant(zone) }
        catch (_: DateTimeException) { null }
    return RowMeta(self, memberId, local?.toLocalDate(), local?.format(clockFormat), relation)
}

internal fun threadContinuation(here: RowMeta, before: RowMeta?): Boolean =
    before != null && here.day != null && here.day == before.day &&
        here.relation == ReplyRelation.NONE && before.relation == ReplyRelation.NONE &&
        ((here.self && before.self) || (!here.self && !before.self &&
            here.memberId != null && here.memberId == before.memberId))

internal fun atThreadTail(firstIndex: Int, firstOffset: Int): Boolean = firstIndex == 0 && firstOffset == 0
internal fun shouldFollowThreadTail(previous: String?, current: String?, following: Boolean,
    userScrolling: Boolean): Boolean =
    current != null && current != previous && following && !userScrolling

private data class ScrollObservation(val scrolling: Boolean, val automatic: Boolean, val atTail: Boolean)

internal data class ThreadOrigin(val title: String, val speaker: String, val time: String,
    val body: String, val previewMaxLines: Int)

internal fun threadOrigin(meta: RowMeta, memberName: String?, threadName: String?, body: String): ThreadOrigin {
    val name = if (meta.self) "自分" else memberName?.takeIf { it.isNotBlank() }
        ?: threadName?.takeIf { it.isNotBlank() } ?: "話者不明"
    return ThreadOrigin("スレッド元", name, meta.time ?: "時刻不明", body, 6)
}

private data class Ink(val name: Color, val avatar: Color, val bubble: Color)
private val neutral = Ink(ChatColor.SubtleForeground, ChatColor.SurfaceSubtle, ChatColor.SurfaceSubtle)
private fun palette(value: MemberColor?): Ink = when ((value as? MemberColor.UnverifiedKey)?.key?.lowercase(Locale.ROOT)) {
    "blue", "#1967d2" -> Ink(ChatColor.MemberBlue, ChatColor.MemberBlueSoft, ChatColor.MemberBlueBubble)
    "green", "#137333" -> Ink(ChatColor.MemberGreen, ChatColor.MemberGreenSoft, ChatColor.MemberGreenBubble)
    "purple", "#7627bb" -> Ink(ChatColor.MemberPurple, ChatColor.MemberPurpleSoft, ChatColor.MemberPurpleBubble)
    "amber", "#b06000" -> Ink(ChatColor.MemberAmber, ChatColor.MemberAmberSoft, ChatColor.MemberAmberBubble)
    "rose", "#c5221f" -> Ink(ChatColor.MemberRose, ChatColor.MemberRoseSoft, ChatColor.MemberRoseBubble)
    else -> neutral
}

private fun initial(name: String?): String {
    val label = name?.trim()?.takeIf { it.isNotEmpty() } ?: return "?"
    val chars = BreakIterator.getCharacterInstance(Locale.JAPANESE)
    chars.setText(label)
    return label.substring(0, chars.next())
}

@Composable
private fun DatePill(day: LocalDate, modifier: Modifier) {
    Surface(modifier.padding(top = 14.dp, bottom = 10.dp), shape = CircleShape,
        color = ChatColor.SurfaceSubtle, contentColor = ChatColor.SubtleForeground) {
        Text(day.format(dayFormat), Modifier.padding(horizontal = 12.dp, vertical = 3.dp),
            fontSize = 11.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium)
    }
}

private val selfShape = RoundedCornerShape(topStart = 14.dp, topEnd = 14.dp, bottomEnd = 4.dp, bottomStart = 14.dp)
private val memberShape = RoundedCornerShape(topStart = 4.dp, topEnd = 14.dp, bottomEnd = 14.dp, bottomStart = 14.dp)

@Composable
private fun Reply(message: Message, meta: RowMeta, member: Member?, threadName: String?, continuation: Boolean,
    openActions: () -> Unit,
    quote: QuotePresentation?, quoteColor: Color,
    onQuoteJump: (String) -> Unit, flash: Float = 0f,
    onNoteOpen: (String) -> Unit) {
    val ink = palette(member?.theme_color)
    val name = member?.name?.takeIf { it.isNotBlank() } ?: threadName?.takeIf { it.isNotBlank() }
    val emphasis = if (flash > 0f) Color(0xFFE8F0FE).copy(alpha = flash.coerceIn(0f, 1f))
        else Color.Transparent
    BoxWithConstraints(Modifier.fillMaxWidth().background(emphasis)) {
        val cap = maxWidth * 0.82f
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
            if (!meta.self) {
                if (continuation) Spacer(Modifier.size(24.dp))
                else Surface(Modifier.size(24.dp), shape = CircleShape, color = ink.avatar, contentColor = ink.name) {
                    Box(contentAlignment = Alignment.Center) {
                        Text(remember(name) { initial(name) }, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold,
                            maxLines = 1)
                    }
                }
                Spacer(Modifier.width(6.dp))
            }
            Column(Modifier.weight(1f), horizontalAlignment = if (meta.self) Alignment.End else Alignment.Start) {
                if (!meta.self && !continuation) {
                    SpeakerLabel(name ?: "話者不明", member?.role_title?.takeIf { it.isNotBlank() }, ink.name)
                }
                Row(Modifier.fillMaxWidth(),
                    horizontalArrangement = if (meta.self) Arrangement.End else Arrangement.Start,
                    verticalAlignment = Alignment.Bottom) {
                    if (meta.self && meta.time != null) {
                        ClockLabel(meta.time)
                        Spacer(Modifier.width(7.dp))
                    }
                    // Non-weighted clock and gaps are measured first; never sacrifice them for wide code.
                    Box(Modifier.weight(1f, fill = false)) {
                        BubbleSurface(message.id, message.content_md, meta.self, ink, cap,
                            openActions, quote, quoteColor, onQuoteJump, onNoteOpen)
                    }
                    if (!meta.self && meta.time != null) {
                        Spacer(Modifier.width(7.dp))
                        ClockLabel(meta.time)
                    }
                }
            }
        }
    }
}

@Composable
private fun SpeakerLabel(name: String, role: String?, color: Color) {
    Text(buildAnnotatedString {
        pushStyle(SpanStyle(color = color, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold))
        append(name)
        pop()
        if (role != null) {
            append("  ")
            pushStyle(SpanStyle(color = ChatColor.SubtleForeground, fontSize = 11.sp))
            append(role)
            pop()
        }
    }, modifier = Modifier.padding(bottom = 2.dp), maxLines = 1, overflow = TextOverflow.Ellipsis)
}

@Composable
private fun ClockLabel(time: String) {
    Text(time, color = ChatColor.SubtleForeground, fontFamily = FontFamily.Monospace, fontSize = 11.sp,
        maxLines = 1, softWrap = false)
}

@Composable
private fun BubbleSurface(id: String, body: String, self: Boolean, ink: Ink, cap: Dp,
    openActions: () -> Unit,
    quote: QuotePresentation?, quoteColor: Color,
    onQuoteJump: (String) -> Unit, onNoteOpen: (String) -> Unit) {
    Surface(modifier = Modifier.widthIn(max = cap).bubbleHold(id, openActions),
        shape = if (self) selfShape else memberShape,
        color = if (self) ChatColor.SelfMessageBg else ink.bubble, contentColor = ChatColor.Foreground) {
        Column(Modifier.padding(horizontal = 11.dp, vertical = 7.dp)) {
            if (quote != null) {
                QuoteCard(quote, quoteColor, preview = false, jump = { onQuoteJump(quote.id) })
                Spacer(Modifier.height(6.dp))
            }
            MessageBody(body, onNoteOpen)
        }
    }
}
