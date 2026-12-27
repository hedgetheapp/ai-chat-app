package dev.hedgetheapp.aichat.ui.conversation

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily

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
            if (block.code) Surface(color = MaterialTheme.colorScheme.surfaceVariant) {
                Text(block.text, Modifier.horizontalScroll(rememberScrollState()),
                    style = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
                    softWrap = false)
            } else Text(block.text, style = MaterialTheme.typography.bodyLarge)
        }
    }
}
