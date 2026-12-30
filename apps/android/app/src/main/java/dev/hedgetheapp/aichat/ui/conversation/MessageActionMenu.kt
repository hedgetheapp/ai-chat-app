package dev.hedgetheapp.aichat.ui.conversation

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.widget.TextView
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.input.pointer.PointerType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import dev.hedgetheapp.aichat.ui.icons.LucideIcons

internal const val MENU_HOLD_MS = 300L
internal data class ActionPanel(val id: String, val selecting: Boolean = false)
internal enum class MessageAction(val label: String) {
    Quote("引用して返信"), Thread("スレッドで話す"), Copy("全文コピー"), Select("テキストを選択")
}
internal val messageActions = listOf(MessageAction.Quote, MessageAction.Thread, MessageAction.Copy, MessageAction.Select)
internal fun highlightOwnRow(p: ActionPanel?, id: String, self: Boolean) =
    self && p != null && !p.selecting && p.id == id
internal fun nextPanel(p: ActionPanel, a: MessageAction): ActionPanel? =
    if (a == MessageAction.Select) p.copy(selecting = true) else null
internal fun <T> findTarget(rows: List<T>, id: String?, key: (T) -> String): T? =
    if (id == null) null else rows.firstOrNull { key(it) == id }

// One instance for a single physical gesture. A cancelled or fired gesture cannot re-arm.
internal class MenuHoldGate {
    private var waiting = true

    fun observe(single: Boolean, pressed: Boolean, inside: Boolean, distance: Float,
        touchSlop: Float, consumedMovement: Boolean): Boolean {
        waiting = waiting && single && pressed && inside && distance <= touchSlop && !consumedMovement
        return waiting
    }

    fun timeout(haptic: () -> Unit, open: () -> Unit): Boolean {
        if (!waiting) return false
        waiting = false
        haptic()
        open()
        return true
    }
}

internal fun Modifier.bubbleHold(id: String, open: () -> Unit): Modifier = composed {
    val latestOpen by rememberUpdatedState(open)
    val latestHaptics by rememberUpdatedState(LocalHapticFeedback.current)
    this.semantics {
        onLongClick(label = "メッセージ操作") { latestOpen(); true }
    }.pointerInput(id) {
        awaitEachGesture {
            // Merely observe down and short gestures. Let the original children and list act on them.
            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            val hold = MenuHoldGate()
            val endedOrMoved = withTimeoutOrNull(MENU_HOLD_MS) {
                while (true) {
                    val e = awaitPointerEvent(PointerEventPass.Final)
                    val p = e.changes.firstOrNull { it.id == down.id }
                    if (!hold.observe(
                        single = p != null && e.changes.size == 1,
                        pressed = p?.pressed == true,
                        inside = p != null && p.position.x >= 0f && p.position.x < size.width &&
                            p.position.y >= 0f && p.position.y < size.height,
                        distance = p?.let { (it.position - down.position).getDistance() } ?: Float.POSITIVE_INFINITY,
                        touchSlop = viewConfiguration.touchSlop,
                        consumedMovement = p != null && p.isConsumed && p.position != p.previousPosition,
                    )) break
                }
                true
            }
            if (endedOrMoved == null && hold.timeout(haptic = {
                    // No Vibrator override: let the Android view / system haptic preference decide.
                    if (down.type == PointerType.Touch) latestHaptics.performHapticFeedback(HapticFeedbackType.LongPress)
                }, open = { latestOpen() })) {
                // After the confirmed hold, consume the release before a child click can claim it.
                do {
                    val e = awaitPointerEvent(PointerEventPass.Initial)
                    e.changes.forEach { it.consume() }
                } while (e.changes.any { it.pressed })
            }
        }
    }
}

internal fun copyWholeMessage(context: Context, body: String) {
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    clipboard.setPrimaryClip(ClipData.newPlainText("メッセージ", body))
    Toast.makeText(context, "全文をコピーしました", Toast.LENGTH_SHORT).show()
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun MessageActionSheet(selecting: Boolean, rawBody: String, dismiss: () -> Unit,
    choose: (MessageAction) -> Unit, actions: List<MessageAction> = messageActions) {
    ModalBottomSheet(onDismissRequest = dismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        shape = RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp),
        containerColor = Color.White, contentColor = Color(0xFF202124), dragHandle = null) {
        if (selecting) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("テキストを選択", Modifier.weight(1f), fontSize = 15.sp)
                TextButton(onClick = dismiss) { Text("閉じる") }
            }
            // A single native selectable text span: no truncation, Markdown stripping or per-line selection split.
            Column(Modifier.fillMaxWidth().weight(1f, fill = false).verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 12.dp)) {
                AndroidView(modifier = Modifier.fillMaxWidth(), factory = { context ->
                    TextView(context).apply {
                        setTextIsSelectable(true)
                        setTextColor(android.graphics.Color.rgb(32, 33, 36))
                        textSize = 16f
                    }
                }, update = { view -> if (view.text.toString() != rawBody) view.text = rawBody })
            }
        } else {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
                actions.forEachIndexed { i, a ->
                    if (i > 0) Spacer(Modifier.fillMaxWidth().height(1.dp).background(Color(0xFFEDEFF2)))
                    Row(Modifier.fillMaxWidth().height(44.dp).clickable(role = Role.Button) { choose(a) }
                        .padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
                            Icon(when (a) {
                                MessageAction.Quote -> LucideIcons.Reply
                                MessageAction.Thread -> LucideIcons.MessageSquare
                                MessageAction.Copy -> LucideIcons.Copy
                                MessageAction.Select -> LucideIcons.TextSelect
                            }, contentDescription = null, modifier = Modifier.size(20.dp))
                        }
                        Spacer(Modifier.width(12.dp))
                        Text(a.label, fontSize = 15.sp)
                    }
                }
            }
        }
    }
}
