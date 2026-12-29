package dev.hedgetheapp.aichat.core.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class BoardPublicLabelsWireTest {
    private val emptyBucket =
        """{"cards":[],"has_more":false,"next_cursor":null,"total_count":0,"omitted_count":0}"""

    // Optional fragments include their comma, so the legacy fixture omits each key
    // entirely rather than merely replacing its value with null.
    private fun response(columnField: String = "", cardField: String = "") = """
        {
          "project":{"id":"p","name":"公開表示テスト","status":"active"},
          "generated_at":"2026-12-29T00:00:00Z","action_required_total":0,
          "commander":null,"columns":[{
            "member_id":"m","name":"メンバー","role_title":null,$columnField
            "is_history_column":false,"is_active_assignment":true,"is_archived":false,
            "effective_settings":{"model":"model-a","effort":null},"growth":{},
            "action_required_count":0,
            "groups":{
              "awaiting_action":$emptyBucket,"failed":$emptyBucket,
              "working":{"cards":[{
                "card_type":"job","card_key":"job:j1","member_id":"m","group":"working",
                "title":"動作確認","status":"running","canonical_status":"running","status_label":"実行中",
                "created_at":"2026-12-29T00:00:00Z","updated_at":"2026-12-29T00:00:00Z",
                $cardField
                "linked_tasks":[],"related_notes":[],"execution_session":null
              }],"has_more":false,"next_cursor":null,"total_count":1,"omitted_count":0},
              "waiting":$emptyBucket,
              "completed":{"cards":[],"has_more":false,"next_cursor":null,"total_count":0,
                           "omitted_count":0,"window_days":7,"older_count":0}
            }
          }]
        }
    """.trimIndent()

    @Test fun retainsColumnAndWorkingCardLabels() {
        val wire = response(""" "connection_label":"接続先A", """, """ "current_stage":"確認中", """)
        val column = F3Wire.json.decodeFromString<Board>(wire).columns.single()
        assertEquals("接続先A", column.connection_label)
        assertEquals("確認中", column.groups.working.cards.single().current_stage)
    }

    @Test fun absentLabelsDefaultToNull() {
        val column = F3Wire.json.decodeFromString<Board>(response()).columns.single()
        assertNull(column.connection_label)
        assertNull(column.groups.working.cards.single().current_stage)
    }

    @Test fun explicitNullLabelsRemainNull() {
        val wire = response(""" "connection_label":null, """, """ "current_stage":null, """)
        val column = F3Wire.json.decodeFromString<Board>(wire).columns.single()
        assertNull(column.connection_label)
        assertNull(column.groups.working.cards.single().current_stage)
    }
}
