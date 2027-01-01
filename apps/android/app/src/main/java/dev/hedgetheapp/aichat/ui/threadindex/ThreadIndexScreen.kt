package dev.hedgetheapp.aichat.ui.threadindex

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hedgetheapp.aichat.core.network.ThreadIndexApi
import dev.hedgetheapp.aichat.ui.conversation.MembersApi
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatShape
import dev.hedgetheapp.aichat.ui.theme.ChatType
import dev.hedgetheapp.aichat.ui.thread.LocalThreadBackIntercept
import kotlinx.coroutines.delay

@Composable
fun ThreadIndexScreen(
    services: AppServices, currentConversationId: String?,
    onAuthExpired: () -> Unit,
    onOpenThread: (parentId: String, rootId: String) -> Unit,
    onBack: () -> Unit,
) {
    val auth by rememberUpdatedState(onAuthExpired)
    key(services, currentConversationId) {
        val screenScope = rememberCoroutineScope()
        val holder = remember {
            ThreadIndexHolder(
                index = { ThreadIndexApi(services.apiClient).index() },
                members = { MembersApi(services.apiClient).list() },
                chatProject = { resolveChatProjectId(services, currentConversationId) },
                scope = screenScope,
            ) { auth() }
        }
        val state by holder.state.collectAsState()
        LaunchedEffect(holder) { holder.load() }
        val intercept = LocalThreadBackIntercept.current
        BackHandler { if (!intercept()) onBack() }
        var nowMillis by remember { mutableLongStateOf(System.currentTimeMillis()) }
        LaunchedEffect(Unit) {
            while (true) {
                delay(1000)
                nowMillis = System.currentTimeMillis()
            }
        }
        var scopeName by rememberSaveable { mutableStateOf(ThreadIndexScope.All.name) }
        var tabName by rememberSaveable { mutableStateOf(ThreadIndexTab.Active.name) }
        val scope = ThreadIndexScope.valueOf(scopeName)
        val tab = ThreadIndexTab.valueOf(tabName)
        val groups = remember(state.items, scope, state.chatProjectId) {
            ThreadIndexRules.group(state.items, scope, state.chatProjectId)
        }
        var otherExpanded by rememberSaveable { mutableStateOf(false) }

        Column(Modifier.fillMaxSize().background(ChatColor.Background)) {
            Column(
                Modifier.fillMaxWidth().background(ChatColor.Chrome)
                    .padding(horizontal = 14.dp, vertical = 9.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    ScopePill("全チャット", scope == ThreadIndexScope.All) {
                        scopeName = ThreadIndexScope.All.name
                    }
                    ScopePill("このチャット", scope == ThreadIndexScope.Chat,
                        enabled = state.chatProjectKnown) {
                        scopeName = ThreadIndexScope.Chat.name
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    TabPill(ThreadIndexTab.Active, groups.active.size,
                        tab == ThreadIndexTab.Active) { tabName = ThreadIndexTab.Active.name }
                    TabPill(ThreadIndexTab.Approval, groups.approval.size,
                        tab == ThreadIndexTab.Approval) { tabName = ThreadIndexTab.Approval.name }
                    Spacer(Modifier.weight(1f))
                    TabPill(ThreadIndexTab.Complete, groups.complete.size,
                        tab == ThreadIndexTab.Complete) { tabName = ThreadIndexTab.Complete.name }
                }
            }
            HorizontalDivider(thickness = 1.dp, color = ChatColor.Border)
            state.error?.let { message ->
                Row(Modifier.fillMaxWidth().padding(12.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        if (state.items.isEmpty()) message
                        else "現在は未確認。最後の取得時刻：" + (state.asOf ?: "") + "。" + message,
                        Modifier.weight(1f), style = ChatType.Summary,
                        color = ChatColor.StateFailedForeground)
                    TextButton(onClick = holder::load) { Text("再取得") }
                }
            }
            when {
                state.loading && state.items.isEmpty() ->
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator()
                    }
                else -> {
                    val rows = groups.forTab(tab)
                    LazyColumn(
                        Modifier.fillMaxSize().padding(horizontal = 12.dp),
                        contentPadding = PaddingValues(vertical = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        if (rows.isEmpty()) {
                            item(key = "empty") {
                                Text("この範囲に「" + tab.label + "」のスレッドはありません。",
                                    style = ChatType.Summary, color = ChatColor.SubtleForeground)
                            }
                        } else {
                            items(rows, key = { it.id }) { item ->
                                ThreadIndexCard(item, scope == ThreadIndexScope.All,
                                    state.members, nowMillis) {
                                    onOpenThread(it.parent_id, it.root_id)
                                }
                            }
                        }
                        if (tab == ThreadIndexTab.Active && groups.other.isNotEmpty()) {
                            item(key = "otherHeader") {
                                val angle by animateFloatAsState(
                                    if (otherExpanded) 90f else 0f,
                                    tween(if (otherExpanded) 180 else 140), label = "otherChevron")
                                Row(
                                    Modifier.fillMaxWidth()
                                        .clickable { otherExpanded = !otherExpanded }
                                        .padding(vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Icon(LucideIcons.ChevronRight, null,
                                        Modifier.size(16.dp).rotate(angle))
                                    Spacer(Modifier.width(8.dp))
                                    Text("要対応・状態未確認（件数外）" + groups.other.size + "件",
                                        fontSize = 13.5.sp)
                                }
                            }
                            if (otherExpanded) {
                                items(groups.other, key = { "other:" + it.id }) { item ->
                                    ThreadIndexCard(item, scope == ThreadIndexScope.All,
                                        state.members, nowMillis) {
                                        onOpenThread(it.parent_id, it.root_id)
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

@Composable
private fun ScopePill(label: String, selected: Boolean, enabled: Boolean = true, onClick: () -> Unit) {
    Surface(
        shape = ChatShape.Pill,
        color = if (selected) ChatColor.AccentSoft else ChatColor.Surface,
        border = if (selected) null else BorderStroke(1.dp, ChatColor.Border),
        modifier = Modifier.alpha(if (enabled) 1f else 0.5f),
        onClick = onClick, enabled = enabled,
    ) {
        Text(label, style = ChatType.Confirm,
            color = if (selected) ChatColor.AccentSoftFg else ChatColor.MutedForeground,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp))
    }
}

@Composable
private fun TabPill(tab: ThreadIndexTab, count: Int, selected: Boolean, onClick: () -> Unit) {
    Surface(
        shape = ChatShape.Pill,
        color = if (selected) ChatColor.AccentSoft else ChatColor.Surface,
        border = if (selected) null else BorderStroke(1.dp, ChatColor.Border),
        onClick = onClick,
    ) {
        Text(tab.label + " " + count, style = ChatType.Confirm,
            color = if (selected) ChatColor.AccentSoftFg else ChatColor.MutedForeground,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp))
    }
}
