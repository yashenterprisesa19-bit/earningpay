package com.earningpay.app.ui

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp

/**
 * Exact EarningPay brand palette: Midnight Navy background, Electric Blue +
 * Cyan + Royal Purple accents, white typography, green only for positive
 * financial states.
 */
object EpColors {
    // Backgrounds
    val DeepNavy = Color(0xFF030B2A)      // Midnight Navy #030B2A
    val Midnight = Color(0xFF061A4F)      // Deep Navy #061A4F
    val CardTop = Color(0xFF0A225A)       // Navy Card #0A225A
    val CardBottom = Color(0xFF061A4F)    // Deep Navy #061A4F

    // Brand accents
    val ElectricBlue = Color(0xFF1677FF)  // Electric Blue #1677FF
    val BrightBlue = Color(0xFF2196FF)    // Bright Blue #2196FF
    val Sky = Color(0xFF00D9FF)           // Cyan #00D9FF
    val RoyalPurple = Color(0xFF6A1BFF)   // Royal Purple #6A1BFF
    val Violet = Color(0xFF8A2BE2)        // Violet #8A2BE2
    val PurpleLight = Color(0xFFA855F7)   // Purple Accent #A855F7

    // Status
    val Success = Color(0xFF20D6A3)       // Success Green #20D6A3
    val SuccessBright = Color(0xFF00C98D) // Success Bright #00C98D
    val Danger = Color(0xFFFF4D67)        // Error Red #FF4D67
    val Warning = Color(0xFFFFB84D)       // Warning Amber #FFB84D

    // Text
    val TextPrimary = Color(0xFFF5F7FF)   // Primary White #F5F7FF
    val TextMuted = Color(0xFFAAB8D6)     // Secondary Text #AAB8D6
    val Muted = Color(0xFF7182A8)         // Muted Text #7182A8

    // Borders
    val BorderBlue = Color(0xFF164B9B)    // Border Blue #164B9B
    val DarkBorder = Color(0xFF102B5C)    // Dark Border #102B5C
    val Stroke = Color(0x66164B9B)        // Border Blue @ 40%

    // Brand gradients: Electric Blue -> Royal Purple, Cyan -> Blue -> Purple.
    val PrimaryGradient = Brush.horizontalGradient(listOf(ElectricBlue, RoyalPurple))
    val CyanGradient = Brush.horizontalGradient(listOf(Sky, ElectricBlue))
    val PayGradient = Brush.horizontalGradient(listOf(BrightBlue, PurpleLight))
    val CardGradient = Brush.linearGradient(listOf(CardTop, CardBottom))
    val ScreenGradient = Brush.verticalGradient(listOf(DeepNavy, Midnight, DeepNavy))
    val GlowBrush = Brush.radialGradient(
        listOf(Color(0x596A1BFF), Color(0x2400D9FF), Color(0x00030B2A))
    )
}

private val Scheme = darkColorScheme(
    primary = EpColors.RoyalPurple,
    onPrimary = Color.White,
    secondary = EpColors.ElectricBlue,
    onSecondary = Color.White,
    tertiary = EpColors.Sky,
    background = EpColors.DeepNavy,
    onBackground = EpColors.TextPrimary,
    surface = EpColors.CardTop,
    onSurface = EpColors.TextPrimary,
    surfaceVariant = EpColors.Midnight,
    onSurfaceVariant = EpColors.TextMuted,
    error = EpColors.Danger,
    onError = Color.White
)

private val EpShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(16.dp),
    large = RoundedCornerShape(20.dp),
    extraLarge = RoundedCornerShape(28.dp)
)

@Composable
fun EarningPayTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = Scheme, shapes = EpShapes, content = content)
}
