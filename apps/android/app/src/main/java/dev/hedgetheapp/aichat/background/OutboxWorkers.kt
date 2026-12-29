package dev.hedgetheapp.aichat.background

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import dev.hedgetheapp.aichat.ProcessServices
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

// Default WorkerFactory constructs both public workers with (Context, WorkerParameters).
// An alarm only persists a wake-up. It cannot access a session, open a socket or send.
class OutboxAlarmWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        try {
            val drain = OneTimeWorkRequestBuilder<OutboxDrainWorker>()
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS).build()
            WorkManager.getInstance(applicationContext)
                .enqueueUniqueWork(DRAIN_WORK, ExistingWorkPolicy.KEEP, drain)
                .result.get(4, TimeUnit.SECONDS)
            Result.success()
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { Result.retry() }
    }
}

class OutboxDrainWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        try {
            val services = ProcessServices.get(applicationContext)
            val schedule = services.outboxSchedule
            // Room writes wake the shared engine; it also polls every 5s. Never poll a sender.
            // Keep the OS execution window during QUEUED -> SENDING -> durable settlement.
            var lastView: OutboxPlan? = null
            withTimeoutOrNull(90_000L) {
                var view = schedule.snapshot()
                lastView = view
                if (!view.blockedNow && view.periodic) services.outboxEngine.start()
                while (view.waitForDrain) {
                    delay(750L)
                    view = schedule.snapshot()
                    lastView = view
                }
            }
            // A worker-only process may vanish immediately after doWork. Commit the next
            // alarm/safety decision before releasing the execution window, including at timeout.
            val end = try {
                withTimeoutOrNull(25_000L) { schedule.reconcile() }
            } catch (e: CancellationException) { throw e }
            catch (_: Exception) { null }
            if (end == null) {
                // Unknown infrastructure state is retryable, but a known closed gate
                // is never itself a reason to retry; the observer and safety tick remain.
                return@withContext if (lastView?.blockedNow == true) Result.success() else Result.retry()
            }
            if (end.retryAtTimeout) Result.retry() else Result.success()
        } catch (e: CancellationException) { throw e } // do not stop the shared foreground engine
        catch (_: Exception) { Result.retry() } // transient infrastructure failure; WM backoff
    }
}
