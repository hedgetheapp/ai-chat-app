package dev.hedgetheapp.aichat.ui.theme

import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Shapes
import androidx.compose.ui.unit.dp

/** Corner order follows reading direction: top-start, top-end, bottom-end, bottom-start. */
object ChatShape {
    val SelfBubble = RoundedCornerShape(16.dp, 16.dp, 4.dp, 16.dp)
    val AiBubble = RoundedCornerShape(4.dp, 16.dp, 16.dp, 16.dp)
    val ThreadSelfBubble = RoundedCornerShape(14.dp, 14.dp, 4.dp, 14.dp)
    val ThreadAiBubble = RoundedCornerShape(4.dp, 14.dp, 14.dp, 14.dp)
    val Card = RoundedCornerShape(12.dp)
    val BottomSheet = RoundedCornerShape(18.dp, 18.dp, 0.dp, 0.dp)
    val Pill = CircleShape
    val Composer = RoundedCornerShape(18.dp)
    val NestedCard = RoundedCornerShape(10.dp)
    val ConfirmationBar = RoundedCornerShape(10.dp)
    val Input = RoundedCornerShape(8.dp)
    val ProjectIcon = RoundedCornerShape(6.dp)
}

// Semantic shapes (especially a sheet with square bottom corners) remain directly available.
val ChatShapes = Shapes(
    extraSmall = ChatShape.ProjectIcon,
    small = ChatShape.Input,
    medium = ChatShape.Card,
    large = ChatShape.Composer,
    extraLarge = ChatShape.Composer,
)
