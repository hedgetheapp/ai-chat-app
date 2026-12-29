package dev.hedgetheapp.aichat.ui.threadindex

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.core.model.ThreadIndexItem
import dev.hedgetheapp.aichat.ui.components.MemberAvatar
import dev.hedgetheapp.aichat.ui.conversation.Member
import dev.hedgetheapp.aichat.ui.conversation.MemberColor
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatShape
import dev.hedgetheapp.aichat.ui.theme.ChatType

@Composable
internal fun ThreadIndexCard(
    item: ThreadIndexItem, showAffiliation: Boolean,
    members: Map<String, Member>, nowMillis: Long,
    onOpen: (ThreadIndexItem) -> Unit,
) {
    Surface(
        color = ChatColor.Surface, shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, ChatColor.Border),
        modifier = Modifier.fillMaxWidth().clickable { onOpen(item) },
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            if (showAffiliation) {
                Surface(color = ChatColor.SurfaceSubtle, shape = RoundedCornerShape(6.dp),
                    modifier = Modifier.wrapContentWidth()) {
                    Text(ThreadIndexRules.affiliation(item), style = ChatType.Role, color = ChatColor.Accent,
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp))
                }
            }
            Text(item.title.ifBlank { "スレッド" }, style = ChatType.Body.copy(fontWeight = FontWeight.SemiBold),
                color = ChatColor.Foreground, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                StateChip(item.state, ThreadIndexRules.stateLabel(item, nowMillis))
                if (item.is_archived == 1) Text("アーカイブ済み", style = ChatType.Role, color = ChatColor.SubtleForeground)
            }
            if (item.actors.isEmpty()) {
                Text("参加記録なし", style = ChatType.Role, color = ChatColor.SubtleForeground)
            } else {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    for (actor in item.actors) {
                        MemberAvatar(
                            name = ThreadIndexRules.actorName(actor) { id -> members[id]?.name },
                            memberColor = actorColor(actor, members),
                            size = 18.dp,
                        )
                    }
                }
            }
            Text(ThreadIndexRules.excerptLine(item) { id -> members[id]?.name },
                style = ChatType.Summary, color = ChatColor.MutedForeground,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("返信 " + item.replies + "件", style = ChatType.Role, color = ChatColor.SubtleForeground)
                Text(" ・ ", style = ChatType.Role, color = ChatColor.SubtleForeground)
                Text(ThreadIndexRules.contextualTime(item.updated, nowMillis, java.time.ZoneId.systemDefault()),
                    style = ChatType.Time, color = ChatColor.SubtleForeground)
                Spacer(Modifier.weight(1f))
                Icon(LucideIcons.ChevronRight, null, Modifier.size(16.dp), tint = ChatColor.SubtleForeground)
            }
        }
    }
}

@Composable
private fun StateChip(state: String, label: String) {
    val (fg, bg, border) = when (state) {
        "approval" -> Triple(ChatColor.StateAwaitingForeground, ChatColor.StateAwaitingBackground, ChatColor.StateAwaitingBorder)
        "complete" -> Triple(ChatColor.StateCompleteForeground, ChatColor.StateCompleteBackground, Color(0xFFA8DAB5))
        "running" -> Triple(ChatColor.StateWorkingForeground, ChatColor.StateWorkingBackground, Color(0xFFA8DAB5))
        "attention" -> Triple(ChatColor.StateFailedForeground, ChatColor.StateFailedBackground, Color(0xFFF28B82))
        else -> Triple(ChatColor.StateIdleForeground, ChatColor.StateIdleBackground, ChatColor.BorderStrong)
    }
    Text(label, style = ChatType.Confirm, color = fg,
        modifier = Modifier.background(bg, ChatShape.Pill).border(1.dp, border, ChatShape.Pill)
            .padding(horizontal = 7.dp, vertical = 2.dp))
}

private fun actorColor(actor: String, members: Map<String, Member>): Color {
    if (actor == "user") return ChatColor.BorderStrong
    val member = members[actor.removePrefix("member:")] ?: return ChatColor.SurfaceSubtle
    return when ((member.theme_color as? MemberColor.UnverifiedKey)?.key?.lowercase(java.util.Locale.ROOT)) {
        "blue", "#1967d2" -> ChatColor.MemberBlueSoft
        "green", "#137333" -> ChatColor.MemberGreenSoft
        "purple", "#7627bb" -> ChatColor.MemberPurpleSoft
        "amber", "#b06000" -> ChatColor.MemberAmberSoft
        "rose", "#c5221f" -> ChatColor.MemberRoseSoft
        else -> ChatColor.SurfaceSubtle
    }
}
