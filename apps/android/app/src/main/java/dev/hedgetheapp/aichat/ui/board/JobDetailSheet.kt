package dev.hedgetheapp.aichat.ui.board

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import dev.hedgetheapp.aichat.core.model.JobDetail
import dev.hedgetheapp.aichat.core.model.Usage
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import java.time.DateTimeException
import java.time.ZonedDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

@OptIn(ExperimentalMaterial3Api::class)
@Composable internal fun JobDetailSheet(s: Snapshot, unconfirmed: Boolean, close: () -> Unit, refresh: () -> Unit,
                                       perform: (Target, Write) -> Unit, navigate: (String) -> Unit) {
    val detail = s.detail
    val job = detail?.job
    val target = job?.target()
    var dialog by remember(target) { mutableStateOf<Write?>(null) }
    val writeReady = !s.writing && !unconfirmed && !target?.version.isNullOrBlank()
    val opts = job?.let { choices(it.status, it.cancel_requested) }
    val conversation = detail?.conversation?.takeIf { it.id == job?.conversation_id && it.project_id == job?.project_id }
    val convId = conversation?.id?.takeIf(::usableId) ?: job?.conversation_id?.takeIf(::usableId)
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
        onDismissRequest = close, sheetState = sheet,
        modifier = Modifier.fillMaxHeight(SheetHeightFraction),
        shape = RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp),
        containerColor = ChatColor.Surface, scrimColor = ChatColor.ScrimModal,
        dragHandle = {
            Box(Modifier.fillMaxWidth().padding(vertical = 10.dp), contentAlignment = Alignment.Center) {
                Box(Modifier.size(width = 36.dp, height = 4.dp).background(Color(0xFFCFD7E3), CircleShape))
            }
        }
    ) {
        Column(Modifier.fillMaxSize().navigationBarsPadding()) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween) {
                Text("ジョブ詳細", style = MaterialTheme.typography.titleMedium)
                IconButton(onClick = close, enabled = !s.writing,
                    modifier = Modifier.size(48.dp).semantics { contentDescription = "閉じる" }) {
                    Icon(imageVector = LucideIcons.X, contentDescription = null, modifier = Modifier.size(24.dp))
                }
            }
            Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState())
                .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                s.notice?.let { Text(it) }
                if (job != null && job.updated_at.isBlank()) Text("対象の版を確認できません。最新の状態を再取得してください。")
                if (unconfirmed) Text("前の操作が確定していません。再送はできません。元の会話または最新の状態を確認してください。")
                s.detailError?.let { Text(it, color = ChatColor.StateFailedForeground) }
                if (s.writing || (detail == null && s.detailError == null)) LinearProgressIndicator()
                if (detail != null) {
                    if (opts?.approvalRow == true) {
                        InfoCard("確認してほしい内容") {
                            Text("承認対象の本文・差分は元の会話で確認してください。")
                            Text("この画面では今回の承認を示す利用者メッセージを特定できないため、即承認はできません。")
                        }
                    }
                    DetailFields(detail)
                    if (job?.status == "handoff" || job?.status == "manual_review")
                        Text("引継ぎの確認が必要かは会話で確認してください。")
                }
                TextButtonLite("最新の状態を再取得", !s.writing, refresh)
            }
            Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp)) {
                if (opts?.approvalRow == true) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        SheetPill("会話で返信・調整", convId != null && !s.writing, Modifier.weight(1f)) {
                            convId?.let(navigate)
                        }
                        // A blue pill does not grant approval: no approved user-message reference exists.
                        SheetPill("✓ 承認する", enabled = false, modifier = Modifier.weight(1f),
                            kind = SheetPillKind.Primary, onClick = {})
                    }
                    SheetPill("差し戻し", writeReady && opts.reject, Modifier.fillMaxWidth()) { dialog = Write.Reject }
                } else {
                    if (job?.cancel_requested == true) Text("停止を要求済み")
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (opts?.stop == true) SheetPill("手動停止", writeReady, Modifier.weight(1f),
                            SheetPillKind.Destructive) { dialog = Write.Cancel }
                        SheetPill("元の会話を開く", convId != null && !s.writing, Modifier.weight(1f),
                            SheetPillKind.Primary) { convId?.let(navigate) }
                    }
                }
            }
        }
    }
    val ask = dialog
    if (ask != null && target != null && writeReady) {
        val name = if (ask == Write.Reject) "差し戻し" else "手動停止"
        AlertDialog(onDismissRequest = { dialog = null }, title = { Text(name) },
            text = {
                val updated = displayTime(target.version)
                val version = if (updated == target.version) "" else "\n版：${target.version}"
                Text("ジョブ ${target.id} を${name}しますか？\n状態：${target.status}\n更新：$updated$version")
            },
            dismissButton = { TextButtonLite("戻る") { dialog = null } },
            confirmButton = { TextButtonLite(name) { dialog = null; perform(target, ask) } })
    }
}

private const val SheetHeightFraction = 0.82f

private enum class SheetPillKind { Neutral, Primary, Destructive }

@Composable private fun SheetPill(label: String, enabled: Boolean, modifier: Modifier = Modifier,
                                  kind: SheetPillKind = SheetPillKind.Neutral, onClick: () -> Unit) {
    val fill = if (kind == SheetPillKind.Primary) ChatColor.Accent else ChatColor.Surface
    val ink = when (kind) {
        SheetPillKind.Primary -> ChatColor.AccentForeground
        SheetPillKind.Neutral -> ChatColor.Foreground
        SheetPillKind.Destructive -> ChatColor.DestructiveForeground
    }
    val outline = when (kind) {
        SheetPillKind.Primary -> null
        SheetPillKind.Neutral -> BorderStroke(1.dp, ChatColor.BorderStrong)
        SheetPillKind.Destructive -> BorderStroke(1.dp, ChatColor.DestructiveBorder)
    }
    Button(onClick = onClick, enabled = enabled, modifier = modifier.heightIn(min = 44.dp),
        shape = CircleShape, border = outline,
        colors = ButtonDefaults.buttonColors(containerColor = fill, contentColor = ink,
            disabledContainerColor = if (kind == SheetPillKind.Primary) ChatColor.Border else ChatColor.Chrome,
            disabledContentColor = if (kind == SheetPillKind.Primary) ChatColor.ButtonPrimaryDisabledForeground
                else ChatColor.ButtonDisabledForeground),
        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 5.dp)) {
        Text(label, style = MaterialTheme.typography.labelLarge)
    }
}

@Composable private fun InfoCard(title: String, content: @Composable ColumnScope.() -> Unit) {
    Surface(modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, ChatColor.Border), color = ChatColor.Surface, contentColor = ChatColor.Foreground) {
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(title, style = MaterialTheme.typography.titleSmall)
            content()
        }
    }
}

@Composable private fun Datum(label: String, value: Any?) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(label, Modifier.weight(0.38f), color = ChatColor.SubtleForeground, style = MaterialTheme.typography.labelSmall)
        Text(value?.toString() ?: "未確認", Modifier.weight(0.62f), style = MaterialTheme.typography.bodyMedium)
    }
}

private val DisplayTime = DateTimeFormatter.ofPattern("uuuu/MM/dd HH:mm", Locale.ROOT)

// A local timestamp with no offset is ambiguous. Keep it verbatim rather than invent a zone.
private fun displayTime(raw: String?): String? {
    if (raw == null) return null
    return try {
        val instant = ZonedDateTime.parse(raw, DateTimeFormatter.ISO_ZONED_DATE_TIME).toInstant()
        DisplayTime.format(instant.atZone(ZoneId.systemDefault()))
    } catch (_: DateTimeException) {
        raw
    }
}

@Composable private fun Seconds(label: String, value: Long?) { Datum(label, value?.let { "${it}秒" }) }

@Composable private fun UsageFields(label: String, use: Usage?) {
    if (use == null) return
    Text(label, style = MaterialTheme.typography.labelLarge)
    use.input_tokens?.let { Datum("入力", it) }
    use.output_tokens?.let { Datum("出力", it) }
    use.thinking_tokens?.let { Datum("思考", it) }
    use.total_tokens?.let { Datum("合計", it) }
    if (listOf(use.input_tokens, use.output_tokens, use.thinking_tokens, use.total_tokens).all { it == null })
        Datum("トークン消費量", null)
}

@Composable private fun DetailFields(d: JobDetail) {
    val j = d.job
    val session = d.execution_session
    InfoCard(listOfNotNull(j.job_type, j.target_member_name ?: j.target_member_id).joinToString(" · ")) {
        Datum("状態", j.status_label)
        Datum("ジョブ ID", j.id)
        Datum("担当", j.target_member_name ?: j.target_member_id)
    }
    InfoCard("タイミング") {
        Datum("開始", displayTime(j.timing.started_at))
        Datum("終了", displayTime(j.timing.ended_at))
        Seconds("経過", j.timing.elapsed_sec)
        Seconds("実績", j.timing.actual_sec)
        j.timing.estimated_sec?.let { Seconds("見込み", it) }
    }
    if (j.error != null) {
        InfoCard("エラー") {
            j.error?.let { issue -> Datum("コード", issue.code); Datum("理由", issue.message) }
            Text("実行の再試行は、元の会話で状態を確認してください。")
        }
    }
    InfoCard("実行情報") {
        Datum("接続先", j.provider_id)
        Datum("実使用モデル", session?.actual_model)
        Datum("推論レベル", session?.actual_effort)
        j.accepted_settings?.let { a ->
            Datum("受付時設定", listOfNotNull(a.effective_model, a.effective_effort).joinToString(" / ").ifEmpty { null })
        }
        session?.observed_model?.let { Datum("観測モデル", it) }
        session?.session_state_label?.let { Datum("セッション状態", it) }
        Datum("会話セッション", d.conversation?.title)
        Datum("AI実行セッション ID", "未確認（公開用 ID なし）")
        session?.committed_turn_count?.let { Datum("アプリ確定ターン数", it) }
        session?.provider_reported_turns?.let { Datum("接続報告ターン数", it) }
    }
    InfoCard("トークン消費") {
        UsageFields("このジョブのトークン消費", j.usage)
        UsageFields("セッション全体のトークン消費", session?.usage)
        if (j.usage == null && session?.usage == null) Datum("トークン消費量", null)
    }
    InfoCard("関連タスク") {
        if (d.related_tasks.isEmpty()) Datum("タスク", "なし")
        else d.related_tasks.forEach { Datum("タスク", "${it.title} · ${it.status}") }
    }
    InfoCard("関連ノート") {
        if (d.related_notes.isEmpty()) Datum("ノート", "なし")
        else d.related_notes.forEach { Datum("ノート", listOfNotNull(it.title, it.doc_status).joinToString(" · ")) }
    }
    InfoCard("状態到達の履歴") {
        if (d.arrival_history.isEmpty()) Datum("履歴", "なし")
        else d.arrival_history.forEach { item ->
            Datum(item.status ?: "状態通知", listOfNotNull(displayTime(item.created_at), item.error_code)
                .joinToString(" · ").ifEmpty { null })
        }
    }
    InfoCard("前任・後任") {
        Datum("前任", d.predecessor_job?.let { "${it.id} · ${it.status}" } ?: "なし")
        if (d.successor_jobs.isEmpty()) Datum("後任", "なし")
        else d.successor_jobs.forEach { Datum("後任", "${it.id} · ${it.status}") }
    }
}
