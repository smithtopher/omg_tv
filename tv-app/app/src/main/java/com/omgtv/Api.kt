package com.omgtv

import android.content.Context
import android.media.MediaCodecList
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

data class Release(
    val id: String, val name: String, val title: String, val size: Long, val grabs: Int?, val pubDate: String?,
    val kind: String, val showTitle: String, val season: Int?, val episode: Int?, val quality: String?, val meta: Meta?,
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
data class PlayInfo(val mode: String, val url: String, val start: Double, val duration: Double, val sessionId: String?)

class ApiException(msg: String) : Exception(msg)

object Api {
    var baseUrl: String = ""
    var token: String = ""

    fun load(ctx: Context) {
        val p = ctx.getSharedPreferences("omgtv", Context.MODE_PRIVATE)
        baseUrl = p.getString("server", "") ?: ""
        token = p.getString("token", "") ?: ""
    }

    fun save(ctx: Context, server: String, tok: String) {
        baseUrl = server.trimEnd('/')
        token = tok
        ctx.getSharedPreferences("omgtv", Context.MODE_PRIVATE).edit()
            .putString("server", baseUrl).putString("token", token).apply()
    }

    fun abs(path: String) = if (path.startsWith("http")) path else baseUrl + path

    private suspend fun request(method: String, path: String, body: JSONObject? = null): JSONObject = withContext(Dispatchers.IO) {
        if (baseUrl.isEmpty()) throw ApiException("No server set")
        val conn = URL(abs(path)).openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = 5000
        conn.readTimeout = 60000
        if (token.isNotEmpty()) conn.setRequestProperty("X-Token", token)
        if (body != null) {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toString().toByteArray()) }
        }
        val code = conn.responseCode
        val text = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
        val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
        if (code !in 200..299) throw ApiException(json.optString("error", "HTTP $code"))
        json
    }

    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8")

    private fun JSONArray.objects() = (0 until length()).map { getJSONObject(it) }
    private fun JSONObject.optStr(k: String): String? = if (isNull(k)) null else optString(k)

    private fun JSONObject.optIntOrNull(k: String): Int? = if (isNull(k) || !has(k)) null else optInt(k)

    private fun meta(o: JSONObject?): Meta? = o?.let {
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
        )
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

    suspend fun play(id: String, caps: String, start: Double, clientId: String, forceHls: Boolean = false): PlayInfo {
        val j = request("POST", "/api/media/$id/play?$caps", JSONObject().put("start", start).put("clientId", clientId).put("forceHls", forceHls))
        return PlayInfo(j.getString("mode"), abs(j.getString("url")), j.optDouble("start", 0.0), j.optDouble("duration", 0.0), j.optStr("sessionId"))
    }

    suspend fun stopHls(sessionId: String) = runCatching { request("DELETE", "/api/hls/$sessionId") }

    suspend fun progress(id: String, position: Double, duration: Double) = runCatching {
        request("POST", "/api/media/$id/progress", JSONObject().put("position", position).put("duration", duration))
    }

    /** Broadcast on the LAN and wait for an omg-tv server to answer. */
    suspend fun discover(): String? = withContext(Dispatchers.IO) {
        runCatching {
            DatagramSocket().use { sock ->
                sock.broadcast = true
                sock.soTimeout = 2500
                val msg = "OMGTV?".toByteArray()
                sock.send(DatagramPacket(msg, msg.size, InetAddress.getByName("255.255.255.255"), 32414))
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
        return "video=${video.joinToString(",")}&audio=${audio.joinToString(",")}&maxHeight=$maxHeight".also { cached = it }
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
