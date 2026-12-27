package dev.hedgetheapp.aichat.ui.login

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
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
    // Reference column: 400 CSS px / 16px body. Derive width from themed body type.
    val bodySize = MaterialTheme.typography.bodyLarge.fontSize
    val maxColumn = with(LocalDensity.current) { bodySize.toDp() } * 25
    Box(Modifier.fillMaxSize().imePadding(), contentAlignment = Alignment.Center) {
        Column(
            Modifier.widthIn(max = maxColumn).fillMaxWidth().verticalScroll(rememberScrollState())
                .padding(ButtonDefaults.ContentPadding),
            verticalArrangement = Arrangement.spacedBy(ButtonDefaults.ContentPadding.calculateTopPadding()),
        ) {
            Text(stringResource(R.string.app_name), style = MaterialTheme.typography.headlineSmall)
            Text("個人用AIワークスペースへログインします。", style = MaterialTheme.typography.bodyMedium)
            state.notice?.let {
                Text(it, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium)
            }
            OutlinedTextField(
                value = email, onValueChange = onEmailChange, enabled = !submitting,
                modifier = Modifier.fillMaxWidth(), singleLine = true,
                label = { Text("メールアドレス") },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email, imeAction = ImeAction.Next),
            )
            OutlinedTextField(
                value = password, onValueChange = onPasswordChange, enabled = !submitting,
                modifier = Modifier.fillMaxWidth(), singleLine = true,
                label = { Text("パスワード") }, visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
            )
            if (submitting) LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            Button(
                onClick = { holder.signIn(email, password) },
                enabled = !submitting && email.isNotBlank() && password.isNotEmpty(),
                modifier = Modifier.fillMaxWidth(),
            ) { Text(if (submitting) "ログイン中…" else "ログイン") }
            Text("許可された本人アカウントのみログイン可能（新規登録は無効）",
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}
