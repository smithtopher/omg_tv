package com.omgtv

import android.content.Context
import android.media.MediaCodecList
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.net.URL
import java.net.URLEncoder

data class Meta(
    val tmdbId: Int, val type: String, val title: String, val year: Int?, val overview: String,
    val rating: Double?, val poster: String?, val backdrop: String?,
)

data class EpisodeMeta(val name: String, val overview: String, val still: String?)

/** A card of the home screen's "Continue watching" / "Watched" rows (this person's own). */
data class RecentCard(
    val key: String, val type: String, val action: String, // action: resume | next | watched
    val tmdbId: Int, val title: String, val year: Int?, val poster: String?, val backdrop: String?,
    val season: Int?, val episode: Int?, val episodeName: String, val still: String?,
    val position: Double, val duration: Double?,
    val libraryId: String?, val name: String,
) {
    val ep get() = if (season != null && episode != null) "S%02dE%02d".format(season, episode) + if (episodeName.isNotBlank()) " · $episodeName" else "" else ""
    val label get() = when { type == "library" -> name; ep.isNotEmpty() -> "$title · $ep"; else -> title + (year?.let { " ($it)" } ?: "") }
    val progress get() = duration?.takeIf { it > 0 && position > 30 }?.let { (position / it).toFloat().coerceIn(0f, 1f) }
    fun meta() = Meta(tmdbId, type, title, year, "", null, poster, backdrop)
}
data class Recent(val continueWatching: List<RecentCard>, val watched: List<RecentCard>)

data class WatchProgress(val position: Double, val duration: Double?, val watched: Boolean) {
    val fraction: Float? get() = duration?.takeIf { it > 0 }?.let { (position / it).toFloat() }
}
/** "Because you watched…": recommendations from this person's latest titles, which of those they're for, and `how` (watched, saved). */
data class ForYou(val because: List<String>, val items: List<Meta>, val how: String = "watched")
data class CatalogRow(val title: String, val items: List<Meta>)
data class SeasonInfo(val number: Int, val name: String, val episodes: Int, val poster: String?)
data class Details(
    val meta: Meta, val genres: List<String>, val runtime: Int?, val tagline: String,
    val seasons: List<SeasonInfo>, val progress: WatchProgress?, val trailer: String? = null,
    val onList: Boolean = false, val related: List<Meta> = emptyList(), // "More like this"
)
data class Episode(
    val season: Int, val episode: Int, val name: String, val overview: String, val still: String?,
    val airDate: String?, val runtime: Int?, val progress: WatchProgress?,
)

/** What the player should stream: a title (server picks the release) or one specific release. */
data class StreamRequest(
    val type: String, val tmdbId: Int, val season: Int? = null, val episode: Int? = null,
    val releaseId: String? = null, val label: String = "", val fromStart: Boolean = false,
)
/** The episode after the one playing (offered at its end, never started by itself). */
data class NextEpisode(val tmdbId: Int, val season: Int, val episode: Int, val name: String, val still: String?) {
    val label get() = "S%02dE%02d".format(season, episode) + if (name.isNotBlank()) " · $name" else ""
}
data class StreamItem(
    val id: String, val name: String, val release: String, val position: Double,
    val watched: Boolean = false, val show: String = "", val next: NextEpisode? = null,
)

data class Release(
    val id: String, val name: String, val title: String, val size: Long, val grabs: Int?, val pubDate: String?,
    val kind: String, val showTitle: String, val season: Int?, val episode: Int?, val quality: String?, val meta: Meta?,
    val pack: Boolean = false,
) {
    /** Releases of the same film/show are grouped under one poster. */
    val groupKey get() = meta?.let { "${it.type}:${it.tmdbId}" } ?: "raw:${showTitle.lowercase()}"
}

data class Media(
    val id: String, val name: String, val file: String, val size: Long, val kind: String,
    val showTitle: String, val season: Int?, val episode: Int?,
    val position: Double, val duration: Double?, val watched: Boolean,
    val meta: Meta?, val episodeMeta: EpisodeMeta?,
)

data class QueueItem(val id: String, val name: String, val status: String, val percent: Int, val timeLeft: String, val sizeMb: Double)
data class HistoryItem(val id: String, val name: String, val status: String, val failMessage: String?)
data class Downloads(val speed: String, val paused: Boolean, val queue: List<QueueItem>, val history: List<HistoryItem>)
/** An audio track of the file being played (index: the server's stream index). */
data class AudioTrack(val index: Int, val language: String?, val title: String?, val codec: String, val channels: Int, val decodable: Boolean)

data class PlayInfo(
    val mode: String, val url: String, val start: Double, val duration: Double, val sessionId: String?,
    val audio: List<AudioTrack> = emptyList(), val audioIndex: Int? = null,
)

open class ApiException(msg: String) : Exception(msg)

/** The server is in maintenance mode (admin took it offline); `note` is the admin's optional message. */
class MaintenanceException(val note: String) : ApiException("The server is down for maintenance")

object Api {
    var baseUrl: String = ""
    var token: String = ""
    /** Who this TV is signed in as. */
    var email: String = ""

    fun load(ctx: Context) {
        val p = ctx.getSharedPreferences("omgtv", Context.MODE_PRIVATE)
        val saved = p.getString("server", "") ?: ""
        baseUrl = if (saved.isEmpty()) "" else serverUrl(saved)
        token = p.getString("token", "") ?: ""
        email = p.getString("email", "") ?: ""
        if (baseUrl != saved) p.edit().putString("server", baseUrl).apply() // upgraded to https
    }

    /**
     * The address as typed, made into a URL. Home-network servers (private IPs, single-word or .local
     * names) use http, since they can't have certificates. Anything else is on the internet and gets
     * https, even if typed as http://: otherwise the first request would send the key unencrypted.
     */
    fun serverUrl(typed: String): String {
        val t = typed.trim().trimEnd('/')
        val rest = t.replaceFirst(Regex("^https?://", RegexOption.IGNORE_CASE), "")
        val host = rest.substringBefore('/').let { h -> if (h.startsWith("[")) h.substringBefore(']').drop(1) else h.substringBefore(':') }.lowercase()
        return when {
            t.startsWith("https://", ignoreCase = true) -> "https://$rest"
            isHomeNetwork(host) -> "http://$rest"
            else -> "https://$rest"
        }
    }

    private fun isHomeNetwork(host: String): Boolean {
        if (host == "localhost" || '.' !in host && ':' !in host) return true // single-word names (e.g. "nas")
        if (host.endsWith(".local") || host.endsWith(".lan") || host.endsWith(".home.arpa") || host.endsWith(".ts.net")) return true
        val v4 = host.split('.').mapNotNull { it.toIntOrNull() }.takeIf { it.size == 4 && host.count { c -> c == '.' } == 3 }
        if (v4 != null) {
            val (a, b) = v4
            return a == 10 || a == 127 || (a == 172 && b in 16..31) || (a == 192 && b == 168) || (a == 169 && b == 254) || (a == 100 && b in 64..127)
        }
        return ':' in host && (host == "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe8") || host.startsWith("fe9") || host.startsWith("fea") || host.startsWith("feb"))
    }

    fun save(ctx: Context, server: String, tok: String, signedInAs: String) {
        baseUrl = server.trimEnd('/')
        token = tok
        email = signedInAs
        ctx.getSharedPreferences("omgtv", Context.MODE_PRIVATE).edit()
            .putString("server", baseUrl).putString("token", token).putString("email", email).apply()
    }

    fun abs(path: String) = if (path.startsWith("http")) path else baseUrl + path

    private suspend fun request(method: String, path: String, body: JSONObject? = null, timeoutMs: Int = 60000): JSONObject = withContext(Dispatchers.IO) {
        if (baseUrl.isEmpty()) throw ApiException("No server set")
        val conn = URL(abs(path)).openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = 5000
        conn.readTimeout = timeoutMs
        if (token.isNotEmpty()) conn.setRequestProperty("X-Token", token)
        if (body != null) {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toString().toByteArray()) }
        }
        val code = conn.responseCode
        val text = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
        val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
        if (code == 401 && json.optBoolean("needsPairing")) throw ApiException("Not signed in to the server. Open Settings and sign in with your email and code.")
        if (code == 503 && json.optBoolean("maintenance")) {
            val note = json.optString("message", "")
            Maintenance.start(note)
            throw MaintenanceException(note)
        }
        if (code !in 200..299) throw ApiException(json.optString("error", "HTTP $code"))
        json
    }

    /** Swap someone's email and 6-digit code for a key of this TV's own; returns (key, email). */
    suspend fun pair(server: String, email: String, code: String): Pair<String, String> = withContext(Dispatchers.IO) {
        val conn = URL("$server/api/pair").openConnection() as HttpURLConnection
        conn.requestMethod = "POST"
        conn.connectTimeout = 5000
        conn.readTimeout = 15000
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json")
        conn.outputStream.use { it.write(JSONObject().put("email", email).put("code", code).toString().toByteArray()) }
        val status = conn.responseCode
        val text = (if (status in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
        val j = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
        if (status !in 200..299) throw ApiException(j.optString("error", "HTTP $status"))
        j.getString("token") to j.optString("email", email)
    }

    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8")

    private fun JSONArray.objects() = (0 until length()).map { getJSONObject(it) }
    private fun JSONObject.optStr(k: String): String? = if (isNull(k)) null else optString(k)

    private fun JSONObject.optIntOrNull(k: String): Int? = if (isNull(k) || !has(k)) null else optInt(k)

    private fun meta(o: JSONObject?): Meta? = o?.takeIf { it.has("tmdbId") }?.let {
        Meta(
            it.getInt("tmdbId"), it.optString("type"), it.optString("title"), it.optIntOrNull("year"), it.optString("overview"),
            if (it.isNull("rating")) null else it.optDouble("rating"), it.optStr("poster")?.let(::abs), it.optStr("backdrop")?.let(::abs),
        )
    }

    private fun JSONObject.optObj(k: String): JSONObject? = if (isNull(k) || !has(k)) null else optJSONObject(k)

    private fun release(o: JSONObject): Release {
        val p = o.getJSONObject("parsed")
        return Release(
            o.getString("id"), o.getString("name"), o.getString("title"), o.optLong("size"),
            o.optIntOrNull("grabs"), o.optStr("pubDate"), o.optString("kind", "movie"),
            p.optString("title"), p.optIntOrNull("season"), p.optIntOrNull("episode"), p.optStr("quality"), meta(o.optObj("meta")),
            o.optBoolean("pack"),
        )
    }

    // ---- catalog (TMDB via the server) ----

    /** Small in-memory cache so going back to a screen is instant (and keeps its scroll position). */
    private val memo = HashMap<String, Pair<Long, Any>>()
    @Suppress("UNCHECKED_CAST")
    fun <T> peek(key: String): T? = memo[key]?.takeIf { System.currentTimeMillis() - it.first < 10 * 60_000 }?.second as T?
    fun keep(key: String, value: Any) { memo[key] = System.currentTimeMillis() to value }
    private suspend fun <T : Any> memoized(key: String, fn: suspend () -> T): T = peek(key) ?: fn().also { memo[key] = System.currentTimeMillis() to it }
    fun invalidate(prefix: String) { memo.keys.removeAll { it.startsWith(prefix) } }

    private fun progress(o: JSONObject?): WatchProgress? = o?.let {
        WatchProgress(it.optDouble("position", 0.0), if (it.isNull("duration")) null else it.optDouble("duration"), it.optBoolean("watched"))
    }

    suspend fun recent(): Recent {
        val j = request("GET", "/api/recent")
        fun cards(k: String) = j.getJSONArray(k).objects().map {
            RecentCard(
                it.getString("key"), it.optString("type"), it.optString("action"),
                it.optInt("tmdbId"), it.optString("title"), it.optIntOrNull("year"), it.optStr("poster")?.let(::abs), it.optStr("backdrop")?.let(::abs),
                it.optIntOrNull("season"), it.optIntOrNull("episode"), it.optString("episodeName"), it.optStr("still")?.let(::abs),
                it.optDouble("position", 0.0), if (it.isNull("duration") || !it.has("duration")) null else it.optDouble("duration"),
                it.optStr("libraryId"), it.optString("name"),
            )
        }
        return Recent(cards("continue"), cards("watched")).also { memo["recent"] = System.currentTimeMillis() to it }
    }

    suspend fun forYou(): ForYou {
        val j = request("GET", "/api/foryou")
        val because = j.getJSONArray("because").let { a -> (0 until a.length()).map { a.getString(it) } }
        return ForYou(because, j.getJSONArray("items").objects().mapNotNull { meta(it) }, j.optString("how").ifEmpty { "watched" }).also { keep("foryou", it) }
    }

    suspend fun hideRecent(key: String) { request("POST", "/api/recent/hide", JSONObject().put("key", key)) }

    suspend fun home(): List<CatalogRow> = memoized("home") {
        request("GET", "/api/catalog/home").getJSONArray("rows").objects().map { r ->
            CatalogRow(r.getString("title"), r.getJSONArray("items").objects().mapNotNull { meta(it) })
        }
    }

    suspend fun catalogList(type: String, which: String): List<Meta> = memoized("list:$type:$which") {
        request("GET", "/api/catalog/list/$type/$which").getJSONArray("items").objects().mapNotNull { meta(it) }
    }

    /** One page of a list (pages start at 1; year: "", "2025", "1990s" or "older"), and whether there's another after it. Not memoized: the screen keeps its pages. */
    suspend fun catalogPage(type: String, which: String, year: String, page: Int): Pair<List<Meta>, Boolean> {
        val o = request("GET", "/api/catalog/list/$type/$which?page=$page" + if (year.isEmpty()) "" else "&year=${enc(year)}")
        return o.getJSONArray("items").objects().mapNotNull { meta(it) } to o.optBoolean("more", false)
    }

    /** TMDB's genres for "movie" or "tv"; list them with catalogList(type, "g<id>"). */
    suspend fun catalogGenres(type: String): List<Pair<Int, String>> = memoized("genres:$type") {
        request("GET", "/api/catalog/genres/$type").getJSONArray("genres").objects().map { it.getInt("id") to it.getString("name") }
    }

    suspend fun catalogSearch(q: String): List<Meta> = memoized("search:${q.lowercase()}") {
        request("GET", "/api/catalog/search?q=${enc(q)}").getJSONArray("items").objects().mapNotNull { meta(it) }
    }

    /** Not memoized: carries watch progress. */
    suspend fun details(type: String, id: Int): Details {
        val o = request("GET", "/api/catalog/$type/$id")
        return Details(
            meta(o)!!, o.optJSONArray("genres")?.let { a -> (0 until a.length()).map { a.getString(it) } } ?: emptyList(),
            o.optIntOrNull("runtime"), o.optString("tagline"),
            o.optJSONArray("seasons")?.objects()?.map { SeasonInfo(it.getInt("number"), it.optString("name"), it.optInt("episodes"), it.optStr("poster")?.let(::abs)) } ?: emptyList(),
            progress(o.optObj("progress")), o.optStr("trailer"), o.optBoolean("onList"),
            o.optJSONArray("related")?.objects()?.mapNotNull { meta(it) } ?: emptyList(),
        )
    }

    /** "My WTF Watch List": this person's saved titles, newest first. */
    suspend fun watchlist(): List<Meta> =
        request("GET", "/api/watchlist").getJSONArray("items").objects().mapNotNull { meta(it) }.also { keep("watchlist", it) }

    suspend fun setOnList(type: String, tmdbId: Int, on: Boolean) {
        request("POST", "/api/watchlist", JSONObject().put("type", type).put("tmdbId", tmdbId).put("on", on))
        invalidate("watchlist")
    }

    suspend fun season(tvId: Int, n: Int): List<Episode> =
        request("GET", "/api/catalog/tv/$tvId/season/$n").getJSONArray("episodes").objects().map {
            Episode(
                it.getInt("season"), it.getInt("episode"), it.optString("name"), it.optString("overview"),
                it.optStr("still")?.let(::abs), it.optStr("airDate"), it.optIntOrNull("runtime"), progress(it.optObj("progress")),
            )
        }

    suspend fun releases(type: String, id: Int, season: Int? = null, episode: Int? = null): List<Release> {
        val ep = if (season != null && episode != null) "&season=$season&episode=$episode" else ""
        return request("GET", "/api/catalog/$type/$id/releases?${DeviceCaps.query()}$ep").getJSONArray("items").objects().map(::release)
    }

    private fun streamBody(r: StreamRequest) = JSONObject().put("type", r.type).put("tmdbId", r.tmdbId).apply {
        r.season?.let { put("season", it) }
        r.episode?.let { put("episode", it) }
        r.releaseId?.let { put("releaseId", it) }
    }

    /** Ask the server to open a release for streaming (it tries the next one if a release can't stream). */
    suspend fun openStream(r: StreamRequest): StreamItem {
        val j = if (r.releaseId != null) request("POST", "/api/stream", streamBody(r), timeoutMs = 120_000)
                else request("POST", "/api/stream/auto?${DeviceCaps.query()}", streamBody(r), timeoutMs = 180_000)
        val next = j.optJSONObject("next")?.let {
            NextEpisode(it.getInt("tmdbId"), it.getInt("season"), it.getInt("episode"), it.optString("name"), it.optStr("still")?.let(::abs))
        }
        return StreamItem(
            j.getString("id"), j.optString("name"), j.optString("release"), j.optDouble("position", 0.0),
            j.optBoolean("watched"), j.optJSONObject("meta")?.optString("title").orEmpty(), next,
        )
    }

    /** Near the end of an episode: let the server look up the next one's releases ahead of time. */
    suspend fun warm(n: NextEpisode) {
        request("POST", "/api/stream/warm?${DeviceCaps.query()}",
            JSONObject().put("type", "tv").put("tmdbId", n.tmdbId).put("season", n.season).put("episode", n.episode))
    }

    suspend fun status() = request("GET", "/api/status")

    suspend fun browse(cat: String) = request("GET", "/api/browse?cat=$cat").getJSONArray("items").objects().map(::release)

    suspend fun search(q: String, cat: String) =
        request("GET", "/api/search?q=${enc(q)}&cat=$cat").getJSONArray("items").objects().map(::release)

    suspend fun grab(id: String) = request("POST", "/api/grab", JSONObject().put("id", id))

    suspend fun library(): List<Media> = request("GET", "/api/library").getJSONArray("items").objects().map { o ->
        val p = o.getJSONObject("parsed")
        Media(
            o.getString("id"), o.getString("name"), o.getString("file"), o.optLong("size"), o.getString("kind"),
            p.optString("title"), if (p.isNull("season")) null else p.optInt("season"),
            if (p.isNull("episode")) null else p.optInt("episode"),
            o.optDouble("position", 0.0), if (o.isNull("duration")) null else o.optDouble("duration"), o.optBoolean("watched"),
            meta(o.optObj("meta")),
            o.optObj("episodeMeta")?.let { EpisodeMeta(it.optString("name"), it.optString("overview"), it.optStr("still")?.let(::abs)) },
        )
    }

    suspend fun downloads(): Downloads {
        val j = request("GET", "/api/downloads")
        val q = j.getJSONObject("queue")
        return Downloads(
            q.optString("speed"), q.optBoolean("paused"),
            q.getJSONArray("items").objects().map {
                QueueItem(it.getString("id"), it.getString("name"), it.optString("status"), it.optInt("percent"), it.optString("timeLeft"), it.optDouble("sizeMb"))
            },
            j.getJSONArray("history").objects().map {
                HistoryItem(it.getString("id"), it.getString("name"), it.optString("status"), it.optStr("failMessage"))
            },
        )
    }

    suspend fun deleteDownload(id: String, files: Boolean) = request("DELETE", "/api/downloads/$id?files=${if (files) 1 else 0}")
    suspend fun setPaused(paused: Boolean) = request("POST", if (paused) "/api/downloads/pause" else "/api/downloads/resume")

    /**
     * Start playback. `audio`: a track chosen for this title (server stream index); `audioLang`: the
     * listener's language, which the server uses to pick the track otherwise.
     */
    suspend fun play(id: String, caps: String, start: Double, clientId: String, forceHls: Boolean = false, audio: Int? = null, audioLang: String? = null): PlayInfo {
        val body = JSONObject().put("start", start).put("clientId", clientId).put("forceHls", forceHls)
        if (audio != null) body.put("audio", audio)
        if (audioLang != null) body.put("audioLang", audioLang)
        val j = request("POST", "/api/media/$id/play?$caps", body)
        val tracks = j.optJSONArray("audio")?.objects()?.map {
            AudioTrack(it.getInt("index"), it.optStr("language"), it.optStr("title"), it.optString("codec"), it.optInt("channels"), it.optBoolean("decodable", true))
        } ?: emptyList()
        return PlayInfo(
            j.getString("mode"), abs(j.getString("url")), j.optDouble("start", 0.0), j.optDouble("duration", 0.0), j.optStr("sessionId"),
            tracks, j.optIntOrNull("audioIndex"),
        )
    }

    suspend fun stopHls(sessionId: String) = runCatching { request("DELETE", "/api/hls/$sessionId") }

    /** Save the position; true if the server says it has gone into maintenance. */
    suspend fun progress(id: String, position: Double, duration: Double): Boolean = runCatching {
        request("POST", "/api/media/$id/progress", JSONObject().put("position", position).put("duration", duration)).optBoolean("maintenance")
    }.getOrDefault(false)

    /** The admin's maintenance note ("" if none) while in maintenance, null when not. */
    suspend fun maintenanceNote(): String? = status().optJSONObject("maintenance")?.optString("message", "")

    /** Broadcast on the LAN and wait for an omg-tv server to answer. */
    suspend fun discover(): String? = withContext(Dispatchers.IO) {
        runCatching {
            DatagramSocket().use { sock ->
                sock.broadcast = true
                sock.soTimeout = 2500
                val msg = "OMGTV?".toByteArray()
                sock.send(DatagramPacket(msg, msg.size, InetAddress.getByName("255.255.255.255"), 32515))
                val buf = ByteArray(1024)
                val pkt = DatagramPacket(buf, buf.size)
                try {
                    sock.receive(pkt)
                } catch (e: SocketTimeoutException) {
                    return@runCatching null
                }
                val j = JSONObject(String(pkt.data, 0, pkt.length))
                "http://${pkt.address.hostAddress}:${j.getInt("port")}"
            }
        }.getOrNull()
    }
}

/** Ask the device which codecs it can actually decode, so the server only transcodes when it must. */
object DeviceCaps {
    private var cached: String? = null

    fun query(): String {
        cached?.let { return it }
        val video = mutableSetOf<String>()
        val audio = mutableSetOf("aac", "mp3", "opus", "flac", "vorbis") // ExoPlayer/platform software decoders
        var maxHeight = 1080
        val mimeMap = mapOf(
            "video/avc" to "h264", "video/hevc" to "hevc", "video/av01" to "av1", "video/x-vnd.on2.vp9" to "vp9",
            "audio/ac3" to "ac3", "audio/eac3" to "eac3", "audio/vnd.dts" to "dts", "audio/vnd.dts.hd" to "dts",
            "audio/true-hd" to "truehd",
        )
        for (info in MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos) {
            if (info.isEncoder) continue
            for (type in info.supportedTypes) {
                val name = mimeMap[type.lowercase()] ?: continue
                if (type.startsWith("video/")) {
                    video += name
                    runCatching {
                        if (info.getCapabilitiesForType(type).videoCapabilities.isSizeSupported(3840, 2160)) maxHeight = 2160
                    }
                } else {
                    audio += name
                }
            }
        }
        if (video.isEmpty()) video += "h264"
        // audioSelect=1: ExoPlayer can pick among a direct-play file's audio tracks itself.
        return "video=${video.joinToString(",")}&audio=${audio.joinToString(",")}&maxHeight=$maxHeight&audioSelect=1".also { cached = it }
    }
}

fun formatSize(bytes: Long): String = when {
    bytes >= 1_000_000_000 -> "%.1f GB".format(bytes / 1e9)
    bytes >= 1_000_000 -> "%.0f MB".format(bytes / 1e6)
    else -> "${bytes / 1000} KB"
}

fun formatTime(seconds: Double): String {
    val s = seconds.toLong()
    return if (s >= 3600) "%d:%02d:%02d".format(s / 3600, (s % 3600) / 60, s % 60) else "%d:%02d".format(s / 60, s % 60)
}

/**
 * Maintenance mode, as last heard from the server. Any API call that gets 503 { maintenance } sets
 * it; the app shows a notice over everything and checks every 15 s, and `epoch` changes when it
 * ends so screens reload.
 */
object Maintenance {
    var on by mutableStateOf(false)
        private set
    var note by mutableStateOf("")
        private set
    var epoch by mutableIntStateOf(0)
        private set

    fun start(n: String) { note = n; on = true }
    fun end() { if (on) { on = false; epoch++ } }
}
