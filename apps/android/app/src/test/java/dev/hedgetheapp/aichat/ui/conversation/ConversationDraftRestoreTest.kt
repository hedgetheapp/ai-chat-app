package dev.hedgetheapp.aichat.ui.conversation

import dev.hedgetheapp.aichat.core.model.Sync
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.ui.draft.DraftCell
import dev.hedgetheapp.aichat.ui.draft.DraftData
import dev.hedgetheapp.aichat.ui.draft.DraftEditor
import dev.hedgetheapp.aichat.ui.thread.ThreadRules
import java.util.concurrent.Executor
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class ConversationDraftRestoreTest {
    @Test fun actualHolderReopensSavedTextAndNeverQueuesAnUnverifiedRecipient() = runBlocking {
        var enqueues = 0
        var disk = DraftData()
        fun holder(): ConversationHolder {
            val cell = DraftCell(disk, true, Executor { it.run() }) { disk = it }
            val port = object : ConversationPort {
                override val drafts = DraftEditor(cell) { true }
                override suspend fun sync(after: Long): ApiResult<Sync> = error("no reads")
                override suspend fun page(before: Long): ApiResult<OlderPage> = error("no reads")
                override suspend fun members(): ApiResult<List<Member>> = error("no reads")
                override suspend fun enqueue(text: String, id: String) { enqueues++ }
                override fun listen(changed: () -> Unit): () -> Unit = {}
            }
            return ConversationHolder("conversation", port) { error("unexpected expiry") }
        }
        holder().edit("pending")
        val reopened = holder()
        assertEquals("pending", reopened.state.value.text)
        reopened.send()
        assertEquals(0, enqueues)
        assertEquals("pending", disk.text)
    }

    @Test fun onlyVerifiedEligibleSavedThreadRecipientOverridesDefaultOrigin() {
        val active: (String) -> Boolean = { it == "root-member" || it == "previous" }
        assertEquals("root-member", ThreadRules.draftRecipient("root-member", null, active))
        assertEquals("previous", ThreadRules.draftRecipient("root-member", "previous", active))
        assertNull(ThreadRules.draftRecipient("root-member", "archived", active))
        assertNull(ThreadRules.draftRecipient(null, "previous", active))
    }
}
