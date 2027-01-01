package dev.hedgetheapp.aichat.ui.conversation

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProjectAssignmentsTest {
    @Test
    fun parseAssignments_mapsActiveInactiveAndArchivedRowsInServerOrder() {
        val raw = Json.parseToJsonElement(
            """
            {
              "assignments": [
                {
                  "id": "a1",
                  "project_id": "p1",
                  "member_id": "m1",
                  "sort_order": 0,
                  "is_active": 1,
                  "updated_at": "2024-01-01T00:00:00Z",
                  "member": {
                    "name": "Alice",
                    "role_title": "Engineer",
                    "icon_preset_id": null,
                    "theme_color": "blue",
                    "is_archived": 0
                  }
                },
                {
                  "id": "a2",
                  "project_id": "p1",
                  "member_id": "m2",
                  "sort_order": 1,
                  "is_active": 0,
                  "updated_at": "2024-01-02T00:00:00Z",
                  "member": {
                    "name": "Bob",
                    "role_title": "Designer",
                    "icon_preset_id": "star",
                    "theme_color": null,
                    "is_archived": 0
                  }
                },
                {
                  "id": "a3",
                  "project_id": "p1",
                  "member_id": "m3",
                  "sort_order": 2,
                  "is_active": 1,
                  "updated_at": "2024-01-03T00:00:00Z",
                  "member": {
                    "name": "Carol",
                    "role_title": "",
                    "icon_preset_id": null,
                    "theme_color": "green",
                    "is_archived": 1
                  }
                }
              ]
            }
            """.trimIndent()
        )

        val result = parseAssignments("p1", raw)
        assertNotNull(result)
        val assignments = result!!

        assertEquals(3, assignments.size)

        assertEquals("a1", assignments[0].id)
        assertEquals("m1", assignments[0].memberId)
        assertTrue(assignments[0].isActive)
        assertEquals(0, assignments[0].sortOrder)
        assertEquals("2024-01-01T00:00:00Z", assignments[0].updatedAt)
        assertEquals("m1", assignments[0].member.id)
        assertEquals("Alice", assignments[0].member.name)
        assertEquals("Engineer", assignments[0].member.role_title)
        assertFalse(assignments[0].member.is_archived)

        assertEquals("a2", assignments[1].id)
        assertEquals("m2", assignments[1].memberId)
        assertFalse(assignments[1].isActive)
        assertEquals(1, assignments[1].sortOrder)
        assertEquals("2024-01-02T00:00:00Z", assignments[1].updatedAt)
        assertEquals("m2", assignments[1].member.id)
        assertEquals("Bob", assignments[1].member.name)
        assertEquals("Designer", assignments[1].member.role_title)
        assertEquals("star", assignments[1].member.icon_preset_id)
        assertFalse(assignments[1].member.is_archived)

        assertEquals("a3", assignments[2].id)
        assertEquals("m3", assignments[2].memberId)
        assertTrue(assignments[2].isActive)
        assertEquals(2, assignments[2].sortOrder)
        assertEquals("2024-01-03T00:00:00Z", assignments[2].updatedAt)
        assertEquals("m3", assignments[2].member.id)
        assertEquals("Carol", assignments[2].member.name)
        assertTrue(assignments[2].member.is_archived)
    }

    @Test
    fun parseAssignments_emptyArrayReturnsEmptyList() {
        val result = parseAssignments("p1", Json.parseToJsonElement("""{"assignments":[]}"""))
        assertNotNull(result)
        assertTrue(result!!.isEmpty())
    }

    @Test
    fun parseAssignments_missingAssignmentsKeyReturnsNull() {
        assertNull(parseAssignments("p1", Json.parseToJsonElement("""{"other":[]}""")))
    }

    @Test
    fun parseAssignments_rowFromAnotherProjectReturnsNull() {
        val raw = Json.parseToJsonElement(
            """
            {
              "assignments": [
                {
                  "id": "a1",
                  "project_id": "p2",
                  "member_id": "m1",
                  "sort_order": 0,
                  "is_active": 1,
                  "updated_at": "t",
                  "member": {"name": "Alice", "is_archived": 0}
                }
              ]
            }
            """.trimIndent()
        )
        assertNull(parseAssignments("p1", raw))
    }

    @Test
    fun parseAssignments_isActiveTwoReturnsNull() {
        val raw = Json.parseToJsonElement(
            """
            {
              "assignments": [
                {
                  "id": "a1",
                  "project_id": "p1",
                  "member_id": "m1",
                  "sort_order": 0,
                  "is_active": 2,
                  "updated_at": "t",
                  "member": {"name": "Alice", "is_archived": 0}
                }
              ]
            }
            """.trimIndent()
        )
        assertNull(parseAssignments("p1", raw))
    }

    @Test
    fun parseAssignments_stringIsActiveReturnsNull() {
        val raw = Json.parseToJsonElement(
            """
            {
              "assignments": [
                {
                  "id": "a1",
                  "project_id": "p1",
                  "member_id": "m1",
                  "sort_order": 0,
                  "is_active": "1",
                  "updated_at": "t",
                  "member": {"name": "Alice", "is_archived": 0}
                }
              ]
            }
            """.trimIndent()
        )
        assertNull(parseAssignments("p1", raw))
    }

    @Test
    fun parseAssignments_duplicateAssignmentIdsReturnNull() {
        val raw = Json.parseToJsonElement(
            """
            {
              "assignments": [
                {
                  "id": "a1",
                  "project_id": "p1",
                  "member_id": "m1",
                  "sort_order": 0,
                  "is_active": 1,
                  "updated_at": "t1",
                  "member": {"name": "Alice", "is_archived": 0}
                },
                {
                  "id": "a1",
                  "project_id": "p1",
                  "member_id": "m2",
                  "sort_order": 1,
                  "is_active": 1,
                  "updated_at": "t2",
                  "member": {"name": "Bob", "is_archived": 0}
                }
              ]
            }
            """.trimIndent()
        )
        assertNull(parseAssignments("p1", raw))
    }

    @Test
    fun parseAssignments_duplicateMemberIdsReturnNull() {
        val raw = Json.parseToJsonElement(
            """
            {
              "assignments": [
                {
                  "id": "a1",
                  "project_id": "p1",
                  "member_id": "m1",
                  "sort_order": 0,
                  "is_active": 1,
                  "updated_at": "t1",
                  "member": {"name": "Alice", "is_archived": 0}
                },
                {
                  "id": "a2",
                  "project_id": "p1",
                  "member_id": "m1",
                  "sort_order": 1,
                  "is_active": 1,
                  "updated_at": "t2",
                  "member": {"name": "Alice", "is_archived": 0}
                }
              ]
            }
            """.trimIndent()
        )
        assertNull(parseAssignments("p1", raw))
    }

    @Test
    fun parseAssignments_nestedMemberWithDifferentIdReturnsNull() {
        val raw = Json.parseToJsonElement(
            """
            {
              "assignments": [
                {
                  "id": "a1",
                  "project_id": "p1",
                  "member_id": "m1",
                  "sort_order": 0,
                  "is_active": 1,
                  "updated_at": "t",
                  "member": {"id": "m2", "name": "Alice", "is_archived": 0}
                }
              ]
            }
            """.trimIndent()
        )
        assertNull(parseAssignments("p1", raw))
    }

    @Test
    fun parseAssignments_missingSortOrderReturnsNull() {
        val raw = Json.parseToJsonElement(
            """
            {
              "assignments": [
                {
                  "id": "a1",
                  "project_id": "p1",
                  "member_id": "m1",
                  "is_active": 1,
                  "updated_at": "t",
                  "member": {"name": "Alice", "is_archived": 0}
                }
              ]
            }
            """.trimIndent()
        )
        assertNull(parseAssignments("p1", raw))
    }
}
