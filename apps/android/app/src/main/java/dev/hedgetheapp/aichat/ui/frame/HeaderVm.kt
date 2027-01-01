package dev.hedgetheapp.aichat.ui.frame

import android.os.SystemClock
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.findViewTreeLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.ui.session.AppServices
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.*

private const val WindowSec = 150L // packages/shared/src/runner.ts: ONLINE_WINDOW_SEC
private const val PollMs = 30_000L

internal data class Heartbeat(val id: String, val timeMs: Long, val deadline: Long)
internal data class VmReading(val beat: Heartbeat?) // valid empty runners = no report, not unknown
internal enum class VmKind { Online, Offline, NoReport, ReadError }
internal data class VmUi(val kind: VmKind, val stale: Boolean = false) {
    val explanation: String get() {
        val state = when (kind) {
            VmKind.Online -> "VM オンライン"
            VmKind.Offline -> "VM オフライン（最終応答が有効時間を超えています）"
            VmKind.NoReport -> "VM オフライン（報告未受信）"
            VmKind.ReadError -> "VM 状態の取得エラー（稼働状態は不明）"
        }
        return if (stale) "前回確認：$state（最新状態は未取得）" else state
    }
    val warning: String? get() = when {
        stale -> "最新のVM状態を取得できません。$explanation。入力・閲覧は続けられます。"
        kind == VmKind.Offline -> "実行側VMがオフラインです。入力・閲覧はそのまま続けられます。"
        kind == VmKind.NoReport -> "実行側VMからの報告はまだ届いていません。入力・閲覧は続けられます。"
        kind == VmKind.ReadError -> "VM状態の取得に失敗しました。VM自体の故障は確認されていません。"
        else -> null
    }
}

private fun JsonElement?.stringValue() = (this as? JsonPrimitive)?.takeIf { it.isString }?.content
private fun JsonElement?.instantMs(): Long? {
    val s = stringValue() ?: return null
    return try { Instant.parse(s).toEpochMilli() } catch (_: Exception) { null }
}

internal fun parseVm(raw: JsonElement, receiptElapsed: Long, prev: Heartbeat?): VmReading? {
    val obj = raw as? JsonObject ?: return null
    val judged = obj["judged_at"].instantMs() ?: return null
    val window = (obj["online_window_sec"] as? JsonPrimitive)?.takeUnless { it.isString }?.doubleOrNull
    if (window != WindowSec.toDouble()) return null
    val rows = obj["runners"] as? JsonArray ?: return null
    var newest: Pair<String, Long>? = null
    for (item in rows) {
        val row = item as? JsonObject ?: return null
        val id = row["runner_id"].stringValue()?.takeIf { it.isNotEmpty() } ?: return null
        val time = row["last_heartbeat_at"].instantMs() ?: return null
        val age = (row["age_sec"] as? JsonPrimitive)?.takeUnless { it.isString }?.doubleOrNull ?: return null
        if (!age.isFinite() || age < 0.0) return null
        val before = newest
        if (before == null || time > before.second) newest = id to time
    }
    val (id, time) = newest ?: return VmReading(null)
    // Time since the server judgement uses only the monotonic device clock. The cutoff is strict.
    val elapsed = try { Math.subtractExact(judged, time).coerceAtLeast(0) } catch (_: ArithmeticException) { return null }
    val candidate = try {
        Math.addExact(receiptElapsed, WindowSec * 1000 - elapsed)
    } catch (_: ArithmeticException) { return null }
    val deadline = if (prev != null && prev.id == id && prev.timeMs == time) minOf(prev.deadline, candidate) else candidate
    return VmReading(Heartbeat(id, time, deadline))
}

internal fun VmReading.display(now: Long) = VmUi(when {
    beat == null -> VmKind.NoReport
    now < beat.deadline -> VmKind.Online
    else -> VmKind.Offline
})

internal enum class VmError { AuthExpired, Unavailable, FetchFailed }

/**
 * ApiClient.json returns the completely read raw string (including "") on malformed JSON.
 * ApiClient.send returns null rawBody on a 2xx success-decoder IOException, and marks a
 * cookie-persistence failure separately. Test the presence of the string, never log or
 * interpret its contents here. No ApiResult or other caller's behavior needs changing.
 */
internal fun vmError(error: ApiResult.Err): VmError = when {
    error.kind == HttpKind.AUTH_REQUIRED -> VmError.AuthExpired
    error.kind == HttpKind.NOT_FOUND -> VmError.Unavailable
    error.status in 200..299 && (error.rawBody != null || error.cookiePersistenceFailed) -> VmError.Unavailable
    else -> VmError.FetchFailed
}

/** Last observation and the comparison deadline belong to the authenticated frame, not STARTED. */
internal data class VmHistory(
    val previousBeat: Heartbeat? = null,
    val reading: VmReading? = null,
    val lastConfirmed: VmUi? = null,
    val failedView: VmUi? = null,
) {
    fun display(now: Long): VmUi? = failedView ?: reading?.display(now)

    fun after(response: ApiResult<JsonElement>, observed: Long): VmHistory {
        // While a valid report is current, age it against the monotonic time even
        // if the next retrieval fails after resuming from the background.
        val last = reading?.display(observed) ?: lastConfirmed
        return when (response) {
            is ApiResult.Ok -> {
                val next = parseVm(response.value, observed, previousBeat)
                copy(
                    previousBeat = next?.beat ?: previousBeat,
                    reading = next,
                    lastConfirmed = next?.display(observed) ?: last,
                    failedView = null,
                )
            }
            is ApiResult.Err -> when (vmError(response)) {
                VmError.AuthExpired -> VmHistory()
                VmError.Unavailable -> copy(reading = null, lastConfirmed = last, failedView = null)
                VmError.FetchFailed -> copy(
                    reading = null,
                    lastConfirmed = last,
                    failedView = last?.copy(stale = true) ?: VmUi(VmKind.ReadError),
                )
            }
        }
    }
}

/** Visible conversation only. History survives lifecycle restarts within this frame. */
@Composable
internal fun rememberHeaderVm(services: AppServices, holder: FrameHolder): VmUi? {
    val owner = LocalView.current.findViewTreeLifecycleOwner()
    val history by holder.vmHistory.collectAsState()
    var now by remember(holder) { mutableLongStateOf(SystemClock.elapsedRealtime()) }
    LaunchedEffect(services, holder, owner) {
        if (owner != null) owner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            // Re-evaluate the previous report immediately; do not give it a new deadline.
            now = SystemClock.elapsedRealtime()
            while (true) {
                val response = try {
                    services.apiClient.getJson("/api/v1/runner/status")
                } catch (cancel: CancellationException) {
                    throw cancel
                } catch (_: Exception) {
                    ApiResult.Err(HttpKind.UNKNOWN, -1, null)
                }
                currentCoroutineContext().ensureActive()
                val observed = SystemClock.elapsedRealtime()
                if (!holder.recordVm(response, observed)) return@repeatOnLifecycle
                now = SystemClock.elapsedRealtime()
                delay(PollMs)
            }
        }
    }
    // The deadline timer remains independent of the duration of the in-flight poll.
    val deadline = history.reading?.beat?.deadline
    LaunchedEffect(holder, deadline) {
        if (deadline != null) {
            val current = SystemClock.elapsedRealtime()
            if (deadline > current) delay(deadline - current)
            now = SystemClock.elapsedRealtime()
        }
    }
    return history.display(now)
}

@Composable
internal fun VmDot(vm: VmUi) {
    var tooltipOpen by remember(vm) { mutableStateOf(false) }
    val color = when (vm.kind) {
        VmKind.Online -> Color(0xFF1E8E3E)
        VmKind.Offline, VmKind.NoReport -> Color(0xFF5F6368)
        VmKind.ReadError -> Color(0xFFC5221F)
    }
    Box(Modifier.size(48.dp, 48.dp).clickable(role = Role.Button, onClickLabel = "VM状態を確認") { tooltipOpen = true }
        .semantics { contentDescription = vm.explanation }, contentAlignment = Alignment.CenterStart) {
        Spacer(Modifier.padding(start = 6.dp).size(8.dp).background(color, CircleShape))
        DropdownMenu(expanded = tooltipOpen, onDismissRequest = { tooltipOpen = false }) {
            Text(vm.explanation, Modifier.padding(horizontal = 12.dp, vertical = 6.dp))
        }
    }
}

@Composable
internal fun VmWarning(text: String) {
    Surface(modifier = Modifier.fillMaxWidth(), color = Color(0xFFFEF7E0), contentColor = Color(0xFF5F4800)) {
        Text(text, Modifier.padding(horizontal = 12.dp, vertical = 4.dp), style = MaterialTheme.typography.bodySmall)
    }
}
