package dev.hedgetheapp.aichat.ui.board

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import dev.hedgetheapp.aichat.core.model.JobDetail
import dev.hedgetheapp.aichat.core.model.Usage
import dev.hedgetheapp.aichat.ui.theme.ChatColor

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
    ModalBottomSheet(onDismissRequest = close, sheetState = sheet, modifier = Modifier.fillMaxHeight(SheetHeightFraction), scrimColor = ChatColor.ScrimModal,
        containerColor = ChatColor.Surface) {
        Column(Modifier.fillMaxSize().navigationBarsPadding()) {
            Row(Modifier.fillMaxWidth().padding(ButtonDefaults.TextButtonContentPadding),
                horizontalArrangement = Arrangement.SpaceBetween) {
                Text("ジョブ詳細", style = MaterialTheme.typography.titleMedium)
                TextButton(onClick = close, enabled = !s.writing,
                    modifier = Modifier.semantics { contentDescription = "閉じる" }) { Text("×") }
            }
            Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState())
                .padding(ButtonDefaults.TextButtonContentPadding)) {
                s.notice?.let { Text(it) }
                if (job != null && job.updated_at.isBlank()) Text("対象の版を確認できません。最新の状態を再取得してください。")
                if (unconfirmed) Text("前の操作が確定していません。再送はできません。元の会話または最新の状態を確認してください。")
                s.detailError?.let { Text(it, color = ChatColor.StateFailedForeground) }
                if (s.writing || (detail == null && s.detailError == null)) LinearProgressIndicator()
                if (detail != null) {
                    DetailFields(detail)
                    if (opts?.approvalRow == true) {
                        Heading("確認してほしい内容")
                        Text("承認対象の本文・差分は元の会話で確認してください。")
                        Text("この画面では今回の承認を示す利用者メッセージを特定できないため、即承認はできません。")
                    }
                    if (job?.status == "handoff" || job?.status == "manual_review")
                        Text("引継ぎの確認が必要かは会話で確認してください。")
                }
                TextButtonLite("最新の状態を再取得", !s.writing, refresh)
            }
            Column(Modifier.fillMaxWidth().padding(ButtonDefaults.TextButtonContentPadding)) {
                if (opts?.approvalRow == true) {
                    Row {
                        OutlinedButton({ convId?.let(navigate) }, enabled = convId != null && !s.writing) { Text("会話で返信・調整") }
                        // No approved message reference exists in the supplied wire contract.
                        Button(onClick = {}, enabled = false) { Text("承認する") }
                    }
                    TextButtonLite("差し戻し", writeReady && opts.reject) { dialog = Write.Reject }
                } else {
                    if (opts?.stop == true) OutlinedButton({ dialog = Write.Cancel }, enabled = writeReady) { Text("手動停止") }
                    if (job?.cancel_requested == true) Text("停止を要求済み")
                    TextButtonLite("元の会話を開く", convId != null && !s.writing) { convId?.let(navigate) }
                }
            }
        }
    }
    val ask = dialog
    if (ask != null && target != null && writeReady) {
        val name = if (ask == Write.Reject) "差し戻し" else "手動停止"
        AlertDialog(onDismissRequest = { dialog = null }, title = { Text(name) },
            text = { Text("ジョブ ${target.id} を${name}しますか？\n状態：${target.status}\n更新：${target.version}") },
            dismissButton = { TextButtonLite("戻る") { dialog = null } },
            confirmButton = { TextButtonLite(name) { dialog = null; perform(target, ask) } })
    }
}

private const val SheetHeightFraction = 0.82f

@Composable private fun Heading(label: String) { Text(label, style = MaterialTheme.typography.titleSmall) }
@Composable private fun Datum(label: String, value: Any?) {
    Text("$label：${value ?: "未確認"}", style = MaterialTheme.typography.bodyMedium)
}
@Composable private fun Seconds(label: String, value: Long?) { Datum(label, value?.let { "${it}秒" }) }

@Composable private fun UsageFields(label: String, use: Usage?) {
    if (use == null) return
    Heading(label)
    use.input_tokens?.let { Datum("入力", it) }
    use.output_tokens?.let { Datum("出力", it) }
    use.thinking_tokens?.let { Datum("思考", it) }
    use.total_tokens?.let { Datum("合計", it) }
    if (listOf(use.input_tokens, use.output_tokens, use.thinking_tokens, use.total_tokens).all { it == null })
        Text("トークン消費量：未確認")
}

@Composable private fun DetailFields(d: JobDetail) {
    val j = d.job
    val session = d.execution_session
    Text(listOfNotNull(j.job_type, j.target_member_name ?: j.target_member_id).joinToString(" · "),
        style = MaterialTheme.typography.titleLarge)
    Datum("状態", j.status_label)
    Datum("ジョブ ID", j.id)
    Datum("担当", j.target_member_name ?: j.target_member_id)
    Heading("タイミング")
    Datum("開始", j.timing.started_at); Datum("終了", j.timing.ended_at)
    Seconds("経過", j.timing.elapsed_sec); Seconds("実績", j.timing.actual_sec)
    j.timing.estimated_sec?.let { Seconds("見込み", it) }
    if (j.error != null) {
        Heading("エラー")
        j.error?.let { issue -> Datum("コード", issue.code); Datum("理由", issue.message) }
        Text("実行の再試行は、元の会話で状態を確認してください。")
    }
    Heading("実行情報")
    Datum("接続先", j.provider_id); Datum("実使用モデル", session?.actual_model)
    Datum("推論レベル", session?.actual_effort)
    j.accepted_settings?.let { a -> Datum("受付時設定", listOfNotNull(a.effective_model, a.effective_effort).joinToString(" / ").ifEmpty { null }) }
    session?.observed_model?.let { Datum("観測モデル", it) }
    session?.session_state_label?.let { Datum("セッション状態", it) }
    Datum("会話セッション", d.conversation?.title)
    Text("AI実行セッション ID：未確認（公開用 ID なし）")
    UsageFields("このジョブのトークン消費", j.usage)
    UsageFields("セッション全体のトークン消費", session?.usage)
    if (j.usage == null && session?.usage == null) Text("トークン消費量：未確認")
    session?.committed_turn_count?.let { Datum("アプリ確定ターン数", it) }
    session?.provider_reported_turns?.let { Datum("接続報告ターン数", it) }
    Heading("関連タスク")
    if (d.related_tasks.isEmpty()) Text("なし") else d.related_tasks.forEach { Text("${it.title} · ${it.status}") }
    Heading("関連ノート")
    if (d.related_notes.isEmpty()) Text("なし") else d.related_notes.forEach { Text(listOfNotNull(it.title, it.doc_status).joinToString(" · ")) }
    Heading("状態到達の履歴")
    if (d.arrival_history.isEmpty()) Text("なし") else d.arrival_history.forEach { item ->
        Text(listOfNotNull(item.created_at, item.status ?: "状態通知", item.error_code).joinToString(" · "))
    }
    Heading("前任・後任")
    Datum("前任", d.predecessor_job?.let { "${it.id} · ${it.status}" } ?: "なし")
    if (d.successor_jobs.isEmpty()) Datum("後任", "なし") else d.successor_jobs.forEach { Datum("後任", "${it.id} · ${it.status}") }
}
