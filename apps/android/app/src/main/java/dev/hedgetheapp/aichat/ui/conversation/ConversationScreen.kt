package dev.hedgetheapp.aichat.ui.conversation

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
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
import androidx.lifecycle.findViewTreeLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.ui.composer.Composer
import dev.hedgetheapp.aichat.ui.composer.ComposerRecipient
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import java.text.BreakIterator
import java.time.DateTimeException
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch

/** A conversation row opens its root; resolving the child and sending belong to the thread screen. */
internal class ThreadEntry(private val rootMessageId: String, replyCount: Long?) {
    val label = if (replyCount != null && replyCount > 0L) "返信 " + replyCount + "件" else "返信する"
    fun open(onOpenThread: (String) -> Unit) = onOpenThread(rootMessageId)
}

@Composable
fun ConversationScreen(
    services: AppServices, conversationId: String, onAuthExpired: () -> Unit,
    onOpenThread: (rootMessageId: String) -> Unit
) = ConversationScreen(services, conversationId, onAuthExpired, onOpenThread, onOpenBoard = null)

@Composable
fun ConversationScreen(
    services: AppServices, conversationId: String, onAuthExpired: () -> Unit,
    onOpenThread: (rootMessageId: String) -> Unit, onOpenBoard: ((String) -> Unit)?
) = key(services, conversationId) {
    val auth by rememberUpdatedState(onAuthExpired)
    val holder = remember { ConversationHolder(conversationId, ConversationServices(services, conversationId)) { auth() } }
    val s by holder.state.collectAsState()
    val scope = rememberCoroutineScope()
    val owner = LocalView.current.findViewTreeLifecycleOwner()
    LaunchedEffect(holder, owner, onOpenBoard != null) {
        if (owner != null) owner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            launch { holder.loadMembers() }
            holder.watch(withConfirmation = onOpenBoard != null)
        }
    }
    val list = rememberLazyListState()
    val ordered = remember(s.timeline.messages) { s.timeline.messages.asReversed() }
    val oldest = ordered.lastOrNull()?.id
    // Item 0 is at the bottom. Stable message keys pin the viewport as older pages arrive.
    LaunchedEffect(list, oldest, ordered.size, s.initialReady, s.timeline.canLoadOlder) {
        if (oldest != null && s.initialReady && s.timeline.canLoadOlder) {
            snapshotFlow {
                val layout = list.layoutInfo
                layout.visibleItemsInfo.any { it.index >= ordered.lastIndex - 1 } &&
                    layout.totalItemsCount == ordered.size
            }.collect { nearTop ->
                if (nearTop && Operation.PAGE !in holder.state.value.failures) holder.older()
            }
        }
    }
    Column(Modifier.fillMaxSize().imePadding()) {
        if (s.syncing || s.paging) LinearProgressIndicator(Modifier.fillMaxWidth())
        for ((op, error) in s.failures) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(error, modifier = Modifier.weight(1f), color = MaterialTheme.colorScheme.error)
                TextButton(onClick = { scope.launch { holder.retry(op) } }) { Text("再試行") }
            }
        }
        s.timeline.jobs.filter { it.status !in setOf("completed", "cancelled", "failed", "unresumable") }
            .forEach { Text("ジョブ：" + it.status, style = MaterialTheme.typography.labelMedium) }
        val members = remember(s.recipients) { s.recipients.associateBy { it.id } }
        val zone = ZoneId.systemDefault()
        LazyColumn(modifier = Modifier.fillMaxWidth().weight(1f), state = list, reverseLayout = true,
            contentPadding = PaddingValues(horizontal = 12.dp)) {
            itemsIndexed(ordered, key = { _, m -> m.id }) { index, message ->
                // Previous in reading order = the older item, not the preceding lazy index.
                val older = ordered.getOrNull(index + 1)
                val here = remember(message, zone) { rowMeta(message, zone) }
                val before = remember(older, zone) { older?.let { rowMeta(it, zone) } }
                val sameDay = here.day != null && here.day == before?.day
                val continuation = sameDay && before != null && (
                    (here.self && before.self) ||
                        (!here.self && !before.self && here.memberId != null && here.memberId == before.memberId)
                    )
                // A date is part of its first loaded message: lazy indices/count/keys stay message-only.
                Column(Modifier.fillMaxWidth()) {
                    if (here.day != null && !sameDay) {
                        DatePill(here.day, Modifier.align(Alignment.CenterHorizontally))
                    } else if (older != null) {
                        Spacer(Modifier.height(if (continuation) 6.dp else 12.dp))
                    }
                    BubbleRow(message, here, here.memberId?.let(members::get), continuation,
                        ThreadEntry(message.id, s.timeline.replies[message.id]), onOpenThread)
                }
            }
        }
        val notice = s.confirmation
        if (onOpenBoard != null && notice != null) {
            ConfirmationBar(notice.count) {
                if (holder.state.value.confirmation == notice) onOpenBoard(notice.projectId)
            }
            Spacer(Modifier.height(6.dp))
        }
        Composer(
            value = s.text, onValueChange = holder::edit, editable = !s.sending,
            recipients = s.recipients.map { ComposerRecipient(it.id, it.name) },
            recipientId = s.recipientId,
            selectedLabel = s.recipients.firstOrNull { it.id == s.recipientId }?.name ?: "選択できるメンバーなし",
            canPick = s.recipients.isNotEmpty() && !s.sending, onPick = holder::select,
            sendEnabled = !s.sending && s.text.isNotBlank() && s.recipientId != null,
            sending = s.sending, onSend = { scope.launch { holder.send() } },
            modifier = Modifier.padding(horizontal = 12.dp),
        )
    }
}

@Composable
private fun ConfirmationBar(count: Long, open: () -> Unit) {
    Surface(modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp),
        shape = RoundedCornerShape(10.dp), color = Color(0xFFFEF7E0),
        border = BorderStroke(1.dp, Color(0xFFFCD34D))) {
        Box(Modifier.fillMaxWidth().clickable(role = Role.Button, onClickLabel = "ボードを開く", onClick = open)
            .padding(horizontal = 12.dp, vertical = 6.dp), contentAlignment = Alignment.CenterEnd) {
            Text("● 確認：${count}件 ›", color = Color(0xFFB06000), fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold, maxLines = 1, softWrap = false,
                overflow = TextOverflow.Ellipsis)
        }
    }
}

private data class RowMeta(val self: Boolean, val memberId: String?, val day: LocalDate?, val time: String?)
private val clockFormat = DateTimeFormatter.ofPattern("HH:mm", Locale.ROOT)
private val dayFormat = DateTimeFormatter.ofPattern("uuuu年M月d日（E）", Locale.JAPANESE)

private fun JsonObject.stringField(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }

private fun rowMeta(message: Message, zone: ZoneId): RowMeta {
    // Use the same Message serializer as the history page. Missing wire metadata stays unknown.
    val wire = Json.encodeToJsonElement(message) as? JsonObject
    val self = message.sender_type == "user"
    val memberId = if (self) null else {
        wire?.stringField("sender_member_id")
            ?: if (message.sender_type == "member" || message.sender_type == "ai") wire?.stringField("sender_id") else null
    }
    val local = wire?.stringField("created_at")?.let {
        try { OffsetDateTime.parse(it).atZoneSameInstant(zone) } catch (_: DateTimeException) { null }
    }
    return RowMeta(self, memberId, local?.toLocalDate(), local?.format(clockFormat))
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

private val selfShape = RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp, bottomEnd = 4.dp, bottomStart = 16.dp)
private val memberShape = RoundedCornerShape(topStart = 4.dp, topEnd = 16.dp, bottomEnd = 16.dp, bottomStart = 16.dp)

@Composable
private fun BubbleRow(message: Message, meta: RowMeta, member: Member?, continuation: Boolean,
    entry: ThreadEntry, onOpenThread: (String) -> Unit) {
    val ink = palette(member?.theme_color)
    val name = member?.name?.takeIf { it.isNotBlank() }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val cap = maxWidth * 0.82f
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
            if (!meta.self) {
                if (continuation) Spacer(Modifier.size(28.dp))
                else Surface(Modifier.size(28.dp), shape = CircleShape, color = ink.avatar, contentColor = ink.name) {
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
                        BubbleSurface(message.content_md, meta.self, ink, cap, entry, onOpenThread)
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
private fun BubbleSurface(body: String, self: Boolean, ink: Ink, cap: Dp, entry: ThreadEntry,
    onOpenThread: (String) -> Unit) {
    Surface(modifier = Modifier.widthIn(max = cap), shape = if (self) selfShape else memberShape,
        color = if (self) ChatColor.SelfMessageBg else ink.bubble, contentColor = ChatColor.Foreground) {
        Column(Modifier.padding(horizontal = 13.dp, vertical = 9.dp)) {
            MessageBody(body)
            TextButton(onClick = { entry.open(onOpenThread) }) { Text(entry.label) }
        }
    }
}
