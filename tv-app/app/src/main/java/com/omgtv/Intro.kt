package com.omgtv

import android.content.Context
import android.media.MediaPlayer
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The opening logo: once each time the app starts, not each time the viewer comes back to it. */
object Intro {
    var shown = false
    private fun prefs(ctx: Context) = ctx.getSharedPreferences("omgtv", Context.MODE_PRIVATE)
    fun soundOn(ctx: Context) = prefs(ctx).getBoolean("introSound", true)
    fun setSound(ctx: Context, on: Boolean) = prefs(ctx).edit().putBoolean("introSound", on).apply()
}

/** The icon swells in, pulses twice with an orange glow, then the app fades in (~2 s). Any key skips it. */
@Composable
fun IntroSplash(onDone: () -> Unit) {
    val ctx = LocalContext.current
    val scale = remember { Animatable(0.6f) }
    val shown = remember { Animatable(0f) }
    val glow = remember { Animatable(0f) }
    val cover = remember { Animatable(1f) }
    val player = remember { if (Intro.soundOn(ctx)) runCatching { MediaPlayer.create(ctx, R.raw.intro) }.getOrNull() else null }
    DisposableEffect(Unit) { onDispose { runCatching { player?.release() } } }
    LaunchedEffect(Unit) {
        Intro.shown = true
        runCatching { player?.start() }
        launch { shown.animateTo(1f, tween(350)) }
        scale.animateTo(1f, tween(450, easing = FastOutSlowInEasing))
        repeat(2) {
            launch { glow.animateTo(1f, tween(200)) }
            scale.animateTo(1.09f, tween(200, easing = FastOutSlowInEasing))
            launch { glow.animateTo(0f, tween(300)) }
            scale.animateTo(1f, tween(300, easing = FastOutSlowInEasing))
        }
        delay(200)
        launch { scale.animateTo(1.3f, tween(450)) }
        cover.animateTo(0f, tween(450))
        onDone()
    }
    Box(Modifier.fillMaxSize().graphicsLayer { alpha = cover.value }.background(Color.Black), contentAlignment = Alignment.Center) {
        Box(
            Modifier.size(520.dp).graphicsLayer { alpha = glow.value; scaleX = scale.value; scaleY = scale.value }
                .background(Brush.radialGradient(listOf(Color(0xFFFF8A00).copy(alpha = 0.85f), Color(0xFFFF5A00).copy(alpha = 0.35f), Color.Transparent))),
        )
        Image(
            painterResource(R.drawable.intro_logo), contentDescription = "WTFlicks",
            modifier = Modifier.size(300.dp).graphicsLayer { alpha = shown.value; scaleX = scale.value; scaleY = scale.value },
        )
    }
}
