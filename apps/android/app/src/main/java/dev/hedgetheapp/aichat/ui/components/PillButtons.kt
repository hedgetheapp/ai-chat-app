package dev.hedgetheapp.aichat.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.material3.Text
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatDimens
import dev.hedgetheapp.aichat.ui.theme.ChatShape
import dev.hedgetheapp.aichat.ui.theme.ChatType

private data class PillColors(
    val normal: Color, val hover: Color, val pressed: Color, val text: Color,
    val disabled: Color, val disabledText: Color, val border: Color?, val ring: Color,
)

private val PrimaryColors = PillColors(
    ChatColor.Accent, ChatColor.AccentHover, Color(0xFF062E6F), ChatColor.AccentForeground,
    ChatColor.Border, Color(0xFF85858F), null, ChatColor.Ring,
)
private val SecondaryColors = PillColors(
    ChatColor.Surface, ChatColor.SurfaceSubtle, ChatColor.Border, ChatColor.Foreground,
    ChatColor.Chrome, Color(0xFF9AA0A6), ChatColor.BorderStrong, ChatColor.Ring,
)
private val DestructiveColors = PillColors(
    ChatColor.DestructiveBackground, ChatColor.StateFailedBackground, Color(0xFFFAD2CF),
    ChatColor.DestructiveForeground, ChatColor.Chrome, Color(0xFF9AA0A6),
    ChatColor.DestructiveBorder, ChatColor.DestructiveForeground,
)

@Composable
fun PrimaryPillButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    height: Dp = 36.dp,
    horizontalPadding: Dp = 16.dp,
) {
    Pill(label, onClick, modifier, enabled, height, horizontalPadding, PrimaryColors)
}

@Composable
fun SecondaryPillButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    height: Dp = 36.dp,
    horizontalPadding: Dp = 16.dp,
) {
    Pill(label, onClick, modifier, enabled, height, horizontalPadding, SecondaryColors)
}

@Composable
fun DestructivePillButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    height: Dp = 36.dp,
    horizontalPadding: Dp = 16.dp,
) {
    Pill(label, onClick, modifier, enabled, height, horizontalPadding, DestructiveColors)
}

/** Visible height is a minimum so large accessibility text can grow. Hit area is independent. */
@Composable
private fun Pill(
    label: String, onClick: () -> Unit, modifier: Modifier, enabled: Boolean,
    height: Dp, horizontalPadding: Dp, colors: PillColors,
) {
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val hovered by source.collectIsHoveredAsState()
    val focused by source.collectIsFocusedAsState()
    val surface = when {
        !enabled -> colors.disabled
        pressed -> colors.pressed
        hovered -> colors.hover
        else -> colors.normal
    }
    val outline = if (!enabled && colors.border != null) ChatColor.Border else colors.border
    Box(
        modifier = modifier
            .sizeIn(minWidth = ChatDimens.MinTouchTarget, minHeight = ChatDimens.MinTouchTarget)
            .clickable(interactionSource = source, indication = null, enabled = enabled,
                role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .heightIn(min = height)
                .drawBehind {
                    if (focused && enabled) {
                        val offset = 3.dp.toPx() // 2dp gap to inner edge of a 2dp stroke
                        val radius = (size.minDimension / 2f) + offset
                        drawRoundRect(color = colors.ring, topLeft = Offset(-offset, -offset),
                            size = Size(size.width + 2 * offset, size.height + 2 * offset),
                            cornerRadius = CornerRadius(radius), style = Stroke(2.dp.toPx()))
                    }
                }
                .background(surface, ChatShape.Pill)
                .then(if (outline != null) Modifier.border(1.dp, outline, ChatShape.Pill) else Modifier)
                .padding(horizontal = horizontalPadding),
            contentAlignment = Alignment.Center,
        ) {
            Text(text = label, color = if (enabled) colors.text else colors.disabledText,
                style = ChatType.Confirm)
        }
    }
}
