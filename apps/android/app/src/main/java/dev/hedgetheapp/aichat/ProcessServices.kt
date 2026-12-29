package dev.hedgetheapp.aichat

import android.content.Context
import dev.hedgetheapp.aichat.ui.session.AppServices

// The default WorkManager process is the UI process. Hold no Activity reference.
object ProcessServices {
    private var instance: AppServices? = null

    @Synchronized
    fun get(context: Context): AppServices =
        instance ?: AppServices(context.applicationContext, startEngineOnCreate = false)
            .also { instance = it }
}
