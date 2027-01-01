package dev.hedgetheapp.aichat.ui.notes

import org.junit.Assert.*
import org.junit.Test

class NoteReferenceTest {
    private val id = "019b0d4a-7c2e-7f3a-8b1c-2d3e4f5a6b7c"
    private val otherId = "019b0d4a-7c2e-7f3a-8b1c-2d3e4f5a6b7d"
    private fun candidate(id: String = this.id, title: String = "会議メモ", ai: Boolean = false, fav: Boolean = false) =
        NoteCandidate(id, title, ai, fav)

    // --- trigger ---
    @Test fun triggerAtLineStart() {
        val t = noteTriggerAt("/abc", 4)
        assertEquals(NoteTrigger(0, 4, "abc"), t)
    }
    @Test fun triggerAfterWhitespace() {
        val t = noteTriggerAt("hello /ab", 9)
        assertEquals(NoteTrigger(6, 9, "ab"), t)
    }
    @Test fun triggerEmptyQuery() {
        assertEquals(NoteTrigger(1, 2, ""), noteTriggerAt(" /", 2))
    }
    @Test fun noTriggerInsideWordOrUrl() {
        assertNull(noteTriggerAt("a/b", 3))
        assertNull(noteTriggerAt("https://x", 9))
        assertNull(noteTriggerAt("2026/12", 7))
    }
    @Test fun noTriggerWhenQueryHasSpace() {
        assertNull(noteTriggerAt("/a b", 4))
    }
    @Test fun noTriggerAtCaretZero() {
        assertNull(noteTriggerAt("/a", 0))
    }

    // --- insert ---
    @Test fun insertBuildsCanonicalToken() {
        val trigger = noteTriggerAt(" /ka", 4)!!
        val (text, caret) = insertNoteReference(" /ka", trigger, candidate(title = "会議 [下書き]"))!!
        assertEquals(" [📄 会議 \\[下書き\\]](note:$id)", text)
        assertEquals(text.length, caret)
    }
    @Test fun insertRejectsNonUuid7() {
        val trigger = noteTriggerAt("/a", 2)!!
        assertNull(insertNoteReference("/a", trigger, candidate(id = "not-a-uuid")))
    }

    // --- filter ---
    @Test fun filterPrioritizesFlaggedAndFiltersByTitle() {
        val rows = listOf(
            candidate(id = otherId, title = "通常メモ"),
            candidate(title = "会議メモ", fav = true),
            candidate(id = "019b0d4a-7c2e-7f3a-8b1c-2d3e4f5a6b7e", title = "買い物"),
        )
        val hits = filterNoteCandidates(rows, "メモ")
        assertEquals(listOf("会議メモ", "通常メモ"), hits.map { it.title })
    }
    @Test fun filterMatchesNfkc() {
        val rows = listOf(candidate(title = "ＡＢＣ計画"))
        assertEquals(1, filterNoteCandidates(rows, "abc").size)
    }

    // --- parse ---
    @Test fun parseFindsTokenAndUnescapesLabel() {
        val text = "見て [📄 会議 \\[下書き\\]](note:$id) ね"
        val runs = parseNoteReferences(text)
        assertEquals(1, runs.size)
        assertEquals(id, runs[0].noteId)
        assertEquals("会議 [下書き]", runs[0].label)
        assertEquals(3, runs[0].rawStart)
        assertEquals(text.length - 2, runs[0].rawEnd)
    }
    @Test fun parseSkipsFencedCode() {
        val text = "```\n[📄 x](note:$id)\n```\n[📄 y](note:$id)"
        val runs = parseNoteReferences(text)
        assertEquals(1, runs.size)
        assertEquals("y", runs[0].label)
    }
    @Test fun parseSkipsInlineCode() {
        val text = "`[📄 x](note:$id)` と [📄 y](note:$id)"
        val runs = parseNoteReferences(text)
        assertEquals(1, runs.size)
        assertEquals("y", runs[0].label)
    }
    @Test fun parseIgnoresPlainMarkdownLinks() {
        assertTrue(parseNoteReferences("[📄 x](https://example.com)").isEmpty())
        assertTrue(parseNoteReferences("[通常](note:$id)").isEmpty())
        assertTrue(parseNoteReferences("ただの文章").isEmpty())
    }
    @Test fun parseFindsMultiple() {
        val text = "[📄 a](note:$id) [📄 b](note:$otherId)"
        val runs = parseNoteReferences(text)
        assertEquals(listOf(id, otherId), runs.map { it.noteId })
    }
}
