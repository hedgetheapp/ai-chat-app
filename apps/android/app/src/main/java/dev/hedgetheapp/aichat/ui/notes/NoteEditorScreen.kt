package dev.hedgetheapp.aichat.ui.notes

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hedgetheapp.aichat.ui.components.MemberAvatar
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatType

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun NoteEditorScreen(
    state: NotesState,
    holder: NotesHolder,
    onBack: () -> Unit
) {
    val tier = if (state.history == null) 0 else if (state.history.selected == null) 1 else 2
    BackHandler { if (tier == 0) onBack() else holder.leaveHistory() }
    HistorySlide(tier) { layer ->
        if (layer == 0) NoteEditorBody(state, holder, onBack)
        else state.history?.let { NoteHistoryScreen(state, it, holder, layer == 2) }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun NoteEditorBody(state: NotesState, holder: NotesHolder, onBack: () -> Unit) {

    val detail = state.detail
    val detailError = state.detailError

    if (state.detailLoading || detail == null) {
        Column(Modifier.fillMaxSize()) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .height(40.dp)
                    .padding(horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                IconButton(onClick = onBack) {
                    Icon(LucideIcons.ArrowLeft, "戻る")
                }
                Text(
                    text = state.title.ifBlank { "無題" },
                    modifier = Modifier.weight(1f),
                    fontSize = 14.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }

            Box(
                Modifier.fillMaxSize(),
                contentAlignment = Alignment.Center
            ) {
                if (detailError != null) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(
                            text = detailError,
                            color = ChatColor.MutedForeground,
                            fontSize = 14.sp
                        )
                        TextButton(onClick = onBack) {
                            Text("戻る")
                        }
                    }
                } else {
                    CircularProgressIndicator()
                }
            }
        }
        return
    }

    var contentField by remember(state.openId, state.editorEpoch) {
        mutableStateOf(TextFieldValue(state.content, TextRange(state.content.length)))
    }
    var titleField by remember(state.openId, state.editorEpoch) {
        mutableStateOf(state.title)
    }

    val lineCount = contentField.text.count { it == '\n' } + 1
    val currentLine = contentField.text
        .substring(0, contentField.selection.start.coerceIn(0, contentField.text.length))
        .count { it == '\n' }
    val lineHeightDp = with(LocalDensity.current) { 18.sp.toDp() }
    val scroll = rememberScrollState()

    val imeVisible = WindowInsets.isImeVisible
    val keyboard = LocalSoftwareKeyboardController.current

    Column(Modifier.fillMaxSize().imePadding()) {
        Row(
            Modifier
                .fillMaxWidth()
                .height(40.dp)
                .padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconButton(onClick = onBack) {
                Icon(LucideIcons.ArrowLeft, "戻る")
            }
            Text(
                text = state.title.ifBlank { "無題" },
                modifier = Modifier.weight(1f),
                fontSize = 14.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
            IconButton(onClick = holder::toggleFavorite) {
                Icon(
                    imageVector = LucideIcons.Pin,
                    contentDescription = "ピン留め",
                    tint = if (detail.is_favorite) ChatColor.Accent else ChatColor.MutedForeground
                )
            }
            Row(
                Modifier
                    .clickable { holder.togglePinned() }
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                val tint = if (detail.is_pinned_context) ChatColor.Accent else ChatColor.MutedForeground
                Icon(
                    imageVector = LucideIcons.Sparkles,
                    contentDescription = null,
                    modifier = Modifier.size(18.dp),
                    tint = tint
                )
                Spacer(Modifier.width(2.dp))
                Text(
                    text = "AI参照",
                    fontSize = 11.sp,
                    color = tint
                )
            }
            IconButton(onClick = { keyboard?.hide(); holder.openHistory() },
                enabled = state.saveState == NoteSaveState.Saved) {
                Icon(NoteHistoryIcon, "変更履歴", tint = ChatColor.Accent)
            }
        }

        BasicTextField(
            readOnly = detail.doc_status == "archived",
            value = titleField,
            onValueChange = {
                titleField = it
                holder.editTitle(it)
            },
            textStyle = TextStyle(
                fontSize = 17.sp,
                lineHeight = 22.sp,
                fontWeight = FontWeight.Bold,
                color = ChatColor.Foreground
            ),
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 8.dp),
            decorationBox = { innerTextField ->
                Box {
                    if (titleField.isEmpty()) {
                        Text(
                            text = "タイトル",
                            style = TextStyle(
                                fontSize = 17.sp,
                                lineHeight = 22.sp,
                                fontWeight = FontWeight.Bold,
                                color = ChatColor.ButtonDisabledForeground
                            )
                        )
                    }
                    innerTextField()
                }
            }
        )

        HorizontalDivider(color = ChatColor.Border)

        Box(Modifier.fillMaxWidth().weight(1f)) {
            Row(Modifier.fillMaxSize().verticalScroll(scroll)) {
                Column(
                    Modifier.width(30.dp),
                    horizontalAlignment = Alignment.End
                ) {
                    for (i in 1..lineCount) {
                        Text(
                            text = i.toString(),
                            fontSize = 11.sp,
                            fontFamily = ChatType.Mono,
                            color = if (i - 1 == currentLine) Color(0xFF80868B) else Color(0xFFC5CBD4),
                            modifier = Modifier.height(lineHeightDp),
                            maxLines = 1
                        )
                    }
                }

                Spacer(Modifier.width(6.dp))

                Box(Modifier.weight(1f)) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .height(lineHeightDp)
                            .offset(y = lineHeightDp * currentLine.toFloat())
                    ) {
                        Box(
                            Modifier
                                .width(1.5.dp)
                                .fillMaxHeight()
                                .background(Color(0xFFA8C7FA))
                        )
                        Box(
                            Modifier
                                .weight(1f)
                                .fillMaxHeight()
                                .background(Color(0xFFF5F8FC))
                        )
                    }

                    BasicTextField(
                        readOnly = detail.doc_status == "archived",
                        value = contentField,
                        onValueChange = {
                            contentField = it
                            holder.editContent(it.text)
                        },
                        textStyle = ChatType.NoteMobile.copy(color = ChatColor.Foreground),
                        cursorBrush = SolidColor(ChatColor.Accent),
                        modifier = Modifier.fillMaxWidth(),
                        decorationBox = { innerTextField ->
                            Box {
                                if (contentField.text.isEmpty()) {
                                    Text(
                                        text = "本文を入力",
                                        style = ChatType.NoteMobile,
                                        color = ChatColor.ButtonDisabledForeground
                                    )
                                }
                                innerTextField()
                            }
                        }
                    )
                }

                Spacer(Modifier.width(12.dp))
            }
        }

        if (imeVisible && detail.doc_status != "archived") {
            Row(
                Modifier
                    .fillMaxWidth()
                    .height(34.dp)
                    .padding(horizontal = 8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                AuxButton("H2") {
                    contentField = applyLinePrefix(contentField, "## ")
                    holder.editContent(contentField.text)
                }
                AuxButton("B") {
                    contentField = applyBold(contentField)
                    holder.editContent(contentField.text)
                }
                AuxButton("箇条書き") {
                    contentField = applyLinePrefix(contentField, "- ")
                    holder.editContent(contentField.text)
                }
                AuxButton("チェック") {
                    contentField = applyLinePrefix(contentField, "- [ ] ")
                    holder.editContent(contentField.text)
                }
                AuxButton("リンク") {
                    contentField = applyLink(contentField)
                    holder.editContent(contentField.text)
                }
                Spacer(Modifier.weight(1f))
                IconButton(onClick = { keyboard?.hide() }) {
                    Icon(LucideIcons.ChevronDown, "キーボードを閉じる")
                }
            }
        }

        Row(
            Modifier
                .fillMaxWidth()
                .height(28.dp)
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            MemberAvatar(
                name = noteAuthorName(detail),
                memberColor = Color(0xFF5F6368),
                size = 14.dp
            )
            Spacer(Modifier.width(4.dp))
            Text(
                text = noteAuthorName(detail) + " ・ " + formatNoteDateTime(detail.updated_at),
                fontSize = 10.sp,
                color = Color(0xFF9AA0A6)
            )
            Spacer(Modifier.weight(1f))
            when (state.saveState) {
                NoteSaveState.Saving -> Text(
                    text = "保存中...",
                    fontSize = 10.sp,
                    color = Color(0xFF9AA0A6)
                )
                NoteSaveState.Saved -> Text(
                    text = "保存済み",
                    fontSize = 10.sp,
                    color = Color(0xFF9AA0A6)
                )
                NoteSaveState.Failed -> Text(
                    text = "保存失敗（再試行）",
                    fontSize = 10.sp,
                    color = Color(0xFFC5221F),
                    modifier = Modifier.clickable { holder.retrySave() }
                )
            }
        }
    }
}

@Composable
private fun AuxButton(
    label: String,
    onClick: () -> Unit
) {
    TextButton(
        onClick = onClick,
        contentPadding = PaddingValues(horizontal = 6.dp, vertical = 0.dp)
    ) {
        Text(
            text = label,
            fontSize = 12.sp,
            color = ChatColor.MutedForeground
        )
    }
}

internal fun applyLinePrefix(field: TextFieldValue, prefix: String): TextFieldValue {
    val text = field.text
    val start = field.selection.start.coerceIn(0, text.length)
    val end = field.selection.end.coerceIn(0, text.length)
    val beforeSelection = text.substring(0, start)
    val lineStart = beforeSelection.lastIndexOf('\n') + 1
    val newText = text.substring(0, lineStart) + prefix + text.substring(lineStart)
    val newStart = (start + prefix.length).coerceIn(0, newText.length)
    val newEnd = (end + prefix.length).coerceIn(0, newText.length)
    return TextFieldValue(newText, TextRange(newStart, newEnd))
}

internal fun applyBold(field: TextFieldValue): TextFieldValue {
    val text = field.text
    val start = field.selection.start.coerceIn(0, text.length)
    val end = field.selection.end.coerceIn(0, text.length)

    if (start == end) {
        val newText = text.substring(0, start) + "****" + text.substring(start)
        return TextFieldValue(newText, TextRange(start + 2))
    }

    val min = minOf(start, end)
    val max = maxOf(start, end)
    val selected = text.substring(min, max)
    val newText = text.substring(0, min) + "**" + selected + "**" + text.substring(max)
    return TextFieldValue(newText, TextRange(min + 2, max + 2))
}

internal fun applyLink(field: TextFieldValue): TextFieldValue {
    val text = field.text
    val start = field.selection.start.coerceIn(0, text.length)
    val end = field.selection.end.coerceIn(0, text.length)

    if (start != end) {
        val min = minOf(start, end)
        val max = maxOf(start, end)
        val selected = text.substring(min, max)
        val inserted = "[" + selected + "](https://)"
        val newText = text.substring(0, min) + inserted + text.substring(max)
        return TextFieldValue(newText, TextRange(min + inserted.length))
    }

    val inserted = "[](https://)"
    val newText = text.substring(0, start) + inserted + text.substring(start)
    return TextFieldValue(newText, TextRange(start + 1))
}