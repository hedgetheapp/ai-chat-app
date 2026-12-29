package dev.hedgetheapp.aichat.background

import android.content.Context
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.Operation
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import dev.hedgetheapp.aichat.core.outbox.OutboxDao
import dev.hedgetheapp.aichat.core.outbox.OutboxEngine
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.coroutines.suspendCoroutine
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.retryWhen
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext

internal const val DRAIN_WORK = "outbox.v1.drain"
private const val ONE_ALARM = "outbox.v1.next"
private const val PERIODIC_ALARM = "outbox.v1.safety"
private const val OP_SECS = 4L

// UI and WorkManager run in the same app process. Share across all schedule instances.
private val scheduleSerial = Mutex()
private val inlineListener = Executor { runnable -> runnable.run() }

// Do not time out or cancel an already-issued mutation: the WM database can commit
// after a timed get returns. Keep the ordering lock until the operation is terminal;
// waiting suspends the caller, it does not occupy an IO thread.
private suspend fun Operation.awaitTerminal(): Unit = suspendCoroutine { continuation ->
    val future = result
    future.addListener({
        try {
            future.get() // listener is invoked only after completion
        } catch (e: Exception) {
            continuation.resumeWithException(e)
            return@addListener
        }
        continuation.resume(Unit)
    }, inlineListener)
}

internal class OutboxWorkSchedule(
    context: Context,
    private val engine: OutboxEngine,
    private val dao: OutboxDao,
) {
    private val wm = WorkManager.getInstance(context.applicationContext)
    private val invalidations = Channel<Unit>(Channel.CONFLATED)
    private val order = DurableOutboxOrder(scheduleSerial, ::armSafety) {
        invalidations.trySend(Unit)
        Unit
    }

    suspend fun <T> beforeWrite(commit: suspend () -> T): T =
        order.write(commit)

    private suspend fun armSafety() {
        val safety = PeriodicWorkRequestBuilder<OutboxAlarmWorker>(15, TimeUnit.MINUTES)
            .setInitialDelay(15, TimeUnit.MINUTES).build()
        // Only KEEP can certify an existing safety tick without moving its deadline.
        wm.enqueueUniquePeriodicWork(PERIODIC_ALARM, ExistingPeriodicWorkPolicy.KEEP, safety)
            .awaitTerminal()
    }

    fun observeIn(scope: CoroutineScope) {
        scope.launch {
            merge(
                combine(engine.observeEntries(), dao.observeWorkGate()) { _, _ -> Unit },
                invalidations.receiveAsFlow(),
            )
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
        order.reconcile(::snapshot) { plan ->
            val periodic = wm.getWorkInfosForUniqueWork(PERIODIC_ALARM)
                .get(OP_SECS, TimeUnit.SECONDS).any { !it.state.isFinished }
            if (plan.periodic && !periodic) {
                armSafety()
            } else if (!plan.periodic && periodic) {
                wm.cancelUniqueWork(PERIODIC_ALARM).awaitTerminal()
            }

            val target = plan.wakeAt
            val live = wm.getWorkInfosForUniqueWork(ONE_ALARM)
                .get(OP_SECS, TimeUnit.SECONDS).filterNot { it.state.isFinished }
            if (target == null) {
                if (live.isNotEmpty())
                    wm.cancelUniqueWork(ONE_ALARM).awaitTerminal()
            } else {
                val tag = "outbox.v1.at." + target
                if (live.none { tag in it.tags }) {
                    val alarm = OneTimeWorkRequestBuilder<OutboxAlarmWorker>()
                        .setInitialDelay(plan.delayMillis(System.currentTimeMillis())!!, TimeUnit.MILLISECONDS)
                        .addTag(tag).build()
                    // Only tiny alarm records are replaceable. A claim/sender/drain is never replaced.
                    wm.enqueueUniqueWork(ONE_ALARM, ExistingWorkPolicy.REPLACE, alarm)
                        .awaitTerminal()
                }
            }
        }
    }
}
