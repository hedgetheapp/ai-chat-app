package dev.hedgetheapp.aichat.ui.notes

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hedgetheapp.aichat.ui.components.MemberAvatar
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatMotion
import dev.hedgetheapp.aichat.ui.theme.rememberReduceMotionEnabled

// Same Lucide History geometry and stroke treatment as the Web header.
// Lucide/Feather licence notices are included with the app's LucideIcons.
internal val NoteHistoryIcon: ImageVector by lazy {
    ImageVector.Builder("Lucide.History", 24.dp, 24.dp, 24f, 24f).apply {
        for (path in listOf("M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8",
            "M3 3v5h5", "M12 7v5l4 2")) {
            addPath(pathData = PathParser().parsePathString(path).toNodes(), fill = null,
                stroke = SolidColor(Color.Black), strokeLineWidth = 1.75f,
                strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round)
        }
    }.build()
}

@Composable
internal fun HistorySlide(tier: Int, content: @Composable (Int) -> Unit) {
    val reduced = rememberReduceMotionEnabled()
    AnimatedContent(targetState = tier, transitionSpec = {
        val step = if (targetState > initialState) 1 else -1
        val duration = ChatMotion.durationMillis(if (step > 0) ChatMotion.OpenMillis else ChatMotion.CloseMillis, reduced)
        slideInHorizontally(tween(duration, easing = ChatMotion.Easing)) { it * step } togetherWith
            slideOutHorizontally(tween(duration, easing = ChatMotion.Easing)) { -it * step }
    }, label = "NoteHistory") { layer -> content(layer) }
}

internal data class HistoryLine(val prefix: Char, val text: String)
internal data class HistoryRun(val lines: List<HistoryLine>, val collapsible: Boolean)

// Ordered occurrence anchors: linear storage, no quadratic LCS table or dependency.
internal fun historyRuns(before: String, after: String): List<HistoryRun> {
    val a = if (before.isEmpty()) emptyList() else before.split('\n')
    val b = if (after.isEmpty()) emptyList() else after.split('\n')
    val locations = HashMap<String, ArrayDeque<Int>>()
    b.forEachIndexed { i, line -> locations.getOrPut(line) { ArrayDeque() }.addLast(i) }
    data class Anchor(val left: Int, val right: Int, val parent: Anchor?)
    val tails = mutableListOf<Anchor>()
    a.forEachIndexed { i, line ->
        val j = locations[line]?.removeFirstOrNull() ?: return@forEachIndexed
        var low = 0
        var high = tails.size
        while (low < high) {
            val m = (low + high) ushr 1
            if (tails[m].right < j) low = m + 1 else high = m
        }
        val anchor = Anchor(i, j, tails.getOrNull(low - 1))
        if (low == tails.size) tails.add(anchor) else tails[low] = anchor
    }
    val anchors = generateSequence(tails.lastOrNull()) { it.parent }.toList().asReversed()
    val lines = mutableListOf<HistoryLine>()
    var i = 0
    var j = 0
    fun gap(left: Int, right: Int) {
        while (i < left) lines.add(HistoryLine('-', a[i++]))
        while (j < right) lines.add(HistoryLine('+', b[j++]))
    }
    for (anchor in anchors) {
        gap(anchor.left, anchor.right)
        lines.add(HistoryLine(' ', a[i++]))
        j++
    }
    gap(a.size, b.size)
    val groups = mutableListOf<HistoryRun>()
    var start = 0
    while (start < lines.size) {
        val unchanged = lines[start].prefix == ' '
        var end = start + 1
        while (end < lines.size && (lines[end].prefix == ' ') == unchanged) end++
        groups.add(HistoryRun(lines.subList(start, end), unchanged && end - start > 5))
        start = end
    }
    return groups
}

@Composable
private fun Difference(before: String, after: String, modifier: Modifier) {
    val groups = remember(before, after) { historyRuns(before, after) }
    LazyColumn(modifier) {
        for ((i, run) in groups.withIndex()) {
            item(key = i) {
                var expanded by remember(run) { mutableStateOf(false) }
                Column(Modifier.fillMaxWidth()) {
                    if (run.collapsible) TextButton(onClick = { expanded = !expanded }) {
                        Text(if (expanded) "折りたたむ" else "⋯ ${run.lines.size} 行を省略")
                    }
                    if (!run.collapsible || expanded) for (line in run.lines) {
                        val bg = when (line.prefix) {
                            '+' -> Color(0xFFE6F4EA)
                            '-' -> Color(0xFFFCE8E6)
                            else -> Color.Transparent
                        }
                        Text("${line.prefix} ${line.text}", Modifier.fillMaxWidth().background(bg)
                            .padding(horizontal = 8.dp, vertical = 1.dp), fontFamily = FontFamily.Monospace, fontSize = 12.sp)
                    }
                }
            }
        }
    }
}

@Composable
internal fun NoteHistoryScreen(state: NotesState, h: NoteHistoryState, holder: NotesHolder, version: Boolean) {
    val selected = h.selected
    val current = h.current
    val snapshot = h.fullVersion
    var preferFull by remember(selected, current?.revision) { mutableStateOf(false) }
    var confirmation by remember(selected, current?.revision) { mutableStateOf<Pair<Long, Long>?>(null) }
    val full = preferFull || h.before == null
    Column(Modifier.fillMaxSize().background(Color.White)) {
        Row(Modifier.fillMaxWidth().height(48.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = holder::leaveHistory, enabled = !h.writing) { Icon(LucideIcons.ArrowLeft, "戻る") }
            Text(if (version && selected != null) "v$selected" else "変更履歴", Modifier.weight(1f), fontWeight = FontWeight.Bold)
            if (version && snapshot != null) {
                TextButton(onClick = { preferFull = false }, enabled = h.before != null) { Text("差分", fontWeight = if (!full) FontWeight.Bold else FontWeight.Normal) }
                TextButton(onClick = { preferFull = true }) { Text("全文", fontWeight = if (full) FontWeight.Bold else FontWeight.Normal) }
            }
        }
        HorizontalDivider()
        h.banner?.let { Text(it, Modifier.padding(8.dp), color = ChatColor.Accent) }
        if (h.error != null) {
            Text(h.error, Modifier.padding(8.dp))
            TextButton(onClick = holder::loadHistory) { Text("再取得") }
        } else if (version) {
            if (snapshot != null && current != null && !h.busy) {
                Text(snapshot.title, Modifier.padding(horizontal = 14.dp, vertical = 6.dp), fontWeight = FontWeight.SemiBold)
                Text(formatNoteDateTime(snapshot.created_at), Modifier.padding(horizontal = 14.dp), fontSize = 11.sp)
                val previous = h.before
                if (full || previous == null) {
                    Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(14.dp)) {
                        Text(snapshot.content_md, fontFamily = FontFamily.Monospace, fontSize = 13.sp)
                    }
                } else {
                    if (previous.title != current.title) {
                        Text("- " + previous.title, Modifier.fillMaxWidth().background(Color(0xFFFCE8E6)).padding(horizontal = 8.dp))
                        Text("+ " + current.title, Modifier.fillMaxWidth().background(Color(0xFFE6F4EA)).padding(horizontal = 8.dp))
                    }
                    Difference(previous.content_md, current.content_md, Modifier.fillMaxWidth().weight(1f))
                }
            } else Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            if (selected != null && current != null && selected != current.revision) {
                HorizontalDivider()
                Button(onClick = { confirmation = selected to current.revision },
                    enabled = h.canRestore(state.detail), shape = CircleShape,
                    colors = ButtonDefaults.buttonColors(containerColor = Color(0xFF1A73E8)),
                    modifier = Modifier.align(Alignment.CenterHorizontally).padding(10.dp).height(40.dp)) {
                    Text("v$selected へ復元")
                }
            }
        } else {
            val p = h.page
            if (p == null) CircularProgressIndicator(Modifier.padding(16.dp))
            else LazyColumn(Modifier.weight(1f)) {
                items(p.revisions, key = { it.revision }) { row ->
                    val name = row.author.display_name?.takeIf { it.isNotBlank() } ?:
                        (if (row.author.type == "user") "ユーザー" else "AI メンバー")
                    Row(Modifier.fillMaxWidth().clickable(enabled = !h.busy) { holder.selectVersion(row.revision) }
                        .padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text("v${row.revision}", fontWeight = FontWeight.Bold)
                                if (row.revision == p.current_revision) Text(" 現在 ", Modifier.padding(start = 6.dp)
                                    .background(Color(0xFFE8F0FE), CircleShape), color = ChatColor.Accent, fontSize = 11.sp)
                            }
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                MemberAvatar(name = name, memberColor = Color(0xFF466A96), size = 16.dp)
                                Text(" $name ・ ${formatNoteDateTime(row.created_at)}", fontSize = 12.sp)
                            }
                        }
                        Text("+${row.added_lines} ", color = Color(0xFF137333))
                        Text("-${row.removed_lines}", color = Color(0xFFA50E0E))
                    }
                    HorizontalDivider()
                }
                if (p.next_before_revision != null) item {
                    TextButton(onClick = holder::moreHistory, enabled = !h.busy) { Text("さらに表示") }
                }
            }
        }
    }
    confirmation?.let { (target, head) ->
        AlertDialog(onDismissRequest = { confirmation = null },
            text = { Text("v$target の内容で新しい版（v${head + 1}）を作成して復元しますか？") },
            confirmButton = { TextButton(onClick = { confirmation = null; holder.restoreVersion(target, head) }) { Text("復元") } },
            dismissButton = { TextButton(onClick = { confirmation = null }) { Text("キャンセル") } })
    }
}
