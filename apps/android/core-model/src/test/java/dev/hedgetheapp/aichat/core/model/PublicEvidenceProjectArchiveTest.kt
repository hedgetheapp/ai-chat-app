package dev.hedgetheapp.aichat.core.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PublicEvidenceProjectArchiveTest {
    // Use the DTO defaults for the two optional archive fields: absence is not false.
    private val conversation = Conversation(
        id = "c", scope_type = "project", project_id = "p",
        parent_conversation_id = null, root_message_id = null, title = "chat",
        reply_count = 0L, last_server_seq = 0L, last_turn_seq = 0L, last_message_at = null,
        is_archived = 0, created_at = "", updated_at = "",
    )

    @Test fun bothFieldsOmittedStaysUnknown() {
        assertNull(conversation.publicView().project_is_archived)
    }

    @Test fun unknownStatusDoesNotBecomeFalse() {
        val view = conversation.copy(project_status = "future-status").publicView()
        assertNull(view.project_status)
        assertNull(view.project_is_archived)
    }

    @Test fun explicitFalseWithoutStatusIsKnownFalse() {
        assertEquals(false, conversation.copy(project_is_archived = false).publicView().project_is_archived)
    }

    @Test fun explicitFlagWinsEvenWhenKnownStatusDisagrees() {
        assertEquals(false, conversation.copy(project_status = "archived", project_is_archived = false).publicView().project_is_archived)
        assertEquals(true, conversation.copy(project_status = "active", project_is_archived = true).publicView().project_is_archived)
    }

    @Test fun onlyKnownStatusSuppliesAFallback() {
        assertEquals(false, conversation.copy(project_status = "active").publicView().project_is_archived)
        assertEquals(true, conversation.copy(project_status = "archived").publicView().project_is_archived)
    }
}
