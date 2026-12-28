package dev.hedgetheapp.aichat.ui.conversation

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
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
internal fun MessageBody(text: String) {
    Column {
        for (block in remember(text) { splitBody(text) }) {
            if (block.code) {
                Surface(shape = RoundedCornerShape(10.dp), color = ChatColor.Surface,
                    contentColor = ChatColor.Foreground, border = BorderStroke(1.dp, ChatColor.Border)) {
                    Text(block.text, modifier = Modifier.padding(10.dp).horizontalScroll(rememberScrollState()),
                        style = ChatType.Body.copy(fontFamily = ChatType.Mono), softWrap = false)
                }
            } else {
                Text(block.text, style = ChatType.Body, color = ChatColor.Foreground)
            }
        }
    }
}
