package dev.hedgetheapp.aichat.core.network

import org.junit.Assert.assertEquals
import org.junit.Test

class HttpStatusTest {
    @Test fun mappingAndBoundaries() {
        val examples = mapOf(
            HttpKind.OK to listOf(200, 201, 204, 299),
            HttpKind.AUTH_REQUIRED to listOf(401),
            HttpKind.FORBIDDEN to listOf(403),
            HttpKind.NOT_FOUND to listOf(404),
            HttpKind.CONFLICT to listOf(409),
            HttpKind.RATE_LIMITED to listOf(429),
            HttpKind.CLIENT_ERROR to listOf(400, 402, 405, 408, 410, 428, 430, 499),
            HttpKind.SERVER_ERROR to listOf(500, 503, 599),
            HttpKind.UNKNOWN to listOf(-1, 0, 100, 199, 300, 302, 399, 600)
        )
        examples.forEach { (expected, values) ->
            values.forEach { assertEquals("status=$it", expected, classifyHttpStatus(it)) }
        }
    }
}
