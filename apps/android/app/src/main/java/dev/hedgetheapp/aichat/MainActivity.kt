package dev.hedgetheapp.aichat

import android.content.Context
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import dev.hedgetheapp.aichat.ui.AppRoot
import dev.hedgetheapp.aichat.ui.session.AppServices

private object ProcessServices {
    private var instance: AppServices? = null

    @Synchronized
    fun get(context: Context): AppServices =
        instance ?: AppServices(context.applicationContext).also { instance = it }
}

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val services = ProcessServices.get(applicationContext)
        setContent { AppRoot(services) }
    }
}
