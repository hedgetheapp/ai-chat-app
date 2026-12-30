package dev.hedgetheapp.aichat.ui.notes

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hedgetheapp.aichat.core.model.NoteDocument
import dev.hedgetheapp.aichat.ui.components.MemberAvatar
import dev.hedgetheapp.aichat.ui.frame.RegisterFrameChild
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatType

@Composable
internal fun NotesScreen(services: AppServices, onAuthExpired: () -> Unit) {
    val scope = rememberCoroutineScope()
    val holder = remember { NotesHolder(NotesIo(services.notesApi, services.projectsApi), scope, onAuthExpired) }
    val state by holder.flow.collectAsState()

    LaunchedEffect(holder) { holder.refresh() }

    val openRequest by services.noteOpenRequest.collectAsState()
    LaunchedEffect(openRequest) {
        val id = openRequest
        if (id != null) {
            holder.open(id)
            services.noteOpenRequest.value = null
        }
    }

    if (state.openId != null) {
        // U-35必須7: the editor (S18) is a child screen — block the drawer on
        // the frame (☰ becomes ←) and route the frame's back arrow to the
        // editor's own close, exactly like its in-screen arrow.
        RegisterFrameChild(backHandler = { holder.close(); true }, blockDrawer = true)
        NoteEditorScreen(state = state, holder = holder, onBack = { holder.close() })
        return
    }

    Column(Modifier.fillMaxSize()) {
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                Modifier
                    .weight(1f)
                    .background(ChatColor.SurfaceSubtle, RoundedCornerShape(12.dp))
                    .padding(horizontal = 10.dp, vertical = 8.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(LucideIcons.Search, null, Modifier.size(16.dp), tint = ChatColor.SubtleForeground)
                    Spacer(Modifier.width(6.dp))
                    BasicTextField(
                        value = state.query,
                        onValueChange = holder::setQuery,
                        singleLine = true,
                        textStyle = TextStyle(fontSize = 13.sp, color = ChatColor.Foreground),
                        modifier = Modifier.weight(1f),
                        decorationBox = { inner ->
                            Box {
                                if (state.query.isEmpty()) {
                                    Text(
                                        "ノートを検索",
                                        fontSize = 13.sp,
                                        color = ChatColor.ButtonDisabledForeground,
                                    )
                                }
                                inner()
                            }
                        },
                    )
                    if (state.query.isNotEmpty()) {
                        IconButton(onClick = { holder.setQuery("") }, modifier = Modifier.size(20.dp)) {
                            Icon(LucideIcons.X, "クリア", Modifier.size(14.dp), tint = ChatColor.SubtleForeground)
                        }
                    }
                }
            }
            Spacer(Modifier.width(4.dp))
            IconButton(onClick = holder::create, enabled = !state.creating) {
                Icon(LucideIcons.Plus, "新規ノート", tint = ChatColor.Accent)
            }
        }

        val error = state.error
        val visible = visibleNotes(state.notes, state.query)
        when {
            state.loading && state.notes.isEmpty() -> {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator()
                }
            }
            error != null && state.notes.isEmpty() -> {
                Column(
                    Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Text(error)
                    TextButton(onClick = holder::refresh) { Text("再試行") }
                }
            }
            visible.isEmpty() -> {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text(
                        if (state.query.isEmpty()) "ノートはまだありません" else "見つかりませんでした",
                        color = ChatColor.SubtleForeground,
                    )
                }
            }
            else -> {
                LazyColumn(Modifier.fillMaxSize()) {
                    items(visible, key = { it.id }) { doc ->
                        NoteRow(doc) { holder.open(doc.id) }
                        HorizontalDivider(color = Color(0xFFF0F2F5))
                    }
                }
            }
        }
    }
}

@Composable
private fun NoteRow(doc: NoteDocument, onClick: () -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 8.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                doc.title.ifBlank { "無題" },
                Modifier.weight(1f),
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium,
                color = ChatColor.Foreground,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (doc.is_favorite) {
                Icon(LucideIcons.Pin, null, Modifier.size(12.dp), tint = Color(0xFF9AA0A6))
            }
            if (doc.is_pinned_context) {
                Spacer(Modifier.width(4.dp))
                Icon(LucideIcons.Sparkles, null, Modifier.size(12.dp), tint = Color(0xFF9AA0A6))
            }
        }
        Spacer(Modifier.height(2.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            MemberAvatar(name = noteAuthorName(doc), memberColor = Color(0xFF5F6368), size = 13.dp)
            Spacer(Modifier.width(4.dp))
            Text(
                noteAuthorName(doc) + " ・ " + formatNoteDateTime(doc.updated_at),
                fontSize = 10.sp,
                color = Color(0xFF9AA0A6),
                fontFamily = ChatType.Mono,
            )
        }
    }
}