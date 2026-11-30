@file:OptIn(ExperimentalTvMaterial3Api::class)

package com.omgtv

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import android.os.SystemClock
import android.view.KeyEvent
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.tween
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.layout.ContentScale
import coil.compose.AsyncImage
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.LocalContentColor
import androidx.compose.runtime.CompositionLocalProvider
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.Tab
import androidx.tv.material3.TabRow
import androidx.tv.material3.Text
import androidx.tv.material3.darkColorScheme

val Accent = Color(0xFFE5A00D)
val Bg = Color(0xFF101014)

class MainActivity : ComponentActivity() {
    // Bumped every time we come back from the player so the library refreshes resume points.
    private val resumeTick = mutableIntStateOf(0)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Api.load(this)
        setContent {
            MaterialTheme(colorScheme = darkColorScheme(primary = Accent, background = Bg, surface = Color(0xFF1C1C22))) {
                CompositionLocalProvider(LocalContentColor provides Color.White) {
                    App(resumeTick.intValue, ::play)
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        resumeTick.intValue++
    }

    private fun play(m: Media) {
        startActivity(
            Intent(this, PlayerActivity::class.java)
                .putExtra("id", m.id).putExtra("name", m.name).putExtra("position", m.position),
        )
    }
}

private val TABS = listOf("Library", "Movies", "TV", "Search", "Downloads", "Settings")

@Composable
fun App(resumeTick: Int, onPlay: (Media) -> Unit) {
    var tab by remember { mutableIntStateOf(if (Api.baseUrl.isEmpty()) TABS.lastIndex else 0) }
    var show by remember { mutableStateOf<String?>(null) } // drill-down into a TV show

    val tabFocus = remember { FocusRequester() }
    LaunchedEffect(Unit) { runCatching { tabFocus.requestFocus() } }
    BackHandler(enabled = show != null) { show = null; runCatching { tabFocus.requestFocus() } }
    val backdrop = remember { mutableStateOf<String?>(null) }
    // Tabs switch on focus (Plex-style), but only when the user is actually moving along the tab row.
    // Otherwise a screen change that drops focus onto a tab would hijack the selection.
    var lastHorizontalKey by remember { mutableLongStateOf(0L) }
    fun userMovingAlongTabs() = SystemClock.uptimeMillis() - lastHorizontalKey < 500

    CompositionLocalProvider(LocalBackdrop provides backdrop) {
    Box(Modifier.fillMaxSize().background(Bg)) {
        // Faded artwork of whatever is focused, Plex-style
        Crossfade(targetState = backdrop.value, animationSpec = tween(400), label = "backdrop") { url ->
            if (url != null) Box(Modifier.fillMaxSize()) {
                AsyncImage(model = url, contentDescription = null, contentScale = ContentScale.Crop, alpha = 0.35f, modifier = Modifier.fillMaxSize())
                Box(Modifier.fillMaxSize().background(Brush.horizontalGradient(listOf(Bg, Bg.copy(alpha = 0.6f), Color.Transparent))))
                Box(Modifier.fillMaxSize().background(Brush.verticalGradient(listOf(Color.Transparent, Bg.copy(alpha = 0.9f)))))
            }
        }
    Column(
        Modifier.fillMaxSize().padding(horizontal = 48.dp, vertical = 24.dp).onPreviewKeyEvent {
            val code = it.nativeKeyEvent.keyCode
            if (code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT) lastHorizontalKey = SystemClock.uptimeMillis()
            false
        },
    ) {
        TabRow(selectedTabIndex = tab, modifier = Modifier.padding(bottom = 16.dp)) {
            TABS.forEachIndexed { i, label ->
                Tab(selected = tab == i, modifier = if (tab == i) Modifier.focusRequester(tabFocus) else Modifier, onFocus = { if (userMovingAlongTabs() && tab != i) { tab = i; show = null } }, onClick = { tab = i; show = null }) {
                    Text(label, modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp), style = MaterialTheme.typography.titleMedium)
                }
            }
        }
        Box(Modifier.fillMaxSize()) {
            when (TABS[tab]) {
                "Library" -> if (show == null) LibraryScreen(resumeTick, onPlay, onOpenShow = { show = it })
                             else ShowScreen(show!!, resumeTick, onPlay)
                "Movies" -> BrowseScreen("movies")
                "TV" -> BrowseScreen("tv")
                "Search" -> SearchScreen()
                "Downloads" -> DownloadsScreen(onOpenLibrary = { tab = 0 })
                "Settings" -> SettingsScreen(onSaved = { tab = 0 })
            }
        }
    }
    }
    }
}
