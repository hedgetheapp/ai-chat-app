package dev.hedgetheapp.aichat.ui.notes

import dev.hedgetheapp.aichat.core.model.NoteDocument
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/** Updater label for note rows and the editor footer (mirrors the Web authorText rule). */
internal fun noteAuthorName(doc: NoteDocument): String =
    doc.author.display_name
        ?: if (doc.author_type == "user") "清志"
        else "AI メンバー（ID：${doc.author_member_id ?: ""}）"

private val noteDateTimeFormat = DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm")

/** ISO instant -> "yyyy/MM/dd HH:mm" in the device zone; "" when unparsable. */
internal fun formatNoteDateTime(iso: String): String = try {
    OffsetDateTime.parse(iso)
        .atZoneSameInstant(ZoneId.systemDefault())
        .format(noteDateTimeFormat)
} catch (_: Exception) {
    ""
}
