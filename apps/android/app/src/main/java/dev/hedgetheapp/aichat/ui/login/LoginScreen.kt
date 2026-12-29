package dev.hedgetheapp.aichat.ui.login

import androidx.compose.foundation.BorderStroke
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
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.R
import dev.hedgetheapp.aichat.ui.session.SessionHolder
import dev.hedgetheapp.aichat.ui.session.SessionState

/** Auth/form data is hoisted. Scroll position is presentation only. */
@Composable
fun LoginScreen(
    holder: SessionHolder,
    state: SessionState.SignedOut,
    email: String,
    password: String,
    onEmailChange: (String) -> Unit,
    onPasswordChange: (String) -> Unit,
    submitting: Boolean,
) {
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
    val canSubmit = !submitting && email.isNotBlank() && password.isNotEmpty()

    BoxWithConstraints(
        modifier = Modifier.fillMaxSize().background(Color.White).imePadding()
            .padding(horizontal = 24.dp),
        contentAlignment = Alignment.TopCenter,
    ) {
        val viewportHeight = maxHeight
        Column(
            modifier = Modifier.widthIn(max = 400.dp).fillMaxWidth()
                .verticalScroll(rememberScrollState()).heightIn(min = viewportHeight)
                .padding(vertical = 16.dp),
            verticalArrangement = Arrangement.SpaceBetween,
        ) {
            // Distribute spare height around the form; in a short viewport scroll all content.
            Spacer(Modifier.height(0.dp))
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Text(stringResource(R.string.app_name), color = ink,
                    style = MaterialTheme.typography.headlineSmall)
                state.notice?.let {
                    Text(it, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                        color = Color(0xFFB3261E), style = MaterialTheme.typography.bodyMedium)
                }
                OutlinedTextField(
                    value = email, onValueChange = onEmailChange, enabled = !submitting,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 42.dp), singleLine = true,
                    shape = fieldShape, colors = fieldColors,
                    label = { Text("メールアドレス") },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email, imeAction = ImeAction.Next),
                )
                OutlinedTextField(
                    value = password, onValueChange = onPasswordChange, enabled = !submitting,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 42.dp), singleLine = true,
                    shape = fieldShape, colors = fieldColors,
                    label = { Text("パスワード") }, visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                )
                if (submitting) LinearProgressIndicator(modifier = Modifier.fillMaxWidth(), color = blue)
                Button(
                    onClick = { holder.signIn(email, password) },
                    enabled = canSubmit,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).drawBehind {
                        if (focused && canSubmit) {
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
                ) { Text(if (submitting) "ログイン中…" else "ログイン") }
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    OutlinedButton(
                        onClick = {},
                        enabled = false,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                        shape = CircleShape,
                        border = BorderStroke(1.dp, Color(0xFFD8DEE6)),
                        colors = ButtonDefaults.outlinedButtonColors(
                            disabledContainerColor = Color.White,
                            disabledContentColor = Color(0xFF85858F),
                        ),
                    ) { Text("Google でログイン") }
                    Text("今後対応予定", style = MaterialTheme.typography.bodySmall, color = secondaryInk)
                }
            }
            Text(
                "許可された本人アカウントのみログイン可能（新規登録は無効）",
                modifier = Modifier.padding(top = 16.dp),
                style = MaterialTheme.typography.bodySmall, color = secondaryInk,
            )
        }
    }
}
