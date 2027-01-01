package dev.hedgetheapp.aichat.ui.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hedgetheapp.aichat.ui.AppDestination
import dev.hedgetheapp.aichat.ui.SettingsCategory
import dev.hedgetheapp.aichat.ui.components.DestructivePillButton
import dev.hedgetheapp.aichat.ui.frame.CountBadge
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatShape

@Composable
internal fun SettingsScreen(badge: Int?, onVisit: (AppDestination) -> Unit) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
        fun detail(c: SettingsCategory) = onVisit(AppDestination.SettingsDetail(c))
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, top = 16.dp, end = 16.dp)
                .border(1.dp, ChatColor.Border, ChatShape.Card)
                .clip(ChatShape.Card)
                .background(ChatColor.Surface),
        ) {
            SettingsRow(SettingsCategory.Members.title, LucideIcons.Users) { detail(SettingsCategory.Members) }
            SettingsRow(SettingsCategory.Roles.title, LucideIcons.FileText) { detail(SettingsCategory.Roles) }
            SettingsRow(SettingsCategory.AiConnections.title, LucideIcons.Sparkles) { detail(SettingsCategory.AiConnections) }
            SettingsRow("送信箱", LucideIcons.SendHorizontal, badge) { onVisit(AppDestination.Outbox) }
            SettingsRow(SettingsCategory.Account.title, LucideIcons.Settings) { detail(SettingsCategory.Account) }
        }
    }
}

@Composable
private fun SettingsRow(label: String, icon: ImageVector, count: Int? = null, click: () -> Unit) {
    Row(Modifier.fillMaxWidth().height(48.dp).clickable(role = Role.Button, onClick = click)
        .padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(icon, null, Modifier.size(18.dp))
        Spacer(Modifier.width(12.dp))
        Text(
            label, Modifier.weight(1f), fontSize = 13.5.sp,
            maxLines = 1, overflow = TextOverflow.Ellipsis,
        )
        CountBadge(count)
        Spacer(Modifier.width(8.dp))
        Icon(LucideIcons.ChevronRight, null, Modifier.size(16.dp))
    }
}

@Composable
internal fun AccountScreen(email: String, onRequestLogout: () -> Unit, onAccessSettings: (() -> Unit)?) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(email, style = MaterialTheme.typography.bodyLarge)
        DestructivePillButton(label = "ログアウト", onClick = onRequestLogout)
        onAccessSettings?.let { TextButton(onClick = it) { Text("本番接続の設定") } }
    }
}

@Composable
internal fun PreparingScreen() {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { Text("準備中", maxLines = 1) }
}
