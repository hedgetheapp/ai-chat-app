package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.model.Approval
import dev.hedgetheapp.aichat.core.model.ApproveReceipt
import dev.hedgetheapp.aichat.core.session.AtomicCookieStore
import dev.hedgetheapp.aichat.core.session.StoredCookie
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test

class ApproveApiTest {
    private class MemoryStore : AtomicCookieStore() {
        private val rows = mutableMapOf<String, List<StoredCookie>>()
        override suspend fun readRecords(host: String) = rows[host].orEmpty()
        override suspend fun writeRecords(host: String, cookies: List<StoredCookie>) {
            rows[host] = cookies.toList()
        }
    }

    private fun api(server: MockWebServer) =
        BoardJobsApi(ApiClient(server.url("/").toString(), MemoryStore()))

    @Test fun approveParsesTheSuccessBodyInsteadOfDiscardingIt() {
        MockWebServer().use { server ->
            server.start()
            server.enqueue(MockResponse().setBody(
                """{"status":"completed","job_id":"j1","successor_job_id":"j2"}"""))
            val result = runBlocking {
                api(server).approve("j1", Approval(operation_id = "op", approval_source = "job_detail"))
            }
            val request = checkNotNull(server.takeRequest(1, TimeUnit.SECONDS))
            assertEquals("/api/v1/jobs/j1/approve", request.path)
            val sent = request.body.readUtf8()
            assertTrue(sent.contains("\"operation_id\":\"op\""))
            assertTrue(sent.contains("\"approval_source\":\"job_detail\""))
            assertFalse(sent.contains("approval_message_id"))
            assertEquals(ApiResult.Ok(ApproveReceipt("completed", "j1", "j2"), 200), result)
        }
    }

    @Test fun unvalidatedSuccessShapesAreUnknownNeverSuccess() {
        MockWebServer().use { server ->
            server.start()
            val api = api(server)
            for (body in listOf(
                """{"status":"completed","job_id":"j1"}""", // no successor
                """{"status":"completed","job_id":"j1","successor_job_id":""}""", // blank successor
                """{"status":"completed","job_id":"j1","successor_job_id":"  "}""",
                """{"status":"queued","job_id":"j1","successor_job_id":"j2"}""",
                """{"status":"completed","job_id":"other","successor_job_id":"j2"}""",
                """{}""",
                """not json""", // uninterpretable body
            )) {
                server.enqueue(MockResponse().setBody(body))
                val result = runBlocking {
                    api.approve("j1", Approval(operation_id = "op", approval_source = "job_detail"))
                }
                assertTrue("body=$body", result is ApiResult.Err &&
                    (result as ApiResult.Err).kind == HttpKind.UNKNOWN)
            }
        }
    }

    @Test fun serverErrorIsAnErrorNeverASuccess() {
        MockWebServer().use { server ->
            server.start()
            server.enqueue(MockResponse().setResponseCode(500).setBody("""{"error":"boom"}"""))
            val result = runBlocking {
                api(server).approve("j1", Approval(operation_id = "op", approval_source = "job_detail"))
            }
            // A 5xx settles nothing: the caller keeps the unconfirmed record.
            assertTrue(result is ApiResult.Err)
            assertEquals(HttpKind.SERVER_ERROR, (result as ApiResult.Err).kind)
        }
    }

    @Test fun conflictKeepsTheErrorBodyForCodeClassification() {
        MockWebServer().use { server ->
            server.start()
            server.enqueue(MockResponse().setResponseCode(409)
                .setBody("""{"error":"approval_target_changed"}"""))
            val result = runBlocking {
                api(server).approve("j1", Approval(operation_id = "op", approval_source = "job_detail"))
            }
            assertTrue(result is ApiResult.Err)
            val err = result as ApiResult.Err
            assertEquals(HttpKind.CONFLICT, err.kind)
            assertEquals(409, err.status)
            assertEquals("approval_target_changed",
                dev.hedgetheapp.aichat.core.model.jobErrorCode(err.rawBody))
        }
    }
}
