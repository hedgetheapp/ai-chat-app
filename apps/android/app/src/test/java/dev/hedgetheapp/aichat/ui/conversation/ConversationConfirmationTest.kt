package dev.hedgetheapp.aichat.ui.conversation

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ConversationConfirmationTest {
    private fun json(s: String) = Json.parseToJsonElement(s)

    @Test fun uses_server_total_before_pagination_not_visible_or_filtered_rows() {
        val board = json("""{
            "project":{"id":"p"},"action_required_total":83,
            "columns":[{"member_id":"m1","groups":{
                "awaiting_action":{"cards":[{"card_key":"one"}],"has_more":true},
                "failed":{"cards":[],"has_more":true}}}],
            "outbox_count":99}""")
        assertEquals(83L, confirmationCount("p", board))
        assertNull(confirmationCount("q", board))
    }

    @Test fun zero_is_known_and_positive_count_does_not_need_visible_cards() {
        assertEquals(0L, confirmationCount("p", json("""{"project":{"id":"p"},"action_required_total":0}""")))
        assertEquals(1L, confirmationCount("p", json("""{"project":{"id":"p"},"action_required_total":1}""")))
        assertEquals(9007199254740991L, confirmationCount("p", json(
            """{"project":{"id":"p"},"action_required_total":9007199254740991}""")))
    }

    @Test fun invalid_or_missing_never_falls_back_to_columns_or_job_counts() {
        for (token in listOf("null", "true", "{}", "[]", "-1", "2.5", "\"3\"", "9007199254740992")) {
            assertNull(confirmationCount("p", json("""{"project":{"id":"p"},"action_required_total":$token}""")))
        }
        for (raw in listOf("null", "[]", "{}", """{"project":{"id":"p"},"columns":[{}]}""",
            """{"project":{},"action_required_total":4}""", """{"project":{"id":7},"action_required_total":4}""")) {
            assertNull(confirmationCount("p", json(raw)))
        }
    }

    @Test fun only_verified_conversation_supplies_project_and_main_is_known_projectless() {
        assertEquals(ConfirmationBinding("p"), confirmationBinding("c", json("""{"id":"c","project_id":"p"}""")))
        assertEquals(ConfirmationBinding(null), confirmationBinding("c", json("""{"id":"c","project_id":null}""")))
        for (raw in listOf("""{"id":"else","project_id":"p"}""", """{"id":"c"}""",
            """{"id":"c","project_id":7}""", """{"id":"c","project_id":""}""",
            """{"id":"c","project_id":".."}""")) {
            assertNull(confirmationBinding("c", json(raw)))
        }
    }
}
