package dev.hedgetheapp.aichat.ui.theme

import androidx.compose.material3.Typography
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.DeviceFontFamilyName
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

// Optional device fonts first; no font binary, startup download or remote provider is required.
@OptIn(ExperimentalTextApi::class)
private fun localStack(vararg names: String): FontFamily = FontFamily(
    listOf(FontWeight.Normal, FontWeight.Medium, FontWeight.SemiBold).flatMap { weight ->
        names.map { Font(DeviceFontFamilyName(it), weight = weight) }
    }
)

object ChatType {
    val Sans = localStack("Inter", "Noto Sans JP", "sans-serif")
    val Mono = localStack("JetBrains Mono", "ui-monospace", "monospace")
    val Body = TextStyle(fontFamily = Sans, fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Normal)
    val Name = TextStyle(fontFamily = Sans, fontSize = 12.5.sp, lineHeight = 17.sp, fontWeight = FontWeight.SemiBold)
    val Role = TextStyle(fontFamily = Sans, fontSize = 10.5.sp, lineHeight = 15.sp)
    val Time = Role.copy(fontFamily = Mono, fontFeatureSettings = "tnum")
    val Date = TextStyle(fontFamily = Sans, fontSize = 11.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium)
    val Thinking = TextStyle(fontFamily = Sans, fontSize = 11.5.sp, lineHeight = 15.sp)
    val Summary = TextStyle(fontFamily = Sans, fontSize = 12.5.sp, lineHeight = 18.sp)
    val Confirm = TextStyle(fontFamily = Sans, fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.SemiBold)
    val Recipient = TextStyle(fontFamily = Sans, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold)
    val NoteChip = TextStyle(fontFamily = Sans, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
    val NoteMobile = TextStyle(fontFamily = Sans, fontSize = 13.sp, lineHeight = 18.sp)
    val NotePc = TextStyle(fontFamily = Sans, fontSize = 14.sp, lineHeight = 19.sp)
}

internal val ChatTypography = Typography(
    bodyMedium = ChatType.Body,
    bodySmall = ChatType.Summary,
    titleSmall = ChatType.Name,
    labelLarge = ChatType.Confirm,
    labelMedium = ChatType.Date,
    labelSmall = ChatType.Role,
)
