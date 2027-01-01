package dev.hedgetheapp.aichat.ui.settings

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hedgetheapp.aichat.ProcessServices
import dev.hedgetheapp.aichat.ui.AppDestination
import dev.hedgetheapp.aichat.ui.SettingsCategory
import dev.hedgetheapp.aichat.ui.components.DestructivePillButton
import dev.hedgetheapp.aichat.ui.frame.CountBadge
import dev.hedgetheapp.aichat.ui.frame.RegisterFrameChild
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.session.SessionState
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatMotion
import dev.hedgetheapp.aichat.ui.theme.ChatShape
import dev.hedgetheapp.aichat.ui.theme.rememberReduceMotionEnabled

@Composable
internal fun SettingsScreen(badge: Int?, onVisit: (AppDestination) -> Unit) {
    // Local child until SettingsCategory and AppFrame expose Notifications.
    var notifications by rememberSaveable { mutableStateOf(false) }
    val reduced = rememberReduceMotionEnabled()
    if (notifications) RegisterFrameChild(backHandler = { notifications = false; true })
    AnimatedContent(
        targetState = notifications,
        transitionSpec = {
            val direction = if (targetState) 1 else -1
            val duration = ChatMotion.durationMillis(
                if (targetState) ChatMotion.OpenMillis else ChatMotion.CloseMillis, reduced,
            )
            slideInHorizontally(tween(duration, easing = ChatMotion.Easing)) { direction * it } togetherWith
                slideOutHorizontally(tween(duration, easing = ChatMotion.Easing)) { -direction * it }
        },
        label = "SettingsDetail",
    ) { showNotifications ->
        if (showNotifications) {
            val context = LocalContext.current
            val services = remember(context) { ProcessServices.get(context.applicationContext) }
            val session = remember(services) { services.sessionHolder.state.value as? SessionState.SignedIn }
            NotificationsSettingsScreen(services, onAuthExpired = { services.sessionHolder.onAuthExpired(session) })
        } else {
            SettingsList(badge, onVisit) { notifications = true }
        }
    }
}

@Composable
private fun SettingsList(badge: Int?, onVisit: (AppDestination) -> Unit, openNotifications: () -> Unit) {
    Column(Modifier.fillMaxSize().background(ChatColor.Chrome).verticalScroll(rememberScrollState())) {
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
            SettingsRow("通知", LucideIcons.Clock, click = openNotifications)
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
