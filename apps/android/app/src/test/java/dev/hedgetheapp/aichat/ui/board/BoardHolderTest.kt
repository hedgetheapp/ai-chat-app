package dev.hedgetheapp.aichat.ui.board

import dev.hedgetheapp.aichat.core.model.Card
import dev.hedgetheapp.aichat.core.model.CardsPage
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import org.junit.Assert.*
import org.junit.Test

class BoardHolderTest {
    private fun card(id: String, title: String = id) = Card(
        status = "running", status_label = "実行中", created_at = "2026-01-01T00:00:00Z",
        updated_at = "2026-01-01T00:00:00Z", card_type = "job", card_key = id,
        member_id = "member", group = "working", title = title, linked_tasks = emptyList(), related_notes = emptyList()
    )
    private fun page(cards: List<Card>, more: Boolean, next: String?) = CardsPage("member", "working", cards, more, next)

    @Test fun mergeRetainsExistingRowsAndFirstSeenOrder() {
        val a = card("a"); val b = card("b"); val c = card("c")
        assertEquals(listOf(a,b,c), mergeCards(listOf(a,a,b), listOf(card("b","changed"), c,c)))
        assertEquals(emptyList<Card>(), mergeCards(emptyList(), emptyList()))
    }
    @Test fun paginationRetainsOpaqueCursorAndStopsAtTerminalPage() {
        val start = slice(listOf(card("a")), true, "x+%/=")
        val second = extend(start, page(listOf(card("a"), card("b")), true, "next"), "x+%/=")
        assertEquals("next", second.next)
        assertEquals(setOf("x+%/="), second.used)
        val end = extend(second, page(listOf(card("b"), card("c")), false, null), "next")
        assertEquals(listOf("a","b","c"), end.cards.map { it.card_key })
        assertFalse(end.more); assertNull(end.next); assertFalse(end.invalid)
    }
    @Test fun refusesBrokenMissingOrRepeatedCursorWithoutLosingPriorRows() {
        val a = card("a")
        assertTrue(slice(listOf(a), true, "").invalid)
        assertTrue(slice(listOf(a), false, "unexpected").invalid)
        val start = slice(listOf(a), true, "1")
        val second = extend(start, page(emptyList(), true, "2"), "1")
        for (p in listOf(page(listOf(card("b")), true, "1"), page(emptyList(), true, null),
                         page(emptyList(), false, "3"), page(emptyList(), true, "2"))) {
            val refused = extend(second, p, "2")
            assertTrue(refused.invalid); assertEquals(listOf(a), refused.cards)
        }
    }
    @Test fun onlyApprovalWaitShowsApprovalAndReturnActions() {
        val wait = choices("waiting_approval", false)
        assertTrue(wait.approvalRow); assertTrue(wait.reject)
        assertFalse(wait.approve) // An origin message alone never authorizes approval.
        for (status in listOf("running", "queued", "manual_review", "handoff", "failed", "completed", "unknown")) {
            val other = choices(status, false)
            assertFalse(other.approvalRow); assertFalse(other.approve); assertFalse(other.reject)
        }
        assertTrue(choices("running", false).stop)
        assertFalse(choices("running", true).stop)
        assertFalse(choices("handoff", false).stop)
    }
    @Test fun conflictAndAmbiguousWritesRequireReadbackNotResend() {
        assertEquals(Disposition.Conflict, disposition(ApiResult.Err(HttpKind.CONFLICT, 409, null)))
        assertEquals(Disposition.Auth, disposition(ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null)))
        assertEquals(Disposition.Reconcile, disposition(ApiResult.Ok(Unit, 200)))
        for (kind in listOf(HttpKind.UNKNOWN, HttpKind.SERVER_ERROR, HttpKind.CLIENT_ERROR, HttpKind.FORBIDDEN)) {
            assertEquals(Disposition.Unknown, disposition(ApiResult.Err(kind, 0, null)))
        }
    }
}
