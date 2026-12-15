package com.omgtv

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * Offers app updates. The app follows its server: it looks at the GitHub release matching the
 * server's version, whose app.json says the last version in which the app itself changed. So TVs
 * only move once the server is updated, and server-only releases don't prompt anyone.
 * Android always asks the viewer to confirm the install; the app can't update silently.
 */
object Updater {
    sealed interface State
    /** notes: what changed in each app release since the installed one, newest first (version, text). */
    data class Offer(val version: String, val apk: String, val notes: List<Pair<String, String>> = emptyList()) : State
    data class Downloading(val version: String, val percent: Int) : State
    data class NeedsPermission(val version: String, val file: File) : State
    data class Failed(val message: String) : State

    var state by mutableStateOf<State?>(null)
    private var lastCheck = 0L
    private const val EVERY_MS = 6 * 3600_000L

    val installed: String get() = BuildConfig.VERSION_NAME

    private fun parts(v: String) = v.removePrefix("v").substringBefore('-').split('.').map { it.toIntOrNull() ?: 0 }
    fun newer(a: String, b: String): Boolean {
        val x = parts(a); val y = parts(b)
        for (i in 0 until maxOf(x.size, y.size)) {
            val d = x.getOrElse(i) { 0 } - y.getOrElse(i) { 0 }
            if (d != 0) return d > 0
        }
        return false
    }

    private fun prefs(ctx: Context) = ctx.getSharedPreferences("omgtv", Context.MODE_PRIVATE)

    /**
     * Looks for an update; shows the offer if there is one. Automatic checks run at most every 6 h,
     * skip development builds and versions the viewer said "Later" to. Returns a line for Settings.
     */
    suspend fun check(ctx: Context, byHand: Boolean = false): String {
        if (!byHand && (System.currentTimeMillis() - lastCheck < EVERY_MS || '-' in installed)) return ""
        lastCheck = System.currentTimeMillis()
        val server = Api.status().optString("version")
        if (server.isBlank()) return "The server didn't say its version."
        val base = "${BuildConfig.UPDATE_URL}/v$server"
        val info = withContext(Dispatchers.IO) {
            val c = URL("$base/app.json").openConnection() as HttpURLConnection
            c.connectTimeout = 8000; c.readTimeout = 8000
            try {
                when (c.responseCode) {
                    200 -> JSONObject(c.inputStream.bufferedReader().use { it.readText() })
                    404 -> JSONObject() // releases before updates existed
                    else -> throw Exception("GitHub answered ${c.responseCode}")
                }
            } finally { c.disconnect() }
        }
        val latest = info.optString("version")
        // The APK in that release carries the server's version number (it's never older than app.json says).
        if (latest.isEmpty() || !newer(latest, installed) || !newer(server, installed)) return "The app is up to date ($installed)."
        if (!byHand && prefs(ctx).getString("updateLater", null) == server) return ""
        // Releases before 0.8.21 have no notes: the offer then just has no "What's new".
        val notes = info.optJSONArray("notes")?.let { a ->
            (0 until a.length()).mapNotNull { a.optJSONObject(it) }
                .map { it.optString("version") to it.optString("text") }
                .filter { (v, t) -> t.isNotBlank() && newer(v, installed) && !newer(v, server) }
        }.orEmpty()
        state = Offer(server, "$base/wtflicks.apk", notes)
        return "Version $server is available."
    }

    fun later(ctx: Context) {
        (state as? Offer)?.let { prefs(ctx).edit().putString("updateLater", it.version).apply() }
        state = null
    }

    suspend fun download(ctx: Context, offer: Offer) {
        state = Downloading(offer.version, 0)
        val file = try {
            withContext(Dispatchers.IO) {
                val dir = File(ctx.cacheDir, "updates").apply { mkdirs(); listFiles()?.forEach { it.delete() } }
                val out = File(dir, "wtflicks-${offer.version}.apk")
                val c = URL(offer.apk).openConnection() as HttpURLConnection
                c.connectTimeout = 10000; c.readTimeout = 30000
                try {
                    if (c.responseCode != 200) throw Exception("GitHub answered ${c.responseCode}")
                    val total = c.contentLengthLong
                    var got = 0L
                    var shown = -1
                    c.inputStream.use { input ->
                        out.outputStream().use { output ->
                            val buf = ByteArray(64 * 1024)
                            while (true) {
                                val n = input.read(buf)
                                if (n < 0) break
                                output.write(buf, 0, n)
                                got += n
                                val pct = if (total > 0) (got * 100 / total).toInt() else 0
                                if (pct != shown) { shown = pct; withContext(Dispatchers.Main) { state = Downloading(offer.version, pct) } }
                            }
                        }
                    }
                    if (total > 0 && got != total) throw Exception("the download was cut short")
                } finally { c.disconnect() }
                out
            }
        } catch (e: Exception) {
            state = Failed("Couldn't download the update: ${e.message}")
            return
        }
        install(ctx, offer.version, file)
    }

    /** Hands the APK to Android's installer, which asks the viewer to confirm. */
    fun install(ctx: Context, version: String, file: File) {
        if (Build.VERSION.SDK_INT >= 26 && !ctx.packageManager.canRequestPackageInstalls()) {
            state = NeedsPermission(version, file)
            return
        }
        val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.updates", file)
        val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        state = try {
            ctx.startActivity(intent)
            null
        } catch (e: ActivityNotFoundException) {
            Failed("This TV has no installer the app can open. Install the update with Downloader instead.")
        }
    }

    /** Opens "Install unknown apps" for WTFlicks. Many Fire TVs can't open it from an app: returns false then. */
    fun openPermission(ctx: Context): Boolean = Build.VERSION.SDK_INT >= 26 && try {
        ctx.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${ctx.packageName}")))
        true
    } catch (e: Exception) { false }

    /** Back from Settings with the permission granted: carry on with the install. */
    fun resume(ctx: Context) {
        val s = state as? NeedsPermission ?: return
        if (Build.VERSION.SDK_INT >= 26 && ctx.packageManager.canRequestPackageInstalls()) install(ctx, s.version, s.file)
    }
}
