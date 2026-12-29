package dev.hedgetheapp.aichat.ui.conversation

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.notes.parseNoteReferences
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatType

internal data class BodyBlock(val text: String, val code: Boolean)

/** Only paired line fences are special. Inline backticks and unclosed fences stay literal. */
internal fun splitBody(source: String): List<BodyBlock> {
    val fence = Regex("(?m)^ {0,3}(`{3,})([^`\\r\\n]*)\\r?(?:\\n|$)")
    val matches = fence.findAll(source).iterator()
    val result = mutableListOf<BodyBlock>()
    var plainStart = 0
    while (matches.hasNext()) {
        val open = matches.next()
        var close: MatchResult? = null
        while (matches.hasNext()) {
            val candidate = matches.next()
            if (candidate.groupValues[1].length >= open.groupValues[1].length &&
                candidate.groupValues[2].isBlank()) { close = candidate; break }
        }
        if (close == null) break
        if (plainStart < open.range.first) result += BodyBlock(source.substring(plainStart, open.range.first), false)
        result += BodyBlock(source.substring(open.range.last + 1, close.range.first)
            .removeSuffix("\n").removeSuffix("\r"), true)
        plainStart = close.range.last + 1
    }
    if (plainStart < source.length || result.isEmpty()) result += BodyBlock(source.substring(plainStart), false)
    return result
}

@Composable
internal fun MessageBody(text: String, onNoteOpen: ((String) -> Unit)? = null) {
    Column {
        for (block in remember(text) { splitBody(text) }) {
            if (block.code) {
                Surface(shape = RoundedCornerShape(10.dp), color = ChatColor.Surface,
                    contentColor = ChatColor.Foreground, border = BorderStroke(1.dp, ChatColor.Border)) {
                    Text(block.text, modifier = Modifier.padding(10.dp).horizontalScroll(rememberScrollState()),
                        style = ChatType.Body.copy(fontFamily = ChatType.Mono), softWrap = false)
                }
            } else {
                BodyText(block.text, onNoteOpen)
            }
        }
    }
}

/** Plain block; note reference tokens (U-24) become tappable chips when [onNoteOpen] is set. */
@Composable
private fun BodyText(text: String, onNoteOpen: ((String) -> Unit)?) {
    val runs = remember(text, onNoteOpen != null) {
        if (onNoteOpen == null) emptyList() else parseNoteReferences(text)
    }
    if (runs.isEmpty() || onNoteOpen == null) {
        Text(text, style = ChatType.Body, color = ChatColor.Foreground)
        return
    }
    val annotated = remember(text, runs) {
        buildAnnotatedString {
            var pos = 0
            runs.forEachIndexed { index, run ->
                if (run.rawStart > pos) append(text.substring(pos, run.rawStart))
                appendInlineContent("noteRef$index", "📄 " + run.label)
                pos = run.rawEnd
            }
            if (pos < text.length) append(text.substring(pos))
        }
    }
    val inlineContent = remember(runs, onNoteOpen) {
        runs.mapIndexed { index, run ->
            "noteRef$index" to InlineTextContent(
                Placeholder(
                    width = (run.label.length * 13 + 36).sp,
                    height = 20.sp,
                    placeholderVerticalAlign = PlaceholderVerticalAlign.TextCenter,
                )
            ) {
                NoteRefChip(run.label) { onNoteOpen(run.noteId) }
            }
        }.toMap()
    }
    Text(annotated, inlineContent = inlineContent, style = ChatType.Body, color = ChatColor.Foreground)
}

/** U-24 bubble chip: white face, #BFDBFE border, tap opens the note (S18). */
@Composable
private fun NoteRefChip(label: String, onClick: () -> Unit) {
    Surface(shape = RoundedCornerShape(7.dp), color = Color.White,
        border = BorderStroke(1.dp, Color(0xFFBFDBFE)),
        modifier = Modifier.clickable(onClick = onClick)) {
        Row(Modifier.padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(LucideIcons.FileText, null, Modifier.size(12.dp), tint = Color(0xFF1D4ED8))
            Spacer(Modifier.width(3.dp))
            Text(label, color = Color(0xFF1D4ED8), fontSize = 12.5.sp, lineHeight = 16.sp, maxLines = 1)
        }
    }
}
