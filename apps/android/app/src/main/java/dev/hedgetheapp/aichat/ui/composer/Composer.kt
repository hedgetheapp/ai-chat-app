package dev.hedgetheapp.aichat.ui.composer

import android.widget.Toast
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.notes.NoteCandidate
import dev.hedgetheapp.aichat.ui.notes.NoteTrigger
import dev.hedgetheapp.aichat.ui.notes.filterNoteCandidates
import dev.hedgetheapp.aichat.ui.notes.insertNoteReference
import dev.hedgetheapp.aichat.ui.notes.noteBackspaceDelete
import dev.hedgetheapp.aichat.ui.notes.noteTriggerAt
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import kotlin.math.roundToInt

internal data class ComposerRecipient(val id: String, val menuLabel: String, val dotColor: Color? = null)
private val ink = Color(0xFF1F1F1F)
private val subtle = Color(0xFF5F6368)
private val hintTint = Color(0xFFBDC1C6)
private const val future = "今後対応予定"

/** Presentation only: text, recipient and all operation gates belong to the screen/holder. */
@Composable
internal fun Composer(
    value: String, onValueChange: (String) -> Unit, editable: Boolean,
    recipients: List<ComposerRecipient>, selectedIds: List<String>,
    canPick: Boolean, onToggle: (String) -> Unit, onSelectAll: () -> Unit,
    sendEnabled: Boolean, sending: Boolean, onSend: () -> Unit,
    modifier: Modifier = Modifier,
    quotePreview: (@Composable () -> Unit)? = null,
    noteCandidates: List<NoteCandidate> = emptyList(),
) {
    var expanded by remember { mutableStateOf(false) }
    val visible = expanded && canPick
    LaunchedEffect(canPick) { if (!canPick) expanded = false }
    val rotation by animateFloatAsState(if (visible) 180f else 0f, tween(if (visible) 140 else 100))
    val density = LocalDensity.current
    val gap = with(density) { 6.dp.roundToPx() }
    val exitOffset = with(density) { 4.dp.roundToPx() }
    var top by remember { mutableIntStateOf(0) }
    var width by remember { mutableIntStateOf(0) }
    val transition = remember { MutableTransitionState(false) }
    transition.targetState = visible
    // The draft itself stays a plain String in the screens/holders; the field
    // keeps a TextFieldValue locally so the caret is available for the `/`
    // note trigger (U-24) and for one-press note-token deletion.
    var field by remember { mutableStateOf(TextFieldValue(value, TextRange(value.length))) }
    LaunchedEffect(value) {
        if (value != field.text) field = TextFieldValue(value, TextRange(value.length))
    }
    fun applyField(next: TextFieldValue) {
        val prev = field
        var applied = next
        if (prev.selection.collapsed && next.selection.collapsed && prev.selection.start >= 1 &&
            next.text.length == prev.text.length - 1 &&
            next.text == prev.text.removeRange(prev.selection.start - 1, prev.selection.start)) {
            noteBackspaceDelete(prev.text, prev.selection.start)?.let { (text, caret) ->
                applied = TextFieldValue(text, TextRange(caret))
            }
        }
        field = applied
        if (applied.text != prev.text) onValueChange(applied.text)
    }
    val noteTrigger = if (field.selection.collapsed) noteTriggerAt(field.text, field.selection.start) else null
    val noteMatches = if (noteTrigger != null) filterNoteCandidates(noteCandidates, noteTrigger.query)
        else emptyList()
    val noteVisible = noteTrigger != null && noteMatches.isNotEmpty() && !visible
    val noteTransition = remember { MutableTransitionState(false) }
    noteTransition.targetState = noteVisible
    // Snapshot so the exit animation keeps its rows after the trigger is gone.
    var notePopupData by remember { mutableStateOf<Pair<NoteTrigger, List<NoteCandidate>>?>(null) }
    LaunchedEffect(noteTrigger, noteMatches) {
        if (noteTrigger != null && noteMatches.isNotEmpty()) notePopupData = noteTrigger to noteMatches
    }
    // The anchor is the decorated frame, not the screen or the 26dp button.
    Box(modifier.fillMaxWidth()) {
        Box(Modifier.fillMaxWidth().onGloballyPositioned {
            top = it.positionInWindow().y.roundToInt()
            width = it.size.width
        }) {
            Column(Modifier.fillMaxWidth().background(Color(0xFFF1F3F6), RoundedCornerShape(18.dp))
                .padding(start = 12.dp, top = 8.dp, end = 12.dp, bottom = 10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)) {
                quotePreview?.invoke()
                Row(Modifier.fillMaxWidth().height(26.dp), verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.weight(1f)) {
                        if (selectedIds.isEmpty()) {
                            Row(Modifier.height(26.dp).clip(CircleShape).background(Color.White)
                                .clickable(enabled = canPick, role = Role.Button) { expanded = !expanded }
                                .padding(horizontal = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text("宛先：全員", Modifier.weight(1f, fill = false), color = ink,
                                    fontSize = 12.sp, lineHeight = 16.sp, maxLines = 1,
                                    softWrap = false, overflow = TextOverflow.Ellipsis)
                                Spacer(Modifier.width(4.dp))
                                Icon(LucideIcons.ChevronDown, null, Modifier.size(14.dp).rotate(rotation), tint = subtle)
                            }
                        } else {
                            // U-23: the row is one line at any width. The +N chip and
                            // the re-selection chevron sit OUTSIDE the flexible chip
                            // area so their width is always reserved; name chips
                            // shrink and ellipsize instead of pushing them out.
                            Row(Modifier.height(26.dp), verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                    selectedIds.take(2).forEach { id ->
                                        val item = recipients.firstOrNull { it.id == id } ?: return@forEach
                                        Row(Modifier.weight(1f, fill = false).height(26.dp).clip(CircleShape)
                                            .background(Color.White)
                                            .padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                                            Box(Modifier.size(14.dp).clip(CircleShape)
                                                .background(item.dotColor ?: Color(0xFF9AA0A6)))
                                            Spacer(Modifier.width(4.dp))
                                            Text(item.menuLabel, Modifier.weight(1f, fill = false), color = ink,
                                                fontSize = 12.sp, lineHeight = 16.sp,
                                                maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
                                            Spacer(Modifier.width(4.dp))
                                            Text("×", Modifier.clickable(enabled = canPick, role = Role.Button) { onToggle(id) },
                                                color = subtle, fontSize = 14.sp, lineHeight = 16.sp)
                                        }
                                    }
                                }
                                if (selectedIds.size > 2) {
                                    Row(Modifier.height(26.dp).clip(CircleShape).background(Color.White)
                                        .padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                                        Text("+${selectedIds.size - 2}", color = ink, fontSize = 12.sp, lineHeight = 16.sp,
                                            maxLines = 1, softWrap = false)
                                    }
                                }
                                Box(Modifier.size(26.dp).clip(CircleShape)
                                    .clickable(enabled = canPick, role = Role.Button) { expanded = !expanded },
                                    contentAlignment = Alignment.Center) {
                                    Icon(LucideIcons.ChevronDown, null, Modifier.size(14.dp).rotate(rotation), tint = subtle)
                                }
                            }
                        }
                    }
                    FutureAction("ファイル添付", LucideIcons.Paperclip)
                    Spacer(Modifier.width(2.dp))
                    FutureAction("音声入力", LucideIcons.Mic)
                }
                val style = TextStyle(fontSize = 14.sp, lineHeight = 20.sp, color = ink)
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Bottom) {
                    BasicTextField(value = field, onValueChange = { applyField(it) },
                        modifier = Modifier.weight(1f).heightIn(min = 28.dp),
                        enabled = editable, singleLine = false, maxLines = 5, textStyle = style,
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Default),
                        cursorBrush = SolidColor(ChatColor.Accent),
                        decorationBox = { inner ->
                            Box(contentAlignment = Alignment.CenterStart) {
                                if (field.text.isEmpty()) Text("メッセージを入力", color = subtle, style = style)
                                inner()
                            }
                        })
                    Spacer(Modifier.width(6.dp))
                    Box(Modifier.size(32.dp).clip(CircleShape)
                        .clickable(enabled = sendEnabled, role = Role.Button, onClick = onSend)
                        .semantics { if (sending) stateDescription = "送信中" },
                        contentAlignment = Alignment.Center) {
                        Icon(LucideIcons.SendHorizontal, "送信", Modifier.size(20.dp),
                            tint = if (sendEnabled) ChatColor.Accent else Color(0xFF9AA0A6))
                    }
                }
            }
            if ((visible || transition.currentState || !transition.isIdle) && top > gap && width > 0) {
                Popup(popupPositionProvider = remember(gap) { AboveComposer(gap) },
                    onDismissRequest = { expanded = false }, properties = PopupProperties(focusable = true)) {
                    AnimatedVisibility(visibleState = transition,
                        enter = fadeIn(tween(140)) + slideInVertically(tween(140)) { gap },
                        exit = fadeOut(tween(100)) + slideOutVertically(tween(100)) { exitOffset }) {
                        val shape = RoundedCornerShape(14.dp)
                        Column(Modifier.width(minOf(272.dp, with(density) { width.toDp() }))
                            .heightIn(max = minOf(320.dp, with(density) { (top - gap).toDp() }))
                            .shadow(6.dp, shape).background(Color.White, shape)
                            .border(1.dp, Color(0xFFD6DEEA), shape).clip(shape)
                            .verticalScroll(rememberScrollState()).padding(vertical = 4.dp)) {
                            Row(Modifier.fillMaxWidth().clickable(enabled = visible, role = Role.Button) {
                                onSelectAll()
                                expanded = false
                            }.padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically) {
                                Icon(LucideIcons.Users, null, Modifier.size(18.dp), tint = subtle)
                                Spacer(Modifier.width(8.dp))
                                Column(Modifier.weight(1f)) {
                                    Text("全員", color = ink, fontSize = 14.sp)
                                    Text("メンバー全員へ送信", color = subtle, fontSize = 11.sp)
                                }
                            }
                            Box(Modifier.fillMaxWidth().padding(horizontal = 12.dp).height(1.dp)
                                .background(Color(0xFFE3E7ED)))
                            recipients.forEach { item ->
                                val selected = item.id in selectedIds
                                Row(Modifier.fillMaxWidth().toggleable(value = selected,
                                    enabled = visible, role = Role.Checkbox,
                                    onValueChange = { onToggle(item.id) })
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically) {
                                    Text(item.menuLabel, Modifier.weight(1f), color = ink, maxLines = 1,
                                        overflow = TextOverflow.Ellipsis, fontSize = 14.sp)
                                    if (selected) Text("✓", color = ChatColor.Accent)
                                }
                            }
                        }
                    }
                }
            }
            val noteData = notePopupData
            if ((noteVisible || noteTransition.currentState || !noteTransition.isIdle) &&
                noteData != null && top > gap && width > 0) {
                // focusable = false: the user keeps typing to narrow the query.
                Popup(popupPositionProvider = remember(gap) { AboveComposer(gap) },
                    onDismissRequest = {}, properties = PopupProperties(focusable = false)) {
                    AnimatedVisibility(visibleState = noteTransition,
                        enter = fadeIn(tween(140)) + slideInVertically(tween(140)) { gap },
                        exit = fadeOut(tween(100)) + slideOutVertically(tween(100)) { exitOffset }) {
                        val shape = RoundedCornerShape(14.dp)
                        Column(Modifier.width(minOf(272.dp, with(density) { width.toDp() }))
                            .heightIn(max = minOf(320.dp, with(density) { (top - gap).toDp() }))
                            .shadow(6.dp, shape).background(Color.White, shape)
                            .border(1.dp, Color(0xFFD6DEEA), shape).clip(shape)
                            .verticalScroll(rememberScrollState()).padding(vertical = 4.dp)) {
                            Text("ノートを参照", Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                                color = subtle, fontSize = 11.sp, lineHeight = 14.sp)
                            noteData.second.forEach { candidate ->
                                Row(Modifier.fillMaxWidth().clickable(enabled = noteVisible) {
                                    val inserted = insertNoteReference(field.text, noteData.first, candidate)
                                    if (inserted != null) {
                                        val next = TextFieldValue(inserted.first, TextRange(inserted.second))
                                        field = next
                                        onValueChange(next.text)
                                    }
                                }.padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically) {
                                    Icon(LucideIcons.FileText, null, Modifier.size(16.dp), tint = ChatColor.Accent)
                                    Spacer(Modifier.width(8.dp))
                                    Text(candidate.title, Modifier.weight(1f), color = ink, maxLines = 1,
                                        overflow = TextOverflow.Ellipsis, fontSize = 14.sp)
                                    if (candidate.aiReference || candidate.favorite) {
                                        Spacer(Modifier.width(6.dp))
                                        Icon(LucideIcons.Pin, null, Modifier.size(13.dp), tint = subtle)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

private class AboveComposer(private val gap: Int) : PopupPositionProvider {
    override fun calculatePosition(anchorBounds: IntRect, windowSize: IntSize,
        layoutDirection: LayoutDirection, popupContentSize: IntSize): IntOffset {
        val start = if (layoutDirection == LayoutDirection.Ltr) anchorBounds.left
            else anchorBounds.right - popupContentSize.width
        return IntOffset(start.coerceIn(0, (windowSize.width - popupContentSize.width).coerceAtLeast(0)),
            (anchorBounds.top - gap - popupContentSize.height).coerceAtLeast(0))
    }
}

/** No attach/record action or permission. Touch reveals help, accessibility exposes it as text. */
@Composable
private fun FutureAction(label: String, image: ImageVector) {
    val context = LocalContext.current
    val hint = remember(context) { Toast.makeText(context, future, Toast.LENGTH_SHORT) }
    DisposableEffect(hint) { onDispose { hint.cancel() } }
    Box(Modifier.width(36.dp).requiredHeight(36.dp)
        .pointerInput(hint) { detectTapGestures(onTap = { hint.show() }, onLongPress = { hint.show() }) }
        .semantics { role = Role.Button; contentDescription = "$label。$future"; disabled() },
        contentAlignment = Alignment.Center) {
        Box(Modifier.size(28.dp), contentAlignment = Alignment.Center) {
            Icon(image, null, Modifier.size(18.dp), tint = hintTint)
        }
    }
}
