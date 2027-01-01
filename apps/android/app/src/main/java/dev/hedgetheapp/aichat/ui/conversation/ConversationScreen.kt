package dev.hedgetheapp.aichat.ui.conversation

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.expandVertically
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.StartOffset
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.keyframes
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.findViewTreeLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.core.model.TaskOrganizeProposal
import dev.hedgetheapp.aichat.core.model.applyOrganizationSelection
import dev.hedgetheapp.aichat.core.model.cardApprovalBasis
import dev.hedgetheapp.aichat.core.model.parseTaskOrganizeProposal
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.ui.composer.Composer
import dev.hedgetheapp.aichat.ui.composer.ComposerRecipient
import dev.hedgetheapp.aichat.ui.notes.NoteCandidate
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.tasks.ProposalCard
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatMotion
import dev.hedgetheapp.aichat.ui.theme.rememberReduceMotionEnabled
import java.text.BreakIterator
import java.time.DateTimeException
import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch

/** A conversation row opens its root; resolving the child and sending belong to the thread screen. */
internal class ThreadEntry(private val rootMessageId: String, replyCount: Long?) {
    val label = if (replyCount != null && replyCount > 0L) "返信 " + replyCount + "件" else "返信する"
    val compactLabel: String? = label.takeIf { replyCount != null && replyCount > 0L }
    fun open(onOpenThread: (String) -> Unit) = onOpenThread(rootMessageId)
}

// Read and route by the same stable root ID, not the lazy column position.
internal fun threadEntryFor(rootId: String, countFor: (String) -> Long?) =
    ThreadEntry(rootId, countFor(rootId))

private data class QuoteJumpRequest(val id: String, val serial: Long)

@Composable
fun ConversationScreen(
    services: AppServices, conversationId: String, onAuthExpired: () -> Unit,
    onOpenThread: (rootMessageId: String) -> Unit
) = ConversationScreen(services, conversationId, onAuthExpired, onOpenThread, onOpenBoard = null)

@Composable
fun ConversationScreen(
    services: AppServices, conversationId: String, onAuthExpired: () -> Unit,
    onOpenThread: (rootMessageId: String) -> Unit, onOpenBoard: ((String) -> Unit)?
) = ConversationScreenActions(services, conversationId, onAuthExpired, onOpenThread, onOpenBoard) { _ -> }

@Composable
internal fun ConversationScreenActions(
    services: AppServices, conversationId: String, onAuthExpired: () -> Unit,
    onOpenThread: (rootMessageId: String) -> Unit, onOpenBoard: ((String) -> Unit)?,
    onQuoteReply: (messageId: String) -> Unit
) = key(services, conversationId) {
    val auth by rememberUpdatedState(onAuthExpired)
    val holder = remember { ConversationHolder(conversationId, ConversationServices(services, conversationId)) { auth() } }
    val s by holder.state.collectAsState()
    // Single Quote route. The existing onQuoteReply hook stays an observer of the action;
    // the production wrapper supplies a no-op and only this keyed holder writes the quote state.
    val routeQuoteReply: (String) -> Unit = { messageId ->
        holder.selectQuote(messageId)
        onQuoteReply(messageId)
    }
    var panel by remember { mutableStateOf<ActionPanel?>(null) }
    val selected = findTarget(s.timeline.messages, panel?.id) { it.id }
    LaunchedEffect(panel, selected?.id) {
        if (selected == null) panel = null
    }
    val scope = rememberCoroutineScope()
    // S16: selection, the pending operation (operation_id + selection) and
    // per-item results live in the process-scoped ProposalApplyStore, keyed by
    // message, so they survive card recreation and leaving this screen.
    // A retry after an unknown outcome replays the stored operation; a retry
    // after a typed partial response sends only the unapplied items under a
    // new operation_id (handled inside the store).
    val proposalStore = services.proposalApplyStore
    val proposalStates by proposalStore.states.collectAsState()
    // S16 review (required 3): "today" (Tokyo) for the proposal hint
    // must follow the date across the Tokyo midnight, like TasksScreen:
    // a bare LocalDate.now(...) evaluated during composition never
    // re-runs when the date rolls over while this screen stays open.
    // Re-evaluate on every resume, and wake exactly at the next Tokyo
    // midnight (re-armed on resume, since `delay` does not count
    // deep-sleep time — same reasoning as TasksScreen required 7).
    var todayTokyo by remember {
        mutableStateOf(dev.hedgetheapp.aichat.ui.tasks.todayInTokyo(Instant.now()))
    }
    var todayResumeTick by remember { mutableIntStateOf(0) }
    val todayView = LocalView.current
    DisposableEffect(todayView) {
        val owner = todayView.findViewTreeLifecycleOwner()
        val observer = androidx.lifecycle.LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                todayTokyo = dev.hedgetheapp.aichat.ui.tasks.todayInTokyo(Instant.now())
                todayResumeTick++
            }
        }
        owner?.lifecycle?.addObserver(observer)
        onDispose { owner?.lifecycle?.removeObserver(observer) }
    }
    LaunchedEffect(todayTokyo, todayResumeTick) {
        delay(dev.hedgetheapp.aichat.ui.tasks.nextTokyoMidnightDelayMillis(Instant.now()))
        todayTokyo = dev.hedgetheapp.aichat.ui.tasks.todayInTokyo(Instant.now())
    }
    val applyProposal: (Message, TaskOrganizeProposal) -> Unit = { message, proposal ->
        val storeKey = proposalStore.key(conversationId, message.id)
        // The send runs on the store's process scope (AppServices), not on
        // this screen's scope: leaving the screen mid-send cannot cancel it
        // and strand the card in "applying".
        proposalStore.submit(storeKey, proposal, onAuthExpired = { auth() }) { pending ->
            services.tasksApi.applyOrganization(
                proposalId = message.id,
                expectedListVersion = proposal.base_list_version,
                operationId = pending.operationId,
                selection = applyOrganizationSelection(
                    proposal.add_user_tasks.map { it.item_key } +
                        proposal.delegate_ai_tasks.map { it.item_key } +
                        proposal.reorder_user_tasks.map { it.item_key } +
                        proposal.link_documents.map { it.item_key },
                    pending.selection
                ),
                approvalBasis = cardApprovalBasis(),
            )
        }
    }
    // U-24: `/` note candidates are the notes of this conversation's project.
    // Auxiliary read only; any failure just leaves the feature without candidates.
    var noteCandidates by remember(conversationId) { mutableStateOf<List<NoteCandidate>>(emptyList()) }
    // Required 29 (round 7): the conversation's project, which is the
    // Worker's default for delegate candidates whose project_id is
    // omitted. Round 8 (E29): ADD candidates resolve against the SAME
    // default - the round-7 wiring passed it only to the delegate
    // side, so an omitted add project_id rendered as unknown even in
    // a conversation whose project was known.
    // [conversationProjectKnown] distinguishes "the binding
    // was read" (projectId may then legitimately be null) from "not
    // read yet / unreadable", in which case the card must not assert
    // any affiliation for an omitted project_id.
    var conversationProjectId by remember(conversationId) { mutableStateOf<String?>(null) }
    var conversationProjectKnown by remember(conversationId) { mutableStateOf(false) }
    LaunchedEffect(conversationId) {
        val segment = java.net.URLEncoder.encode(conversationId, "UTF-8").replace("+", "%20")
        val binding = when (val r = services.apiClient.getJson("/api/v1/conversations/" + segment)) {
            is ApiResult.Ok -> confirmationBinding(conversationId, r.value)
            is ApiResult.Err -> null
        }
        if (binding != null) {
            conversationProjectId = binding.projectId
            conversationProjectKnown = true
        }
        val projectId = binding?.projectId
        if (projectId != null) {
            val listed = services.notesApi.listProject(projectId)
            if (listed is ApiResult.Ok) {
                noteCandidates = listed.value.map {
                    NoteCandidate(it.id, it.title, it.is_pinned_context, it.is_favorite)
                }
            }
        }
    }
    val owner = LocalView.current.findViewTreeLifecycleOwner()
    LaunchedEffect(holder, owner, onOpenBoard != null) {
        if (owner != null) owner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            launch { holder.loadMembers() }
            holder.watch(withConfirmation = onOpenBoard != null)
        }
    }
    val list = rememberLazyListState()
    val ordered = remember(s.timeline.messages) { s.timeline.messages.asReversed() }
    val oldest = ordered.lastOrNull()?.id
    val reduced = rememberReduceMotionEnabled()
    val syncUnknown = Operation.SYNC in s.failures
    val arrivals = remember(s.agents.arrivals) { s.agents.arrivals.associateBy { it.messageId } }
    // Display resolution (speaker names, colors, quote sources) uses the
    // display-only directory, so members removed from the roster still show
    // as speakers of their past messages. Sending uses s.recipients only.
    val members = remember(s.recipients, s.displayMembers) {
        s.recipients.associateBy { it.id } + s.displayMembers
    }
    val memberNames = remember(members) { members.mapValues { it.value.name } }
    val loaded = remember(s.timeline.messages) { s.timeline.messages.associateBy { it.id } }
    val latestOrdered by rememberUpdatedState(ordered)
    val latestReduced by rememberUpdatedState(reduced)
    var jumpSerial by remember { mutableStateOf(0L) }
    var jump by remember { mutableStateOf<QuoteJumpRequest?>(null) }
    var flashing by remember { mutableStateOf<QuoteJumpRequest?>(null) }
    val flashAlpha = remember { Animatable(0f) }
    val requestJump: (String) -> Unit = { id ->
        // Never fetch a missing target; verify against the live holder, not a stale click closure.
        if (loadedQuoteSource(holder.state.value.timeline.messages, conversationId, id) != null) {
            jumpSerial += 1
            jump = QuoteJumpRequest(id, jumpSerial)
        }
    }
    LaunchedEffect(jump) {
        val request = jump ?: return@LaunchedEffect
        flashing = null
        flashAlpha.snapTo(0f)
        // Resolve by ID in the latest reverse order; index 0 is the agent tail.
        // Retry only a changed local layout, never an API fetch for the quotation.
        var reached = false
        for (attempt in 0..1) {
            val index = quoteJumpIndex(latestOrdered, conversationId, request.id) ?: break
            if (index >= list.layoutInfo.totalItemsCount) {
                withFrameNanos { }
                continue
            }
            if (latestReduced) list.scrollToItem(index) else list.animateScrollToItem(index)
            reached = list.layoutInfo.visibleItemsInfo.any { it.key == request.id }
            if (reached) break
        }
        if (reached && loadedQuoteSource(holder.state.value.timeline.messages, conversationId, request.id) != null) {
            flashing = request
            flashAlpha.snapTo(1f)
            try {
                if (latestReduced) delay(600L) else flashAlpha.animateTo(0f, tween(600, easing = ChatMotion.Easing))
            } finally {
                if (flashing == request) flashing = null
            }
        }
    }
    // Reverse-layout item 0 is a presentation-only tail; all message keys/order stay unchanged.
    // Translate the previous near-top threshold by one and never count that tail as a message.
    LaunchedEffect(list, oldest, ordered.size, s.initialReady, s.timeline.canLoadOlder) {
        if (oldest != null && s.initialReady && s.timeline.canLoadOlder) {
            snapshotFlow {
                val layout = list.layoutInfo
                layout.visibleItemsInfo.any { messageNearTop(it.index, ordered.size) } &&
                    layout.totalItemsCount == ordered.size + 1
            }.collect { nearTop ->
                if (nearTop && Operation.PAGE !in holder.state.value.failures) holder.older()
            }
        }
    }
    Column(Modifier.fillMaxSize().imePadding()) {
        if (s.syncing || s.paging) LinearProgressIndicator(Modifier.fillMaxWidth())
        for ((op, error) in s.failures) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(error, modifier = Modifier.weight(1f), color = MaterialTheme.colorScheme.error)
                TextButton(onClick = { scope.launch { holder.retry(op) } }) { Text("再試行") }
            }
        }
        val zone = ZoneId.systemDefault()
        LazyColumn(modifier = Modifier.fillMaxWidth().weight(1f), state = list, reverseLayout = true,
            contentPadding = PaddingValues(horizontal = 12.dp)) {
            // One stable auxiliary item (not a Message); it scrolls with the actual newest end.
            item(key = "\u0000au3-agent-tail") {
                AgentTail(s.agents, members, reduced, syncUnknown)
            }
            itemsIndexed(ordered, key = { _, m -> m.id }) { index, message ->
                // Previous in reading order = the older item, not the preceding lazy index.
                val older = ordered.getOrNull(index + 1)
                val here = remember(message, zone) { rowMeta(message, zone) }
                val before = remember(older, zone) { older?.let { rowMeta(it, zone) } }
                val sameDay = here.day != null && here.day == before?.day
                val continuation = sameDay && before != null && (
                    (here.self && before.self) ||
                        (!here.self && !before.self && here.memberId != null && here.memberId == before.memberId)
                    )
                // A date stays part of its first loaded message; no date-only lazy items.
                Column(Modifier.fillMaxWidth()) {
                    if (here.day != null && !sameDay) {
                        DatePill(here.day, Modifier.align(Alignment.CenterHorizontally))
                    } else if (older != null) {
                        Spacer(Modifier.height(if (continuation) 6.dp else 12.dp))
                    }
                    val quote = message.quote_message_id?.let { id ->
                        quotePresentation(id, loaded[id]?.takeIf { it.conversation_id == conversationId }, memberNames)
                    }
                    val proposal = remember(message.structured_actions_json) {
                        parseTaskOrganizeProposal(message.structured_actions_json)
                    }
                    BubbleRow(message, here, here.memberId?.let(members::get), continuation,
                        threadEntryFor(message.id) { id -> s.timeline.replies[id] }, onOpenThread,
                        highlightOwnRow(panel, message.id, here.self),
                        { panel = ActionPanel(message.id) },
                        arrivals[message.id], reduced,
                        quote = quote, quoteColor = palette(quote?.memberId?.let(members::get)?.theme_color).name,
                        onQuoteJump = requestJump,
                        onNoteOpen = { services.noteOpenRequest.value = it },
                        flash = if (flashing?.id == message.id) flashAlpha.value else 0f,
                        proposalContent = proposal?.let { parsed ->
                            {
                                val storeKey = proposalStore.key(conversationId, message.id)
                                val cardState = proposalStates[storeKey]
                                    ?: dev.hedgetheapp.aichat.ui.tasks.ProposalApplyStore.CardState()
                                // Required 9: resolve the NAMES of the
                                // existing tasks / notes this proposal
                                // references by id, so approval targets
                                // are identifiable (a UUIDv7 prefix is
                                // not). Failures simply leave the full-id
                                // fallback in place.
                                var taskTitles by remember(parsed) {
                                    mutableStateOf<Map<String, String>>(emptyMap())
                                }
                                var documentTitles by remember(parsed) {
                                    mutableStateOf<Map<String, String>>(emptyMap())
                                }
                                var taskProjectNames by remember(parsed) {
                                    mutableStateOf<Map<String, String>>(emptyMap())
                                }
                                // Project id -> name, for the ADD /
                                // DELEGATE candidate rows themselves
                                // (required 9, round 5).
                                var proposalProjectNames by remember(parsed) {
                                    mutableStateOf<Map<String, String>>(emptyMap())
                                }
                                // Required 14 (rounds 5-6): the store needs
                                // to know which member ids actually exist
                                // to classify `member_not_available`. ONLY
                                // the completeness-verified directory
                                // (s.displayMembers, and only when its
                                // fetch succeeded completely) may supply
                                // that set. The merged `members` map also
                                // contains the recipient roster — for a
                                // project conversation that is only the
                                // project's active assignments — so using
                                // it judged real members nonexistent when
                                // the directory fetch had failed. While
                                // completeness is unconfirmed the set stays
                                // "unknown" (null).
                                LaunchedEffect(storeKey, s.displayMembers, s.displayMembersComplete) {
                                    proposalStore.updateKnownMembers(
                                        storeKey,
                                        if (s.displayMembersComplete) s.displayMembers.keys else null
                                    )
                                }
                                LaunchedEffect(parsed) {
                                    // Each resolution is independent
                                    // (required 24): one bad reference
                                    // must not stop the rest of the card,
                                    // and an id that cannot even be
                                    // fetched (".", "..", blank) is
                                    // skipped BEFORE any fetch, leaving
                                    // the full-id fallback in place.
                                    runCatching {
                                        (services.tasksApi.dated(parsed.target_date) as? ApiResult.Ok)
                                            ?.let { ok ->
                                                taskTitles = ok.value.tasks.associate { it.id to it.title }
                                                val projectNames =
                                                    (services.projectsApi.list() as? ApiResult.Ok)
                                                        ?.value?.projects?.associate { it.id to it.name }
                                                        ?: emptyMap()
                                                if (projectNames.isNotEmpty()) {
                                                    proposalProjectNames = projectNames
                                                }
                                                taskProjectNames = ok.value.tasks.mapNotNull { task ->
                                                    task.project_id?.let { pid ->
                                                        projectNames[pid]?.let { task.id to it }
                                                    }
                                                }.toMap()
                                            }
                                    }
                                    val docs = mutableMapOf<String, String>()
                                    for (documentId in parsed.link_documents.map { it.document_id }.distinct()) {
                                        if (!dev.hedgetheapp.aichat.ui.notes.isFetchableNoteId(documentId)) continue
                                        runCatching {
                                            (services.notesApi.detail(documentId) as? ApiResult.Ok)
                                                ?.let { docs[documentId] = it.value.title }
                                        }
                                    }
                                    if (docs.isNotEmpty()) documentTitles = docs
                                }
                                ProposalCard(
                                    proposal = parsed,
                                    taskTitles = taskTitles,
                                    documentTitles = documentTitles,
                                    taskProjectNames = taskProjectNames,
                                    projectNames = proposalProjectNames,
                                    memberNames = memberNames,
                                    knownMemberIds = cardState.knownMemberIds,
                                    delegateDefaultProjectId = conversationProjectId,
                                    delegateDefaultProjectKnown = conversationProjectKnown,
                                    addDefaultProjectId = conversationProjectId,
                                    addDefaultProjectKnown = conversationProjectKnown,
                                    selection = proposalStore.effectiveSelection(storeKey, parsed),
                                    onToggle = { itemKey, checked ->
                                        proposalStore.toggle(storeKey, parsed, itemKey, checked)
                                    },
                                    applying = cardState.applying,
                                    appliedKeys = cardState.appliedKeys,
                                    failures = cardState.failures,
                                    pendingSelection = cardState.pending?.selection,
                                    error = cardState.error,
                                    adjusting = cardState.adjusting,
                                    todayIso = todayTokyo.toString(),
                                    onAdjust = { proposalStore.setAdjusting(storeKey, true) },
                                    onApply = { applyProposal(message, parsed) },
                                )
                            }
                        })
                }
            }
        }
        val notice = s.confirmation
        if (onOpenBoard != null && notice != null) {
            ConfirmationBar(notice.count) {
                if (holder.state.value.confirmation == notice) onOpenBoard(notice.projectId)
            }
            Spacer(Modifier.height(6.dp))
        }
        val preview = s.quote?.let { quotePresentation(it.id, it, memberNames) }
        Composer(
            value = s.text, onValueChange = holder::edit, editable = !s.sending,
            recipients = s.recipients.map { ComposerRecipient(it.id, it.name, palette(it.theme_color).avatar) },
            selectedIds = s.recipientIds,
            canPick = s.recipientsReady && s.recipients.isNotEmpty() && !s.sending,
            onToggle = holder::toggleRecipient, onSelectAll = holder::selectAllRecipients,
            sendEnabled = !s.sending && s.text.isNotBlank() && s.recipients.isNotEmpty() && s.recipientsReady,
            sending = s.sending, onSend = { scope.launch { holder.send() } },
            modifier = Modifier.padding(horizontal = 12.dp),
            quotePreview = {
                QuotePreviewBar(preview, palette(preview?.memberId?.let(members::get)?.theme_color).name,
                    reduced, !s.sending, holder::clearQuote)
            },
            noteCandidates = noteCandidates,
        )
    }
    val shown = panel
    if (shown != null && selected != null) {
        val context = androidx.compose.ui.platform.LocalContext.current
        key(shown.id, shown.selecting) {
            MessageActionSheet(shown.selecting, selected.content_md,
                dismiss = { if (panel == shown) panel = null },
                choose = choose@{ action ->
                    if (panel != shown) return@choose
                    val current = findTarget(holder.state.value.timeline.messages, shown.id) { it.id }
                    if (current == null) { panel = null; return@choose }
                    panel = nextPanel(shown, action)
                    when (action) {
                        MessageAction.Quote -> routeQuoteReply(current.id)
                        MessageAction.Thread -> threadEntryFor(current.id) { id -> holder.state.value.timeline.replies[id] }
                            .open(onOpenThread)
                        MessageAction.Copy -> copyWholeMessage(context, current.content_md)
                        MessageAction.Select -> Unit
                    }
                })
        }
    }
}

@Composable
internal fun QuotePreviewBar(quote: QuotePresentation?, color: Color, reduced: Boolean,
    editable: Boolean, clear: () -> Unit) {
    // Retain the *visual* content through the 100ms exit. The holder has already cleared the quote.
    var previous by remember { mutableStateOf<Pair<QuotePresentation, Color>?>(null) }
    val visible = remember { androidx.compose.animation.core.MutableTransitionState(false) }
    visible.targetState = quote != null
    SideEffect { if (quote != null) previous = quote to color }
    LaunchedEffect(visible.isIdle, visible.currentState, quote) {
        if (visible.isIdle && !visible.currentState && quote == null) previous = null
    }
    val shown = quote?.let { it to color } ?: previous
    AnimatedVisibility(visibleState = visible,
        enter = if (reduced) EnterTransition.None else expandVertically(
            animationSpec = tween(140, easing = ChatMotion.Easing), expandFrom = Alignment.Bottom),
        exit = if (reduced) ExitTransition.None else shrinkVertically(
            animationSpec = tween(100, easing = ChatMotion.Easing), shrinkTowards = Alignment.Bottom)) {
        shown?.let { (item, ink) ->
            QuoteCard(item, ink, preview = true, clearEnabled = editable && quote != null,
                clear = clear, jump = {}, modifier = Modifier.fillMaxWidth())
        }
    }
}

@Composable
internal fun QuoteCard(quote: QuotePresentation, lineColor: Color, preview: Boolean,
    modifier: Modifier = Modifier, clearEnabled: Boolean = false, clear: () -> Unit = {}, jump: () -> Unit = {}) {
    // Unavailable source still has a block, but no click action and no fabricated speaker/body.
    val action = if (!preview && quote.loaded) Modifier.clickable(role = Role.Button,
        onClickLabel = "引用元へ移動", onClick = jump) else Modifier
    Surface(modifier.then(action), color = Color.White.copy(alpha = if (preview) 0.85f else 0.72f),
        shape = RoundedCornerShape(if (preview) 10.dp else 8.dp), contentColor = ChatColor.Foreground) {
        Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min).padding(8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.width(2.5.dp).fillMaxHeight().background(lineColor, RoundedCornerShape(2.dp)))
            Spacer(Modifier.width(8.dp))
            Column(Modifier.weight(1f)) {
                val title = if (!quote.loaded) quote.speaker else if (preview) "↩ ${quote.speaker} の発言を引用"
                    else "↩ ${quote.speaker} を引用"
                Text(title, color = lineColor, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(quote.excerpt, fontSize = 12.sp, maxLines = 1, softWrap = false,
                    overflow = TextOverflow.Ellipsis)
            }
            if (preview) TextButton(onClick = clear, enabled = clearEnabled,
                modifier = Modifier.size(48.dp).semantics { contentDescription = "引用を解除" },
                contentPadding = PaddingValues(0.dp)) { Text("×", fontSize = 20.sp) }
        }
    }
}

@Composable
private fun ConfirmationBar(count: Long, open: () -> Unit) {
    Surface(modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp),
        shape = RoundedCornerShape(10.dp), color = Color(0xFFFEF7E0),
        border = BorderStroke(1.dp, Color(0xFFFCD34D))) {
        Box(Modifier.fillMaxWidth().clickable(role = Role.Button, onClickLabel = "ボードを開く", onClick = open)
            .padding(horizontal = 12.dp, vertical = 6.dp), contentAlignment = Alignment.CenterEnd) {
            Text("● 確認：${count}件 ›", color = Color(0xFFB06000), fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold, maxLines = 1, softWrap = false,
                overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun AgentTail(visuals: AgentVisuals, members: Map<String, Member>, reduced: Boolean, syncUnknown: Boolean) {
    val activeIds = visuals.active.mapTo(hashSetOf()) { it.id }
    Column(Modifier.fillMaxWidth()) {
        visuals.arrivals.forEach { arrival ->
            val row = arrival.retiring
            if (row != null && row.id !in activeIds) key("retire", arrival.messageId) {
                RetiringAgent(row, row.memberId?.let(members::get), arrival, reduced)
            }
        }
        visuals.active.forEach { row ->
            key("active", row.id) {
                AgentDisplay(row, row.memberId?.let(members::get), reduced, syncUnknown)
            }
        }
    }
}

@Composable
private fun RetiringAgent(row: AgentRow, member: Member?, arrival: AgentArrival, reduced: Boolean) {
    if (reduced) return
    val remaining = remember(arrival) {
        (ChatMotion.CloseMillis - (monotonicMillis() - arrival.atMillis)).coerceIn(0L, ChatMotion.CloseMillis.toLong()).toInt()
    }
    if (remaining <= 0) return
    val visible = remember(arrival) { androidx.compose.animation.core.MutableTransitionState(true).apply { targetState = false } }
    AnimatedVisibility(visibleState = visible, enter = EnterTransition.None,
        exit = shrinkVertically(animationSpec = tween(remaining, easing = ChatMotion.Easing),
            shrinkTowards = Alignment.Top) + fadeOut(tween(remaining, easing = ChatMotion.Easing))) {
        AgentDisplay(row, member, reduced = true, syncUnknown = false)
    }
}

@Composable
private fun AgentDisplay(row: AgentRow, member: Member?, reduced: Boolean, syncUnknown: Boolean) {
    val name = member?.name?.takeIf { it.isNotBlank() } ?: "担当未確認"
    val ink = palette(member?.theme_color)
    if (row.kind == AgentKind.Waiting) {
        Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.Top) {
            Surface(Modifier.size(28.dp), shape = CircleShape, color = ink.avatar, contentColor = ink.name) {
                Box(contentAlignment = Alignment.Center) {
                    Text(remember(name) { initial(name) }, fontSize = 12.5.sp,
                        fontWeight = FontWeight.SemiBold, maxLines = 1)
                }
            }
            Spacer(Modifier.width(6.dp))
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(name, Modifier.weight(1f, fill = false), color = ink.name, fontSize = 12.5.sp,
                        fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Spacer(Modifier.width(6.dp))
                    if (!syncUnknown && !row.cancelRequested) {
                        WaitingDots(ink.name, reduced)
                        Spacer(Modifier.width(6.dp))
                    }
                    Text(if (syncUnknown) "状態を確認できません" else row.label,
                        fontSize = 11.5.sp, lineHeight = 15.sp, color = ChatColor.SubtleForeground,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                if (!syncUnknown && !row.cancelRequested && row.summary != null) {
                    LiveSummary(row.summary, reduced)
                }
            }
        }
    } else if (row.kind == AgentKind.Running) {
        RunningAgentBar(row, name, syncUnknown)
    }
}

@Composable
private fun LiveSummary(summary: String, reduced: Boolean) {
    // Single line only. A summary change fades the new string, never expands a second row.
    val opacity = remember(summary, reduced) { Animatable(if (reduced) 1f else 0f) }
    LaunchedEffect(opacity, reduced) {
        if (!reduced) opacity.animateTo(1f, tween(ChatMotion.OpenMillis, easing = ChatMotion.Easing))
    }
    Text(summary, Modifier.fillMaxWidth().padding(top = 3.dp).graphicsLayer { alpha = opacity.value },
        color = ChatColor.SubtleForeground, fontSize = 12.5.sp, lineHeight = 18.sp,
        maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
}

private val waitingEase = CubicBezierEasing(0.42f, 0f, 0.58f, 1f)

@Composable
private fun WaitingDots(color: Color, reduced: Boolean) {
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.height(12.dp)) {
        if (reduced) repeat(3) { Box(Modifier.size(5.5.dp).background(color, CircleShape)) }
        else {
            val motion = rememberInfiniteTransition()
            repeat(3) { index ->
                val offset by motion.animateFloat(0f, 0f, animationSpec = infiniteRepeatable(
                    animation = keyframes {
                        durationMillis = 1400
                        0f at 0 using waitingEase
                        -3f at 700 using waitingEase
                        0f at 1400
                    }, initialStartOffset = StartOffset(index * 160)))
                Box(Modifier.graphicsLayer { translationY = offset.dp.toPx() }
                    .size(5.5.dp).background(color, CircleShape))
            }
        }
    }
}

private fun isoMillis(value: String?): Long? = try { value?.let { Instant.parse(it).toEpochMilli() } }
    catch (_: DateTimeException) { null }

private fun elapsedLabel(start: Long, now: Long): String {
    val seconds = ((now - start).coerceAtLeast(0L)) / 1000L
    val h = seconds / 3600
    val m = seconds / 60 % 60
    val s = seconds % 60
    return if (h > 0) String.format(Locale.ROOT, "%d:%02d:%02d", h, m, s)
        else String.format(Locale.ROOT, "%d:%02d", m, s)
}

@Composable
private fun RunningAgentBar(row: AgentRow, name: String, syncUnknown: Boolean) {
    val start = remember(row.startedAt) { isoMillis(row.startedAt) }
    val end = remember(row.endedAt) { isoMillis(row.endedAt) }
    var now by remember(row.id, start) { mutableStateOf(System.currentTimeMillis()) }
    val owner = LocalView.current.findViewTreeLifecycleOwner()
    LaunchedEffect(row.id, start, row.endedAt, syncUnknown, owner) {
        if (start != null && row.endedAt == null && !syncUnknown && owner != null) {
            owner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
                while (true) { now = System.currentTimeMillis(); delay(1000) }
            }
        }
    }
    Surface(modifier = Modifier.fillMaxWidth().padding(vertical = 3.dp),
        shape = RoundedCornerShape(8.dp), color = ChatColor.StateWorkingBackground) {
        Row(Modifier.padding(horizontal = 10.dp, vertical = 7.dp), verticalAlignment = Alignment.Top) {
            Box(Modifier.padding(top = 5.dp).size(6.dp).background(ChatColor.StateWorkingForeground, CircleShape))
            Spacer(Modifier.width(6.dp))
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(runningBarHeading(row, name, syncUnknown), Modifier.weight(1f), fontSize = 12.5.sp,
                        color = ChatColor.StateWorkingForeground, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (start != null && !syncUnknown && (row.endedAt == null || end != null) &&
                        (end ?: now) >= start) {
                        Spacer(Modifier.width(6.dp))
                        Text(elapsedLabel(start, end ?: now), fontSize = 12.5.sp, fontFamily = FontFamily.Monospace,
                            color = ChatColor.StateWorkingForeground, maxLines = 1, softWrap = false)
                    }
                }
                if (!syncUnknown && !row.cancelRequested) {
                    row.summary?.let {
                        Text("いま：$it", fontSize = 11.5.sp, color = ChatColor.MutedForeground,
                            maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
                    }
                    row.step?.let {
                        Text("ステップ $it", fontSize = 11.5.sp, color = ChatColor.MutedForeground,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
            // Stop stays in Board; there is no verified conversation-level write-guard route.
        }
    }
}

@Composable
private fun arrivalProgress(arrival: AgentArrival?, reduced: Boolean): Float {
    if (arrival == null || reduced) return 1f
    val initial = remember(arrival) {
        ((monotonicMillis() - arrival.atMillis).toFloat() / AGENT_ENTER_MILLIS).coerceIn(0f, 1f)
    }
    val progress = remember(arrival) { Animatable(initial) }
    LaunchedEffect(arrival, progress) {
        val duration = ((1f - progress.value) * AGENT_ENTER_MILLIS).toInt()
        if (duration > 0) progress.animateTo(1f, tween(duration, easing = LinearEasing))
        else progress.snapTo(1f)
    }
    return progress.value
}

private data class RowMeta(val self: Boolean, val memberId: String?, val day: LocalDate?, val time: String?)
private val clockFormat = DateTimeFormatter.ofPattern("HH:mm", Locale.ROOT)
private val dayFormat = DateTimeFormatter.ofPattern("uuuu年M月d日（E）", Locale.JAPANESE)

private fun JsonObject.stringField(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }

private fun rowMeta(message: Message, zone: ZoneId): RowMeta {
    // Use the same Message serializer as the history page. Missing wire metadata stays unknown.
    val wire = Json.encodeToJsonElement(message) as? JsonObject
    val self = message.sender_type == "user"
    val memberId = if (self) null else {
        wire?.stringField("sender_member_id")
            ?: if (message.sender_type == "member" || message.sender_type == "ai") wire?.stringField("sender_id") else null
    }
    val local = wire?.stringField("created_at")?.let {
        try { OffsetDateTime.parse(it).atZoneSameInstant(zone) } catch (_: DateTimeException) { null }
    }
    return RowMeta(self, memberId, local?.toLocalDate(), local?.format(clockFormat))
}

private data class Ink(val name: Color, val avatar: Color, val bubble: Color)
private val neutral = Ink(ChatColor.SubtleForeground, ChatColor.SurfaceSubtle, ChatColor.SurfaceSubtle)
private fun palette(value: MemberColor?): Ink = when ((value as? MemberColor.UnverifiedKey)?.key?.lowercase(Locale.ROOT)) {
    "blue", "#1967d2" -> Ink(ChatColor.MemberBlue, ChatColor.MemberBlueSoft, ChatColor.MemberBlueBubble)
    "green", "#137333" -> Ink(ChatColor.MemberGreen, ChatColor.MemberGreenSoft, ChatColor.MemberGreenBubble)
    "purple", "#7627bb" -> Ink(ChatColor.MemberPurple, ChatColor.MemberPurpleSoft, ChatColor.MemberPurpleBubble)
    "amber", "#b06000" -> Ink(ChatColor.MemberAmber, ChatColor.MemberAmberSoft, ChatColor.MemberAmberBubble)
    "rose", "#c5221f" -> Ink(ChatColor.MemberRose, ChatColor.MemberRoseSoft, ChatColor.MemberRoseBubble)
    else -> neutral
}

private fun initial(name: String?): String {
    val label = name?.trim()?.takeIf { it.isNotEmpty() } ?: return "?"
    val chars = BreakIterator.getCharacterInstance(Locale.JAPANESE)
    chars.setText(label)
    return label.substring(0, chars.next())
}

@Composable
private fun DatePill(day: LocalDate, modifier: Modifier) {
    Surface(modifier.padding(top = 14.dp, bottom = 10.dp), shape = CircleShape,
        color = ChatColor.SurfaceSubtle, contentColor = ChatColor.SubtleForeground) {
        Text(day.format(dayFormat), Modifier.padding(horizontal = 12.dp, vertical = 3.dp),
            fontSize = 11.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium)
    }
}

private val selfShape = RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp, bottomEnd = 4.dp, bottomStart = 16.dp)
private val memberShape = RoundedCornerShape(topStart = 4.dp, topEnd = 16.dp, bottomEnd = 16.dp, bottomStart = 16.dp)

@Composable
private fun BubbleRow(message: Message, meta: RowMeta, member: Member?, continuation: Boolean,
    entry: ThreadEntry, onOpenThread: (String) -> Unit,
    highlighted: Boolean, openActions: () -> Unit,
    arrival: AgentArrival? = null, reduced: Boolean = true,
    quote: QuotePresentation?, quoteColor: Color, onQuoteJump: (String) -> Unit,
    onNoteOpen: (String) -> Unit, flash: Float = 0f,
    proposalContent: (@Composable () -> Unit)? = null) {
    val ink = palette(member?.theme_color)
    val name = member?.name?.takeIf { it.isNotBlank() }
    val appear = ChatMotion.Easing.transform(arrivalProgress(if (meta.self) null else arrival, reduced))
    // The date pill and its spacer belong to the parent; avatar, label, clock and bubble move together.
    val entrance = if (arrival == null || reduced || meta.self || appear >= 1f) Modifier else
        Modifier.graphicsLayer { alpha = appear; translationY = (4f * (1f - appear)).dp.toPx() }
    val emphasis = when {
        highlighted -> Color(0xFFE8F0FE)
        flash > 0f -> Color(0xFFE8F0FE).copy(alpha = flash.coerceIn(0f, 1f))
        else -> Color.Transparent
    }
    BoxWithConstraints(Modifier.fillMaxWidth().then(entrance).background(emphasis)) {
        val cap = maxWidth * 0.82f
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
            if (!meta.self) {
                if (continuation) Spacer(Modifier.size(28.dp))
                else Surface(Modifier.size(28.dp), shape = CircleShape, color = ink.avatar, contentColor = ink.name) {
                    Box(contentAlignment = Alignment.Center) {
                        Text(remember(name) { initial(name) }, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold,
                            maxLines = 1)
                    }
                }
                Spacer(Modifier.width(6.dp))
            }
            Column(Modifier.weight(1f), horizontalAlignment = if (meta.self) Alignment.End else Alignment.Start) {
                if (!meta.self && !continuation) {
                    SpeakerLabel(name ?: "話者不明", member?.role_title?.takeIf { it.isNotBlank() }, ink.name)
                }
                Row(Modifier.fillMaxWidth(),
                    horizontalArrangement = if (meta.self) Arrangement.End else Arrangement.Start,
                    verticalAlignment = Alignment.Bottom) {
                    if (meta.self && meta.time != null) {
                        ClockLabel(meta.time)
                        Spacer(Modifier.width(7.dp))
                    }
                    // Non-weighted clock and gaps are measured first; never sacrifice them for wide code.
                    Box(Modifier.weight(1f, fill = false)) {
                        BubbleSurface(message.id, message.content_md, meta.self, ink, cap, entry, onOpenThread, openActions,
                            quote, quoteColor, onQuoteJump, onNoteOpen, proposalContent)
                    }
                    if (!meta.self && meta.time != null) {
                        Spacer(Modifier.width(7.dp))
                        ClockLabel(meta.time)
                    }
                }
            }
        }
    }
}

@Composable
private fun SpeakerLabel(name: String, role: String?, color: Color) {
    Text(buildAnnotatedString {
        pushStyle(SpanStyle(color = color, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold))
        append(name)
        pop()
        if (role != null) {
            append("  ")
            pushStyle(SpanStyle(color = ChatColor.SubtleForeground, fontSize = 11.sp))
            append(role)
            pop()
        }
    }, modifier = Modifier.padding(bottom = 2.dp), maxLines = 1, overflow = TextOverflow.Ellipsis)
}

@Composable
private fun ClockLabel(time: String) {
    Text(time, color = ChatColor.SubtleForeground, fontFamily = FontFamily.Monospace, fontSize = 11.sp,
        maxLines = 1, softWrap = false)
}

@Composable
private fun BubbleSurface(id: String, body: String, self: Boolean, ink: Ink, cap: Dp, entry: ThreadEntry,
    onOpenThread: (String) -> Unit, openActions: () -> Unit,
    quote: QuotePresentation?, quoteColor: Color, onQuoteJump: (String) -> Unit,
    onNoteOpen: (String) -> Unit, proposalContent: (@Composable () -> Unit)? = null) {
    // The row owns M-02 / menu / jump highlighting; the normal bubble color is unchanged.
    Surface(modifier = Modifier.widthIn(max = cap).bubbleHold(id, openActions),
        shape = if (self) selfShape else memberShape,
        color = if (self) ChatColor.SelfMessageBg else ink.bubble, contentColor = ChatColor.Foreground) {
        Column(Modifier.padding(horizontal = 13.dp, vertical = 9.dp)) {
            if (quote != null) {
                QuoteCard(quote, quoteColor, preview = false, jump = { onQuoteJump(quote.id) })
                Spacer(Modifier.height(6.dp))
            }
            MessageBody(body, onNoteOpen)
            proposalContent?.let { content ->
                Spacer(Modifier.height(6.dp))
                content()
            }
            entry.compactLabel?.let { label ->
                Spacer(Modifier.height(3.dp))
                Surface(shape = CircleShape, color = ChatColor.SurfaceSubtle,
                    contentColor = ChatColor.SubtleForeground) {
                    Text(label, Modifier.clickable(role = Role.Button) { entry.open(onOpenThread) }
                        .padding(horizontal = 8.dp, vertical = 3.dp),
                        fontSize = 11.sp, lineHeight = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}
