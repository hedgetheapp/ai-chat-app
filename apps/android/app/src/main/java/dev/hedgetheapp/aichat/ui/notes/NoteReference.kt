package dev.hedgetheapp.aichat.ui.notes

import java.text.Collator
import java.text.Normalizer
import java.util.Locale

internal data class NoteCandidate(val id: String, val title: String, val aiReference: Boolean, val favorite: Boolean)
internal data class NoteTrigger(val start: Int, val end: Int, val query: String)
internal data class NoteRefRun(val rawStart: Int, val rawEnd: Int, val noteId: String, val label: String)

internal fun validNoteId(v: String): Boolean {
    if (v.length != 36) return false
    return Regex(
        "^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
        RegexOption.IGNORE_CASE
    ).matches(v)
}

internal fun noteTriggerAt(text: String, caret: Int): NoteTrigger? {
    if (caret < 1 || caret > text.length) return null

    var i = caret - 1
    while (i >= 0 && !text[i].isWhitespace() && text[i] != '/') {
        i--
    }

    if (i < 0) return null
    if (text[i] != '/') return null
    if (i > 0 && !text[i - 1].isWhitespace()) return null

    return NoteTrigger(
        start = i,
        end = caret,
        query = text.substring(i + 1, caret)
    )
}

internal fun insertNoteReference(text: String, trigger: NoteTrigger, row: NoteCandidate): Pair<String, Int>? {
    if (!validNoteId(row.id)) return null

    val escaped = buildString {
        for (c in row.title) {
            if (c in '!'..'/' || c in ':'..'@' || c in '['..'`' || c in '{'..'~') {
                append('\\')
            }
            append(c)
        }
    }

    val token = "[📄 " + escaped + "](note:" + row.id + ")"
    val newText = text.replaceRange(trigger.start, trigger.end, token)
    return newText to (trigger.start + token.length)
}

internal fun filterNoteCandidates(rows: List<NoteCandidate>, query: String): List<NoteCandidate> {
    val normalizedQuery = Normalizer.normalize(query, Normalizer.Form.NFKC).lowercase(Locale.ROOT)
    val collator = Collator.getInstance(Locale.JAPANESE)

    return rows
        .filter { row ->
            Normalizer.normalize(row.title, Normalizer.Form.NFKC)
                .lowercase(Locale.ROOT)
                .contains(normalizedQuery)
        }
        .sortedWith(Comparator { a, b ->
            val priorityA = if (a.aiReference || a.favorite) 1 else 0
            val priorityB = if (b.aiReference || b.favorite) 1 else 0

            if (priorityA != priorityB) {
                priorityB.compareTo(priorityA)
            } else {
                val titleComparison = collator.compare(a.title, b.title)
                if (titleComparison != 0) titleComparison else a.id.compareTo(b.id)
            }
        })
}

private fun computeCodeRanges(text: String): List<Pair<Int, Int>> {
    val fenced = computeFencedRanges(text)
    val all = ArrayList<Pair<Int, Int>>()
    all.addAll(fenced)
    var pos = 0
    for (range in fenced) {
        val start = range.first
        val end = range.second
        if (pos < start) {
            findInlineCodeRanges(text, pos, start, all)
        }
        if (end > pos) pos = end
    }
    if (pos < text.length) {
        findInlineCodeRanges(text, pos, text.length, all)
    }
    all.sortBy { it.first }
    return all
}

private fun computeFencedRanges(text: String): List<Pair<Int, Int>> {
    val ranges = ArrayList<Pair<Int, Int>>()
    val len = text.length
    var lineStart = 0
    while (lineStart < len) {
        val nl = text.indexOf('\n', lineStart)
        val lineEnd = if (nl >= 0) nl else len
        val nextLineStart = if (nl >= 0) nl + 1 else len
        val line = text.substring(lineStart, lineEnd)
        val openLen = fenceOpenLength(line)
        if (openLen == null) {
            lineStart = nextLineStart
            continue
        }
        val rangeStart = lineStart
        var scanStart = nextLineStart
        var closeEnd = -1
        while (scanStart < len) {
            val nl2 = text.indexOf('\n', scanStart)
            val lineEnd2 = if (nl2 >= 0) nl2 else len
            val next2 = if (nl2 >= 0) nl2 + 1 else len
            val line2 = text.substring(scanStart, lineEnd2)
            if (isFenceClose(line2, openLen)) {
                closeEnd = next2
                break
            }
            if (nl2 < 0) {
                scanStart = len
                break
            }
            scanStart = next2
        }
        if (closeEnd >= 0) {
            ranges.add(Pair(rangeStart, closeEnd))
            lineStart = closeEnd
        } else {
            ranges.add(Pair(rangeStart, len))
            lineStart = len
        }
    }
    return ranges
}

private fun fenceOpenLength(line: String): Int? {
    var i = 0
    var spaces = 0
    while (i < line.length && spaces < 3 && line[i] == ' ') {
        i++
        spaces++
    }
    if (i >= line.length || line[i] != '`') return null
    val start = i
    while (i < line.length && line[i] == '`') i++
    val count = i - start
    if (count < 3) return null
    for (k in i until line.length) {
        if (line[k] == '`') return null
    }
    return count
}

private fun isFenceClose(line: String, openLen: Int): Boolean {
    var i = 0
    var spaces = 0
    while (i < line.length && spaces < 3 && line[i] == ' ') {
        i++
        spaces++
    }
    val start = i
    while (i < line.length && line[i] == '`') i++
    val count = i - start
    if (count < openLen) return false
    for (k in i until line.length) {
        val c = line[k]
        if (c != ' ' && c != '\r') return false
    }
    return true
}

private fun findInlineCodeRanges(
    text: String,
    start: Int,
    end: Int,
    out: MutableList<Pair<Int, Int>>
) {
    val runs = ArrayList<Pair<Int, Int>>()
    var i = start
    while (i < end) {
        if (text[i] == '`') {
            val runStart = i
            while (i < end && text[i] == '`') i++
            runs.add(Pair(runStart, i))
        } else {
            i++
        }
    }
    if (runs.isEmpty()) return

    var openIndex = 0
    while (openIndex < runs.size) {
        val open = runs[openIndex]
        val runLen = open.second - open.first
        var closeIndex = openIndex + 1
        while (closeIndex < runs.size && runs[closeIndex].second - runs[closeIndex].first != runLen) {
            closeIndex++
        }
        if (closeIndex < runs.size) {
            out.add(Pair(open.first, runs[closeIndex].second))
            openIndex = closeIndex + 1
        } else {
            openIndex++
        }
    }
}

internal fun parseNoteReferences(text: String): List<NoteRefRun> {
    val codeRanges = ArrayList<Pair<Int, Int>>()
    codeRanges.addAll(computeCodeRanges(text))

    val runs = ArrayList<NoteRefRun>()
    var i = 0
    var rangeIndex = 0
    while (i < text.length) {
        while (rangeIndex < codeRanges.size && codeRanges[rangeIndex].second <= i) {
            rangeIndex++
        }
        if (rangeIndex < codeRanges.size) {
            val range = codeRanges[rangeIndex]
            if (i >= range.first && i < range.second) {
                i = range.second
                continue
            }
        }

        if (!text.startsWith("[📄 ", i)) {
            i++
            continue
        }

        var j = i + 4
        val label = StringBuilder()
        var closed = false
        while (j < text.length) {
            val c = text[j]
            if (c == '\\' && j + 1 < text.length) {
                label.append(text[j + 1])
                j += 2
            } else if (c == ']') {
                closed = true
                j++
                break
            } else {
                label.append(c)
                j++
            }
        }
        if (!closed) {
            i++
            continue
        }

        val notePrefix = "(note:"
        if (!text.startsWith(notePrefix, j)) {
            i++
            continue
        }
        val uuidStart = j + notePrefix.length
        val uuidEnd = uuidStart + 36
        if (uuidEnd > text.length) {
            i++
            continue
        }
        val uuid = text.substring(uuidStart, uuidEnd)
        if (!validNoteId(uuid)) {
            i++
            continue
        }
        if (uuidEnd >= text.length || text[uuidEnd] != ')') {
            i++
            continue
        }

        val rawEnd = uuidEnd + 1
        runs.add(NoteRefRun(i, rawEnd, uuid, label.toString()))
        i = rawEnd
    }
    return runs
}

/**
 * Models one Backspace press at [caret] in [text].
 *
 * If the character at `caret - 1` belongs to a parsed note reference token
 * (`rawStart < caret <= rawEnd`), the entire token is removed and the new
 * caret position is the token's `rawStart`. Otherwise returns `null` so the
 * editor can perform its normal single-character deletion.
 */
internal fun noteBackspaceDelete(text: String, caret: Int): Pair<String, Int>? {
    if (caret <= 0 || caret > text.length) return null

    val run = parseNoteReferences(text).firstOrNull { run ->
        run.rawStart < caret && caret <= run.rawEnd
    } ?: return null

    val newText = text.removeRange(run.rawStart, run.rawEnd)
    return newText to run.rawStart
}