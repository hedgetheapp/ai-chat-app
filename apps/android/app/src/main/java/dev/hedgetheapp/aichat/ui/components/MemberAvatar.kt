package dev.hedgetheapp.aichat.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.Dp
import dev.hedgetheapp.aichat.ui.theme.ChatDimens
import dev.hedgetheapp.aichat.ui.theme.ChatShape
import dev.hedgetheapp.aichat.ui.theme.ChatType
import java.text.BreakIterator
import java.util.Locale

@Composable
fun MemberAvatar(
    name: String,
    memberColor: Color,
    modifier: Modifier = Modifier,
    size: Dp = ChatDimens.AvatarAndroid,
    description: String? = name.takeIf { it.isNotBlank() },
) {
    val initial = remember(name) {
        val text = name.trim()
        if (text.isEmpty()) "?" else {
            // A character boundary, not a UTF-16 code unit (e.g. 𠮷 or a combining mark).
            val it = BreakIterator.getCharacterInstance(Locale.ROOT)
            it.setText(text)
            it.first()
            text.substring(0, it.next())
        }
    }
    // Pick the higher of black/white contrast ratios against the opaque member palette.
    val ink = if (memberColor.luminance() > 0.17913f) Color.Black else Color.White
    Box(
        modifier = modifier.size(size).clip(ChatShape.Pill).background(memberColor)
            .clearAndSetSemantics { if (description != null) contentDescription = description },
        contentAlignment = Alignment.Center,
    ) {
        Text(text = initial, style = ChatType.Name, color = ink, maxLines = 1, softWrap = false)
    }
}
