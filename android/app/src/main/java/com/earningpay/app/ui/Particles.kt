package com.earningpay.app.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlin.math.sin
import kotlin.random.Random

private class Particle(
    val x0: Float,
    val y0: Float,
    val radius: Float,
    val vx: Float,          // screen-fractions per second (signed: left/right)
    val vy: Float,          // negative = floats upward, positive = downward
    val phase: Float,
    val twinkleSpeed: Float,
    val wobble: Float,
    val color: Color
)

/**
 * Premium subtle background: many tiny glowing particles drifting slowly
 * up/down/sideways with gentle twinkle, plus a soft blue/purple glow layer.
 * Rendered BEHIND UI content, updated at 20 FPS, and fully paused while the
 * app is backgrounded (lifecycle ON_PAUSE/ON_STOP -> running=false).
 */
@Composable
fun ParticleBackground(modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val lifecycle: Lifecycle? = (context as? LifecycleOwner)?.lifecycle
    var running by remember { mutableStateOf(true) }

    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            running = event == Lifecycle.Event.ON_RESUME
        }
        lifecycle?.addObserver(observer)
        onDispose { lifecycle?.removeObserver(observer) }
    }

    val particles = remember {
        val palette = listOf(
            Color(0xFF8B5CF6), Color(0xFF38BDF8), Color(0xFF60A5FA),
            Color(0xFFA78BFA), Color(0xFF22D3EE), Color(0xFF7C3AED)
        )
        List(48) { i ->
            val rand = Random(i * 7919 + 13)
            Particle(
                x0 = rand.nextFloat(),
                y0 = rand.nextFloat(),
                radius = 1.2f + rand.nextFloat() * 2.8f,
                vx = (rand.nextFloat() - 0.5f) * 0.028f,
                vy = (if (rand.nextBoolean()) -1 else 1) * (0.006f + rand.nextFloat() * 0.026f),
                phase = rand.nextFloat() * 6.283f,
                twinkleSpeed = 0.35f + rand.nextFloat() * 1.1f,
                wobble = 0.008f + rand.nextFloat() * 0.03f,
                color = palette[i % palette.size]
            )
        }
    }

    var t by remember { mutableStateOf(0f) }

    LaunchedEffect(running) {
        while (isActive) {
            if (running) t += 0.05f   // paused entirely when backgrounded
            delay(50)                  // 20 FPS — battery friendly
        }
    }

    Canvas(modifier = modifier.fillMaxSize()) {
        // Soft blue/purple ambient glow, static (cheap).
        drawRect(
            brush = androidx.compose.ui.graphics.Brush.radialGradient(
                colors = listOf(Color(0x3D7C3AED), Color(0x1F2563EB), Color(0x0005070F)),
                center = Offset(size.width * 0.75f, size.height * 0.2f),
                radius = size.width * 1.1f
            )
        )
        particles.forEach { p ->
            var y = (p.y0 + p.vy * t) % 1f
            if (y < 0f) y += 1f
            var x = (p.x0 + p.vx * t + sin((t * 0.6 + p.phase).toDouble()).toFloat() * p.wobble) % 1f
            if (x < 0f) x += 1f
            val cx = x * size.width
            val cy = y * size.height
            val tw = ((sin((t * p.twinkleSpeed + p.phase).toDouble()) + 1.0) / 2.0).toFloat()
            val alpha = 0.10f + 0.42f * tw
            // outer soft glow + bright core, kept very small
            drawCircle(color = p.color.copy(alpha = alpha * 0.35f), radius = p.radius * 2.4f, center = Offset(cx, cy))
            drawCircle(color = p.color.copy(alpha = alpha), radius = p.radius, center = Offset(cx, cy))
        }
    }
}
