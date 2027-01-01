package dev.hedgetheapp.aichat.ui.frame

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.findViewTreeLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import dev.hedgetheapp.aichat.core.model.Conversation
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.ui.conversation.Member
import dev.hedgetheapp.aichat.ui.conversation.MemberColor
import dev.hedgetheapp.aichat.ui.conversation.MembersApi
import dev.hedgetheapp.aichat.ui.session.AppServices
import java.text.BreakIterator
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

internal sealed interface HeaderSource {
    data object Main : HeaderSource
    data class Project(val id: String) : HeaderSource
}

// A missing drawer row or a null project alone is not evidence of the main conversation.
internal fun headerSource(id: String, chats: List<Conversation>): HeaderSource? {
    val c = chats.singleOrNull { it.id == id } ?: return null
    if (id.isBlank() || c.is_archived != 0 || c.parent_conversation_id != null || c.root_message_id != null) return null
    return when (c.scope_type) {
        "main" -> if (c.project_id == null) HeaderSource.Main else null
        "project_stream" -> c.project_id?.takeIf { it.isNotBlank() }?.let { HeaderSource.Project(it) }
        else -> null
    }
}

private suspend fun readHeader(services: AppServices, source: HeaderSource): ApiResult<List<Member>> {
    val api = MembersApi(services.apiClient)
    return when (source) {
        HeaderSource.Main -> when (val result = api.completeList()) {
            is ApiResult.Err -> result
            is ApiResult.Ok -> ApiResult.Ok(result.value.filterNot { it.is_archived }, result.status)
        }
        is HeaderSource.Project -> api.projectRoster(source.id)
    }
}

// Empty and failed rosters both have no stack. This fact never gates the VM read or dot.
internal fun rosterForHeader(response: ApiResult<List<Member>>): List<Member> = when (response) {
    is ApiResult.Ok -> response.value
    is ApiResult.Err -> emptyList()
}

@Composable
internal fun HeaderMembers(services: AppServices, source: HeaderSource, onAuthExpired: () -> Unit) {
    // Caller keys the entire subtree by signed-in identity, conversation ID and source.
    val owner = LocalView.current.findViewTreeLifecycleOwner()
    val expire by rememberUpdatedState(onAuthExpired)
    var roster by remember { mutableStateOf(emptyList<Member>()) }
    var editing by remember { mutableStateOf(false) }
    LaunchedEffect(services, source, owner) {
        if (owner != null) owner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            try {
                val response = withContext(Dispatchers.IO) { readHeader(services, source) }
                currentCoroutineContext().ensureActive()
                roster = rosterForHeader(response)
                if (response is ApiResult.Err && response.kind == HttpKind.AUTH_REQUIRED) expire()
                // Keep this snapshot only during the current visible lifecycle.
                awaitCancellation()
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (_: Exception) {
                // Optional read only: no navigation, retry loop, screen error or synthetic member.
            } finally {
                roster = emptyList()
            }
        }
    }
    val project = source as? HeaderSource.Project
    // After the member editor closes, this header's own snapshot is stale too:
    // reload it when the roster change for this project is announced.
    LaunchedEffect(services, source) {
        services.projectRosterChanges.collect { changedId ->
            if (project?.id == changedId) {
                try {
                    val response = withContext(Dispatchers.IO) { readHeader(services, source) }
                    currentCoroutineContext().ensureActive()
                    roster = rosterForHeader(response)
                    if (response is ApiResult.Err && response.kind == HttpKind.AUTH_REQUIRED) expire()
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (_: Exception) {
                    // Optional read only, same as the initial load.
                }
            }
        }
    }
    if (geometry(roster.size) != null) MemberStack(roster, onEdit = project?.let { { editing = true } })
    else if (showsEmptyRosterEditorEntry(source, roster.size)) {
        // U-23 R3 必須16: 最後の配属を解除して roster が空になっても、編成画面を
        // 開ける入口を残す（スタックが消えると再配属できなくなるため）。
        TextButton(onClick = { editing = true },
            modifier = Modifier.semantics { contentDescription = "参加メンバー（0人）" }) {
            Text("メンバー編成")
        }
    }
    if (editing && project != null) {
        ProjectMembersSheet(services, project.id,
            onClose = {
                editing = false
                // Confirming the editor is the point where the conversation side
                // must re-read its recipient roster (projectRoster).
                services.notifyProjectRosterChanged(project.id)
            },
            // U-23 R4 必須17: 保存が確定した時点でも通知する。閉じる操作は
            // 書き込み中は制御されるため、閉じる起点の通知が保存完了より
            // 先に発火して旧一覧を取りに行くことはない。
            onMembersChanged = { services.notifyProjectRosterChanged(project.id) },
            onAuthExpired = { expire() })
    }
}

// The member stack is the only editor entry while it exists. When a project
// roster becomes empty the stack disappears (geometry(0) == null), so an
// explicit editor entry must take its place; the main conversation has no
// editor and keeps no entry at zero (U-23 R3 必須16).
internal fun showsEmptyRosterEditorEntry(source: HeaderSource, rosterSize: Int): Boolean =
    source is HeaderSource.Project && rosterSize == 0

internal data class StackGeometry(val width: Int, val diameter: Int, val step: Int)
internal fun geometry(count: Int): StackGeometry? = when {
    count <= 0 -> null
    count == 1 -> StackGeometry(22, 22, 14)
    count == 2 -> StackGeometry(36, 22, 14)
    count == 3 -> StackGeometry(50, 22, 14)
    else -> StackGeometry(50, 20, 9)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun MemberStack(members: List<Member>, onEdit: (() -> Unit)?) {
    val g = geometry(members.size) ?: return
    var show by remember { mutableStateOf(false) }
    val label = "参加メンバー（${members.size}人）"
    Box(Modifier.padding(end = 8.dp).width(g.width.dp).height(48.dp)
        .clickable(role = Role.Button, onClickLabel = "一覧を開く") { show = true }
        .semantics { contentDescription = label }, contentAlignment = Alignment.CenterStart) {
        members.take(3).forEachIndexed { index, m ->
            Avatar(m, g.diameter.dp, Modifier.offset(x = (index * g.step).dp))
        }
        // Three period marks inside the remaining 12dp; no badge, border or visible count.
        if (members.size >= 4) Canvas(Modifier.offset(x = 38.dp).size(12.dp, 22.dp)) {
            for (x in listOf(2, 6, 10)) drawCircle(Color(0xFF9AA0A6), 0.9.dp.toPx(),
                Offset(x.dp.toPx(), 14.dp.toPx()))
        }
    }
    if (show) ModalBottomSheet(onDismissRequest = { show = false }) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
            Text(label, style = MaterialTheme.typography.titleMedium)
            LazyColumn(modifier = Modifier.fillMaxWidth().weight(1f, fill = false),
                contentPadding = PaddingValues(vertical = 8.dp)) {
                items(members, key = { it.id }) { m ->
                    Row(Modifier.fillMaxWidth().padding(vertical = 8.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Avatar(m, 28.dp)
                        Column(Modifier.weight(1f)) {
                            Text(m.name.ifBlank { "名称未確認" })
                            if (m.role_title.isNotBlank()) Text(m.role_title, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
            }
            if (onEdit != null) TextButton(onClick = { show = false; onEdit() },
                modifier = Modifier.align(Alignment.End)) { Text("メンバー編成") }
            TextButton(onClick = { show = false }, modifier = Modifier.align(Alignment.End)) { Text("閉じる") }
        }
    }
}

// Values are the existing member palette (ChatColor.Member*) and neutral fallback.
// A declared valid six-digit RGB is the circle's literal opaque color, not a soft tint.
internal data class HeaderAvatarInk(val foreground: Int, val background: Int)
private val memberRgb = Regex("^#[0-9a-fA-F]{6}$")

internal fun avatarInk(value: MemberColor?): HeaderAvatarInk {
    val key = (value as? MemberColor.UnverifiedKey)?.key
    val rgb = when (key?.lowercase(Locale.ROOT)) {
        "blue" -> 0x1967D2
        "green" -> 0x137333
        "purple" -> 0x7627BB
        "amber" -> 0xB06000
        "rose" -> 0xC5221F
        else -> key?.takeIf { memberRgb.matches(it) }?.substring(1)?.toIntOrNull(16)
    }
    return if (rgb != null) HeaderAvatarInk(0xFFFFFFFF.toInt(), 0xFF000000.toInt() or rgb)
    else HeaderAvatarInk(0xFF5F6368.toInt(), 0xFFF0F4F9.toInt())
}

@Composable
internal fun Avatar(member: Member, size: Dp, modifier: Modifier = Modifier) {
    val ink = avatarInk(member.theme_color)
    val initial = remember(member.name) {
        val name = member.name.trim()
        if (name.isEmpty()) "?" else {
            val it = BreakIterator.getCharacterInstance(Locale.JAPANESE)
            it.setText(name)
            name.substring(0, it.next())
        }
    }
    Surface(modifier.size(size).clearAndSetSemantics {}, shape = CircleShape, color = Color(ink.background),
        contentColor = Color(ink.foreground)) {
        Box(contentAlignment = Alignment.Center) {
            Text(initial, fontSize = if (size <= 22.dp) 10.sp else 12.5.sp,
                lineHeight = if (size <= 22.dp) 13.sp else 16.sp,
                fontWeight = FontWeight.SemiBold, maxLines = 1, softWrap = false)
        }
    }
}
