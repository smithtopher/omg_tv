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
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.type
import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.tween
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.layout.ContentScale
import coil.compose.AsyncImage
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.ui.Alignment
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.layout.size
import androidx.compose.ui.res.painterResource
import androidx.compose.foundation.Image
import kotlinx.coroutines.delay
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
import androidx.tv.material3.Button
import androidx.tv.material3.OutlinedButton
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.platform.LocalContext
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.window.Dialog
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch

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
                CompositionLocalProvider(LocalContentColor provides Color.White, LocalPlay provides ::playStream) {
                    var intro by remember { mutableStateOf(!Intro.shown) }
                    // While the intro plays, keys only skip it (on release, so the press doesn't reach the app).
                    Box(Modifier.fillMaxSize().onPreviewKeyEvent {
                        if (!intro) false
                        else { if (it.type == KeyEventType.KeyUp) intro = false; true }
                    }) {
                        App(resumeTick.intValue, ::play)
                        if (intro) IntroSplash(onDone = { intro = false })
                    }
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        resumeTick.intValue++
        // Back from "Install unknown apps" with it allowed: carry on installing.
        Updater.resume(this)
        // Look for an app update (at most every 6 h; the player is a separate screen, so never mid-film).
        if (Api.baseUrl.isNotEmpty() && Api.token.isNotEmpty() && Updater.state == null) {
            lifecycleScope.launch { runCatching { Updater.check(this@MainActivity) } }
        }
    }

    private fun play(m: Media) {
        startActivity(
            Intent(this, PlayerActivity::class.java)
                .putExtra("id", m.id).putExtra("name", m.name).putExtra("position", m.position),
        )
    }

    /** Stream from Usenet: the player asks the server to open a release, then plays it. */
    private fun playStream(r: StreamRequest) {
        startActivity(
            Intent(this, PlayerActivity::class.java)
                .putExtra("tmdbId", r.tmdbId).putExtra("type", r.type)
                .putExtra("season", r.season ?: -1).putExtra("episode", r.episode ?: -1)
                .putExtra("releaseId", r.releaseId).putExtra("name", r.label).putExtra("fromStart", r.fromStart),
        )
    }
}

private val TABS = listOf("Home", "Movies", "TV", "Search", "Library", "Downloads", "Settings")

@Composable
fun App(resumeTick: Int, onPlay: (Media) -> Unit) {
    var tab by remember { mutableIntStateOf(if (Api.baseUrl.isEmpty() || Api.token.isEmpty()) TABS.lastIndex else 0) }
    var show by remember { mutableStateOf<String?>(null) } // drill-down into a downloaded TV show
    val nav = remember { Nav() }

    val tabFocus = remember { FocusRequester() }
    LaunchedEffect(Unit) { runCatching { tabFocus.requestFocus() } }
    BackHandler(enabled = show != null && nav.detail == null) { show = null; runCatching { tabFocus.requestFocus() } }
    BackHandler(enabled = nav.detail != null) { nav.back() }
    // Back from the player's "Title page" or "Choose another release": that title's page, in the second
    // case with its releases listed. (returnKey is left alone, so Back from there lands on the card
    // that started it.)
    LaunchedEffect(GoToTitle.request) {
        val r = GoToTitle.request ?: return@LaunchedEffect
        // Cleared only at the end: clearing it restarts this effect, which would cancel the lookup.
        val open = nav.detail?.takeIf { it.type == r.type && it.tmdbId == r.tmdbId } // started from its page
        val meta = open ?: runCatching { Api.details(r.type, r.tmdbId).meta }.getOrNull()
        if (meta != null) {
            if (r.season != null) nav.choice["season:${r.tmdbId}"] = r.season.toString()
            if (GoToTitle.releases) nav.pick = r // the page picks this up, also when it's the one already open
            if (open == null) nav.detail = meta
        }
        GoToTitle.request = null
    }
    val backdrop = remember { mutableStateOf<String?>(null) }
    // Tabs switch on focus (Plex-style), but only when the user is actually moving along the tab row.
    // Otherwise a screen change that drops focus onto a tab would hijack the selection: only Left/Right
    // pressed on the row itself counts (moving along the filters and quickly pressing OK jumped to Home).
    var onTabs by remember { mutableStateOf(false) }
    var lastHorizontalKey by remember { mutableLongStateOf(0L) }
    fun userMovingAlongTabs() = SystemClock.uptimeMillis() - lastHorizontalKey < 500

    CompositionLocalProvider(LocalBackdrop provides backdrop, LocalNav provides nav) {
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
            if (code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_DPAD_RIGHT) lastHorizontalKey = if (onTabs) SystemClock.uptimeMillis() else 0L
            false
        },
    ) {
        // Search's keyboard sits on the right; without this, Down from a tab would land on a poster.
        val tabDown = Modifier.focusProperties { if (TABS[tab] == "Search" && nav.detail == null) down = nav.requester(SEARCH_KEYBOARD) }
        TabRow(selectedTabIndex = tab, modifier = Modifier.padding(bottom = 16.dp).onFocusChanged { onTabs = it.hasFocus }) {
            TABS.forEachIndexed { i, label ->
                Tab(selected = tab == i, modifier = tabDown.then(if (tab == i) Modifier.focusRequester(tabFocus) else Modifier), onFocus = { if (userMovingAlongTabs() && tab != i) { tab = i; show = null; nav.close() } }, onClick = { tab = i; show = null; nav.close() }) {
                    Text(label, modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp), style = MaterialTheme.typography.titleMedium)
                }
            }
        }
        // Screens are rebuilt (and so reload) when maintenance ends.
        key(Maintenance.epoch) { Box(Modifier.fillMaxSize()) {
            val detail = nav.detail
            if (detail != null) {
                DetailsScreen(detail, resumeTick)
            } else when (TABS[tab]) {
                "Home" -> HomeScreen(resumeTick, onPlay)
                "Movies" -> CatalogScreen("movie")
                "TV" -> CatalogScreen("tv")
                "Search" -> CatalogSearchScreen()
                "Library" -> if (show == null) LibraryScreen(resumeTick, onPlay, onOpenShow = { show = it })
                             else ShowScreen(show!!, resumeTick, onPlay)
                "Downloads" -> DownloadsScreen(onOpenLibrary = { tab = TABS.indexOf("Library") })
                "Settings" -> SettingsScreen(onSaved = { tab = 0 })
            }
        } }
    }
    if (Maintenance.on) MaintenanceNotice()
    else Updater.state?.let { UpdateNotice(it) }
    }
    }
}

/** Covers the app while the server is in maintenance; checks every 15 s and gets out of the way after. */
@Composable
fun MaintenanceNotice() {
    LaunchedEffect(Unit) {
        while (Maintenance.on) {
            delay(15_000)
            runCatching { Api.maintenanceNote() }.onSuccess { if (it == null) Maintenance.end() else Maintenance.start(it) }
        }
    }
    Box(Modifier.fillMaxSize().background(Bg.copy(alpha = 0.96f)), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Text("Down for maintenance", style = MaterialTheme.typography.headlineLarge)
            if (Maintenance.note.isNotBlank()) Text(Maintenance.note, style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)
            Text("WTFlicks will carry on by itself as soon as it's back.", style = MaterialTheme.typography.bodyLarge, color = Color.White.copy(alpha = 0.7f))
        }
    }
}

/** The update offer, its download, and the one-time permission step. Back = Later. */
@Composable
fun UpdateNotice(s: Updater.State) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val first = remember { FocusRequester() }
    var noSettings by remember { mutableStateOf(false) }
    val dim = Color.White.copy(alpha = 0.7f)
    Dialog(onDismissRequest = { if (s is Updater.Offer) Updater.later(ctx) else if (s !is Updater.Downloading) Updater.state = null }) {
        Column(
            Modifier.width(700.dp).background(Color(0xFF1C1C22), RoundedCornerShape(12.dp)).padding(32.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            // The app's icon beside a title, so it's clear at a glance what this is about.
            @Composable fun header(title: String, sub: String?) = Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(20.dp)) {
                Image(painterResource(R.mipmap.ic_launcher), contentDescription = null, modifier = Modifier.size(72.dp).clip(RoundedCornerShape(16.dp)))
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(title, style = MaterialTheme.typography.headlineSmall)
                    if (sub != null) Text(sub, color = dim)
                }
            }
            when (s) {
                is Updater.Offer -> {
                    header("Update available", "WTFlicks ${Updater.installed} → ${s.version}")
                    if (s.notes.isNotEmpty()) {
                        Text("What's new", style = MaterialTheme.typography.titleMedium, color = Accent)
                        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            s.notes.take(4).forEach { (v, text) ->
                                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                    Text(v, color = dim, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.width(52.dp))
                                    // Release notes are commit subjects: the first clause says it, the rest is detail.
                                    Text(text.substringBefore(';').substringBefore(" (").trim(), style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                }
                            }
                            if (s.notes.size > 4) Text("…and ${s.notes.size - 4} earlier ${if (s.notes.size == 5) "update" else "updates"}", color = dim, style = MaterialTheme.typography.bodyMedium)
                        }
                    }
                    Text("Your sign-in and settings are kept.", color = dim, style = MaterialTheme.typography.bodyMedium)
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Button(onClick = { scope.launch { Updater.download(ctx, s) } }, modifier = Modifier.focusRequester(first)) { Text("Update now") }
                        OutlinedButton(onClick = { Updater.later(ctx) }) { Text("Later") }
                    }
                }
                is Updater.Downloading -> {
                    header("Downloading ${s.version}…", "This takes a moment. Android asks you to confirm the install next.")
                    Box(Modifier.fillMaxWidth().height(8.dp).background(Color.White.copy(alpha = 0.15f), RoundedCornerShape(4.dp))) {
                        Box(Modifier.fillMaxHeight().fillMaxWidth(s.percent / 100f).background(Accent, RoundedCornerShape(4.dp)))
                    }
                    Text("${s.percent}%", color = dim)
                }
                is Updater.NeedsPermission -> {
                    header("One more step", "Only needed once")
                    Text(
                        if (noSettings) "This TV won't open that setting from an app. Go to Settings → My Fire TV → Developer options → Install unknown apps, turn on WTFlicks, then come back and choose Install."
                        else "To install updates, WTFlicks needs permission to install apps. Turn on WTFlicks on the next screen, then come back.",
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Button(onClick = { if (!Updater.openPermission(ctx)) noSettings = true }, modifier = Modifier.focusRequester(first)) { Text("Open settings") }
                        OutlinedButton(onClick = { Updater.install(ctx, s.version, s.file) }) { Text("Install") }
                        OutlinedButton(onClick = { Updater.state = null }) { Text("Later") }
                    }
                }
                is Updater.Failed -> {
                    header("Update failed", null)
                    Text(s.message)
                    Button(onClick = { Updater.state = null }, modifier = Modifier.focusRequester(first)) { Text("Close") }
                }
            }
        }
    }
    LaunchedEffect(s::class) { runCatching { delay(100); first.requestFocus() } }
}
