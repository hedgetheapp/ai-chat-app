package dev.hedgetheapp.aichat.core.sync

internal class RetryBackoff(private val random: () -> Double = { kotlin.random.Random.nextDouble() }) {
    private var baseMs = 1_000L
    fun nextDelayMs(): Long {
        val base = baseMs
        baseMs = minOf(base * 2, 60_000L)
        return (base * (1.0 + 0.25 * random())).toLong()
    }
    fun reset() { baseMs = 1_000L }
}
