package dev.hedgetheapp.aichat.ui.draft

import java.io.IOException
import java.io.File
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.core.model.PublicStep
import dev.hedgetheapp.aichat.core.model.PublicSteps
import dev.hedgetheapp.aichat.ui.thread.ThreadMember
import dev.hedgetheapp.aichat.ui.thread.ThreadState
import dev.hedgetheapp.aichat.ui.thread.adoptAcceptedDraft
import dev.hedgetheapp.aichat.ui.thread.localDraftData
import dev.hedgetheapp.aichat.ui.thread.enqueueDraft
import dev.hedgetheapp.aichat.ui.thread.ThreadDraftEdits
import dev.hedgetheapp.aichat.ui.thread.toggleDraftRecipient
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import java.util.concurrent.Executor
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test

class DraftRevisionTest {
    @get:Rule val folder = TemporaryFolder()
    private val immediate = Executor { it.run() }

    @Test fun editsWhileAcceptedCannotEraseEvenIfTheTextReturnsToA() {
        val cell = DraftCell(DraftData(), true, immediate) {}
        val editor = DraftEditor(cell) { true }
        val a = DraftData("A", listOf("alice"))
        assertTrue(editor.change(a))
        val sent = editor.version
        assertTrue(editor.currentForSend(sent))
        assertTrue(editor.change(DraftData("B", listOf("bob"))))
        assertTrue(editor.change(a))
        assertNull(editor.clearAccepted(sent))
        assertEquals(a, cell.current.data)
        assertNotEquals(sent.id, cell.current.id)
    }

    @Test fun anotherHolderCanContinueButOldCompletionCannotClearItsRecipient() {
        val cell = DraftCell(DraftData(), true, immediate) {}
        val first = DraftEditor(cell) { true }
        first.change(DraftData("msg", listOf("one")))
        val sent = first.version
        val reopened = DraftEditor(cell) { true }
        assertTrue(reopened.change(DraftData("msg", listOf("two"))))
        assertNull(first.clearAccepted(sent))
        assertFalse(first.change(DraftData("stale")))
        assertEquals(listOf("two"), cell.current.data.recipients)
    }

    @Test fun rejectionDoesNotAdvanceOrClearAcceptanceTicket() = runBlocking {
        val cell = DraftCell(DraftData(), true, immediate) {}
        val e = DraftEditor(cell) { true }
        val draft = DraftData("後で送る", listOf("member"))
        e.change(draft)
        val captured = e.version
        try {
            val enqueue: () -> Unit = { throw IOException("rejected") }
            enqueue()
            e.clearAccepted(captured)
        } catch (_: IOException) { }
        assertSame(captured, e.version)
        assertEquals(draft, e.version.data)
        val removed = checkNotNull(e.clearAccepted(captured))
        assertTrue(removed.written.await())
        assertEquals(DraftData(), cell.current.data)
    }

    @Test fun principalSwapBlocksWritesAndSendButCannotRedirectPreviousAcceptedCleanup() {
        val old = DraftCell(DraftData("a"), true, immediate) {}
        val other = DraftCell(DraftData("b"), true, immediate) {}
        var signedIn = true
        val editor = DraftEditor(old) { signedIn }
        val sent = editor.version
        signedIn = false
        assertFalse(editor.currentForSend(sent))
        assertFalse(editor.change(DraftData("cross")))
        assertNotNull(editor.clearAccepted(sent))
        assertEquals("b", other.current.data.text)
    }

    @Test fun queueSkipsSupersededValueAndNeverSilentlyOverwritesUnreadableRecord() = runBlocking {
        val pending = mutableListOf<Runnable>()
        val retained = mutableListOf<DraftData>()
        val queue = Executor { pending.add(it) }
        val cell = DraftCell(DraftData(), true, queue) { retained.add(it) }
        val e = DraftEditor(cell) { true }
        e.change(DraftData("old")); val old = e.version
        e.change(DraftData("new")); val latest = e.version
        pending.forEach { it.run() }
        assertFalse(old.written.await())
        assertTrue(latest.written.await())
        assertEquals(listOf(DraftData("new")), retained)
        val unreadable = DraftCell(DraftData(), false, immediate) { error("no writes") }
        assertFalse(DraftEditor(unreadable) { true }.change(DraftData("overwrite")))
        val broken = DraftEditor(DraftCell(DraftData(), true, immediate) { throw IOException() }) { true }
        assertTrue(broken.change(DraftData("in memory only")))
        assertFalse(broken.version.written.await())
        assertTrue(broken.failure.value)
    }

    @Test fun exactAcceptedSuccessorCanBeAdoptedButOrdinaryEmptyEditCannot() {
        val c = DraftCell(DraftData("accepted", listOf("a")), true, immediate) {}
        val old = DraftEditor(c) { true }
        val waiting = DraftEditor(c) { true }
        val unrelated = DraftEditor(c) { true }
        val sent = old.version
        assertTrue(old.beginSend(sent))
        assertFalse(waiting.beginSend(waiting.version))
        assertNotNull(old.clearAccepted(sent))
        old.endSend(sent)
        assertFalse(waiting.beginSend(sent))
        assertTrue(waiting.adoptAcceptedClear())
        assertEquals(DraftData(), waiting.version.data)
        assertTrue(waiting.change(DraftData("new", listOf("b"))))
        assertFalse(unrelated.adoptAcceptedClear())
        assertFalse(unrelated.change(DraftData("stale", listOf("a"))))
        val another = DraftEditor(c) { true }
        assertTrue(waiting.change(DraftData())) // ordinary empty edit, NOT acceptance
        assertFalse(another.adoptAcceptedClear())
        assertFalse(another.change(DraftData("stale")))
        assertEquals(DraftData(), c.current.data)
    }

    @Test fun threadProjectionUsesOnlyNewDraftAfterAcceptedClear() = runBlocking {
        val oldDraft = DraftData("already queued", listOf("root-ai"))
        var disk = oldDraft
        val cell = DraftCell(disk, true, immediate) { disk = it }
        val x = DraftEditor(cell) { true }
        val y = DraftEditor(cell) { true }
        val accepted = x.version
        val root = Message("root", "parent", null, 1L, 1L, "ai_member", "root-ai",
            "origin", "completed", null, created_at = "", updated_at = "", quote_message_id = null)
        val stale = ThreadState(root = root, threadId = "thread", members = listOf(
            ThreadMember("root-ai", "Root", false), ThreadMember("other-ai", "Other", false)),
            draft = oldDraft.text, recipientIds = oldDraft.recipients, ready = true)
        assertTrue(stale.canSend)
        val enqueues = mutableListOf<DraftData>()
        // The two screens have one shared generation, not one queue slot each.
        val permit = CompletableDeferred<Unit>()
        val first = launch(start = CoroutineStart.UNDISPATCHED) {
            val result = checkNotNull(stale.enqueueDraft(x, accepted, { true }) { text, target ->
                enqueues += DraftData(text, target)
                permit.await()
            })
            assertTrue(checkNotNull(result.cleared).written.await())
        }
        assertEquals(listOf(oldDraft), enqueues)
        assertNull(stale.enqueueDraft(y, y.version, { true }) { _, _ -> error("double enqueue") })
        permit.complete(Unit)
        first.join()
        assertNull(stale.enqueueDraft(y, accepted, { true }) { _, _ -> error("old accepted body") })
        // Same projection as ThreadHolder's read/compose/edit/choose/send entry.
        val blank = checkNotNull(stale.adoptAcceptedDraft(y))
        assertEquals("", blank.draft)
        assertFalse(blank.canSend)
        assertEquals(listOf("root-ai"), blank.effectiveRecipientIds)
        val choiceOnly = blank.copy(recipientIds = listOf("other-ai"))
        assertTrue(y.change(choiceOnly.localDraftData(y)))
        assertEquals("", disk.text)
        assertTrue(y.change(choiceOnly.copy(draft = "new reply").localDraftData(y)))
        val reopen = DraftEditor(DraftCell(disk, true, immediate) { disk = it }) { true }
        assertEquals(DraftData("new reply", listOf("other-ai")), reopen.version.data)
        val next = reopen.version
        val newScreen = stale.copy(draft = next.data.text, recipientIds = next.data.recipients)
        assertTrue(newScreen.canSend)
        val result = checkNotNull(newScreen.enqueueDraft(reopen, next, { true }) { text, target ->
            enqueues += DraftData(text, target)
        })
        assertTrue(checkNotNull(result.cleared).written.await())
        assertEquals(listOf(oldDraft, DraftData("new reply", listOf("other-ai"))), enqueues)
        assertEquals(DraftData(), disk)
    }

    @Test fun reservationIsReleasedAfterObservedFailureWithoutErasingDraft() {
        val cell = DraftCell(DraftData("retry manually"), true, immediate) {}
        val x = DraftEditor(cell) { true }
        val y = DraftEditor(cell) { true }
        val version = x.version
        assertTrue(x.beginSend(version))
        assertFalse(y.beginSend(y.version))
        try {
            throw IOException("rejected")
        } catch (_: IOException) {
            // No accepted cleanup.
        } finally {
            x.endSend(version)
        }
        assertEquals("retry manually", cell.current.data.text)
        assertTrue(y.beginSend(y.version))
        y.endSend(y.version)
    }

    private fun open(path: File): DraftEditor {
        // Actual bytes on disk through the production decoding/opening path;
        // the JVM substitutes only the AtomicFile primitive with a test file.
        val cell = DraftRecord.open(immediate, { if (path.exists()) path.readBytes() else null }) {
            if (it == DraftData()) path.delete() else path.writeBytes(DraftRecord.encode(it))
        }
        return DraftEditor(cell) { true }
    }

    @Test fun malformedUnknownKeyIsNotAnEmptyReadableDraftAndCannotBeOverwritten() {
        val path = folder.newFile("draft")
        val raw = """{"texu":"原稿"}""".toByteArray(Charsets.UTF_8)
        path.writeBytes(raw)
        val editor = open(path)
        assertTrue(editor.failure.value)
        assertFalse(editor.change(DraftData("new edit", listOf("member"))))
        assertFalse(editor.beginSend(editor.version))
        assertArrayEquals(raw, path.readBytes())
        assertTrue(open(path).failure.value)
    }

    @Test fun validSparseV1OpensIncludingMissingNullableFieldsAndUpdates() = runBlocking {
        val path = folder.newFile("v1")
        for ((raw, expected) in listOf(
            """{"text":"原稿"}""" to DraftData("原稿"),
            """{"recipient":"member"}""" to DraftData(recipients = listOf("member")),
            """{"text":"a","recipient":"m1"}""" to DraftData("a", listOf("m1")),
            """{"recipients":[],"recipient":"m1"}""" to DraftData(),
            """{"text":"原稿","recipient":null,"quote":null}""" to DraftData("原稿"),
            """{"quote":null}""" to DraftData(),
            """{"recipient":null}""" to DraftData(),
            "{}" to DraftData(),
        )) {
            path.writeText(raw, Charsets.UTF_8)
            val editor = open(path)
            assertFalse("valid v1 record refused: $raw", editor.failure.value)
            assertEquals(raw, expected, editor.version.data)
            assertTrue("valid record cannot be edited: $raw", editor.change(DraftData("updated", listOf("m"))))
            assertTrue("v1 write failed after opening $raw", editor.version.written.await())
            val reopened = open(path)
            assertFalse("updated record unreadable after opening $raw", reopened.failure.value)
            assertEquals(DraftData("updated", listOf("m")), reopened.version.data)
        }
    }

    @Test fun sparseV1WriterUsesOnlyExistingFieldsAndOmitsDefaults() {
        val cases = listOf(
            DraftData() to emptySet<String>(),
            DraftData("原稿") to setOf("text"),
            DraftData(recipients = listOf("member")) to setOf("recipients"),
            DraftData("本文", listOf("m1", "m2")) to setOf("text", "recipients"),
        )
        for ((data, expected) in cases) {
            val bytes = DraftRecord.encode(data)
            val obj = Json.parseToJsonElement(bytes.decodeToString()).jsonObject
            assertEquals(expected, obj.keys)
            assertEquals(data, DraftRecord.decode(bytes))
        }
    }

    @Test fun explicitAllAndInvalidSelectionSurviveTheDraftRoundTrip() {
        // Thread "all" is an empty recipients list plus the explicit marker;
        // without the marker it would restore as the origin-only default.
        val all = DraftData("本文", allSelected = true)
        val allObj = Json.parseToJsonElement(DraftRecord.encode(all).decodeToString()).jsonObject
        assertEquals(setOf("text", "all"), allObj.keys)
        assertEquals(all, DraftRecord.decode(DraftRecord.encode(all)))
        // A disappeared explicit selection stays marked invalid, and legacy
        // single-recipient drafts decode as plain explicit selections.
        val invalid = DraftData("本文", listOf("gone"), recipientsInvalid = true)
        assertEquals(invalid, DraftRecord.decode(DraftRecord.encode(invalid)))
        assertEquals(DraftData(recipients = listOf("member")),
            DraftRecord.decode("""{"recipient":"member"}""".toByteArray(Charsets.UTF_8)))
        assertEquals(DraftData("本文", allSelected = true),
            DraftRecord.decode("""{"text":"本文","all":true}""".toByteArray(Charsets.UTF_8)))
    }

    @Test fun malformedKnownFieldTypesAndUnknownFieldAlongsideTextCannotBeOverwritten() {
        val path = folder.newFile("wrong-shapes")
        for ((raw, field) in listOf(
            """{"text":"original","texu":"typo"}""" to "Unknown v1 draft field",
            """{"text":null}""" to "text",
            """{"text":42}""" to "text",
            """{"recipient":true}""" to "recipient",
            """{"recipients":"m1"}""" to "recipients",
            """{"recipients":null,"recipient":"m1"}""" to "recipients",
            """{"recipients":["m1",42]}""" to "recipients",
            """{"recipients":[null]}""" to "recipients",
            """{"quote":"not an object"}""" to "quote",
            """[]""" to "object",
        )) {
            val bytes = raw.toByteArray(Charsets.UTF_8)
            // The actual codec must reject the specified field or top-level shape,
            // not accidentally fail before any schema validation.
            try {
                DraftRecord.decode(bytes)
                fail("accepted malformed v1 record: $raw")
            } catch (e: SerializationException) {
                assertTrue("unexpected codec rejection: ${e.message}", e.message.orEmpty().contains(field))
            }
            path.writeBytes(bytes)
            val editor = open(path)
            assertTrue(editor.failure.value)
            assertFalse(editor.change(DraftData("replacement")))
            assertFalse(editor.beginSend(editor.version))
            assertArrayEquals(bytes, path.readBytes())
        }
    }

    @Test fun currentV1QuoteRoundTripsTheSameReader() = runBlocking {
        val path = folder.newFile("quote")
        val quote = Message("quote", "conversation", null, 1L, 1L, "ai_member", "member",
            "source", "completed", null, created_at = "", updated_at = "", quote_message_id = null)
        val saved = DraftData("reply", listOf("member"), quote)
        val bytes = DraftRecord.encode(saved)
        val outer = Json.parseToJsonElement(bytes.decodeToString()).jsonObject
        assertEquals(setOf("text", "recipients", "quote"), outer.keys)
        assertEquals(Json.encodeToJsonElement(Message.serializer(), quote), outer["quote"])
        path.writeBytes(bytes)
        val editor = open(path)
        assertFalse(editor.failure.value)
        assertEquals(saved, editor.version.data)
        assertTrue(editor.change(saved.copy(text = "edited")))
        assertTrue(editor.version.written.await())
        val reopened = open(path)
        assertFalse(reopened.failure.value)
        assertEquals(saved.copy(text = "edited"), reopened.version.data)
    }

    @Test fun unknownNestedQuoteFieldIsNotSilentlyIgnored() {
        val path = folder.newFile("nested-unknown")
        val quote = Message("quote", "conversation", null, 1L, 1L, "ai_member", "member",
            "source", "completed", null, created_at = "", updated_at = "", quote_message_id = null)
        val outer = Json.parseToJsonElement(DraftRecord.encode(DraftData("reply", listOf("member"), quote)).decodeToString())
            .jsonObject
        val nested = JsonObject(outer.getValue("quote").jsonObject + ("bad_field" to JsonPrimitive("typo")))
        val raw = Json.encodeToString(JsonObject.serializer(), JsonObject(outer + ("quote" to nested)))
            .toByteArray(Charsets.UTF_8)
        path.writeBytes(raw)
        val editor = open(path)
        assertTrue(editor.failure.value)
        assertFalse(editor.change(DraftData("replacement")))
        assertArrayEquals(raw, path.readBytes())
    }

    @Test fun richQuoteFromTheV1DtoCodecRetainsEverySnapshotField() {
        val path = folder.newFile("rich-quote")
        val quote = Message("quote", "conversation", "project", 7L, 3L, "ai_member", "member",
            "line 1\nline 2", "completed", "job",
            structured_actions_json = """{"kind":"note"}""",
            public_steps = PublicSteps(1, listOf(PublicStep("step", "detail")), true),
            created_at = "old", updated_at = "new", quote_message_id = "origin")
        val saved = DraftData("reply", listOf("member"), quote)
        // Simulate an existing v1 file with the original DTO serializer and the
        // original envelope keys, not just an encode/decode pair that both dropped fields.
        val oldShape = JsonObject(mapOf(
            "text" to JsonPrimitive(saved.text),
            "recipient" to JsonPrimitive("member"),
            "quote" to Json.encodeToJsonElement(Message.serializer(), quote),
        ))
        path.writeBytes(Json.encodeToString(JsonObject.serializer(), oldShape).toByteArray(Charsets.UTF_8))
        val editor = open(path)
        assertFalse(editor.failure.value)
        assertEquals(saved, editor.version.data)
        val migrated = JsonObject((oldShape - "recipient") +
            ("recipients" to JsonArray(listOf(JsonPrimitive("member")))))
        assertEquals(migrated, Json.parseToJsonElement(DraftRecord.encode(saved).decodeToString()))
    }

    @Test fun equalDraftDoesNotAdvanceUuidOrEscapeReservationButRealAbaDoes() = runBlocking {
        val a = DraftData("old", listOf("B"))
        val writes = mutableListOf<DraftData>()
        val cell = DraftCell(a, true, immediate) { writes += it }
        val x = DraftEditor(cell) { true }
        val y = DraftEditor(cell) { true }
        val v = x.version
        assertTrue(x.beginSend(v))
        assertTrue(y.change(a.copy()))
        assertSame(v, y.version)
        assertSame(v, cell.current)
        assertTrue(writes.isEmpty())
        assertFalse(y.beginSend(y.version))
        assertTrue(checkNotNull(x.clearAccepted(v)).written.await())
        x.endSend(v)
        assertTrue(y.adoptAcceptedClear())
        assertEquals(DraftData(), y.version.data)
        assertEquals(listOf(DraftData()), writes)

        // Comparison is to the current generation, not an earlier equal value.
        assertTrue(y.change(a))
        val a1 = y.version
        val stale = DraftEditor(cell) { true }
        assertTrue(y.change(a.copy(text = "different")))
        assertTrue(y.change(a))
        val a2 = y.version
        assertNotEquals(a1.id, a2.id)
        assertFalse(stale.change(a)) // equal contents do not grant stale editor ownership
        assertNull(stale.clearAccepted(a1))
        assertSame(a2, cell.current)
    }

    @Test fun equalPendingWriteIsNotDuplicatedAndEqualFailedWriteRetriesSameIdentity() = runBlocking {
        var disk = DraftData("old", listOf("B"))
        var fail = true
        val pending = mutableListOf<Runnable>()
        var writes = 0
        val cell = DraftCell(disk, true, Executor { pending.add(it) }) {
            writes++
            if (fail) throw IOException("local write rejected")
            disk = it
        }
        val x = DraftEditor(cell) { true }
        val target = DraftData("new", listOf("B"))
        assertTrue(x.change(target))
        val v = x.version
        assertTrue(x.change(target))
        assertSame(v, x.version)
        assertEquals(1, pending.size)
        pending.removeAt(0).run()
        assertFalse(v.written.await())
        assertTrue(x.failure.value)
        assertEquals("old", disk.text)

        val y = DraftEditor(cell) { true }
        val clock = ThreadDraftEdits()
        val selected = ThreadState(draft = "new", recipientIds = listOf("B"))
        assertTrue(x.beginSend(v))
        fail = false
        assertTrue(clock.change(selected, selected, y))
        assertEquals(0L, clock.count)
        val retry = y.version
        assertEquals(v.id, retry.id)
        assertNotSame(v.written, retry.written)
        assertNull(retry.acceptedFrom)
        assertFalse(y.beginSend(retry))
        assertEquals(1, pending.size)
        pending.removeAt(0).run()
        assertTrue(retry.written.await())
        assertFalse(y.failure.value)
        assertEquals(target, disk)
        assertEquals(2, writes)

        // A failed acceptance deletion is also retryable at the same empty
        // successor and retains the direct acceptedFrom link.
        fail = true
        val cleared = checkNotNull(x.clearAccepted(v))
        x.endSend(v)
        pending.removeAt(0).run()
        assertFalse(cleared.written.await())
        assertTrue(y.adoptAcceptedClear())
        assertEquals(v.id, y.version.acceptedFrom)
        fail = false
        assertTrue(y.change(DraftData()))
        val deleteRetry = y.version
        assertEquals(cleared.id, deleteRetry.id)
        assertEquals(v.id, deleteRetry.acceptedFrom)
        pending.removeAt(0).run()
        assertTrue(deleteRetry.written.await())
        assertEquals(DraftData(), disk)
    }

    @Test fun equalChooseThroughLiveThreadEditPathDoesNotAdvanceCountOrRequeueOldDraft() = runBlocking {
        val initial = DraftData("old", listOf("B"))
        var disk = initial
        val cell = DraftCell(disk, true, immediate) { disk = it }
        val x = DraftEditor(cell) { true }
        val y = DraftEditor(cell) { true }
        val xEdits = ThreadDraftEdits()
        val yEdits = ThreadDraftEdits()
        val root = Message("root", "parent", null, 1L, 1L, "ai_member", "B",
            "origin", "completed", null, created_at = "", updated_at = "", quote_message_id = null)
        val ready = ThreadState(root = root, threadId = "thread", members = listOf(
            ThreadMember("B", "B", false), ThreadMember("C", "C", false)),
            draft = initial.text, recipientIds = initial.recipients, ready = true)
        val v = x.version
        val atSend = xEdits.count
        val permit = CompletableDeferred<Unit>()
        val enqueues = mutableListOf<DraftData>()
        val first = launch(start = CoroutineStart.UNDISPATCHED) {
            val outcome = checkNotNull(ready.enqueueDraft(x, v, { xEdits.count == atSend }) { text, target ->
                enqueues += DraftData(text, target)
                permit.await()
            })
            assertTrue(outcome.sameEdit)
            assertTrue(checkNotNull(outcome.cleared).written.await())
        }
        assertEquals(listOf(initial), enqueues)
        // Both the original in-flight screen and a separately opened one use
        // the exact pick + edit-clock operations invoked by ThreadHolder.choose.
        val sending = ready.copy(sending = true)
        val sameX = checkNotNull(checkNotNull(sending.toggleDraftRecipient("C")).toggleDraftRecipient("C"))
        assertTrue(xEdits.change(sending, sameX, x))
        val sameY = checkNotNull(checkNotNull(ready.toggleDraftRecipient("C")).toggleDraftRecipient("C"))
        assertTrue(yEdits.change(ready, sameY, y))
        assertEquals(0L, xEdits.count)
        assertEquals(0L, yEdits.count)
        assertEquals(v.id, x.version.id)
        assertEquals(v.id, y.version.id)
        assertNull(sameY.enqueueDraft(y, y.version, { true }) { _, _ -> error("duplicate enqueue") })
        permit.complete(Unit)
        first.join()
        val blank = checkNotNull(sameY.adoptAcceptedDraft(y))
        assertFalse(blank.canSend)
        assertEquals("", blank.draft)
        assertEquals(DraftData(), disk)
        assertEquals(listOf(initial), enqueues)

        // Real explicit recipient and body operations after acceptance still work.
        val chosen = checkNotNull(checkNotNull(blank.toggleDraftRecipient("B")).toggleDraftRecipient("C"))
        assertTrue(yEdits.change(blank, chosen, y))
        assertEquals(1L, yEdits.count)
        assertEquals(DraftData(recipients = listOf("C")), disk)
        val newScreen = chosen.copy(draft = "new")
        assertTrue(yEdits.change(chosen, newScreen, y))
        assertEquals(2L, yEdits.count)
        val reopen = DraftEditor(cell) { true }
        assertEquals(DraftData("new", listOf("C")), reopen.version.data)
        val nextAcceptance = checkNotNull(newScreen.enqueueDraft(reopen, reopen.version, { true }) { text, target ->
            enqueues += DraftData(text, target)
        })
        assertTrue(checkNotNull(nextAcceptance.cleared).written.await())
        assertEquals(listOf(initial, DraftData("new", listOf("C"))), enqueues)
        assertEquals(DraftData(), disk)
    }

    @Test fun threadEditClockTracksInitialExplicitTargetAndRealAbaEvenWithoutStore() {
        val view = ThreadState(draft = "body", recipientIds = listOf("B"))
        // The UI may display a default target that was never written to disk.
        // Choosing it explicitly then changes the saved value; it is not a no-op.
        var disk = DraftData("body")
        val cell = DraftCell(disk, true, immediate) { disk = it }
        val editor = DraftEditor(cell) { true }
        val clock = ThreadDraftEdits()
        val before = editor.version.id
        assertTrue(clock.change(view, view, editor))
        assertNotEquals(before, editor.version.id)
        assertEquals(1L, clock.count)
        assertEquals(DraftData("body", listOf("B")), disk)
        assertTrue(clock.change(view, view, editor))
        assertEquals(1L, clock.count)
        val atA = editor.version.id
        val b = view.copy(draft = "B")
        assertTrue(clock.change(view, b, editor))
        assertTrue(clock.change(b, view, editor))
        assertEquals(3L, clock.count)
        assertNotEquals(atA, editor.version.id)

        val memoryOnly = ThreadDraftEdits()
        assertTrue(memoryOnly.change(view, view, null))
        assertEquals(0L, memoryOnly.count)
        assertTrue(memoryOnly.change(view, b, null))
        assertTrue(memoryOnly.change(b, view, null))
        assertEquals(2L, memoryOnly.count)
    }

    @Test fun rejectedOtherScreenCasStillCountsActualLocalEditButNotAnEqualCallback() {
        val old = DraftData("old", listOf("B"))
        val cell = DraftCell(old, true, immediate) {}
        val stale = DraftEditor(cell) { true }
        val other = DraftEditor(cell) { true }
        assertTrue(other.change(DraftData("other screen", listOf("B"))))
        val clock = ThreadDraftEdits()
        val shown = ThreadState(draft = "old", recipientIds = listOf("B"))
        assertFalse(clock.change(shown, shown, stale))
        assertEquals(0L, clock.count)
        val changed = shown.copy(draft = "local new text")
        assertFalse(clock.change(shown, changed, stale))
        assertEquals(1L, clock.count)
        assertFalse(clock.change(changed, changed, stale))
        assertEquals(1L, clock.count)
        assertEquals(DraftData("other screen", listOf("B")), cell.current.data)
    }
}
