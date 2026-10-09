package com.earningpay.app.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Error
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Primary gradient call-to-action button with built-in loading state. */
@Composable
fun GradientButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    loading: Boolean = false
) {
    val shape = RoundedCornerShape(16.dp)
    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(54.dp)
            .background(
                brush = if (enabled) EpColors.PrimaryGradient
                else Brush.horizontalGradient(listOf(Color(0xFF1F2937), Color(0xFF111827))),
                shape = shape
            )
            .border(1.dp, if (enabled) Color(0x66FFFFFF) else Color(0x22FFFFFF), shape)
            .clickable(enabled = enabled && !loading) { onClick() },
        contentAlignment = Alignment.Center
    ) {
        if (loading) {
            CircularProgressIndicator(color = Color.White, strokeWidth = 2.dp, modifier = Modifier.size(24.dp))
        } else {
            Text(text = text, color = Color.White, fontWeight = FontWeight.Bold, fontSize = 16.sp)
        }
    }
}

/** Glassy premium card used across the app. */
@Composable
fun EpCard(
    modifier: Modifier = Modifier,
    contentPadding: Int = 16,
    content: @Composable () -> Unit
) {
    val shape = RoundedCornerShape(20.dp)
    Box(
        modifier = modifier
            .fillMaxWidth()
            .background(brush = EpColors.CardGradient, shape = shape)
            .border(1.dp, EpColors.Stroke, shape)
            .padding(contentPadding.dp)
    ) { content() }
}

/** Section heading. */
@Composable
fun SectionHeader(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        color = EpColors.TextMuted,
        fontSize = 12.sp,
        fontWeight = FontWeight.Bold,
        letterSpacing = 1.5.sp,
        modifier = modifier.padding(vertical = 8.dp)
    )
}

/** Text field with the app's dark styling. */
@Composable
fun EpField(
    value: String,
    onChange: (String) -> Unit,
    label: String,
    modifier: Modifier = Modifier,
    placeholder: String = "",
    keyboardType: KeyboardType = KeyboardType.Text,
    password: Boolean = false,
    imeGo: Boolean = false,
    onImeAction: (() -> Unit)? = null
) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(label) },
        placeholder = { if (placeholder.isNotEmpty()) Text(placeholder, color = EpColors.TextMuted) },
        singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = keyboardType),
        visualTransformation = if (password) PasswordVisualTransformation() else VisualTransformation.None,
        colors = OutlinedTextFieldDefaults.colors(
            focusedBorderColor = EpColors.Sky,
            unfocusedBorderColor = EpColors.Stroke,
            focusedTextColor = EpColors.TextPrimary,
            unfocusedTextColor = EpColors.TextPrimary,
            focusedLabelColor = EpColors.Sky,
            unfocusedLabelColor = EpColors.TextMuted,
            cursorColor = EpColors.Sky,
            focusedContainerColor = Color(0x14FFFFFF),
            unfocusedContainerColor = Color(0x0FFFFFFF)
        ),
        modifier = modifier.fillMaxWidth()
    )
}

/** Status pill (Pending / Completed / Rejected ...). */
@Composable
fun StatusPill(text: String, color: Color) {
    Box(
        modifier = Modifier
            .background(color.copy(alpha = 0.18f), RoundedCornerShape(50))
            .border(1.dp, color.copy(alpha = 0.5f), RoundedCornerShape(50))
            .padding(horizontal = 10.dp, vertical = 4.dp)
    ) {
        Text(text = text, color = color, fontSize = 11.sp, fontWeight = FontWeight.Bold)
    }
}

/** Inline error banner with optional retry. */
@Composable
fun ErrorBanner(message: String, onRetry: (() -> Unit)? = null) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(Color(0x33F43F5E), RoundedCornerShape(14.dp))
            .border(1.dp, Color(0x66F43F5E), RoundedCornerShape(14.dp))
            .padding(12.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(Icons.Filled.Error, contentDescription = null, tint = EpColors.Danger, modifier = Modifier.size(18.dp))
        Spacer(Modifier.width(8.dp))
        Text(
            text = message,
            color = Color(0xFFFDA4AF),
            fontSize = 13.sp,
            modifier = Modifier.weight(1f),
            maxLines = 3,
            overflow = TextOverflow.Ellipsis
        )
        if (onRetry != null) {
            TextButton(onClick = onRetry) { Text("Retry", color = Color.White, fontWeight = FontWeight.Bold) }
        }
    }
}

/** Success message row. */
@Composable
fun SuccessBanner(message: String) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(Color(0x3322C55E), RoundedCornerShape(14.dp))
            .border(1.dp, Color(0x6622C55E), RoundedCornerShape(14.dp))
            .padding(12.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(Icons.Filled.CheckCircle, contentDescription = null, tint = EpColors.Success, modifier = Modifier.size(18.dp))
        Spacer(Modifier.width(8.dp))
        Text(message, color = Color(0xFF86EFAC), fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
    }
}

/** Centered loading indicator with label. */
@Composable
fun LoadingBox(label: String = "Loading…") {
    Column(
        modifier = Modifier.fillMaxWidth().padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        CircularProgressIndicator(color = EpColors.Sky, strokeWidth = 3.dp)
        Spacer(Modifier.height(12.dp))
        Text(label, color = EpColors.TextMuted, fontSize = 13.sp)
    }
}

/** Small labelled stat tile. */
@Composable
fun StatTile(label: String, value: String, modifier: Modifier = Modifier) {
    val shape = RoundedCornerShape(16.dp)
    Column(
        modifier = modifier
            .background(brush = EpColors.CardGradient, shape = shape)
            .border(1.dp, EpColors.Stroke, shape)
            .padding(12.dp)
    ) {
        Text(label, color = EpColors.TextMuted, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Spacer(Modifier.height(4.dp))
        Text(value, color = EpColors.TextPrimary, fontSize = 16.sp, fontWeight = FontWeight.ExtraBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** Top app bar with back arrow. */
@Composable
fun EpTopBar(title: String, onBack: (() -> Unit)? = null, trailing: @Composable (() -> Unit)? = null) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        if (onBack != null) {
            IconButton(onClick = onBack) {
                Icon(Icons.Filled.ArrowBack, contentDescription = "Back", tint = EpColors.TextPrimary)
            }
        } else {
            Spacer(Modifier.width(12.dp))
        }
        Text(
            title,
            color = EpColors.TextPrimary,
            fontSize = 20.sp,
            fontWeight = FontWeight.ExtraBold,
            modifier = Modifier.weight(1f),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
        trailing?.invoke()
        Spacer(Modifier.width(8.dp))
    }
}

/** Country selector driven by the website's generated list. */
@Composable
fun CountryPicker(
    selectedIndex: Int,
    onSelect: (Int) -> Unit,
    entries: List<String>,
    modifier: Modifier = Modifier
) {
    var open by remember { mutableStateOf(false) }
    Box(modifier = modifier) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(Color(0x14FFFFFF), RoundedCornerShape(14.dp))
                .border(1.dp, EpColors.Stroke, RoundedCornerShape(14.dp))
                .clickable { open = true }
                .padding(horizontal = 14.dp, vertical = 16.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                entries.getOrElse(selectedIndex) { "+91" },
                color = EpColors.TextPrimary,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f)
            )
            Icon(Icons.Filled.ArrowDropDown, contentDescription = "Select country", tint = EpColors.Sky)
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {                entries.forEachIndexed { i, entry ->
                DropdownMenuItem(
                    text = { Text(entry, fontSize = 13.sp) },
                    onClick = { onSelect(i); open = false },
                    trailingIcon = if (i == selectedIndex) {
                        { Icon(Icons.Filled.CheckCircle, contentDescription = null, tint = EpColors.Sky) }
                    } else null
                )
            }
        }
    }
}

/**
 * Reproduction of the OFFICIAL EarningPay logo (no redesign): rounded
 * midnight-navy tile with a cyan → electric-blue → royal-purple glow edge,
 * the silver italic "E" + gradient "P" monogram, the rising cyan arrow, and
 * the EarningPay wordmark (white "Earning" + gradient "Pay").
 */
@Composable
fun EpLogo(size: Dp = 96.dp, showWordmark: Boolean = true) {
    val tileShape = RoundedCornerShape(size * 0.24f)
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Box(
            modifier = Modifier
                .size(size)
                .background(
                    Brush.linearGradient(listOf(Color(0xFF0A225A), Color(0xFF061A4F))),
                    tileShape
                )
                .border(
                    (size * 0.035f).coerceAtLeast(2.dp),
                    Brush.horizontalGradient(
                        listOf(Color(0xFF00D9FF), Color(0xFF1677FF), Color(0xFF6A1BFF))
                    ),
                    tileShape
                ),
            contentAlignment = Alignment.Center
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    text = "E",
                    fontStyle = FontStyle.Italic,
                    fontWeight = FontWeight.Black,
                    fontSize = (size.value * 0.36f).sp,
                    color = Color(0xFFF5F7FF)
                )
                Text(
                    text = "P",
                    fontWeight = FontWeight.Black,
                    fontSize = (size.value * 0.36f).sp,
                    style = TextStyle(
                        brush = Brush.horizontalGradient(
                            listOf(Color(0xFF1677FF), Color(0xFF6A1BFF))
                        )
                    )
                )
            }
            // The rising cyan arrow that shoots out of the P to the top-right.
            Canvas(modifier = Modifier.matchParentSize()) {
                val w = size.toPx()
                val start = Offset(w * 0.545f, w * 0.60f)
                val end = Offset(w * 0.76f, w * 0.30f)
                drawLine(
                    color = Color(0xFF00D9FF),
                    start = start,
                    end = end,
                    strokeWidth = w * 0.055f,
                    cap = StrokeCap.Round
                )
                val dx = 0.582f; val dy = -0.813f   // unit direction of the shaft
                val px = 0.813f; val py = 0.582f    // unit perpendicular
                val tipX = end.x + dx * w * 0.085f
                val tipY = end.y + dy * w * 0.085f
                val b1x = end.x + px * w * 0.075f
                val b1y = end.y + py * w * 0.075f
                val b2x = end.x - px * w * 0.075f
                val b2y = end.y - py * w * 0.075f
                val head = Path().apply {
                    moveTo(tipX, tipY)
                    lineTo(b1x, b1y)
                    lineTo(b2x, b2y)
                    close()
                }
                drawPath(head, color = Color(0xFF00D9FF))
            }
        }
        if (showWordmark) {
            Spacer(Modifier.height(size * 0.14f))
            Row {
                Text(
                    text = "Earning",
                    color = Color(0xFFF5F7FF),
                    fontSize = (size.value * 0.20f).sp,
                    fontWeight = FontWeight.ExtraBold
                )
                Text(
                    text = "Pay",
                    fontSize = (size.value * 0.20f).sp,
                    fontWeight = FontWeight.ExtraBold,
                    style = TextStyle(
                        brush = Brush.horizontalGradient(
                            listOf(Color(0xFF2196FF), Color(0xFFA855F7))
                        )
                    )
                )
            }
        }
    }
}
