@file:OptIn(ExperimentalTvMaterial3Api::class)

package com.omgtv

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.animation.core.animateIntAsState
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.tv.material3.Button
import androidx.tv.material3.OutlinedButtonDefaults
import androidx.tv.material3.ButtonDefaults
import androidx.tv.material3.ClickableSurfaceDefaults
import androidx.tv.material3.Surface
import androidx.tv.material3.ExperimentalTvMaterial3Api
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.OutlinedButton
import androidx.tv.material3.Text
import coil.compose.AsyncImage
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.distinctUntilChanged
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.launch

/**
 * Navigation state that outlives individual screens, so going Back from a title lands on the same
 * poster with the same scroll position.
 */
class Nav {
    var detail by mutableStateOf<Meta?>(null)
    var returnKey: String? = null
    val focus = HashMap<String, FocusRequester>()
    val lists = HashMap<String, LazyListState>()
    val grids = HashMap<String, LazyGridState>()
    val choice = HashMap<String, String>()
    var query by mutableStateOf("")
    var pick by mutableStateOf<StreamRequest?>(null) // the details page for it lists this one's releases

    fun requester(key: String) = focus.getOrPut(key) { FocusRequester() }
    fun list(key: String) = lists.getOrPut(key) { LazyListState() }
    fun grid(key: String) = grids.getOrPut(key) { LazyGridState() }

    // Title pages passed through by "More like this", with the card pressed on each: Back retraces them.
    private val trail = ArrayList<Pair<Meta, String>>()
    /** The card to focus on the title page Back just returned to. */
    var returnCard: String? = null

    fun open(key: String, m: Meta) {
        val from = detail
        if (from != null) trail.add(from to key) else returnKey = key
        returnCard = null
        detail = m
    }
    /** Back from a title page: to the title page before it, else to the screen it was opened from. */
    fun back() {
        val last = trail.removeLastOrNull()
        returnCard = last?.second
        detail = last?.first
    }
    /** Leave the title pages altogether (a tab was picked). */
    fun close() { trail.clear(); returnCard = null; detail = null; returnKey = null }
}

/** Set by the player to land on a title's page: with [releases], "Choose another release" was pressed. */
object GoToTitle {
    var request by mutableStateOf<StreamRequest?>(null)
    var releases = false
}

val LocalNav = staticCompositionLocalOf<Nav> { error("no nav") }
val LocalPlay = staticCompositionLocalOf<(StreamRequest) -> Unit> { error("no player") }

/** Like rememberLoad, but starts from Api's cache so returning to a screen doesn't flash "Loading". */
@Composable
fun <T> rememberCached(key: String, block: suspend () -> T): Triple<T?, String?, Boolean> {
    var data by remember(key) { mutableStateOf(Api.peek<T>(key)) }
    var error by remember(key) { mutableStateOf<String?>(null) }
    var loading by remember(key) { mutableStateOf(data == null) }
    LaunchedEffect(key) {
        if (data != null) return@LaunchedEffect
        loading = true
        try { data = block(); error = null } catch (e: Exception) { error = e.message ?: e.toString() }
        loading = false
    }
    return Triple(data, error, loading)
}

/** Load data for [key]. With keepStale, the previous key's data stays on screen while reloading (no flash). */
@Composable
fun <T> rememberLoadKeyed(key: String, keepStale: Boolean = true, block: suspend () -> T): Triple<T?, String?, Boolean> {
    var data by remember(if (keepStale) Unit else key) { mutableStateOf<T?>(null) }
    var error by remember(key) { mutableStateOf<String?>(null) }
    var loading by remember(key) { mutableStateOf(true) }
    LaunchedEffect(key) {
        loading = true
        try { data = block(); error = null } catch (e: Exception) { error = e.message ?: e.toString() }
        loading = false
    }
    return Triple(data, error, loading)
}

@Composable
private fun RestoreFocus() {
    val nav = LocalNav.current
    LaunchedEffect(Unit) {
        val k = nav.returnKey ?: return@LaunchedEffect
        delay(80)
        runCatching { nav.focus[k]?.requestFocus() }
    }
}

private fun Meta.subtitle() = listOfNotNull(year?.toString(), rating?.takeIf { it > 0 }?.let { "★ $it" }).joinToString("  ·  ")

@Composable
private fun CatalogPoster(m: Meta, key: String) {
    val nav = LocalNav.current
    PosterTile(m.title, m.subtitle(), m.poster, m.backdrop, focusRequester = nav.requester(key)) { nav.open(key, m) }
}

/** A sideways row of titles; [key] keeps its scroll position and focus for the way back. */
@Composable
private fun PosterRow(items: List<Meta>, key: String) {
    LazyRow(state = LocalNav.current.list(key), horizontalArrangement = Arrangement.spacedBy(16.dp), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp)) {
        items(items, key = { "${it.type}:${it.tmdbId}" }) { m -> CatalogPoster(m, "$key:${m.type}:${m.tmdbId}") }
    }
}

// ---------- Home ----------

/** "Continue watching" / "Watched" (this person's own), above the catalog rows. Reloaded on return from the player. */
@Composable
fun HomeScreen(resumeTick: Int, onPlay: (Media) -> Unit) {
    val nav = LocalNav.current
    val play = LocalPlay.current
    val scope = rememberCoroutineScope()
    var recent by remember { mutableStateOf(Api.peek<Recent>("recent")) }
    LaunchedEffect(resumeTick) { runCatching { Api.recent() }.onSuccess { recent = it } }
    var list by remember { mutableStateOf(Api.peek<List<Meta>>("watchlist")) }
    LaunchedEffect(resumeTick) { runCatching { Api.watchlist() }.onSuccess { list = it } }
    var forYou by remember { mutableStateOf(Api.peek<ForYou>("foryou")) }
    LaunchedEffect(resumeTick) { runCatching { Api.forYou() }.onSuccess { forYou = it } }
    var listMenu by remember { mutableStateOf<Pair<Meta, String>?>(null) } // long-pressed watch list card + its focus key
    var menu by remember { mutableStateOf<Pair<RecentCard, String>?>(null) } // long-pressed card + its focus key
    var focusAfter by remember { mutableStateOf<String?>(null) } // where focus goes when the menu closes
    LaunchedEffect(focusAfter) {
        val k = focusAfter ?: return@LaunchedEffect
        delay(120)
        runCatching { nav.requester(k).requestFocus() }
        focusAfter = null
    }
    /** The card next to [c] (else before it, else the other row's first) once it's removed. */
    fun neighbour(c: RecentCard): String? {
        val r = recent ?: return null
        for ((row, list) in listOf("continue" to r.continueWatching, "watched" to r.watched)) {
            val i = list.indexOf(c)
            if (i < 0) continue
            (list.getOrNull(i + 1) ?: list.getOrNull(i - 1))?.let { return "home:$row:${it.key}" }
        }
        return r.continueWatching.firstOrNull { it != c }?.let { "home:continue:${it.key}" } ?: r.watched.firstOrNull { it != c }?.let { "home:watched:${it.key}" }
    }
    fun playCard(c: RecentCard) {
        if (c.type == "library") onPlay(Media(c.libraryId ?: return, c.name, "", 0, "movie", "", null, null, c.position, c.duration, false, null, null))
        else play(StreamRequest(type = c.type, tmdbId = c.tmdbId, season = c.season, episode = c.episode, label = c.label))
    }
    val (rows, error, loading) = rememberCached("home") { Api.home() }
    when {
        rows == null && loading -> Message("Loading…")
        rows == null -> Message("Can't load: $error")
        rows.isEmpty() -> Message("Nothing to show. Is TMDB_API_KEY set on the server?")
        else -> {
            LazyColumn(state = nav.list("home"), verticalArrangement = Arrangement.spacedBy(20.dp), contentPadding = PaddingValues(bottom = 48.dp)) {
                recent?.continueWatching?.takeIf { it.isNotEmpty() }?.let { cards ->
                    item(key = "recent:continue") {
                        Column {
                            RowTitle("Continue watching")
                            LazyRow(state = nav.list("home:continue"), horizontalArrangement = Arrangement.spacedBy(16.dp), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp)) {
                                items(cards, key = { it.key }) { c ->
                                    val k = "home:continue:${c.key}"
                                    val left = c.duration?.takeIf { c.position > 30 }?.let { "${maxOf(1, ((it - c.position) / 60).toInt())} min left" }
                                    val sub = if (c.action == "next") "Next: ${c.ep}" else listOfNotNull(c.ep.ifEmpty { null }, left).joinToString("  ·  ").ifEmpty { "Resume" }
                                    WideTile(if (c.type == "library") c.name else c.title, sub, c.still ?: c.backdrop, c.backdrop, c.progress, false,
                                        focusRequester = nav.requester(k), onLongClick = { menu = c to k }) { nav.returnKey = k; playCard(c) }
                                }
                            }
                        }
                    }
                }
                list?.takeIf { it.isNotEmpty() }?.let { metas ->
                    item(key = "watchlist") {
                        Column {
                            RowTitle(LIST_NAME)
                            LazyRow(state = nav.list("home:watchlist"), horizontalArrangement = Arrangement.spacedBy(16.dp), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp)) {
                                items(metas, key = { "${it.type}:${it.tmdbId}" }) { m ->
                                    val k = "home:watchlist:${m.type}:${m.tmdbId}"
                                    PosterTile(m.title, m.subtitle(), m.poster, m.backdrop, focusRequester = nav.requester(k), onLongClick = { listMenu = m to k }) { nav.open(k, m) }
                                }
                            }
                        }
                    }
                }
                forYou?.takeIf { it.items.isNotEmpty() }?.let { f ->
                    item(key = "foryou") {
                        Column {
                            RowTitle("Because you ${f.how} ${f.because.joinToString(" and ")}")
                            PosterRow(f.items, "home:foryou")
                        }
                    }
                }
                recent?.watched?.takeIf { it.isNotEmpty() }?.let { cards ->
                    item(key = "recent:watched") {
                        Column {
                            RowTitle("Watched")
                            LazyRow(state = nav.list("home:watched"), horizontalArrangement = Arrangement.spacedBy(16.dp), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp)) {
                                items(cards, key = { it.key }) { c ->
                                    val k = "home:watched:${c.key}"
                                    if (c.type == "library") PosterTile(c.name, "Library", null, null, watched = true, focusRequester = nav.requester(k), onLongClick = { menu = c to k }) { nav.returnKey = k; playCard(c) }
                                    else PosterTile(c.title, c.year?.toString() ?: "", c.poster, c.backdrop, watched = true, focusRequester = nav.requester(k), onLongClick = { menu = c to k }) { nav.open(k, c.meta()) }
                                }
                            }
                        }
                    }
                }
                items(rows, key = { it.title }) { row ->
                    Column {
                        RowTitle(row.title)
                        LazyRow(
                            state = nav.list("home:${row.title}"),
                            horizontalArrangement = Arrangement.spacedBy(16.dp),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                        ) {
                            items(row.items, key = { "${it.type}:${it.tmdbId}" }) { m -> CatalogPoster(m, "home:${row.title}:${m.type}:${m.tmdbId}") }
                        }
                    }
                }
            }
            RestoreFocus()
        }
    }
    menu?.let { (c, k) ->
        Dialog(onDismissRequest = { menu = null; focusAfter = k }) {
            val first = remember { FocusRequester() }
            Column(
                Modifier.background(Color(0xFF1C1C22), RoundedCornerShape(14.dp)).padding(24.dp).width(420.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(c.label, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (c.type != "library") Button(onClick = { menu = null; nav.open(k, c.meta()) }, modifier = Modifier.fillMaxWidth().focusRequester(first)) { Text("Open page") }
                Button(
                    onClick = {
                        menu = null
                        focusAfter = neighbour(c)
                        recent = recent?.let { r -> r.copy(continueWatching = r.continueWatching - c, watched = r.watched - c) }
                        scope.launch { runCatching { Api.hideRecent(c.key) } }
                    },
                    modifier = Modifier.fillMaxWidth().then(if (c.type == "library") Modifier.focusRequester(first) else Modifier),
                ) { Text("Remove from this row") }
                OutlinedButton(onClick = { menu = null; focusAfter = k }, modifier = Modifier.fillMaxWidth()) { Text("Cancel") }
            }
            LaunchedEffect(Unit) { delay(80); runCatching { first.requestFocus() } }
        }
    }
    listMenu?.let { (m, k) ->
        Dialog(onDismissRequest = { listMenu = null; focusAfter = k }) {
            val first = remember { FocusRequester() }
            Column(
                Modifier.background(Color(0xFF1C1C22), RoundedCornerShape(14.dp)).padding(24.dp).width(420.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(m.title, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Button(onClick = { listMenu = null; nav.open(k, m) }, modifier = Modifier.fillMaxWidth().focusRequester(first)) { Text("Open page") }
                Button(
                    onClick = {
                        listMenu = null
                        val l = list.orEmpty()
                        val i = l.indexOf(m)
                        focusAfter = (l.getOrNull(i + 1) ?: l.getOrNull(i - 1))?.let { "home:watchlist:${it.type}:${it.tmdbId}" }
                            ?: recent?.continueWatching?.firstOrNull()?.let { "home:continue:${it.key}" }
                        list = l - m
                        scope.launch { runCatching { Api.setOnList(m.type, m.tmdbId, false) } }
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) { Text("Remove from $LIST_NAME") }
                OutlinedButton(onClick = { listMenu = null; focusAfter = k }, modifier = Modifier.fillMaxWidth()) { Text("Cancel") }
            }
            LaunchedEffect(Unit) { delay(80); runCatching { first.requestFocus() } }
        }
    }
}

const val LIST_NAME = "My WTF Watch List"

/** Add / remove a film or show on this person's watch list (starts from what the details said). */
@Composable
private fun ListButton(type: String, tmdbId: Int, d: Details?) {
    val scope = rememberCoroutineScope()
    val ctx = LocalContext.current
    var on by remember(d) { mutableStateOf(d?.onList == true) }
    var busy by remember { mutableStateOf(false) }
    OutlinedButton(onClick = {
        if (busy || d == null) return@OutlinedButton
        on = !on; busy = true
        scope.launch {
            runCatching { Api.setOnList(type, tmdbId, on) }.onFailure {
                on = !on
                Toast.makeText(ctx, "Couldn't change $LIST_NAME: ${it.message}", Toast.LENGTH_LONG).show()
            }
            busy = false
        }
    }) { Text(if (on) "✓  On My WTF Watch List" else "+  My WTF Watch List") }
}

// ---------- Movies / TV grids ----------

/** The year filter's choices: no filter, the last four years one by one, then decades, then "Older". */
private fun yearChoices(): List<Pair<String, String>> {
    val now = java.util.Calendar.getInstance().get(java.util.Calendar.YEAR)
    return listOf("" to "Any year") + (now downTo now - 3).map { "$it" to "$it" } +
        (now / 10 * 10 downTo 1960 step 10).map { "${it}s" to "${it}s" } + ("older" to "Older")
}

private val MOVIE_LISTS = listOf("trending" to "Trending", "popular" to "Popular", "top_rated" to "Top rated", "now_playing" to "In cinemas")
private val TV_LISTS = listOf("trending" to "Trending", "popular" to "Popular", "top_rated" to "Top rated", "on_the_air" to "On the air")

@Composable
fun CatalogScreen(type: String) {
    val nav = LocalNav.current
    var which by remember { mutableStateOf(nav.choice[type] ?: "trending") }
    var year by remember { mutableStateOf(nav.choice["year:$type"] ?: "") }
    // Infinite scrolling: the pages loaded so far, kept in Api's cache so coming back to the tab
    // finds the same titles (and focus can return to one far down).
    val pagesKey = "pages:$type:$which:$year"
    var paged by remember(pagesKey) { mutableStateOf(Api.peek<Paged>(pagesKey)) }
    var error by remember(pagesKey) { mutableStateOf<String?>(null) }
    var busy by remember(pagesKey) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    fun loadNext() {
        val cur = paged
        if (busy || (cur != null && !cur.more)) return
        busy = true
        scope.launch {
            try {
                val (got, more) = Api.catalogPage(type, which, year, (cur?.page ?: 0) + 1)
                // Pages overlap a little (popularity shifts between requests): skip titles already shown.
                val seen = cur?.items.orEmpty().mapTo(HashSet()) { it.tmdbId }
                val next = Paged(cur?.items.orEmpty() + got.filter { seen.add(it.tmdbId) }, (cur?.page ?: 0) + 1, more)
                Api.keep(pagesKey, next)
                paged = next
                error = null
                busy = false
                // Nothing new on this page (all repeats): the grid didn't grow, so ask again ourselves.
                if (next.more && next.items.size == cur?.items.orEmpty().size) loadNext()
            } catch (e: Exception) {
                error = e.message ?: e.toString()
                busy = false
            }
        }
    }
    LaunchedEffect(pagesKey) { if (paged == null) loadNext() }
    val items = paged?.items
    val loading = paged == null && busy
    val options = if (type == "movie") MOVIE_LISTS else TV_LISTS
    val genres = rememberCached("genres:$type") { Api.catalogGenres(type) }.first.orEmpty()
    // One button that changes its looks when picked: swapping an outlined one for a filled one dropped
    // focus onto the tab bar. The grid is new too, so still make sure focus is on the chip just picked.
    val picked = remember { FocusRequester() }
    val pickedYear = remember { FocusRequester() }
    var refocus by remember { mutableStateOf<FocusRequester?>(null) }
    LaunchedEffect(which, year) { refocus?.let { delay(50); runCatching { it.requestFocus() }; refocus = null } }
    @Composable fun Chip(on: Boolean, label: String, modifier: Modifier, requester: FocusRequester, pick: () -> Unit) {
        val click = { if (!on) { pick(); refocus = requester } }
        OutlinedButton(
            onClick = click, modifier = if (on) modifier.focusRequester(requester) else modifier,
            colors = if (on) ButtonDefaults.colors() else OutlinedButtonDefaults.colors(),
            border = if (on) ButtonDefaults.border() else OutlinedButtonDefaults.border(),
        ) { Text(label) }
    }
    @Composable fun Chip(k: String, label: String, modifier: Modifier = Modifier) =
        Chip(which == k, label, modifier, picked) { which = k; nav.choice[type] = k }
    val years = remember { yearChoices() }
    PosterGridOf(items, "grid:$type:$which:$year", onNearEnd = { if (error == null) loadNext() }, footer = {
        when {
            paged == null -> {}
            error != null -> OutlinedButton(onClick = { error = null; loadNext() }) { Text("Couldn't load more. Try again") }
            busy -> Text("Loading more…", color = Muted)
        }
    }, header = {
        Column {
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                options.forEach { (k, label) -> Chip(k, label) }
            }
            if (genres.isNotEmpty()) SlidingRow(genres, selected = genres.indexOfFirst { "g${it.first}" == which }) { (id, name), m -> Chip("g$id", name, m) }
            SlidingRow(years, selected = years.indexOfFirst { it.first == year }) { (y, label), m ->
                Chip(year == y, label, m, pickedYear) { year = y; nav.choice["year:$type"] = y }
            }
            when {
                items == null && loading -> Text("Loading…", color = Muted, modifier = Modifier.padding(top = 16.dp))
                items == null && error != null -> Text("Can't load: $error", modifier = Modifier.padding(top = 16.dp))
                items != null && items.isEmpty() -> Text("Nothing to show here right now.", color = Muted, modifier = Modifier.padding(top = 16.dp))
            }
        }
    })
}

/**
 * A row wider than the screen that slides sideways to keep the focused item in view. Not a LazyRow or
 * horizontalScroll: those are focus groups, which focus search treats as one target as wide as the
 * row, so Up from a poster on the left (or Down from the buttons above) skipped the row entirely.
 */
@Composable
private fun <T> SlidingRow(items: List<T>, selected: Int, item: @Composable (T, Modifier) -> Unit) {
    val density = LocalDensity.current
    val margin = with(density) { 48.dp.roundToPx() }
    var viewport by remember { mutableIntStateOf(0) }
    val spans = remember(items) { arrayOfNulls<IntRange>(items.size) }
    var shift by remember(items) { mutableIntStateOf(0) }
    val shown by animateIntAsState(shift, label = "slide")
    fun reveal(i: Int) {
        val r = spans.getOrNull(i) ?: return
        if (viewport == 0) return
        val total = spans.filterNotNull().maxOfOrNull { it.last } ?: 0
        val max = (total - viewport).coerceAtLeast(0)
        shift = when {
            r.first - shift < margin -> r.first - margin
            r.last - shift > viewport - margin -> r.last - viewport + margin
            else -> shift
        }.coerceIn(0, max)
    }
    Box(Modifier.fillMaxWidth().padding(top = 6.dp).clipToBounds().onSizeChanged { viewport = it.width }) {
        Row(
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier.wrapContentWidth(Alignment.Start, unbounded = true).offset { IntOffset(-shown, 0) }.padding(vertical = 6.dp),
        ) {
            items.forEachIndexed { i, t ->
                item(t, Modifier
                    .onPlaced { spans[i] = it.positionInParent().x.toInt().let { x -> x..x + it.size.width }; if (i == selected) reveal(i) }
                    .onFocusChanged { if (it.isFocused) reveal(i) })
            }
        }
    }
}

private class Paged(val items: List<Meta>, val page: Int, val more: Boolean)

@Composable
private fun PosterGridOf(
    items: List<Meta>?, key: String,
    onNearEnd: (() -> Unit)? = null, footer: (@Composable () -> Unit)? = null,
    header: @Composable () -> Unit,
) {
    val nav = LocalNav.current
    val state = nav.grid(key)
    // Ask for more when focus gets within a few rows of the end (re-checked as each page arrives).
    if (onNearEnd != null && items != null) LaunchedEffect(state, items.size) {
        snapshotFlow { state.layoutInfo.let { (it.visibleItemsInfo.lastOrNull()?.index ?: 0) >= it.totalItemsCount - 15 } }
            .distinctUntilChanged().filter { it }.collect { onNearEnd() }
    }
    LazyVerticalGrid(
        columns = GridCells.Adaptive(150.dp), state = state,
        horizontalArrangement = Arrangement.spacedBy(20.dp), verticalArrangement = Arrangement.spacedBy(20.dp),
        contentPadding = PaddingValues(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 48.dp),
    ) {
        item(span = { GridItemSpan(maxLineSpan) }) { header() }
        items(items ?: emptyList(), key = { "${it.type}:${it.tmdbId}" }) { m -> CatalogPoster(m, "$key:${m.type}:${m.tmdbId}") }
        if (footer != null) item(span = { GridItemSpan(maxLineSpan) }) { Box(Modifier.fillMaxWidth().padding(top = 8.dp), contentAlignment = Alignment.Center) { footer() } }
    }
    if (items != null) RestoreFocus()
}

// ---------- Search ----------

private val KEYS = ("abcdefghijklmnopqrstuvwxyz1234567890").map { it.toString() }
private const val KEY_COLS = 6
const val SEARCH_KEYBOARD = "search:keyboard"

/**
 * Netflix-style search: results on the left, an on-screen keyboard on the right. Results update as
 * you type (after a short pause), so there's no system keyboard or Search button to deal with.
 */
@Composable
fun CatalogSearchScreen() {
    val nav = LocalNav.current
    // What we actually searched for: trails nav.query by a beat so each key press doesn't hit the server.
    var term by remember { mutableStateOf(nav.query.trim()) }
    LaunchedEffect(nav.query) {
        if (nav.query.trim() != term) { delay(350); term = nav.query.trim() }
    }
    val cacheKey = if (term.isBlank()) "list:movie:trending" else "search:${term.lowercase()}"
    // Keep the previous results on screen while the next ones load, so typing doesn't flash.
    var items by remember { mutableStateOf(Api.peek<List<Meta>>(cacheKey)) }
    var error by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(false) }
    LaunchedEffect(cacheKey) {
        Api.peek<List<Meta>>(cacheKey)?.let { items = it; error = null; return@LaunchedEffect }
        loading = true
        try {
            items = if (term.isBlank()) Api.catalogList("movie", "trending") else Api.catalogSearch(term)
            error = null
        } catch (e: Exception) { error = e.message ?: e.toString() }
        loading = false
    }
    // The tab row sends Down here, so it lands on the keyboard rather than whichever poster is closest.
    val firstKey = nav.requester(SEARCH_KEYBOARD)

    Row(Modifier.fillMaxSize(), horizontalArrangement = Arrangement.spacedBy(24.dp)) {
        Column(Modifier.weight(1f)) {
            val heading = when {
                term.isBlank() -> "Popular right now"
                error != null -> "Search failed: $error"
                loading && items == null -> "Searching…"
                items?.isEmpty() == true && !loading -> "Nothing found for “$term”"
                else -> "Results for “$term”"
            }
            Text(heading, style = MaterialTheme.typography.titleMedium, color = Muted, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(start = 12.dp, bottom = 8.dp))
            val gridKey = "search:$term"
            LazyVerticalGrid(
                columns = GridCells.Adaptive(150.dp), state = nav.grid(gridKey),
                horizontalArrangement = Arrangement.spacedBy(20.dp), verticalArrangement = Arrangement.spacedBy(20.dp),
                contentPadding = PaddingValues(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 48.dp),
            ) {
                items(items ?: emptyList(), key = { "${it.type}:${it.tmdbId}" }) { m -> CatalogPoster(m, "$gridKey:${m.type}:${m.tmdbId}") }
            }
            if (items != null && nav.returnKey != null) RestoreFocus()
        }
        SearchKeyboard(nav.query, { nav.query = it }, firstKey, Modifier.width(300.dp))
    }
}

@Composable
private fun SearchKeyboard(query: String, onChange: (String) -> Unit, firstKey: FocusRequester, modifier: Modifier) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Box(
            Modifier.fillMaxWidth().height(52.dp).background(Color(0xFF1C1C22), RoundedCornerShape(8.dp)).padding(horizontal = 14.dp),
            contentAlignment = Alignment.CenterStart,
        ) {
            if (query.isEmpty()) Text("Search films and TV", color = Color(0xFF777777), fontSize = 20.sp)
            else Text(query + "▏", color = Color.White, fontSize = 20.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(top = 6.dp)) {
            KeyButton("Space", Modifier.weight(1f)) { if (query.isNotEmpty() && !query.endsWith(" ")) onChange("$query ") }
            KeyButton("⌫", Modifier.weight(1f)) { onChange(query.dropLast(1)) }
            KeyButton("Clear", Modifier.weight(1f)) { onChange("") }
        }
        KEYS.chunked(KEY_COLS).forEachIndexed { r, row ->
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                row.forEachIndexed { c, k ->
                    KeyButton(k, Modifier.weight(1f).then(if (r == 0 && c == 0) Modifier.focusRequester(firstKey) else Modifier)) { onChange(query + k) }
                }
            }
        }
    }
}

@Composable
private fun KeyButton(label: String, modifier: Modifier, onClick: () -> Unit) {
    Surface(
        onClick = onClick,
        modifier = modifier.height(46.dp),
        shape = ClickableSurfaceDefaults.shape(RoundedCornerShape(6.dp)),
        colors = ClickableSurfaceDefaults.colors(
            containerColor = Color(0x33FFFFFF), contentColor = Color.White,
            focusedContainerColor = Color.White, focusedContentColor = Color.Black,
        ),
        scale = ClickableSurfaceDefaults.scale(focusedScale = 1.08f),
    ) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Text(label, fontSize = if (label.length == 1) 20.sp else 15.sp)
        }
    }
}

// ---------- Details ----------

@Composable
fun DetailsScreen(m: Meta, resumeTick: Int) {
    SetBackdrop(m.backdrop)
    // Keyed: going from one title to another ("More like this") must start a fresh page.
    key(m.type, m.tmdbId) { if (m.type == "tv") ShowDetails(m, resumeTick) else MovieDetails(m, resumeTick) }
}

private fun relatedKey(m: Meta) = "related:${m.type}:${m.tmdbId}"

/** The "More like this" row, an item of a title page's list. */
@Composable
private fun RelatedRow(m: Meta, d: Details) {
    Column {
        RowTitle("More like this")
        PosterRow(d.related, relatedKey(m))
    }
}

/** Back on a title page from one of its "More like this" cards: scroll there and focus that card. */
@Composable
private fun RestoreRelated(d: Details?, failed: Boolean, listState: LazyListState, fallback: () -> Unit) {
    val nav = LocalNav.current
    LaunchedEffect(d != null, failed) {
        val k = nav.returnCard ?: return@LaunchedEffect
        if (d == null && !failed) return@LaunchedEffect
        nav.returnCard = null
        if (d?.related.isNullOrEmpty()) { fallback(); return@LaunchedEffect }
        delay(60)
        listState.scrollToItem((listState.layoutInfo.totalItemsCount - 1).coerceAtLeast(0))
        delay(80)
        if (runCatching { nav.requester(k).requestFocus() }.isFailure) fallback()
    }
}

@Composable
private fun Poster(m: Meta, w: Int = 220) {
    Box(Modifier.width(w.dp).height((w * 1.5).dp).background(fallbackBrush(m.title), RoundedCornerShape(12.dp))) {
        m.poster?.let { AsyncImage(model = it, contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize()) }
    }
}

@Composable
private fun Facts(card: Meta, d: Details?) {
    val m = d?.meta ?: card // cards from some rows lack the overview and rating
    val facts = listOfNotNull(
        m.year?.toString(),
        d?.runtime?.let { if (it >= 60) "${it / 60}h ${it % 60}m" else "${it}m" },
        m.rating?.takeIf { it > 0 }?.let { "★ $it" },
        d?.genres?.take(3)?.joinToString(", ")?.ifEmpty { null },
    )
    Text(m.title, style = MaterialTheme.typography.displaySmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
    if (facts.isNotEmpty()) Text(facts.joinToString("  ·  "), color = Muted, modifier = Modifier.padding(top = 4.dp))
    if (!d?.tagline.isNullOrBlank()) Text(d!!.tagline, color = Accent, modifier = Modifier.padding(top = 8.dp))
    if (m.overview.isNotBlank()) {
        Text(m.overview, maxLines = 4, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.padding(top = 10.dp))
    }
}

@Composable
private fun MovieDetails(m: Meta, resumeTick: Int) {
    val play = LocalPlay.current
    val (d, error, _) = rememberLoadKeyed("movie:${m.tmdbId}:$resumeTick") { Api.details("movie", m.tmdbId) }
    val nav = LocalNav.current
    // Sent here by the player's "Choose another release": the list starts open, focus in it.
    var picked by remember { mutableStateOf(false) }
    var showReleases by remember { mutableStateOf(false) }
    LaunchedEffect(nav.pick) {
        if (nav.pick?.let { it.type == "movie" && it.tmdbId == m.tmdbId } == true) { nav.pick = null; showReleases = true; picked = true }
    }
    val playFocus = remember { FocusRequester() }
    BackHandler(enabled = showReleases) { showReleases = false; runCatching { playFocus.requestFocus() } }
    val listState = rememberLazyListState()
    LaunchedEffect(m.tmdbId) { if (nav.returnCard != null) return@LaunchedEffect; delay(60); if (!picked) runCatching { playFocus.requestFocus() } }
    RestoreRelated(d, error != null, listState) { runCatching { playFocus.requestFocus() } }
    val req = StreamRequest("movie", m.tmdbId, label = m.title)
    val p = d?.progress?.takeIf { !it.watched && it.position > 30 }

    LazyColumn(state = listState, verticalArrangement = Arrangement.spacedBy(28.dp), contentPadding = PaddingValues(bottom = 48.dp)) {
    item { Row(horizontalArrangement = Arrangement.spacedBy(32.dp)) {
        Poster(m)
        Column(Modifier.width(820.dp)) {
            Facts(m, d)
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp), modifier = Modifier.padding(top = 20.dp)) {
                Button(onClick = { play(req) }, modifier = Modifier.focusRequester(playFocus)) {
                    Text(if (p != null) "▶  Resume from ${formatTime(p.position)}" else "▶  Play")
                }
                if (p != null) OutlinedButton(onClick = { play(req.copy(fromStart = true)) }) { Text("Play from start") }
                OutlinedButton(onClick = { showReleases = !showReleases }) { Text(if (showReleases) "Hide releases" else "Choose release") }
                ListButton("movie", m.tmdbId, d)
                d?.trailer?.let { TrailerButton(it) }
            }
            if (d?.progress?.watched == true) Text("✓ Watched", color = Accent, modifier = Modifier.padding(top = 8.dp))
            if (showReleases) ReleasesFor(req, Modifier.padding(top = 16.dp), autoFocus = picked)
        }
    } }
    if (d != null && d.related.isNotEmpty()) item(key = "related") { RelatedRow(m, d) }
    }
}

@Composable
private fun ShowDetails(m: Meta, resumeTick: Int) {
    val nav = LocalNav.current
    val play = LocalPlay.current
    val (d, error, _) = rememberLoadKeyed("tv:${m.tmdbId}") { Api.details("tv", m.tmdbId) }
    // Sent here by the player's "Choose another release": open that episode's releases.
    val pickNow = nav.pick?.takeIf { it.type == "tv" && it.tmdbId == m.tmdbId && it.season != null && it.episode != null }
    var season by remember { mutableStateOf(pickNow?.season ?: nav.choice["season:${m.tmdbId}"]?.toInt()) }
    val seasons = d?.seasons ?: emptyList()
    val current = season ?: seasons.firstOrNull()?.number
    val (eps, epError, _) = rememberLoadKeyed("season:${m.tmdbId}:$current:$resumeTick") {
        if (current == null) emptyList() else Api.season(m.tmdbId, current)
    }
    var focused by remember { mutableStateOf<Episode?>(null) }
    var picking by remember { mutableStateOf<Episode?>(null) }
    BackHandler(enabled = picking != null) { picking = null }
    val firstEp = remember { FocusRequester() }
    var focusedOnce by remember { mutableStateOf(pickNow != null || nav.returnCard != null) }
    var pending by remember { mutableStateOf<StreamRequest?>(null) }
    LaunchedEffect(nav.pick) {
        val p = nav.pick?.takeIf { it.type == "tv" && it.tmdbId == m.tmdbId && it.season != null && it.episode != null } ?: return@LaunchedEffect
        nav.pick = null
        season = p.season; focusedOnce = true; picking = null; pending = p
    }
    val listState = rememberLazyListState()
    RestoreRelated(d, error != null, listState) { focusedOnce = false }
    LaunchedEffect(eps, pending, focusedOnce) {
        val p = pending
        if (p != null && eps != null && eps.isNotEmpty() && eps[0].season == p.season) {
            pending = null
            picking = eps.firstOrNull { it.episode == p.episode }
            if (picking == null) focusedOnce = false
        }
        if (!eps.isNullOrEmpty() && !focusedOnce) { delay(60); runCatching { firstEp.requestFocus() }; focusedOnce = true }
    }
    // Bring the release list on screen (a LazyColumn only builds what's visible): it's the last item but "More like this".
    val hasRelated = !d?.related.isNullOrEmpty()
    LaunchedEffect(picking) { if (picking != null) { delay(30); listState.animateScrollToItem((listState.layoutInfo.totalItemsCount - if (hasRelated) 2 else 1).coerceAtLeast(0)) } }
    // First unwatched episode (or the one in progress) gets initial focus, like "next up".
    val nextUp = eps?.firstOrNull { it.progress?.let { p -> !p.watched && p.position > 30 } == true }
        ?: eps?.firstOrNull { it.progress?.watched != true } ?: eps?.firstOrNull()

    LazyColumn(state = listState, verticalArrangement = Arrangement.spacedBy(18.dp), contentPadding = PaddingValues(bottom = 48.dp)) {
        item {
            Row(horizontalArrangement = Arrangement.spacedBy(28.dp)) {
                Poster(m, 150)
                Column(Modifier.width(900.dp)) {
                    Facts(m, d)
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp), modifier = Modifier.padding(top = 14.dp)) {
                        ListButton("tv", m.tmdbId, d)
                        d?.trailer?.let { TrailerButton(it) }
                    }
                }
            }
        }
        if (d == null && error != null) item { Text("Can't load: $error") }
        if (seasons.size > 1) item {
            LazyRow(horizontalArrangement = Arrangement.spacedBy(10.dp), contentPadding = PaddingValues(horizontal = 4.dp, vertical = 4.dp)) {
                items(seasons, key = { it.number }) { s ->
                    val pick = { season = s.number; nav.choice["season:${m.tmdbId}"] = s.number.toString(); picking = null; focused = null; focusedOnce = true }
                    // One button that changes its looks: swapping it for another kind dropped focus onto the tab bar.
                    val on = s.number == current
                    OutlinedButton(
                        onClick = { if (!on) pick() },
                        colors = if (on) ButtonDefaults.colors() else OutlinedButtonDefaults.colors(),
                        border = if (on) ButtonDefaults.border() else OutlinedButtonDefaults.border(),
                    ) { Text(s.name) }
                }
            }
        }
        item {
            when {
                eps == null && epError != null -> Text("Can't load episodes: $epError")
                eps == null -> Text("Loading episodes…", color = Muted)
                else -> LazyRow(horizontalArrangement = Arrangement.spacedBy(16.dp), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp)) {
                    items(eps, key = { "${it.season}:${it.episode}" }) { e ->
                        val req = StreamRequest("tv", m.tmdbId, e.season, e.episode, label = "${m.title} · S${e.season}E${e.episode} · ${e.name}")
                        val sub = listOfNotNull(
                            e.progress?.takeIf { !it.watched && it.position > 30 }?.let { "Resume ${formatTime(it.position)}" },
                            e.runtime?.let { "${it}m" }, e.airDate,
                        ).joinToString("  ·  ")
                        WideTile(
                            "${e.episode}. ${e.name}", sub, e.still ?: m.backdrop, m.backdrop,
                            e.progress?.takeIf { !it.watched }?.fraction, e.progress?.watched == true,
                            focusRequester = if (e == nextUp) firstEp else null,
                            onFocus = { focused = e },
                            onLongClick = { picking = e },
                        ) { play(req) }
                    }
                }
            }
        }
        focused?.let { e ->
            item {
                Column(Modifier.width(900.dp)) {
                    Text("S${e.season} · E${e.episode}  ${e.name}", style = MaterialTheme.typography.titleMedium)
                    if (e.overview.isNotBlank()) Text(e.overview, maxLines = 3, overflow = TextOverflow.Ellipsis, color = Color(0xFFCCCCCC), modifier = Modifier.padding(top = 4.dp))
                    Text("OK to play  ·  hold OK to choose a release or download", color = Muted, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = 6.dp))
                }
            }
        }
        picking?.let { e ->
            item {
                Column(Modifier.width(1000.dp)) {
                    Text("Releases for S${e.season}E${e.episode} · ${e.name}", style = MaterialTheme.typography.titleMedium)
                    ReleasesFor(StreamRequest("tv", m.tmdbId, e.season, e.episode, label = "${m.title} · S${e.season}E${e.episode} · ${e.name}"), Modifier.padding(top = 8.dp), autoFocus = true)
                }
            }
        }
        if (d != null && hasRelated) item(key = "related") { RelatedRow(m, d) }
    }
}

@Composable
private fun TrailerButton(youtubeKey: String) {
    val ctx = LocalContext.current
    OutlinedButton(onClick = { playTrailer(ctx, youtubeKey) }) { Text("▶  Trailer") }
}

/**
 * Trailers live on YouTube, so hand them to the YouTube app (Fire TV's, then Android TV's, then
 * the phone one), falling back to whatever on the device opens YouTube links.
 */
private fun playTrailer(ctx: Context, key: String) {
    val web = Uri.parse("https://www.youtube.com/watch?v=$key")
    val attempts = listOf(
        Intent(Intent.ACTION_VIEW, web).setPackage("com.amazon.firetv.youtube"),
        Intent(Intent.ACTION_VIEW, web).setPackage("com.google.android.youtube.tv"),
        Intent(Intent.ACTION_VIEW, Uri.parse("vnd.youtube:$key")),
        Intent(Intent.ACTION_VIEW, web),
    )
    for (i in attempts) {
        try { ctx.startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); return } catch (_: ActivityNotFoundException) {}
    }
    Toast.makeText(ctx, "Install the YouTube app to watch trailers", Toast.LENGTH_LONG).show()
}

/** Release list for a title: OK streams that release, hold OK sends it to SABnzbd. */
@Composable
private fun ReleasesFor(req: StreamRequest, modifier: Modifier = Modifier, autoFocus: Boolean = false) {
    val play = LocalPlay.current
    val (rels, error, loading) = rememberLoadKeyed("rel:${req.type}:${req.tmdbId}:${req.season}:${req.episode}", keepStale = false) {
        Api.releases(req.type, req.tmdbId, req.season, req.episode)
    }
    val first = remember { FocusRequester() }
    LaunchedEffect(rels, autoFocus) { if (autoFocus && !rels.isNullOrEmpty()) { delay(60); runCatching { first.requestFocus() } } }
    Column(modifier) {
        when {
            rels == null && loading -> Text("Searching the indexer…", color = Muted)
            rels == null -> Text("Search failed: $error")
            rels.isEmpty() -> Text("No releases found on the indexer.")
            else -> {
                Text("OK = stream this release  ·  hold OK = download to the Mac", color = Muted, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(bottom = 6.dp))
                Box(Modifier.height(360.dp)) {
                    ReleaseList(rels, first, onPlay = { r -> play(req.copy(releaseId = r.id, label = req.label)) })
                }
            }
        }
    }
}
