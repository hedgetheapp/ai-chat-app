package dev.hedgetheapp.aichat.ui.notes

import org.junit.Assert.*
import org.junit.Test

class NoteBackspaceDeleteTest {
    private val noteId = "019b0d4a-7c2e-7f3a-8b1c-2d3e4f5a6b7c"
    private val token = "[📄 label](note:$noteId)"

    @Test
    fun caretImmediatelyAfterToken_deletesWholeToken() {
        val text = token
        assertEquals("" to 0, noteBackspaceDelete(text, text.length))
    }

    @Test
    fun caretInMiddleOfToken_deletesWholeToken() {
        val text = token
        val caret = text.length / 2
        assertEquals("" to 0, noteBackspaceDelete(text, caret))
    }

    @Test
    fun caretExactlyAtTokenStart_withCharacterBefore_returnsNull() {
        val text = "a$token"
        assertNull(noteBackspaceDelete(text, 1))
    }

    @Test
    fun caretInPlainText_returnsNull() {
        assertNull(noteBackspaceDelete("plain text", 5))
    }

    @Test
    fun caretAtZero_returnsNull() {
        assertNull(noteBackspaceDelete("hello", 0))
    }

    @Test
    fun tokenInsideFencedCodeBlock_isNotTreatedAsToken() {
        val text = "```\n$token\n```"
        val tokenStart = text.indexOf(token)
        val caret = tokenStart + token.length / 2
        assertNull(noteBackspaceDelete(text, caret))
    }

    @Test
    fun deletionPreservesSurroundingTextExactly() {
        val prefix = "Before "
        val suffix = " after"
        val text = prefix + token + suffix
        val tokenStart = prefix.length
        val caret = tokenStart + token.length - 1

        assertEquals(
            (prefix + suffix) to tokenStart,
            noteBackspaceDelete(text, caret)
        )
    }
}
