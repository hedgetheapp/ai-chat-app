package dev.hedgetheapp.aichat.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable

// The design supplies one light palette, not a dark override. Never substitute dynamic colors.
private val ChatScheme = lightColorScheme(
    primary = ChatColor.Accent,
    onPrimary = ChatColor.AccentForeground,
    primaryContainer = ChatColor.AccentSoft,
    onPrimaryContainer = ChatColor.AccentSoftFg,
    secondary = ChatColor.MutedForeground,
    onSecondary = ChatColor.Background,
    secondaryContainer = ChatColor.SurfaceSubtle,
    onSecondaryContainer = ChatColor.Foreground,
    background = ChatColor.Background,
    onBackground = ChatColor.Foreground,
    surface = ChatColor.Surface,
    onSurface = ChatColor.Foreground,
    surfaceVariant = ChatColor.SurfaceSubtle,
    onSurfaceVariant = ChatColor.MutedForeground,
    outline = ChatColor.BorderStrong,
    outlineVariant = ChatColor.Border,
    error = ChatColor.DestructiveForeground,
    onError = ChatColor.DestructiveBackground,
    errorContainer = ChatColor.StateFailedBackground,
    onErrorContainer = ChatColor.StateFailedForeground,
    surfaceTint = ChatColor.Accent,
    surfaceContainerLowest = ChatColor.Background,
    surfaceContainerLow = ChatColor.Chrome,
    surfaceContainer = ChatColor.SurfaceSubtle,
)

@Composable
fun AiChatTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = ChatScheme, typography = ChatTypography, shapes = ChatShapes, content = content)
}
