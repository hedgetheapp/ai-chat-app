package dev.hedgetheapp.aichat.ui.cfaccess

import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.LocalSaveableStateRegistry
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.core.session.CfAccessCredentials
import dev.hedgetheapp.aichat.core.session.CfAccessStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

@Composable
internal fun CfAccessSettingsScreen(
    host: String,
    store: CfAccessStore,
    configured: Boolean,
    onFinished: (afterSave: Boolean) -> Unit,
    onBusy: (Boolean) -> Unit = {},
    onClose: (() -> Unit)? = null,
) {
    // Never pre-fill from the store, and do not let nested editing widgets save into a Bundle.
    CompositionLocalProvider(LocalSaveableStateRegistry provides null) {
        var editing by remember(host, configured) { mutableStateOf(!configured) }
        var clientId by remember(host, configured) { mutableStateOf("") }
        var clientSecret by remember(host, configured) { mutableStateOf("") }
        var error by remember { mutableStateOf<String?>(null) }
        var busy by remember { mutableStateOf(false) }
        var confirmClear by remember { mutableStateOf(false) }
        val scope = rememberCoroutineScope()

        fun mutate(saving: Boolean, action: suspend () -> Unit) {
            if (busy) return
            busy = true
            onBusy(true)
            error = null
            scope.launch {
                try {
                    action()
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    error = if (saving) "保存できませんでした。もう一度お試しください"
                        else "消去できませんでした。もう一度お試しください"
                    busy = false
                    onBusy(false)
                    return@launch
                }
                clientId = ""
                clientSecret = ""
                // Remain disabled until AppRoot completes the local read.
                onFinished(saving)
            }
        }

        val blue = Color(0xFF0B57D0)
        val ink = Color(0xFF1F1F1F)
        val secondaryInk = Color(0xFF444746)
        val fieldShape = RoundedCornerShape(8.dp)
        val fieldColors = OutlinedTextFieldDefaults.colors(
            focusedBorderColor = blue,
            unfocusedBorderColor = Color(0xFFD8DEE6),
            focusedContainerColor = Color.White,
            unfocusedContainerColor = Color.White,
            disabledContainerColor = Color.White,
            focusedTextColor = ink,
            unfocusedTextColor = ink,
            disabledTextColor = Color(0xFF85858F),
            focusedLabelColor = blue,
            unfocusedLabelColor = secondaryInk,
            disabledLabelColor = Color(0xFF85858F),
            disabledBorderColor = Color(0xFFE3E7ED),
            cursorColor = blue,
        )
        val buttonInteraction = remember { MutableInteractionSource() }
        val pressed by buttonInteraction.collectIsPressedAsState()
        val focused by buttonInteraction.collectIsFocusedAsState()
        BoxWithConstraints(
            Modifier.fillMaxSize().background(Color.White).imePadding().padding(horizontal = 24.dp),
            contentAlignment = Alignment.TopCenter,
        ) {
            val viewport = maxHeight
            Column(
                Modifier.widthIn(max = 400.dp).fillMaxWidth().verticalScroll(rememberScrollState())
                    .heightIn(min = viewport).padding(vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterVertically),
            ) {
                Text("本番への接続設定", color = ink, style = MaterialTheme.typography.headlineSmall)
                if (!editing) {
                    Text("設定済み", color = secondaryInk, style = MaterialTheme.typography.bodyMedium)
                    TextButton(enabled = !busy, onClick = {
                        clientId = ""
                        clientSecret = ""
                        error = null
                        editing = true
                    }) { Text("再入力") }
                    TextButton(enabled = !busy, onClick = { confirmClear = true }) { Text("消去") }
                } else {
                    Text("1Password の項目『Cloudflare Access サービストークン (ai-chat-app-android-prod)』から、Client ID と Client Secret を貼り付けてください。",
                        color = secondaryInk, style = MaterialTheme.typography.bodyMedium)
                    OutlinedTextField(
                        value = clientId, onValueChange = { clientId = it; error = null }, enabled = !busy,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 42.dp), singleLine = true,
                        shape = fieldShape, colors = fieldColors, label = { Text("Client ID") },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, imeAction = ImeAction.Next),
                    )
                    OutlinedTextField(
                        value = clientSecret, onValueChange = { clientSecret = it; error = null }, enabled = !busy,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 42.dp), singleLine = true,
                        shape = fieldShape, colors = fieldColors, label = { Text("Client Secret") },
                        visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                    )
                    Button(
                        onClick = {
                            val id = clientId.trim()
                            val secret = clientSecret.trim()
                            if (id.isEmpty() || secret.isEmpty()) {
                                error = "両方の値を入力してください"
                            } else {
                                mutate(true) { store.save(host, CfAccessCredentials(id, secret)) }
                            }
                        },
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).drawBehind {
                            if (focused && !busy) {
                                // Ring outside the pill: 2dp clear gap plus a 2dp stroke.
                                val outset = 3.dp.toPx()
                                val ringSize = Size(size.width + 2 * outset, size.height + 2 * outset)
                                val radius = ringSize.minDimension / 2f
                                drawRoundRect(
                                    color = blue, topLeft = Offset(-outset, -outset), size = ringSize,
                                    cornerRadius = CornerRadius(radius, radius),
                                    style = Stroke(width = 2.dp.toPx()),
                                )
                            }
                        },
                        shape = CircleShape,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = if (pressed) Color(0xFF062E6F) else blue,
                            contentColor = Color.White,
                            disabledContainerColor = Color(0xFFE3E7ED),
                            disabledContentColor = Color(0xFF85858F),
                        ),
                        interactionSource = buttonInteraction,
                    ) { Text("保存する") }
                }
                error?.let {
                    Text(it, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                        color = Color(0xFFB3261E), style = MaterialTheme.typography.bodyMedium)
                }
                onClose?.let { TextButton(enabled = !busy, onClick = it) { Text("閉じる") } }
            }
        }
        if (confirmClear) AlertDialog(
            onDismissRequest = { confirmClear = false },
            title = { Text("本番接続の設定を消去しますか？") },
            confirmButton = { TextButton(onClick = {
                confirmClear = false
                mutate(false) { store.clear(host) }
            }) { Text("消去") } },
            dismissButton = { TextButton(onClick = { confirmClear = false }) { Text("キャンセル") } },
        )
    }
}
