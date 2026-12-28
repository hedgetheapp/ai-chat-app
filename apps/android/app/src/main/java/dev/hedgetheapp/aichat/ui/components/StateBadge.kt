package dev.hedgetheapp.aichat.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatShape
import dev.hedgetheapp.aichat.ui.theme.ChatType

/** Display-only values; no domain state conversion or transition lives here. */
enum class BadgeState(val label: String) {
    Awaiting("確認"), Working("実行中"), Complete("完了"), Failed("失敗"),
    Waiting("待機"), Unconfirmed("未確認"),
}

private data class BadgeColors(val fg: Color, val bg: Color, val border: Color)

private fun badgeColors(state: BadgeState): BadgeColors = with(ChatColor) {
    when (state) {
        BadgeState.Awaiting -> BadgeColors(StateAwaitingForeground, StateAwaitingBackground, StateAwaitingBorder)
        BadgeState.Working -> BadgeColors(StateWorkingForeground, StateWorkingBackground, Color(0xFFA8DAB5))
        BadgeState.Complete -> BadgeColors(StateCompleteForeground, StateCompleteBackground, Color(0xFFA8DAB5))
        BadgeState.Failed -> BadgeColors(StateFailedForeground, StateFailedBackground, DestructiveBorder)
        BadgeState.Waiting, BadgeState.Unconfirmed -> BadgeColors(StateIdleForeground, StateIdleBackground, BorderStrong)
    }
}

@Composable
fun StateBadge(state: BadgeState, modifier: Modifier = Modifier) {
    val colors = badgeColors(state)
    Text(
        text = state.label, color = colors.fg, style = ChatType.Confirm,
        modifier = modifier.background(colors.bg, ChatShape.Pill)
            .border(1.dp, colors.border, ChatShape.Pill)
            .padding(horizontal = 7.dp, vertical = 2.dp),
    )
}
