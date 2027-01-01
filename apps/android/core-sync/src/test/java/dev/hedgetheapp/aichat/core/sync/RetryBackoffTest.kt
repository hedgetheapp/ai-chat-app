package dev.hedgetheapp.aichat.core.sync

import org.junit.Assert.assertEquals
import org.junit.Test

class RetryBackoffTest {
    @Test fun doublesCapsBaseAndResetsOnOpen() {
        val b = RetryBackoff { 0.0 }
        assertEquals(listOf(1000L,2000L,4000L,8000L,16000L,32000L,60000L,60000L),
            List(8) { b.nextDelayMs() })
        b.reset()
        assertEquals(1000L, b.nextDelayMs())
    }

    @Test fun jitterIsAppliedAfterBaseCap() {
        val b = RetryBackoff { 0.5 }
        assertEquals(1125L, b.nextDelayMs())
        repeat(5) { b.nextDelayMs() }
        assertEquals(67500L, b.nextDelayMs())
    }
}
