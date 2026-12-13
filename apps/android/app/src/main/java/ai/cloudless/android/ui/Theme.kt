package ai.cloudless.android.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import ai.cloudless.android.models.AppearancePreference
import ai.cloudless.android.models.ModelRole

data class CloudlessPalette(
    val canvas: Color,
    val surface: Color,
    val surfaceElevated: Color,
    val hairline: Color,
    val inkPrimary: Color,
    val inkSecondary: Color,
    val inkMuted: Color,
    val accent: Color,
    val sunGold: Color,
    val warningText: Color,
    val userBubble: Color,
    val chartCobalt: Color,
    val chartAmber: Color,
    val chartTeal: Color,
    val chartSlate: Color
)

internal val DaylightPalette = CloudlessPalette(
    canvas = Color(0xFFFFFFFF),
    surface = Color(0xFFF7F7F8),
    surfaceElevated = Color(0xFFF1F2F4),
    hairline = Color(0xFFE6E7EB),
    inkPrimary = Color(0xFF141518),
    inkSecondary = Color(0xFF5B5F6B),
    inkMuted = Color(0xFF696E7C),
    accent = Color(0xFF1D4ED8),
    sunGold = Color(0xFFD48B22),
    warningText = Color(0xFF8F5A0A),
    userBubble = Color(0xFFEFF1F5),
    chartCobalt = Color(0xFF1E3A8A),
    chartAmber = Color(0xFFB45309),
    chartTeal = Color(0xFF0F766E),
    chartSlate = Color(0xFF475569)
)

internal val TwilightPalette = CloudlessPalette(
    canvas = Color(0xFF0B0B0D),
    surface = Color(0xFF131316),
    surfaceElevated = Color(0xFF1B1B20),
    hairline = Color(0xFF26272E),
    inkPrimary = Color(0xFFF3F4F6),
    inkSecondary = Color(0xFF9CA0AE),
    inkMuted = Color(0xFF9095A4),
    accent = Color(0xFF60A5FA),
    sunGold = Color(0xFFE5AA47),
    warningText = Color(0xFFE5AA47),
    userBubble = Color(0xFF1E2028),
    chartCobalt = Color(0xFF60A5FA),
    chartAmber = Color(0xFFF59E0B),
    chartTeal = Color(0xFF2DD4BF),
    chartSlate = Color(0xFF94A3B8)
)

val LocalCloudlessPalette = staticCompositionLocalOf { DaylightPalette }

/** Whether the app draws dark. Only the System choice follows the phone. */
internal fun usesDarkAppearance(preference: AppearancePreference, systemDark: Boolean): Boolean = when (preference) {
    AppearancePreference.SYSTEM -> systemDark
    AppearancePreference.LIGHT -> false
    AppearancePreference.DARK -> true
}

@Composable
fun CloudlessTheme(
    preference: AppearancePreference,
    content: @Composable () -> Unit
) {
    val isDark = usesDarkAppearance(preference, isSystemInDarkTheme())
    val palette = if (isDark) TwilightPalette else DaylightPalette
    val m3Scheme = if (isDark) {
        darkColorScheme(
            primary = palette.accent,
            background = palette.canvas,
            surface = palette.surface,
            onBackground = palette.inkPrimary,
            onSurface = palette.inkPrimary,
            outline = palette.hairline
        )
    } else {
        lightColorScheme(
            primary = palette.accent,
            background = palette.canvas,
            surface = palette.surface,
            onBackground = palette.inkPrimary,
            onSurface = palette.inkPrimary,
            outline = palette.hairline
        )
    }
    CompositionLocalProvider(LocalCloudlessPalette provides palette) {
        MaterialTheme(colorScheme = m3Scheme, content = content)
    }
}

@Composable
fun BrandMark(size: Dp = 20.dp) {
    val palette = LocalCloudlessPalette.current
    Canvas(modifier = Modifier.size(size).clearAndSetSemantics {}) {
        val s = this.size.minDimension
        drawCircle(
            color = palette.sunGold,
            radius = s * 0.19f,
            center = Offset(s * 0.5f, s * 0.34f)
        )
        val y = s * 0.72f
        drawLine(
            color = palette.inkPrimary,
            start = Offset(s * 0.14f, y),
            end = Offset(s * 0.86f, y),
            strokeWidth = (s * 0.095f).coerceAtLeast(2.2f),
            cap = StrokeCap.Round
        )
    }
}

@Composable
fun RoleGlyph(role: ModelRole?, size: Dp = 14.dp) {
    val palette = LocalCloudlessPalette.current
    Canvas(modifier = Modifier.size(size).clearAndSetSemantics {}) {
        val s = this.size.minDimension
        if (role != null) {
            val heights = floatArrayOf(0.42f, 0.70f, 1.0f)
            val barW = s * 0.21f
            val gap = s * 0.13f
            val totalW = barW * 3 + gap * 2
            val startX = (s - totalW) / 2f
            for (i in 0 until 3) {
                val h = s * heights[i]
                val x = startX + i * (barW + gap)
                drawRoundRect(
                    color = if (i < role.barCount) palette.inkPrimary else palette.inkMuted.copy(alpha = 0.28f),
                    topLeft = Offset(x, s - h),
                    size = Size(barW, h),
                    cornerRadius = CornerRadius(barW * 0.35f, barW * 0.35f)
                )
            }
        } else {
            drawCircle(
                color = palette.accent,
                radius = s * 0.38f,
                center = Offset(s / 2f, s / 2f),
                style = Stroke(width = s * 0.11f)
            )
            drawCircle(
                color = palette.accent,
                radius = s * 0.14f,
                center = Offset(s / 2f, s / 2f)
            )
        }
    }
}
