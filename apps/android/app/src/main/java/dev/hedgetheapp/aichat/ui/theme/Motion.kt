package dev.hedgetheapp.aichat.ui.theme

import android.content.ContentResolver
import android.database.ContentObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext

object ChatMotion {
    const val OpenMillis = 180
    const val CloseMillis = 140
    const val MicroMillis = 100
    const val ToastMillis = 160
    const val DrawerOpenMillis = 200
    const val HighlightMillis = 600
    val Easing = CubicBezierEasing(0.2f, 0f, 0f, 1f)

    fun durationMillis(normalMillis: Int, reduceMotion: Boolean): Int =
        if (reduceMotion) 0 else normalMillis
}

/** Read only. Nonzero scale is handled by Compose; do not apply it twice. */
fun isReduceMotionEnabled(resolver: ContentResolver): Boolean =
    Settings.Global.getFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f

@Composable
fun rememberReduceMotionEnabled(): Boolean {
    val resolver = LocalContext.current.contentResolver
    var reduced by remember(resolver) { mutableStateOf(isReduceMotionEnabled(resolver)) }
    DisposableEffect(resolver) {
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                reduced = isReduceMotionEnabled(resolver)
            }
        }
        resolver.registerContentObserver(
            Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE), false, observer,
        )
        reduced = isReduceMotionEnabled(resolver)
        onDispose { resolver.unregisterContentObserver(observer) }
    }
    return reduced
}
