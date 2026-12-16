@file:OptIn(ExperimentalTvMaterial3Api::class)

package com.omgtv

import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.lifecycleScope
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Button
import androidx.tv.material3.Card
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.ListItem
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.OutlinedButton
import androidx.tv.material3.Text
import coil.compose.AsyncImage
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The big faded artwork behind every screen; screens set it as focus moves. */
val LocalBackdrop = staticCompositionLocalOf<MutableState<String?>> { error("no backdrop") }

val Media.groupKey get() = meta?.let { "${it.type}:${it.tmdbId}" } ?: "raw:${showTitle.lowercase()}"
val Media.displayTitle get() = meta?.title ?: showTitle
val Media.episodeLabel get() = if (season != null && episode != null) "S${season}·E$episode" else ""

val Muted = Color(0xFFAAAAAA)

@Composable
fun SetBackdrop(url: String?) {
    val bg = LocalBackdrop.current
    LaunchedEffect(url) { bg.value = url }
}

// ---------- shared bits ----------

@Composable
fun Message(text: String) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Text(text, style = MaterialTheme.typography.titleMedium, color = Muted)
    }
}

fun fallbackBrush(seed: String): Brush {
    val hue = ((seed.hashCode() and 0x7fffffff) % 360).toFloat()
    return Brush.linearGradient(listOf(Color.hsv(hue, 0.55f, 0.45f), Color.hsv((hue + 40) % 360, 0.65f, 0.18f)))
}

@Composable
private fun ProgressBar(progress: Float?, modifier: Modifier) {
    if (progress == null || progress <= 0f) return
    Box(modifier.fillMaxWidth().height(4.dp).background(Color(0x88000000))) {
        Box(Modifier.fillMaxHeight().fillMaxWidth(progress.coerceIn(0f, 1f)).background(Accent))
    }
}

/** Portrait poster with the title underneath. */
@Composable
fun PosterTile(
    title: String, subtitle: String, poster: String?, backdrop: String?,
    progress: Float? = null, watched: Boolean = false, focusRequester: FocusRequester? = null, onLongClick: (() -> Unit)? = null, onClick: () -> Unit,
) {
    val bg = LocalBackdrop.current
    Column(Modifier.width(150.dp)) {
        Card(
            onClick = onClick,
            onLongClick = onLongClick,
            modifier = Modifier.width(150.dp).height(225.dp)
                .then(if (focusRequester != null) Modifier.focusRequester(focusRequester) else Modifier)
                .onFocusChanged { if (it.isFocused && backdrop != null) bg.value = backdrop },
        ) {
            Box(Modifier.fillMaxSize().background(fallbackBrush(title))) {
                if (poster != null) {
                    AsyncImage(model = poster, contentDescription = title, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
                } else {
                    Text(title, style = MaterialTheme.typography.titleSmall, color = Color.White, modifier = Modifier.align(Alignment.BottomStart).padding(10.dp))
                }
                if (watched) WatchedBadge(Modifier.align(Alignment.TopEnd))
                ProgressBar(progress, Modifier.align(Alignment.BottomStart))
            }
        }
        Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(top = 14.dp))
        Text(subtitle, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall, color = Muted)
    }
}

/** 16:9 tile for episodes / continue watching. */
@Composable
fun WideTile(
    title: String, subtitle: String, image: String?, backdrop: String?, progress: Float?, watched: Boolean,
    focusRequester: FocusRequester? = null, onFocus: (() -> Unit)? = null, onLongClick: (() -> Unit)? = null, onClick: () -> Unit,
) {
    val bg = LocalBackdrop.current
    Column(Modifier.width(260.dp)) {
        Card(
            onClick = onClick,
            onLongClick = onLongClick,
            modifier = Modifier.width(260.dp).height(146.dp)
                .then(if (focusRequester != null) Modifier.focusRequester(focusRequester) else Modifier)
                .onFocusChanged {
                    if (it.isFocused) { if (backdrop != null) bg.value = backdrop; onFocus?.invoke() }
                },
        ) {
            Box(Modifier.fillMaxSize().background(fallbackBrush(title))) {
                if (image != null) AsyncImage(model = image, contentDescription = title, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
                if (watched) WatchedBadge(Modifier.align(Alignment.TopEnd))
                ProgressBar(progress, Modifier.align(Alignment.BottomStart))
            }
        }
        Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(top = 14.dp))
        Text(subtitle, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall, color = Muted)
    }
}

@Composable
private fun WatchedBadge(modifier: Modifier) {
    Box(modifier.padding(8.dp).size(26.dp).background(Accent, RoundedCornerShape(13.dp)), contentAlignment = Alignment.Center) {
        Text("✓", color = Color.Black, style = MaterialTheme.typography.labelMedium)
    }
}

@Composable
fun RowTitle(text: String) =
    Text(text, style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(bottom = 10.dp))

private fun Media.progressFraction() = duration?.takeIf { it > 0 }?.let { (position / it).toFloat() }

@Composable
private fun <T> rememberLoad(key: Any?, block: suspend () -> T): Triple<T?, String?, Boolean> {
    var data by remember { mutableStateOf<T?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(true) }
    LaunchedEffect(key) {
        loading = true
        try {
            data = block(); error = null
        } catch (e: Exception) {
            error = e.message ?: e.toString()
        }
        loading = false
    }
    return Triple(data, error, loading)
}

// ---------- Library ----------

@Composable
fun LibraryScreen(resumeTick: Int, onPlay: (Media) -> Unit, onOpenShow: (String) -> Unit) {
    val (items, error, loading) = rememberLoad(resumeTick) { Api.library() }
    when {
        items == null && loading -> Message("Loading library…")
        error != null && items == null -> Message("Can't reach server: $error")
        items.isNullOrEmpty() -> Message("Your library is empty. Find something in Movies, TV or Search.")
        else -> {
            val continueWatching = items.filter { it.position > 30 && !it.watched }
            val movies = items.filter { it.kind == "movie" }
            val shows = items.filter { it.kind == "tv" }.groupBy { it.groupKey }
            LazyColumn(verticalArrangement = Arrangement.spacedBy(24.dp), contentPadding = PaddingValues(bottom = 48.dp)) {
                if (continueWatching.isNotEmpty()) item {
                    RowTitle("Continue Watching")
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(16.dp), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp)) {
                        items(continueWatching, key = { it.id }) { m ->
                            WideTile(
                                if (m.kind == "tv") "${m.displayTitle} · ${m.episodeLabel}" else m.displayTitle,
                                "${formatTime(m.position)} of ${m.duration?.let { formatTime(it) } ?: "?"}",
                                m.episodeMeta?.still ?: m.meta?.backdrop, m.meta?.backdrop, m.progressFraction(), false,
                            ) { onPlay(m) }
                        }
                    }
                }
                item {
                    RowTitle("Recently Added")
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(16.dp), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp)) {
                        items(items.take(20), key = { it.id }) { m ->
                            PosterTile(
                                m.displayTitle,
                                if (m.kind == "tv") "${m.episodeLabel} ${m.episodeMeta?.name ?: ""}" else (m.meta?.year?.toString() ?: formatSize(m.size)),
                                m.meta?.poster, m.meta?.backdrop, m.progressFraction(), m.watched,
                            ) { onPlay(m) }
                        }
                    }
                }
                if (movies.isNotEmpty()) item {
                    RowTitle("Movies")
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(16.dp), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp)) {
                        items(movies, key = { it.id }) { m ->
                            PosterTile(m.displayTitle, m.meta?.year?.toString() ?: "", m.meta?.poster, m.meta?.backdrop, m.progressFraction(), m.watched) { onPlay(m) }
                        }
                    }
                }
                if (shows.isNotEmpty()) item {
                    RowTitle("TV Shows")
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(16.dp), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp)) {
                        items(shows.entries.toList(), key = { it.key }) { (key, eps) ->
                            val first = eps.first()
                            PosterTile(
                                first.displayTitle, "${eps.size} episode${if (eps.size == 1) "" else "s"}",
                                first.meta?.poster, first.meta?.backdrop, null, eps.all { it.watched },
                            ) { onOpenShow(key) }
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun ShowScreen(showKey: String, resumeTick: Int, onPlay: (Media) -> Unit) {
    val (items, error, _) = rememberLoad(resumeTick) { Api.library().filter { it.groupKey == showKey } }
    if (items.isNullOrEmpty()) return Message(error ?: "Loading…")
    val meta = items.first().meta
    SetBackdrop(meta?.backdrop)
    val seasons = items.sortedWith(compareBy({ it.season ?: 0 }, { it.episode ?: 0 })).groupBy { it.season ?: 0 }
    val firstEp = remember { FocusRequester() }
    val firstId = seasons.values.first().first().id
    LaunchedEffect(showKey) { delay(50); runCatching { firstEp.requestFocus() } }
    LazyColumn(verticalArrangement = Arrangement.spacedBy(24.dp), contentPadding = PaddingValues(bottom = 48.dp)) {
        item { TitleHeader(items.first().displayTitle, meta) }
        seasons.forEach { (season, eps) ->
            item {
                RowTitle("Season $season")
                LazyRow(horizontalArrangement = Arrangement.spacedBy(16.dp), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp)) {
                    items(eps, key = { it.id }) { m ->
                        WideTile(
                            "${m.episode ?: "?"}. ${m.episodeMeta?.name ?: m.file}",
                            m.duration?.let { formatTime(it) } ?: formatSize(m.size),
                            m.episodeMeta?.still ?: meta?.backdrop, meta?.backdrop, m.progressFraction(), m.watched,
                            focusRequester = if (m.id == firstId) firstEp else null,
                        ) { onPlay(m) }
                    }
                }
            }
        }
    }
}

@Composable
fun TitleHeader(fallbackTitle: String, meta: Meta?) {
    Column(Modifier.width(760.dp)) {
        Text(meta?.title ?: fallbackTitle, style = MaterialTheme.typography.displaySmall)
        val facts = listOfNotNull(meta?.year?.toString(), meta?.rating?.let { "★ $it" }, meta?.type?.let { if (it == "tv") "TV series" else "Film" })
        if (facts.isNotEmpty()) Text(facts.joinToString("  ·  "), color = Muted, modifier = Modifier.padding(top = 4.dp))
        if (!meta?.overview.isNullOrBlank()) {
            Text(meta!!.overview, maxLines = 4, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.padding(top = 12.dp))
        }
    }
}

// ---------- Releases ----------

@Composable
fun ReleaseList(releases: List<Release>, firstFocus: FocusRequester? = null, onPlay: ((Release) -> Unit)? = null) {
    val scope = rememberCoroutineScope()
    val state = remember { mutableStateMapOf<String, String>() } // id -> "Queued ✓" / error
    fun download(r: Release) {
        if (state[r.id] == "Queued ✓" || state[r.id] == "Sending…") return
        state[r.id] = "Sending…"
        scope.launch { state[r.id] = try { Api.grab(r.id); "Queued ✓" } catch (e: Exception) { "Failed: ${e.message}" } }
    }
    LazyColumn(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        itemsIndexed(releases, key = { _, r -> r.id }) { i, r ->
            val ep = if (r.season != null && r.episode != null) "S%02dE%02d  ".format(r.season, r.episode) else ""
            ListItem(
                selected = false,
                modifier = if (i == 0 && firstFocus != null) Modifier.focusRequester(firstFocus) else Modifier,
                onClick = { if (onPlay != null) onPlay(r) else download(r) },
                onLongClick = { download(r) },
                headlineContent = { Text(listOfNotNull(ep + (r.quality ?: ""), if (r.pack) "season pack" else null).joinToString("  ·  "), maxLines = 1) },
                supportingContent = { Text(r.title, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall) },
                trailingContent = {
                    Column(horizontalAlignment = Alignment.End) {
                        Text(state[r.id] ?: formatSize(r.size), color = if (state[r.id] != null) Accent else Color.Unspecified)
                        r.grabs?.let { Text("$it grabs", style = MaterialTheme.typography.bodySmall) }
                    }
                },
            )
        }
    }
}

@Composable
fun TvTextField(value: String, onChange: (String) -> Unit, placeholder: String, modifier: Modifier = Modifier, number: Boolean = false, email: Boolean = false, onDone: () -> Unit = {}) {
    val keyboard = LocalSoftwareKeyboardController.current
    var focused by remember { mutableStateOf(false) }
    BasicTextField(
        value = value,
        onValueChange = onChange,
        singleLine = true,
        textStyle = TextStyle(color = Color.White, fontSize = 20.sp),
        cursorBrush = SolidColor(Accent),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done, keyboardType = when {
            number -> androidx.compose.ui.text.input.KeyboardType.NumberPassword
            email -> androidx.compose.ui.text.input.KeyboardType.Email
            else -> androidx.compose.ui.text.input.KeyboardType.Text
        }),
        keyboardActions = KeyboardActions(onDone = { keyboard?.hide(); onDone() }),
        modifier = modifier
            .onFocusChanged { focused = it.isFocused }
            .onPreviewKeyEvent {
                // Fire TV remote: centre button opens the on-screen keyboard
                if (it.nativeKeyEvent.action == KeyEvent.ACTION_UP &&
                    (it.nativeKeyEvent.keyCode == KeyEvent.KEYCODE_DPAD_CENTER || it.nativeKeyEvent.keyCode == KeyEvent.KEYCODE_ENTER)
                ) { keyboard?.show(); true } else false
            }
            .border(2.dp, if (focused) Accent else Color(0xFF444444), RoundedCornerShape(8.dp))
            .background(Color(0xFF1C1C22), RoundedCornerShape(8.dp))
            .padding(horizontal = 16.dp, vertical = 12.dp),
        decorationBox = { inner ->
            Box {
                if (value.isEmpty()) Text(placeholder, color = Color(0xFF777777), fontSize = 20.sp)
                inner()
            }
        },
    )
}

// ---------- Downloads ----------

@Composable
fun DownloadsScreen(onOpenLibrary: () -> Unit) {
    var data by remember { mutableStateOf<Downloads?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var tick by remember { mutableStateOf(0) }
    val scope = rememberCoroutineScope()
    SetBackdrop(null)

    LaunchedEffect(tick) {
        while (true) {
            try { data = Api.downloads(); error = null } catch (e: Exception) { error = e.message }
            delay(2000)
        }
    }

    val d = data ?: return Message(error ?: "Loading…")
    LazyColumn(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        item {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp), modifier = Modifier.padding(bottom = 8.dp)) {
                Text(if (d.paused) "Paused" else if (d.queue.isEmpty()) "Idle" else "Downloading · ${d.speed}B/s", style = MaterialTheme.typography.titleMedium)
                OutlinedButton(onClick = { scope.launch { runCatching { Api.setPaused(!d.paused) }; tick++ } }) {
                    Text(if (d.paused) "Resume" else "Pause")
                }
                Text("Long-press an item to remove it", style = MaterialTheme.typography.bodySmall, color = Color(0xFF888888))
            }
        }
        items(d.queue, key = { "q" + it.id }) { q ->
            ListItem(
                selected = false,
                onClick = {},
                onLongClick = { scope.launch { runCatching { Api.deleteDownload(q.id, true) }; tick++ } },
                headlineContent = { Text(q.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                supportingContent = {
                    Column {
                        Text("${q.status} · ${q.percent}% · ${q.timeLeft} left", style = MaterialTheme.typography.bodySmall)
                        Box(Modifier.padding(top = 6.dp).fillMaxWidth().height(4.dp).background(Color(0xFF333333))) {
                            Box(Modifier.fillMaxHeight().fillMaxWidth(q.percent / 100f).background(Accent))
                        }
                    }
                },
            )
        }
        if (d.history.isNotEmpty()) item {
            Text("History", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 16.dp, bottom = 4.dp))
        }
        items(d.history, key = { "h" + it.id }) { h ->
            ListItem(
                selected = false,
                onClick = { if (h.status == "Completed") onOpenLibrary() },
                onLongClick = { scope.launch { runCatching { Api.deleteDownload(h.id, false) }; tick++ } },
                headlineContent = { Text(h.name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                supportingContent = { Text(h.failMessage ?: h.status, style = MaterialTheme.typography.bodySmall) },
                trailingContent = {
                    Text(
                        when (h.status) { "Completed" -> "▶ Ready"; "Failed" -> "✗"; else -> h.status },
                        color = if (h.status == "Failed") Color(0xFFE57373) else Accent,
                    )
                },
            )
        }
    }
}

// ---------- Settings ----------

@Composable
fun SettingsScreen(onSaved: () -> Unit) {
    val ctx = LocalContext.current
    var server by remember { mutableStateOf(Api.baseUrl) }
    var email by remember { mutableStateOf(Api.email) }
    var code by remember { mutableStateOf("") }
    var status by remember { mutableStateOf<String?>(null) }
    var paired by remember { mutableStateOf(Api.baseUrl.isNotEmpty() && Api.token.isNotEmpty()) }
    val scope = rememberCoroutineScope()
    SetBackdrop(null)

    fun describe(s: org.json.JSONObject): String {
        val missing = listOfNotNull(
            "an indexer".takeUnless { s.optBoolean("indexer") },
            "a Usenet provider".takeUnless { s.optBoolean("usenet") },
            "a TMDB key".takeUnless { s.optBoolean("tmdb") },
        )
        val where = s.optString("setupUrl").ifEmpty { Api.baseUrl }
        return if (missing.isEmpty()) "Connected to ${s.optString("name")}. All set."
        else "Connected to ${s.optString("name")}, but the server still needs ${missing.joinToString(", ")}. Finish setup at $where"
    }

    fun pair() {
        val url = Api.serverUrl(server)
        if (url != server.trim().trimEnd('/')) server = url // show what we'll actually use (e.g. https://)
        if (!email.trim().contains('@')) { status = "Enter your email address"; return }
        if (code.trim().length != 6) { status = "Enter your 6-digit code"; return }
        status = "Signing in…"
        scope.launch {
            try {
                val (token, who) = Api.pair(url, email.trim(), code.trim())
                Api.save(ctx, url, token, who)
                paired = true
                code = ""
                status = describe(Api.status())
                Api.invalidate("")
                // Look for an app update now rather than next time the app comes to the front.
                // The activity's scope, as this screen (and its scope) goes away below.
                (ctx as? androidx.activity.ComponentActivity)?.lifecycleScope?.launch { runCatching { Updater.check(ctx) } }
                delay(1500)
                onSaved()
            } catch (e: Exception) {
                status = "Couldn't sign in: ${e.message}"
            }
        }
    }

    fun test() {
        status = "Connecting…"
        scope.launch { status = try { describe(Api.status()) } catch (e: Exception) { "Failed: ${e.message}" } }
    }

    LaunchedEffect(Unit) {
        if (Api.baseUrl.isEmpty()) {
            status = "Looking for the WTFlicks server on your network…"
            val found = Api.discover()
            status = if (found != null) { server = found; "Found $found. Sign in with your email and code." }
                     else "No server found automatically. Enter the address the server printed (e.g. http://192.168.1.20:32500)."
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(16.dp), modifier = Modifier.width(760.dp)) {
        Text("Server", style = MaterialTheme.typography.titleLarge)
        TvTextField(server, { server = it; paired = false }, "http://192.168.x.x:32500", Modifier.fillMaxWidth())
        if (!paired) {
            Text("Email", style = MaterialTheme.typography.titleLarge)
            TvTextField(email, { email = it.trim() }, "you@example.com", Modifier.fillMaxWidth(), email = true)
            Text("Your 6-digit code", style = MaterialTheme.typography.titleLarge)
            TvTextField(code, { code = it.filter(Char::isDigit).take(6) }, "6-digit code", Modifier.width(320.dp), number = true, onDone = ::pair)
            Text(
                "No access yet? In a browser, open ${if (server.isBlank()) "the server's address" else Api.serverUrl(server)}/register to ask for it.",
                color = Muted, style = MaterialTheme.typography.bodySmall,
            )
        } else if (Api.email.isNotEmpty()) {
            Text("Signed in as ${Api.email}", color = Muted)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            if (!paired) Button(onClick = ::pair) { Text("Sign in") }
            else {
                Button(onClick = ::test) { Text("Test connection") }
                OutlinedButton(onClick = { paired = false; status = "Sign in with your email and code" }) { Text("Sign in again") }
            }
            OutlinedButton(onClick = {
                status = "Searching…"
                scope.launch { val f = Api.discover(); if (f != null) { if (f != server) paired = false; server = f; status = "Found $f" } else status = "Nothing answered" }
            }) { Text("Find server") }
        }
        status?.let { Text(it) }
        Spacer(Modifier.size(24.dp))
        var introSound by remember { mutableStateOf(Intro.soundOn(ctx)) }
        OutlinedButton(onClick = { introSound = !introSound; Intro.setSound(ctx, introSound) }) {
            Text(if (introSound) "Startup sound: on" else "Startup sound: off")
        }
        Row(horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("App version ${Updater.installed}", color = Muted)
            if (paired) OutlinedButton(onClick = {
                status = "Checking for updates…"
                scope.launch { status = try { Updater.check(ctx, byHand = true) } catch (e: Exception) { "Couldn't check for updates: ${e.message}" } }
            }) { Text("Check for updates") }
        }
        Text("Device decoders: ${DeviceCaps.query()}", style = MaterialTheme.typography.bodySmall, color = Color(0xFF888888))
    }
}
