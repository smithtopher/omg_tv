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

private val Muted = Color(0xFFAAAAAA)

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

private fun fallbackBrush(seed: String): Brush {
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
    progress: Float? = null, watched: Boolean = false, focusRequester: FocusRequester? = null, onClick: () -> Unit,
) {
    val bg = LocalBackdrop.current
    Column(Modifier.width(150.dp)) {
        Card(
            onClick = onClick,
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
    focusRequester: FocusRequester? = null, onClick: () -> Unit,
) {
    val bg = LocalBackdrop.current
    Column(Modifier.width(260.dp)) {
        Card(
            onClick = onClick,
            modifier = Modifier.width(260.dp).height(146.dp)
                .then(if (focusRequester != null) Modifier.focusRequester(focusRequester) else Modifier)
                .onFocusChanged { if (it.isFocused && backdrop != null) bg.value = backdrop },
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
private fun RowTitle(text: String) =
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

// ---------- Indexer: poster grid -> title details -> releases ----------

private data class TitleGroup(val key: String, val releases: List<Release>) {
    val first get() = releases.first()
    val title get() = first.meta?.title ?: first.showTitle
}

private fun groupReleases(rs: List<Release>) = rs.groupBy { it.groupKey }.map { (k, v) -> TitleGroup(k, v) }

/** Grid of posters; picking one opens its details and the list of downloadable releases. */
@Composable
fun ReleaseBrowser(releases: List<Release>, header: @Composable () -> Unit = {}) {
    val groups = remember(releases) { groupReleases(releases) }
    var open by remember { mutableStateOf<String?>(null) }
    val gridState = rememberLazyGridState()
    val tileFocus = remember { mutableMapOf<String, FocusRequester>() }
    var returnTo by remember { mutableStateOf<String?>(null) }

    BackHandler(enabled = open != null) { returnTo = open; open = null }

    val current = groups.firstOrNull { it.key == open }
    if (current != null) {
        TitleDetails(current)
    } else {
        PosterGrid(groups, gridState, tileFocus, header) { open = it }
        LaunchedEffect(returnTo) {
            returnTo?.let { key -> delay(50); runCatching { tileFocus[key]?.requestFocus() } }
        }
    }
}

@Composable
private fun PosterGrid(
    groups: List<TitleGroup>, state: LazyGridState, tileFocus: MutableMap<String, FocusRequester>,
    header: @Composable () -> Unit, onOpen: (String) -> Unit,
) {
    LazyVerticalGrid(
        columns = GridCells.Adaptive(150.dp), state = state,
        horizontalArrangement = Arrangement.spacedBy(20.dp), verticalArrangement = Arrangement.spacedBy(20.dp),
        contentPadding = PaddingValues(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 48.dp),
    ) {
        item(span = { androidx.compose.foundation.lazy.grid.GridItemSpan(maxLineSpan) }) { header() }
        items(groups, key = { it.key }) { g ->
            val n = g.releases.size
            val sub = listOfNotNull(g.first.meta?.year?.toString(), if (n > 1) "$n releases" else formatSize(g.first.size)).joinToString(" · ")
            PosterTile(
                g.title, sub, g.first.meta?.poster, g.first.meta?.backdrop,
                focusRequester = tileFocus.getOrPut(g.key) { FocusRequester() },
            ) { onOpen(g.key) }
        }
    }
}

@Composable
private fun TitleDetails(group: TitleGroup) {
    val meta = group.first.meta
    SetBackdrop(meta?.backdrop)
    val firstItem = remember { FocusRequester() }
    LaunchedEffect(group.key) { delay(50); runCatching { firstItem.requestFocus() } }
    val sorted = if (group.first.kind == "tv") {
        group.releases.sortedWith(compareByDescending<Release> { it.season ?: 0 }.thenByDescending { it.episode ?: 0 })
    } else group.releases

    Row(horizontalArrangement = Arrangement.spacedBy(32.dp)) {
        Box(Modifier.width(220.dp).height(330.dp).background(fallbackBrush(group.title), RoundedCornerShape(12.dp))) {
            meta?.poster?.let { AsyncImage(model = it, contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize()) }
        }
        Column {
            TitleHeader(group.title, meta)
            Text("Pick a release to download", color = Muted, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 20.dp, bottom = 6.dp))
            ReleaseList(sorted, firstItem)
        }
    }
}

@Composable
fun ReleaseList(releases: List<Release>, firstFocus: FocusRequester? = null) {
    val scope = rememberCoroutineScope()
    val state = remember { mutableStateMapOf<String, String>() } // id -> "Queued ✓" / error
    LazyColumn(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        itemsIndexed(releases, key = { _, r -> r.id }) { i, r ->
            val ep = if (r.season != null && r.episode != null) "S%02dE%02d  ".format(r.season, r.episode) else ""
            ListItem(
                selected = false,
                modifier = if (i == 0 && firstFocus != null) Modifier.focusRequester(firstFocus) else Modifier,
                onClick = {
                    if (state[r.id] == "Queued ✓" || state[r.id] == "Sending…") return@ListItem
                    state[r.id] = "Sending…"
                    scope.launch {
                        state[r.id] = try { Api.grab(r.id); "Queued ✓" } catch (e: Exception) { "Failed: ${e.message}" }
                    }
                },
                headlineContent = { Text(ep + (r.quality ?: "") , maxLines = 1) },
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
fun BrowseScreen(cat: String) {
    val (items, error, loading) = rememberLoad(cat) { Api.browse(cat) }
    when {
        loading && items == null -> Message("Fetching latest from omgwtfnzbs…")
        error != null -> Message(error)
        items.isNullOrEmpty() -> Message("Nothing here")
        else -> ReleaseBrowser(items)
    }
}

@Composable
fun TvTextField(value: String, onChange: (String) -> Unit, placeholder: String, modifier: Modifier = Modifier, onDone: () -> Unit = {}) {
    val keyboard = LocalSoftwareKeyboardController.current
    var focused by remember { mutableStateOf(false) }
    BasicTextField(
        value = value,
        onValueChange = onChange,
        singleLine = true,
        textStyle = TextStyle(color = Color.White, fontSize = 20.sp),
        cursorBrush = SolidColor(Accent),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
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

@Composable
fun SearchScreen() {
    var query by remember { mutableStateOf("") }
    var cat by remember { mutableStateOf("all") }
    var results by remember { mutableStateOf<List<Release>?>(null) }
    var status by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    fun run() {
        if (query.isBlank()) return
        status = "Searching…"
        scope.launch {
            try {
                results = Api.search(query, cat)
                status = if (results!!.isEmpty()) "No results" else null
            } catch (e: Exception) {
                status = e.message
            }
        }
    }

    val header: @Composable () -> Unit = {
        Column {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                TvTextField(query, { query = it }, "Search omgwtfnzbs…", Modifier.width(520.dp), onDone = ::run)
                listOf("all" to "All", "movies" to "Movies", "tv" to "TV").forEach { (k, label) ->
                    if (cat == k) Button(onClick = { cat = k; run() }) { Text(label) }
                    else OutlinedButton(onClick = { cat = k; run() }) { Text(label) }
                }
                Button(onClick = ::run) { Text("Search") }
            }
            status?.let { Text(it, modifier = Modifier.padding(top = 12.dp)) }
        }
    }
    ReleaseBrowser(results ?: emptyList(), header)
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
    var server by remember { mutableStateOf(Api.baseUrl.ifEmpty { "http://192.168.0.2:32500" }) }
    var token by remember { mutableStateOf(Api.token) }
    var status by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    SetBackdrop(null)

    fun test(save: Boolean) {
        status = "Connecting…"
        val prevUrl = Api.baseUrl; val prevTok = Api.token
        Api.baseUrl = server.trimEnd('/'); Api.token = token
        scope.launch {
            try {
                val s = Api.status()
                status = "Connected to ${s.optString("name")} · SABnzbd ${if (s.optBoolean("sab")) "ok" else "NOT reachable"} · indexer key ${if (s.optBoolean("indexer")) "set" else "MISSING"}"
                if (save) { Api.save(ctx, server, token); onSaved() }
            } catch (e: Exception) {
                status = "Failed: ${e.message}"
                Api.baseUrl = prevUrl; Api.token = prevTok
            }
        }
    }

    LaunchedEffect(Unit) {
        if (Api.baseUrl.isEmpty()) {
            status = "Looking for your Mac on the network…"
            val found = Api.discover()
            if (found != null) { server = found; status = "Found $found. Press Save." } else status = "No server found automatically. Enter the address shown in the server's terminal."
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(16.dp), modifier = Modifier.width(720.dp)) {
        Text("Server", style = MaterialTheme.typography.titleLarge)
        TvTextField(server, { server = it }, "http://192.168.x.x:32500", Modifier.fillMaxWidth())
        TvTextField(token, { token = it }, "Access token (optional)", Modifier.fillMaxWidth())
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Button(onClick = { test(save = true) }) { Text("Save") }
            OutlinedButton(onClick = { test(save = false) }) { Text("Test") }
            OutlinedButton(onClick = {
                status = "Searching…"
                scope.launch { val f = Api.discover(); if (f != null) { server = f; status = "Found $f" } else status = "Nothing answered" }
            }) { Text("Find server") }
        }
        status?.let { Text(it) }
        Spacer(Modifier.size(24.dp))
        Text("Device decoders: ${DeviceCaps.query()}", style = MaterialTheme.typography.bodySmall, color = Color(0xFF888888))
    }
}
