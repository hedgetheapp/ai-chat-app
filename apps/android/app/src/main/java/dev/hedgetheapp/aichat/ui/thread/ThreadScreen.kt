package dev.hedgetheapp.aichat.ui.thread

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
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
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.findViewTreeLifecycleOwner
import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.ui.composer.Composer
import dev.hedgetheapp.aichat.ui.composer.ComposerRecipient
import dev.hedgetheapp.aichat.ui.conversation.Member
import dev.hedgetheapp.aichat.ui.conversation.MemberColor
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

@Composable
fun ThreadScreen(
    services: AppServices,
    parentConversationId: String,
    rootMessageId: String,
    onAuthExpired: () -> Unit,
    onBack: () -> Unit,
) {
    key(services, parentConversationId, rootMessageId) {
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
        val active = state.members.filterNot { it.archived }
        val threadMembers = remember(state.members) { state.members.associateBy { it.id } }
        val replies = state.replies
        val zone = ZoneId.systemDefault()
        Column(Modifier.fillMaxSize().imePadding()) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = onBack) { Text("戻る") }
                Text("スレッド", style = MaterialTheme.typography.titleLarge)
            }
            state.root?.let { root ->
                // Outside the LazyColumn: the origin remains visible while replies scroll.
                var expanded by remember { mutableStateOf(false) }
                Surface(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
                    shape = RoundedCornerShape(10.dp),
                    border = BorderStroke(1.dp, ChatColor.Border),
                    color = ChatColor.Chrome, contentColor = ChatColor.Foreground,
                ) {
                    Row(Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text("起点のメッセージ", style = MaterialTheme.typography.titleSmall)
                            Text(root.content_md, maxLines = 2, overflow = TextOverflow.Ellipsis,
                                style = MaterialTheme.typography.bodyMedium)
                        }
                        TextButton(onClick = { expanded = true }) { Text("全文") }
                    }
                }
                if (expanded) AlertDialog(onDismissRequest = { expanded = false },
                    title = { Text("起点のメッセージ") },
                    text = { Text(root.content_md, Modifier.verticalScroll(rememberScrollState())) },
                    confirmButton = { TextButton(onClick = { expanded = false }) { Text("閉じる") } })
            }
            if (state.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            state.failure?.let {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(it, Modifier.weight(1f), color = MaterialTheme.colorScheme.error)
                    TextButton(onClick = holder::retry) { Text("再試行") }
                }
            }
            LazyColumn(Modifier.fillMaxWidth().weight(1f),
                contentPadding = PaddingValues(horizontal = 12.dp)) {
                if (state.resetFor == null && state.more) item(key = "control:older") {
                    TextButton(onClick = holder::older, enabled = state.ready && !state.paging) {
                        Text(if (state.paging) "読み込み中" else "過去の返信を読む")
                    }
                }
                if (state.ready && state.replies.isEmpty()) item { Text("まだ返信はありません") }
                if (state.resetFor == null) itemsIndexed(replies, key = { _, m -> "message:" + m.id }) { index, message ->
                    // ThreadRules.merge returns reading order (oldest first); older pages prepend.
                    val older = replies.getOrNull(index - 1)
                    val here = remember(message, zone) { rowMeta(message, zone) }
                    val before = remember(older, zone) { older?.let { rowMeta(it, zone) } }
                    val sameDay = here.day != null && here.day == before?.day
                    val continuation = sameDay && before != null && (
                        (here.self && before.self) || (!here.self && !before.self &&
                            here.memberId != null && here.memberId == before.memberId)
                    )
                    Column(Modifier.fillMaxWidth()) {
                        if (here.day != null && !sameDay) {
                            DatePill(here.day, Modifier.align(Alignment.CenterHorizontally))
                        } else if (older != null) {
                            Spacer(Modifier.height(if (continuation) 6.dp else 12.dp))
                        }
                        Reply(message, here, here.memberId?.let(state.displayMembers::get),
                            here.memberId?.let(threadMembers::get)?.name, continuation)
                    }
                }
            }
            state.sendNotice?.let { Text(it, style = MaterialTheme.typography.labelMedium) }
            if (state.archived) Text("アーカイブ済みのため送信できません")
            if (state.ready && active.isEmpty()) Text("送信できる宛先がありません")
            Composer(
                value = state.draft, onValueChange = holder::edit, editable = true,
                recipients = active.map { ComposerRecipient(it.id, it.name.ifBlank { it.id }) },
                recipientId = state.recipient,
                selectedLabel = active.firstOrNull { it.id == state.recipient }?.name ?: "なし",
                canPick = state.ready && !state.archived && active.isNotEmpty(), onPick = holder::choose,
                sendEnabled = state.canSend, sending = state.sending, onSend = holder::send,
                modifier = Modifier.padding(horizontal = 12.dp),
            )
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

private val selfShape = RoundedCornerShape(topStart = 14.dp, topEnd = 14.dp, bottomEnd = 4.dp, bottomStart = 14.dp)
private val memberShape = RoundedCornerShape(topStart = 4.dp, topEnd = 14.dp, bottomEnd = 14.dp, bottomStart = 14.dp)

@Composable
private fun Reply(message: Message, meta: RowMeta, member: Member?, threadName: String?, continuation: Boolean) {
    val ink = palette(member?.theme_color)
    val name = member?.name?.takeIf { it.isNotBlank() } ?: threadName?.takeIf { it.isNotBlank() }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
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
                        BubbleSurface(message.content_md, meta.self, ink, cap)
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
private fun BubbleSurface(body: String, self: Boolean, ink: Ink, cap: Dp) {
    Surface(modifier = Modifier.widthIn(max = cap), shape = if (self) selfShape else memberShape,
        color = if (self) ChatColor.SelfMessageBg else ink.bubble, contentColor = ChatColor.Foreground) {
        Text(body, modifier = Modifier.padding(horizontal = 11.dp, vertical = 7.dp),
            fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Normal)
    }
}
