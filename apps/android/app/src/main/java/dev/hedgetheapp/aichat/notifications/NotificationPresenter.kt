package dev.hedgetheapp.aichat.notifications

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.drawable.Icon
import dev.hedgetheapp.aichat.MainActivity

internal const val EXTRA_BOARD_CASE_ID = "dev.hedgetheapp.aichat.extra.BOARD_CASE_ID"
private const val CHANNEL_ID = "board_cases"

internal fun notificationIntent(context: Context, target: NotificationTarget): Intent =
    Intent(context, MainActivity::class.java).apply {
        // Extras alone do not distinguish PendingIntents for different cases.
        when (target) {
            NotificationTarget.Default -> identifier = "/"
            is NotificationTarget.BoardCase -> {
                identifier = target.caseId
                putExtra(EXTRA_BOARD_CASE_ID, target.caseId)
            }
        }
        addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }

/** SDK adapter calls this with the notification fields and data separately. */
internal class NotificationPresenter(context: Context) {
    private val app = context.applicationContext

    fun receive(notification: FcmNotification?, data: Map<String, String>): PayloadResult {
        val parsed = parseNotificationPayload(notification, data)
        if (parsed is PayloadResult.Accepted) show(parsed.payload)
        return parsed
    }

    private fun show(payload: NotificationPayload) {
        if (app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val manager = app.getSystemService(NotificationManager::class.java) ?: return
        if (!manager.areNotificationsEnabled()) return
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "AI ボード", NotificationManager.IMPORTANCE_DEFAULT),
        )
        val intent = notificationIntent(app, payload.target)
        val tap = PendingIntent.getActivity(
            app, 0, intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notification = Notification.Builder(app, CHANNEL_ID)
            .setSmallIcon(clockIcon())
            .setContentTitle(payload.title)
            .setContentText(payload.body)
            .setStyle(Notification.BigTextStyle().bigText(payload.body))
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(tap)
            .setAutoCancel(true)
            .build()
        manager.notify(intent.identifier, 0, notification)
    }

    // Lucide Clock (see ui/icons/LucideIcons.kt for license), white status-bar mask.
    private fun clockIcon(): Icon {
        val bitmap = Bitmap.createBitmap(96, 96, Bitmap.Config.ARGB_8888)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.WHITE
            style = Paint.Style.STROKE
            strokeWidth = 1.75f
            strokeCap = Paint.Cap.ROUND
        }
        Canvas(bitmap).apply {
            scale(4f, 4f)
            drawCircle(12f, 12f, 10f, paint)
            drawLine(12f, 6f, 12f, 12f, paint)
            drawLine(12f, 12f, 16f, 14f, paint)
        }
        return Icon.createWithBitmap(bitmap)
    }
}
