package dev.hedgetheapp.aichat.ui.frame

import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.ui.conversation.Assignment
import dev.hedgetheapp.aichat.ui.conversation.Member
import dev.hedgetheapp.aichat.ui.conversation.MembersApi
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.session.AppServices
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlin.math.roundToInt

private data class SheetData(
    val assignments: List<Assignment>,
    val directory: List<Member>,
    val projectName: String?,
)

/**
 * U-23 R4 必須17: 編成の書き込み中はシートを閉じられない。閉じる操作が
 * 保存完了より先に会話側の再取得を発火すると、変更前の一覧が
 * 「取得成功・送信可」として採用されてしまうため。
 */
internal fun sheetCloseAllowed(busy: Boolean): Boolean = !busy

@Composable
internal fun ProjectMembersSheet(
    services: AppServices,
    projectId: String,
    onClose: () -> Unit,
    onAuthExpired: () -> Unit,
    // 保存がサーバーで確定した後に呼ばれる。会話側はこの通知を受けて
    // 初めて再取得する (閉じる操作起点の再取得だけに頼らない)。
    onMembersChanged: () -> Unit = {},
) {
    val scope = rememberCoroutineScope()
    val expire by rememberUpdatedState(onAuthExpired)
    var data by remember { mutableStateOf<SheetData?>(null) }
    var activeOrder by remember { mutableStateOf(emptyList<Assignment>()) }
    var loading by remember { mutableStateOf(true) }
    var loadFailed by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var messageIsError by remember { mutableStateOf(false) }
    var query by remember { mutableStateOf("") }
    var authNotified by remember { mutableStateOf(false) }
    var confirmRemove by remember { mutableStateOf<Assignment?>(null) }
    var draggingId by remember { mutableStateOf<String?>(null) }
    var dragStartOrder by remember { mutableStateOf(emptyList<Assignment>()) }
    var dragStartIndex by remember { mutableStateOf(-1) }
    var dragOffset by remember { mutableStateOf(0f) }
    val rowHeightPx = with(LocalDensity.current) { 64.dp.toPx() }

    fun notifyAuthExpired() {
        if (!authNotified) {
            authNotified = true
            expire()
        }
    }

    suspend fun loadData(showLoading: Boolean) {
        if (showLoading || data == null) {
            loading = true
            loadFailed = false
        } else {
            loading = true
        }
        try {
            val api = MembersApi(services.apiClient)
            val (assignResult, directoryResult, projectsResult) = withContext(Dispatchers.IO) {
                coroutineScope {
                    val assignments = async { api.projectAssignments(projectId) }
                    val directory = async { api.list() }
                    val projects = async { services.projectsApi.list() }
                    Triple(assignments.await(), directory.await(), projects.await())
                }
            }
            val assignmentError = assignResult as? ApiResult.Err
            val directoryError = directoryResult as? ApiResult.Err
            if (assignmentError != null || directoryError != null) {
                loading = false
                val error = assignmentError ?: directoryError
                if (error?.kind == HttpKind.AUTH_REQUIRED) {
                    notifyAuthExpired()
                } else {
                    if (data == null) {
                        loadFailed = true
                    } else {
                        message = "編成を取得できませんでした"
                        messageIsError = true
                    }
                }
                return
            }
            val assignments = when (assignResult) {
                is ApiResult.Ok -> assignResult.value
                is ApiResult.Err -> return
            }
            val directory = when (directoryResult) {
                is ApiResult.Ok -> directoryResult.value
                is ApiResult.Err -> return
            }
            val projectName = when (projectsResult) {
                is ApiResult.Ok -> projectsResult.value.projects.firstOrNull { it.id == projectId }?.name
                is ApiResult.Err -> null
            }
            data = SheetData(assignments, directory, projectName)
            activeOrder = assignments.filter { it.isActive }.sortedBy { it.sortOrder }
            loading = false
            loadFailed = false
        } catch (cancel: CancellationException) {
            throw cancel
        } catch (_: Exception) {
            loading = false
            if (data == null) {
                loadFailed = true
            } else {
                message = "編成を取得できませんでした"
                messageIsError = true
            }
        }
    }

    fun runWrite(
        block: suspend () -> ApiResult<JsonElement>,
        onSuccess: suspend () -> Unit,
        onFailure: (() -> Unit)? = null,
    ) {
        if (busy) return
        busy = true
        message = null
        scope.launch {
            try {
                val result = withContext(Dispatchers.IO) { block() }
                when (result) {
                    is ApiResult.Ok -> {
                        onSuccess()
                        // U-23 R4 必須17: 保存結果が確定した時点で会話側へ
                        // 再取得を通知する。シートが閉じられる前にサーバー
                        // 反映が済んでいることが保証される。
                        onMembersChanged()
                    }
                    is ApiResult.Err -> {
                        onFailure?.invoke()
                        when (result.kind) {
                            HttpKind.AUTH_REQUIRED -> notifyAuthExpired()
                            HttpKind.CONFLICT -> {
                                message = "他の画面で変更されました。最新の状態を再取得します"
                                messageIsError = true
                                loadData(showLoading = false)
                            }
                            else -> {
                                message = "操作に失敗しました。通信状態を確認して、もう一度お試しください"
                                messageIsError = true
                            }
                        }
                    }
                }
            } catch (cancel: CancellationException) {
                throw cancel
            } catch (_: Exception) {
                onFailure?.invoke()
                message = "操作に失敗しました。通信状態を確認して、もう一度お試しください"
                messageIsError = true
            } finally {
                busy = false
            }
        }
    }

    fun commitReorder(order: List<Assignment>, previous: List<Assignment>) {
        runWrite(
            block = {
                MembersApi(services.apiClient).reorderProjectAssignments(
                    projectId = projectId,
                    order = order.map { it.id },
                )
            },
            onSuccess = {
                loadData(showLoading = false)
            },
            onFailure = { activeOrder = previous },
        )
    }

    LaunchedEffect(projectId) {
        loadData(showLoading = true)
    }

    Dialog(
        onDismissRequest = { if (sheetCloseAllowed(busy)) onClose() },
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(modifier = Modifier.fillMaxSize()) {
            Column(Modifier.fillMaxSize()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 8.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    // U-18 / U-35必須8: full-screen sheets share the top-left
                    // back arrow. It follows the same close guard as the ×
                    // (no closing while a write is in flight).
                    IconButton(
                        onClick = { if (sheetCloseAllowed(busy)) onClose() },
                        enabled = sheetCloseAllowed(busy),
                    ) {
                        Icon(LucideIcons.ArrowLeft, contentDescription = "戻る")
                    }
                    Text(
                        text = data?.projectName?.let { "${it}のメンバー編成" } ?: "メンバー編成",
                        style = MaterialTheme.typography.titleMedium,
                        modifier = Modifier.weight(1f),
                    )
                    IconButton(
                        onClick = { if (sheetCloseAllowed(busy)) onClose() },
                        enabled = sheetCloseAllowed(busy),
                    ) {
                        Icon(LucideIcons.X, contentDescription = "閉じる")
                    }
                }
                val currentMessage = message
                if (currentMessage != null) {
                    Text(
                        text = currentMessage,
                        color = if (messageIsError) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                    )
                }
                if (loading && data != null) {
                    LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
                }
                val sheet = data
                when {
                    loading && sheet == null -> {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .weight(1f),
                            contentAlignment = Alignment.Center,
                        ) {
                            CircularProgressIndicator()
                        }
                    }
                    loadFailed && sheet == null -> {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .weight(1f)
                                .padding(16.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.Center,
                        ) {
                            Text("編成を取得できませんでした")
                            Spacer(Modifier.height(8.dp))
                            Button(onClick = { scope.launch { loadData(showLoading = true) } }) {
                                Text("再取得")
                            }
                        }
                    }
                    sheet != null -> {
                        val assignments = sheet.assignments
                        val active = activeOrder
                        val inactive = assignments.filter { !it.isActive }
                        val assignedIds = assignments.map { it.memberId }.toSet()
                        val candidates = sheet.directory
                            .filter { !it.is_archived && it.id !in assignedIds }
                            .filter { query.isBlank() || it.name.contains(query, ignoreCase = true) }
                        LazyColumn(
                            modifier = Modifier
                                .fillMaxWidth()
                                .weight(1f),
                            contentPadding = PaddingValues(bottom = 8.dp),
                        ) {
                            item {
                                Column(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) {
                                    Text(
                                        "参加中（${active.size}人）",
                                        style = MaterialTheme.typography.titleSmall,
                                    )
                                    Text(
                                        "長押しで並び替え",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                            if (active.isEmpty()) {
                                item {
                                    Text(
                                        "参加中のメンバーはいません",
                                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                                    )
                                }
                            } else {
                                itemsIndexed(active, key = { _, a -> a.id }) { _, assignment ->
                                    val isDragging = draggingId == assignment.id
                                    val currentIndex = active.indexOfFirst { it.id == assignment.id }
                                    val translationY = if (isDragging && dragStartIndex >= 0) {
                                        dragOffset - (currentIndex - dragStartIndex) * rowHeightPx
                                    } else {
                                        0f
                                    }
                                    val dragModifier = Modifier
                                        .graphicsLayer { this.translationY = translationY }
                                        .pointerInput(assignment.id) {
                                            detectDragGesturesAfterLongPress(
                                                onDragStart = {
                                                    if (!busy && draggingId == null) {
                                                        draggingId = assignment.id
                                                        dragStartOrder = activeOrder
                                                        dragStartIndex = activeOrder.indexOfFirst { it.id == assignment.id }
                                                        dragOffset = 0f
                                                    }
                                                },
                                                onDrag = { change, dragAmount ->
                                                    if (draggingId == assignment.id) {
                                                        change.consume()
                                                        dragOffset += dragAmount.y
                                                        val start = dragStartOrder
                                                        val startIdx = dragStartIndex
                                                        if (startIdx in start.indices) {
                                                            val delta = (dragOffset / rowHeightPx).roundToInt()
                                                            val target = (startIdx + delta).coerceIn(0, start.lastIndex)
                                                            val current = activeOrder.toMutableList()
                                                            val from = current.indexOfFirst { it.id == assignment.id }
                                                            if (from != -1 && from != target) {
                                                                val item = current.removeAt(from)
                                                                current.add(target, item)
                                                                activeOrder = current
                                                            }
                                                        }
                                                    }
                                                },
                                                onDragEnd = {
                                                    if (draggingId == assignment.id) {
                                                        val finalOrder = activeOrder
                                                        val previous = dragStartOrder
                                                        val changed = finalOrder.map { it.id } != previous.map { it.id }
                                                        draggingId = null
                                                        dragStartIndex = -1
                                                        dragOffset = 0f
                                                        if (changed) commitReorder(finalOrder, previous)
                                                    }
                                                },
                                                onDragCancel = {
                                                    if (draggingId == assignment.id) {
                                                        activeOrder = dragStartOrder
                                                        draggingId = null
                                                        dragStartIndex = -1
                                                        dragOffset = 0f
                                                    }
                                                },
                                            )
                                        }
                                    MemberRow(
                                        member = assignment.member,
                                        modifier = dragModifier,
                                        leading = {
                                            Icon(
                                                LucideIcons.GripVertical,
                                                contentDescription = "並び替え",
                                                modifier = Modifier.size(24.dp),
                                            )
                                        },
                                        trailing = {
                                            TextButton(
                                                onClick = { confirmRemove = assignment },
                                                enabled = !busy && draggingId == null,
                                            ) {
                                                Text("外す")
                                            }
                                        },
                                    )
                                }
                            }
                            if (inactive.isNotEmpty()) {
                                item { HorizontalDivider() }
                                item {
                                    Text(
                                        "解除済みの配属",
                                        style = MaterialTheme.typography.titleSmall,
                                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                                    )
                                }
                                items(inactive, key = { it.id }) { assignment ->
                                    MemberRow(
                                        member = assignment.member,
                                        trailing = {
                                            TextButton(
                                                onClick = {
                                                    runWrite(
                                                        block = {
                                                            MembersApi(services.apiClient).addProjectMember(
                                                                projectId = projectId,
                                                                memberId = assignment.memberId,
                                                            )
                                                        },
                                                        onSuccess = {
                                                            loadData(showLoading = false)
                                                            val stillInactive = data?.assignments?.any {
                                                                it.memberId == assignment.memberId && !it.isActive
                                                            } == true
                                                            if (stillInactive) {
                                                                message = "設定の調整が必要なため、再配属できませんでした"
                                                                messageIsError = true
                                                            } else {
                                                                message = "再配属しました"
                                                                messageIsError = false
                                                            }
                                                        },
                                                    )
                                                },
                                                enabled = !busy && draggingId == null,
                                            ) {
                                                Text("再配属")
                                            }
                                        },
                                    )
                                }
                            }
                            item { HorizontalDivider() }
                            item {
                                Column(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) {
                                    Text(
                                        "名鑑から追加できるメンバー（${candidates.size}人）",
                                        style = MaterialTheme.typography.titleSmall,
                                    )
                                    OutlinedTextField(
                                        value = query,
                                        onValueChange = { query = it },
                                        placeholder = { Text("メンバー名で検索") },
                                        singleLine = true,
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(vertical = 8.dp),
                                    )
                                }
                            }
                            if (candidates.isEmpty()) {
                                item {
                                    Text(
                                        "追加できるメンバーはいません",
                                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                                    )
                                }
                            } else {
                                items(candidates, key = { it.id }) { member ->
                                    MemberRow(
                                        member = member,
                                        trailing = {
                                            TextButton(
                                                onClick = {
                                                    runWrite(
                                                        block = {
                                                            MembersApi(services.apiClient).addProjectMember(
                                                                projectId = projectId,
                                                                memberId = member.id,
                                                            )
                                                        },
                                                        onSuccess = {
                                                            message = "追加しました"
                                                            messageIsError = false
                                                            loadData(showLoading = false)
                                                        },
                                                    )
                                                },
                                                enabled = !busy && draggingId == null,
                                            ) {
                                                Text("+ 追加")
                                            }
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(16.dp),
                    horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Button(
                        onClick = { if (sheetCloseAllowed(busy)) onClose() },
                        enabled = sheetCloseAllowed(busy),
                    ) { Text("完了") }
                }
            }
        }
    }

    val removing = confirmRemove
    if (removing != null) {
        AlertDialog(
            onDismissRequest = { if (!busy) confirmRemove = null },
            title = { Text("配属を解除しますか") },
            text = {
                Text(
                    "『${removing.member.name}』のこのプロジェクトへの配属を解除します。新規の指名は停止されますが、配属の設定・並び順・過去の記録は保持されます。",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmRemove = null
                        runWrite(
                            block = {
                                MembersApi(services.apiClient).setProjectAssignmentActive(
                                    projectId = projectId,
                                    assignmentId = removing.id,
                                    active = false,
                                    expectedActive = true,
                                    expectedUpdatedAt = removing.updatedAt,
                                )
                            },
                            onSuccess = {
                                message = "配属を解除しました"
                                messageIsError = false
                                loadData(showLoading = false)
                            },
                        )
                    },
                    enabled = !busy,
                ) {
                    Text("外す")
                }
            },
            dismissButton = {
                TextButton(
                    onClick = { confirmRemove = null },
                    enabled = !busy,
                ) {
                    Text("キャンセル")
                }
            },
        )
    }
}

@Composable
private fun MemberRow(
    member: Member,
    modifier: Modifier = Modifier,
    leading: (@Composable () -> Unit)? = null,
    trailing: @Composable () -> Unit,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .height(64.dp)
            .padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        leading?.invoke()
        Avatar(member, 36.dp)
        Column(Modifier.weight(1f)) {
            Text(member.name.ifBlank { "名称未確認" })
            if (member.role_title.isNotBlank()) {
                Text(member.role_title, style = MaterialTheme.typography.bodySmall)
            }
            if (member.is_archived) {
                Text(
                    "アーカイブ済み",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            }
        }
        trailing()
    }
}
