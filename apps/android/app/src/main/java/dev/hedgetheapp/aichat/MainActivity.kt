package dev.hedgetheapp.aichat

import android.os.Bundle
import androidx.activity.enableEdgeToEdge
import dev.hedgetheapp.aichat.ui.draft.DeviceDrafts
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import dev.hedgetheapp.aichat.ui.AppRoot

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        DeviceDrafts.install(applicationContext.noBackupFilesDir)
        dev.hedgetheapp.aichat.ui.board.DeviceApprovals.install(applicationContext.noBackupFilesDir)
        val services = ProcessServices.get(applicationContext)
        services.outboxEngine.start()
        setContent { AppRoot(services) }
    }
}
