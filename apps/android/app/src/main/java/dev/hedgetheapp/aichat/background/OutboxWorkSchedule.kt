package dev.hedgetheapp.aichat.background

import android.content.Context
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import dev.hedgetheapp.aichat.core.outbox.OutboxDao
import dev.hedgetheapp.aichat.core.outbox.OutboxEngine
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.retryWhen
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

internal const val DRAIN_WORK = "outbox.v1.drain"
private const val ONE_ALARM = "outbox.v1.next"
private const val PERIODIC_ALARM = "outbox.v1.safety"
private const val OP_SECS = 4L

internal class OutboxWorkSchedule(
    context: Context,
    private val engine: OutboxEngine,
    private val dao: OutboxDao,
) {
    private val wm = WorkManager.getInstance(context.applicationContext)
    private val serial = Mutex()

    fun observeIn(scope: CoroutineScope) {
        scope.launch {
            combine(engine.observeEntries(), dao.observeWorkGate()) { _, _ -> Unit }
                .conflate()
                .onEach { reconcile() }
                // A transient Room/WorkManager error must not permanently detach observation.
                .retryWhen { cause, attempt ->
                    if (cause is CancellationException || cause !is Exception) false
                    else {
                        delay(1_000L shl attempt.coerceAtMost(5L).toInt())
                        true
                    }
                }
                .collect()
        }
    }

    suspend fun snapshot(): OutboxPlan {
        val entries = engine.observeEntries().first()
        val gate = dao.observeWorkGate().first()
        return outboxPlan(entries, gate, System.currentTimeMillis())
    }

    // Re-read under one writer lock rather than applying queued obsolete emissions.
    // The actual send gate is always the single transactional DAO.claim, not this view.
    suspend fun reconcile(): OutboxPlan = withContext(Dispatchers.IO) {
        serial.withLock {
            val plan = snapshot()
            val periodic = wm.getWorkInfosForUniqueWork(PERIODIC_ALARM)
                .get(OP_SECS, TimeUnit.SECONDS).any { !it.state.isFinished }
            if (plan.periodic && !periodic) {
                val request = PeriodicWorkRequestBuilder<OutboxAlarmWorker>(15, TimeUnit.MINUTES)
                    .setInitialDelay(15, TimeUnit.MINUTES).build()
                wm.enqueueUniquePeriodicWork(PERIODIC_ALARM, ExistingPeriodicWorkPolicy.KEEP, request)
                    .result.get(OP_SECS, TimeUnit.SECONDS)
            } else if (!plan.periodic && periodic) {
                wm.cancelUniqueWork(PERIODIC_ALARM).result.get(OP_SECS, TimeUnit.SECONDS)
            }

            val target = plan.wakeAt
            val live = wm.getWorkInfosForUniqueWork(ONE_ALARM)
                .get(OP_SECS, TimeUnit.SECONDS).filterNot { it.state.isFinished }
            if (target == null) {
                if (live.isNotEmpty())
                    wm.cancelUniqueWork(ONE_ALARM).result.get(OP_SECS, TimeUnit.SECONDS)
            } else {
                val tag = "outbox.v1.at." + target
                if (live.none { tag in it.tags }) {
                    val alarm = OneTimeWorkRequestBuilder<OutboxAlarmWorker>()
                        .setInitialDelay(plan.delayMillis(System.currentTimeMillis())!!, TimeUnit.MILLISECONDS)
                        .addTag(tag).build()
                    // Only tiny alarm records are replaceable. A claim/sender/drain is never replaced.
                    wm.enqueueUniqueWork(ONE_ALARM, ExistingWorkPolicy.REPLACE, alarm)
                        .result.get(OP_SECS, TimeUnit.SECONDS)
                }
            }
            plan
        }
    }
}
