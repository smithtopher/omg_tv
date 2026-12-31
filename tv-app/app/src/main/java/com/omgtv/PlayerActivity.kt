package com.omgtv

import android.app.AlertDialog
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Button
import androidx.tv.material3.MaterialTheme
import androidx.tv.material3.OutlinedButton
import androidx.tv.material3.Text
import androidx.tv.material3.darkColorScheme
import coil.compose.AsyncImage
import androidx.lifecycle.lifecycleScope
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import java.util.Locale
import java.util.UUID

/**
 * Plays either the original file (direct play, full seeking) or a server-side HLS transcode.
 *
 * For HLS the server starts ffmpeg at [offset] seconds, so the player's own clock is relative to that.
 * Seeking past what's been transcoded so far restarts the transcode at the target time.
 *
 * Audio: the server picks the track (one chosen for this title, else the remembered language, else
 * the TV's language, else an "Original" one, else the default). The menu key (≡) opens a list of the
 * file's audio tracks. In direct play ExoPlayer switches by itself; a converted stream carries one
 * track, so choosing another (or one the TV can't decode) restarts the conversion where we are.
 */
// ISO 639-2 bibliographic codes (as in many files) to the ones Locale knows.
private const val NEXT_WINDOW_S = 45.0

private val B2T = mapOf(
    "fre" to "fra", "ger" to "deu", "dut" to "nld", "chi" to "zho", "cze" to "ces", "gre" to "ell", "rum" to "ron", "baq" to "eus",
    "may" to "msa", "per" to "fas", "arm" to "hye", "geo" to "kat", "ice" to "isl", "mac" to "mkd", "alb" to "sqi", "slo" to "slk", "wel" to "cym",
)

@UnstableApi
class PlayerActivity : ComponentActivity() {
    private lateinit var player: ExoPlayer
    private lateinit var view: PlayerView
    private lateinit var osd: TextView
    private lateinit var titleButton: TextView // "Title page", shown with the player's controls
    private lateinit var status: TextView // big centred message while a stream is being opened

    private lateinit var mediaId: String
    private var info: PlayInfo? = null
    private var offset = 0.0 // seconds into the file where the current HLS session starts
    private var triedHlsFallback = false // also: once direct play failed, every restart (seek, retry) converts
    private var retries = 0 // automatic restarts after transient errors, see handleError
    private var lastRetryAt = 0L
    private var chosenAudio: Int? = null // a track picked for this title (server stream index)
    private var audioHintShown = false
    private var progressJob: Job? = null
    private var osdJob: Job? = null
    private var maintenanceJob: Job? = null
    // Next episode: a hint in the last NEXT_WINDOW_S seconds (OK plays it), a card when it ends.
    private var next by mutableStateOf<NextEpisode?>(null)
    private var show = ""
    private var warmed = false
    private var nextChip by mutableStateOf(false)
    private var endCard by mutableStateOf(false)
    // Couldn't open or play: the message, with buttons to pick another release or go back.
    private var failure by mutableStateOf<Pair<String, String>?>(null)
    private var request: StreamRequest? = null // what was asked for (null for library files)
    private val clientId by lazy {
        getSharedPreferences("omgtv", MODE_PRIVATE).let { p ->
            p.getString("clientId", null) ?: UUID.randomUUID().toString().also { p.edit().putString("clientId", it).apply() }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        val httpFactory = DefaultHttpDataSource.Factory().setAllowCrossProtocolRedirects(true).setConnectTimeoutMs(10_000).setReadTimeoutMs(30_000)
        if (Api.token.isNotEmpty()) httpFactory.setDefaultRequestProperties(mapOf("X-Token" to Api.token))

        player = ExoPlayer.Builder(this)
            .setRenderersFactory(DefaultRenderersFactory(this).setEnableDecoderFallback(true))
            .setMediaSourceFactory(DefaultMediaSourceFactory(httpFactory))
            .build()
        player.addListener(object : Player.Listener {
            override fun onPlayerError(error: PlaybackException) = handleError(error)
            override fun onTracksChanged(tracks: Tracks) {
                // Picked in the player's own settings menu: remember that language for next time.
                if (player.trackSelectionParameters.overrides.keys.any { it.type == C.TRACK_TYPE_AUDIO }) {
                    tracks.groups.firstOrNull { it.type == C.TRACK_TYPE_AUDIO && it.isSelected }?.getTrackFormat(0)?.language?.let(::saveAudioLang)
                }
            }
            override fun onPlaybackStateChanged(state: Int) {
                if (state == Player.STATE_READY) status.visibility = View.GONE
                if (state == Player.STATE_ENDED) { reportProgress(); if (next != null) showEndCard() else finish() }
            }
        })

        preferAudio(audioLang())

        view = PlayerView(this).apply {
            player = this@PlayerActivity.player
            keepScreenOn = true
            setShowSubtitleButton(true)
            controllerShowTimeoutMs = 4000
        }
        osd = TextView(this).apply {
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 22f)
            setBackgroundColor(0xAA000000.toInt())
            setPadding(24, 12, 24, 12)
            visibility = View.GONE
        }
        titleButton = TextView(this).apply {
            text = "ⓘ  Title page"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            setPadding(36, 18, 36, 18)
            isFocusable = true
            isClickable = true
            visibility = View.GONE
            fun look(focused: Boolean) {
                setTextColor(if (focused) Color.BLACK else Color.WHITE)
                background = GradientDrawable().apply { cornerRadius = 60f; setColor(if (focused) Color.WHITE else 0xAA000000.toInt()) }
            }
            look(false)
            nextFocusDownId = androidx.media3.ui.R.id.exo_play_pause
            setOnFocusChangeListener { _, focused -> look(focused) }
            setOnClickListener { goToTitle(releases = false) }
        }
        view.setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { v ->
            titleButton.visibility = if (v == View.VISIBLE && request != null) View.VISIBLE else View.GONE
        })
        status = TextView(this).apply {
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 26f)
            gravity = Gravity.CENTER
            setPadding(96, 0, 96, 0)
        }
        setContentView(FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            addView(view)
            addView(status, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
            addView(osd, FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.END).apply { setMargins(0, 48, 48, 0) })
            addView(titleButton, FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.START).apply { setMargins(48, 48, 0, 0) })
            addView(ComposeView(this@PlayerActivity).apply { setContent { NextOverlay(); FailOverlay() } })
        })
        lifecycleScope.launch { while (true) { delay(1000); updateNextOffer() } }

        val name = intent.getStringExtra("name") ?: ""
        val libraryId = intent.getStringExtra("id")
        if (libraryId != null) {
            mediaId = libraryId
            status.visibility = View.GONE
            showOsd(name, 3000)
            start(resumeFrom(intent.getDoubleExtra("position", 0.0)))
        } else {
            openStream(name)
        }
    }

    private fun resumeFrom(position: Double) = if (position > 30) position - 5 else 0.0

    /** Ask the server to find/open a release on Usenet, then play it. */
    private fun openStream(name: String) {
        val req = StreamRequest(
            type = intent.getStringExtra("type") ?: "movie",
            tmdbId = intent.getIntExtra("tmdbId", 0),
            season = intent.getIntExtra("season", -1).takeIf { it >= 0 },
            episode = intent.getIntExtra("episode", -1).takeIf { it >= 0 },
            releaseId = intent.getStringExtra("releaseId"),
            label = name,
        )
        request = req
        status.text = "$name\n\n" + if (req.releaseId != null) "Opening release…" else "Finding the best release…"
        lifecycleScope.launch {
            try {
                val item = Api.openStream(req)
                mediaId = item.id
                next = item.next
                show = item.show
                status.text = "${item.name}\n\nStarting…\n${item.release}"
                // (A watched episode starts from the top.)
                start(if (intent.getBooleanExtra("fromStart", false) || item.watched) 0.0 else resumeFrom(item.position))
            } catch (e: MaintenanceException) {
                waitOutMaintenance(e.note) { openStream(name) }
            } catch (e: Exception) {
                fail("Can't stream this one", e.message ?: e.toString())
            }
        }
    }

    private fun start(at: Double, forceHls: Boolean = triedHlsFallback) {
        lifecycleScope.launch {
            try {
                info?.sessionId?.let { Api.stopHls(it) }
                val pi = Api.play(mediaId, DeviceCaps.query(), at, clientId, forceHls, chosenAudio, audioLang())
                info = pi
                // Direct play: ExoPlayer chooses the track, so point it at the server's pick.
                val pick = pi.audio.firstOrNull { it.index == pi.audioIndex }
                preferAudio(pick?.language ?: audioLang())
                val item = MediaItem.Builder().setUri(pi.url)
                    // HLS "event" playlists look live to ExoPlayer; stop it speeding up to chase the live edge.
                    .setLiveConfiguration(MediaItem.LiveConfiguration.Builder().setMinPlaybackSpeed(1f).setMaxPlaybackSpeed(1f).build())
                    .build()
                if (pi.mode == "hls") {
                    offset = pi.start
                    player.setMediaItem(item, 0L)
                } else {
                    offset = 0.0
                    player.setMediaItem(item, (at * 1000).toLong())
                }
                player.prepare()
                player.playWhenReady = true
                if (pi.audio.size > 1 && !audioHintShown) {
                    audioHintShown = true
                    showOsd("Audio: ${pick?.let(::audioLabel) ?: "default"}  ·  press ≡ to change", 5000)
                } else if (pi.mode == "hls") showOsd("Transcoding on server", 2500)
                startProgressLoop()
            } catch (e: MaintenanceException) {
                waitOutMaintenance(e.note) { start(at, forceHls) }
            } catch (e: Exception) {
                fail("Playback failed", e.message ?: e.toString())
            }
        }
    }

    private fun handleError(error: PlaybackException) {
        if (maintenanceJob?.isActive == true) return
        val at = currentAbs()
        lifecycleScope.launch {
            // The server may have gone into maintenance and cut the stream: wait that out instead.
            val note = runCatching { Api.maintenanceNote() }.getOrNull()
            if (note != null) return@launch waitOutMaintenance(note) { start(at) }
            // Device couldn't decode the direct stream after all (e.g. odd profile) -> ask the server to transcode.
            if (info?.mode == "direct" && !triedHlsFallback) {
                triedHlsFallback = true
                showOsd("Switching to transcode…", 3000)
                start(at, forceHls = true)
                return@launch
            }
            // Anything else is usually a hiccup (Usenet or the network): pick up where we were, a few times.
            val now = System.currentTimeMillis()
            if (now - lastRetryAt > 120_000) retries = 0
            if (retries < 3) {
                retries++
                lastRetryAt = now
                showOsd("Reconnecting…", 3000)
                start(at)
                return@launch
            }
            Toast.makeText(this@PlayerActivity, "Playback error: ${error.errorCodeName}", Toast.LENGTH_LONG).show()
        }
    }

    /** Server is in maintenance: stop, say so, check every 15 s, then carry on with `resume`. */
    private fun waitOutMaintenance(note: String, resume: () -> Unit) {
        if (maintenanceJob?.isActive == true) return
        player.stop()
        progressJob?.cancel()
        info = info?.copy(sessionId = null) // the server already stopped any conversion
        fun show(n: String) {
            status.visibility = View.VISIBLE
            status.text = "Down for maintenance" + (if (n.isNotBlank()) "\n\n$n" else "") + "\n\nPlayback will carry on by itself as soon as it's back."
        }
        show(note)
        maintenanceJob = lifecycleScope.launch {
            while (true) {
                delay(15_000)
                val n = runCatching { Api.maintenanceNote() }.getOrElse { continue }
                if (n == null) break
                show(n)
            }
            Maintenance.end()
            status.text = "Resuming…"
            resume()
        }
    }

    /** Absolute position in the file, in seconds. */
    private fun currentAbs(): Double = offset + player.currentPosition.coerceAtLeast(0) / 1000.0

    private fun totalDuration(): Double = info?.duration?.takeIf { it > 0 }
        ?: (player.duration.takeIf { it != C.TIME_UNSET }?.div(1000.0) ?: 0.0)

    private var pendingTarget: Double? = null // accumulated target while a transcode restart is debounced
    private var restartJob: Job? = null

    private fun seekBy(deltaSec: Double) {
        val pi = info ?: return
        val base = pendingTarget ?: currentAbs()
        val target = (base + deltaSec).coerceIn(0.0, (totalDuration() - 5).coerceAtLeast(0.0))
        showOsd("${formatTime(target)} / ${formatTime(totalDuration())}", 1500)
        if (pi.mode == "direct") {
            player.seekTo((target * 1000).toLong())
            return
        }
        // How much has the server produced so far? (window duration of the event playlist)
        val window = player.currentTimeline.takeIf { !it.isEmpty }?.getWindow(player.currentMediaItemIndex, Timeline.Window())
        val available = window?.durationMs?.takeIf { it != C.TIME_UNSET }?.div(1000.0) ?: 0.0
        val rel = target - offset
        // The server deletes converted segments ~10 minutes behind the player, so jumps back of
        // more than 5 minutes restart the transcode too.
        val oldest = (player.currentPosition / 1000.0 - 300).coerceAtLeast(0.0)
        if (pendingTarget == null && rel >= oldest && rel <= available - 2) {
            player.seekTo((rel * 1000).toLong())
        } else {
            // Out of range: wait for the user to stop pressing, then restart the transcode once.
            pendingTarget = target
            restartJob?.cancel()
            restartJob = lifecycleScope.launch {
                delay(800)
                pendingTarget = null
                start(target)
            }
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (endCard || failure != null) return super.dispatchKeyEvent(event) // its buttons have the focus; Back closes the player
        if (event.action == KeyEvent.ACTION_DOWN) {
            val controlsHidden = !view.isControllerFullyVisible
            when (event.keyCode) {
                KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER -> if (nextChip && controlsHidden) { playNext(); return true }
                // Up, OK: the quick way to the title's page. (OK or Down show the controls as usual.)
                KeyEvent.KEYCODE_DPAD_UP -> if (controlsHidden && request != null) {
                    view.showController()
                    titleButton.visibility = View.VISIBLE
                    titleButton.requestFocus()
                    titleButton.postDelayed({ if (titleButton.visibility == View.VISIBLE) titleButton.requestFocus() }, 300) // the controls take it as they appear
                    return true
                }
                KeyEvent.KEYCODE_DPAD_RIGHT -> if (controlsHidden) { seekBy(if (event.repeatCount > 2) 60.0 else 10.0); return true }
                KeyEvent.KEYCODE_DPAD_LEFT -> if (controlsHidden) { seekBy(-10.0); return true }
                KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> { seekBy(30.0); return true }
                KeyEvent.KEYCODE_MEDIA_REWIND -> { seekBy(-30.0); return true }
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> { player.playWhenReady = !player.playWhenReady; view.showController(); return true }
                KeyEvent.KEYCODE_MENU -> { showAudioPicker(); return true }
            }
        }
        return view.dispatchKeyEvent(event) || super.dispatchKeyEvent(event)
    }

    // ---- next episode ----

    private fun updateNextOffer() {
        val n = next
        val d = totalDuration()
        val near = n != null && info != null && d > 0 && pendingTarget == null && !endCard && d - currentAbs() <= NEXT_WINDOW_S
        if (near && !warmed) { warmed = true; lifecycleScope.launch { runCatching { Api.warm(n!!) } } }
        nextChip = near
    }

    private fun showEndCard() {
        nextChip = false
        view.hideController()
        view.useController = false
        endCard = true
    }

    /** Open the next episode in a fresh player (resumes it if it was half watched). */
    private fun playNext() {
        val n = next ?: return
        reportProgress()
        startActivity(
            Intent(this, PlayerActivity::class.java)
                .putExtra("tmdbId", n.tmdbId).putExtra("type", "tv").putExtra("season", n.season).putExtra("episode", n.episode)
                .putExtra("name", (if (show.isNotBlank()) "$show · " else "") + n.label),
        )
        finish()
    }

    private fun fail(title: String, message: String) {
        status.visibility = View.GONE
        player.stop()
        view.hideController()
        view.useController = false
        failure = title to message
    }

    /** Back to the app, on this title's page, if asked with its releases listed (for an episode: that episode's). */
    private fun goToTitle(releases: Boolean) {
        request?.let {
            GoToTitle.releases = releases
            GoToTitle.request = it.copy(releaseId = null, fromStart = false)
        }
        finish()
    }

    @androidx.compose.runtime.Composable
    private fun FailOverlay() {
        val (title, message) = failure ?: return
        MaterialTheme(colorScheme = darkColorScheme(primary = Accent)) {
            Box(Modifier.fillMaxSize().background(androidx.compose.ui.graphics.Color(0xF0000000)), contentAlignment = Alignment.Center) {
                val focus = remember { FocusRequester() }
                Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.width(900.dp)) {
                    Text(title, color = androidx.compose.ui.graphics.Color.White, fontSize = 30.sp, fontWeight = FontWeight.SemiBold)
                    Spacer(Modifier.height(10.dp))
                    request?.label?.takeIf { it.isNotBlank() }?.let { Text(it, color = Accent, fontSize = 18.sp, maxLines = 2) }
                    Spacer(Modifier.height(14.dp))
                    Text(message, color = androidx.compose.ui.graphics.Color(0xFFCCCCCC), fontSize = 17.sp, maxLines = 6,
                        textAlign = androidx.compose.ui.text.style.TextAlign.Center)
                    Spacer(Modifier.height(28.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                        if (request != null) Button(onClick = { goToTitle(releases = true) }, modifier = Modifier.focusRequester(focus)) { Text("Choose another release") }
                        val back = Modifier.then(if (request == null) Modifier.focusRequester(focus) else Modifier)
                        if (request != null) OutlinedButton(onClick = ::finish, modifier = back) { Text("Back") }
                        else Button(onClick = ::finish, modifier = back) { Text("Back") }
                    }
                }
                LaunchedEffect(Unit) { delay(100); runCatching { focus.requestFocus() } }
            }
        }
    }

    @androidx.compose.runtime.Composable
    private fun NextOverlay() {
        val n = next ?: return
        MaterialTheme(colorScheme = darkColorScheme(primary = Accent)) {
            if (nextChip) Box(Modifier.fillMaxSize().padding(end = 48.dp, bottom = 120.dp), contentAlignment = Alignment.BottomEnd) {
                Row(
                    Modifier.clip(RoundedCornerShape(10.dp)).background(androidx.compose.ui.graphics.Color(0xD0000000)).padding(10.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    n.still?.let { AsyncImage(model = it, contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.width(160.dp).aspectRatio(16f / 9).clip(RoundedCornerShape(6.dp))) }
                    Column(Modifier.width(300.dp)) {
                        Text("Next episode", color = Accent, fontSize = 13.sp)
                        Text(n.label, color = androidx.compose.ui.graphics.Color.White, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                        Text("Press OK to play it", color = androidx.compose.ui.graphics.Color(0xFFBBBBBB), fontSize = 13.sp)
                    }
                }
            }
            if (endCard) Box(Modifier.fillMaxSize().background(androidx.compose.ui.graphics.Color(0xF0000000)), contentAlignment = Alignment.Center) {
                val focus = remember { FocusRequester() }
                Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.width(560.dp)) {
                    n.still?.let { AsyncImage(model = it, contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.size(560.dp, 315.dp).clip(RoundedCornerShape(12.dp))) }
                    Spacer(Modifier.height(18.dp))
                    Text("UP NEXT", color = Accent, fontSize = 14.sp)
                    Text((if (show.isNotBlank()) "$show · " else "") + n.label, color = androidx.compose.ui.graphics.Color.White, fontSize = 24.sp, fontWeight = FontWeight.SemiBold, maxLines = 2)
                    Spacer(Modifier.height(22.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                        Button(onClick = ::playNext, modifier = Modifier.focusRequester(focus)) { Text("▶  Play next episode") }
                        OutlinedButton(onClick = { goToTitle(releases = false) }) { Text("Show page") }
                        OutlinedButton(onClick = ::finish) { Text("Back") }
                    }
                }
                LaunchedEffect(Unit) { delay(100); runCatching { focus.requestFocus() } }
            }
        }
    }

    // ---- audio tracks ----

    private val prefs by lazy { getSharedPreferences("omgtv", MODE_PRIVATE) }

    /** The remembered audio language, else the TV's (ISO 639-2, e.g. "eng"). */
    private fun audioLang(): String = prefs.getString("audioLang", null)
        ?: runCatching { Locale.getDefault().isO3Language }.getOrNull()?.takeIf { it.isNotEmpty() } ?: "eng"

    private fun saveAudioLang(lang: String) = prefs.edit().putString("audioLang", lang).apply()

    /** Tell ExoPlayer which language to choose, dropping any manual pick from the previous stream. */
    private fun preferAudio(lang: String) {
        player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
            .clearOverridesOfType(C.TRACK_TYPE_AUDIO)
            .setPreferredAudioLanguage(lang)
            .build()
    }

    private fun audioLabel(a: AudioTrack): String {
        val code = a.language?.lowercase()?.let { B2T[it] ?: it }
        val name = code?.takeIf { it != "und" }?.let { runCatching { Locale(it).getDisplayLanguage(Locale.getDefault()) }.getOrNull() }
            ?.takeIf { it.isNotBlank() && !it.equals(code, true) }?.replaceFirstChar { it.uppercase() }
        val title = a.title?.trim().orEmpty()
        val main = when {
            name == null -> title.ifEmpty { "Track ${a.index}" }
            title.isEmpty() || title.equals(name, true) -> name
            title.contains(name, true) -> title
            else -> "$name ($title)"
        }
        val ch = when (a.channels) { 0 -> ""; 1 -> "Mono"; 2 -> "Stereo"; else -> "${a.channels - 1}.1" }
        return listOf(main, ch, if (!a.decodable) "converted on the server" else "").filter { it.isNotEmpty() }.joinToString(" · ")
    }

    /** The audio track playing now, as an index into info.audio. */
    private fun playingAudio(pi: PlayInfo): Int {
        if (pi.mode == "direct") {
            val groups = player.currentTracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }
            val sel = groups.indexOfFirst { it.isSelected }
            if (groups.size == pi.audio.size && sel >= 0) return sel
        }
        return pi.audio.indexOfFirst { it.index == pi.audioIndex }
    }

    private fun showAudioPicker() {
        val pi = info ?: return
        if (pi.audio.size < 2) { showOsd("This release has one audio track", 2500); return }
        val current = playingAudio(pi)
        AlertDialog.Builder(this)
            .setTitle("Audio")
            .setSingleChoiceItems(pi.audio.map(::audioLabel).toTypedArray(), current) { dialog, which ->
                dialog.dismiss()
                if (which != current) chooseAudio(pi, which)
            }
            .show()
    }

    private fun chooseAudio(pi: PlayInfo, which: Int) {
        val track = pi.audio[which]
        track.language?.let(::saveAudioLang)
        chosenAudio = track.index
        val groups = player.currentTracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }
        if (pi.mode == "direct" && track.decodable && groups.size == pi.audio.size) {
            // ExoPlayer has every track of the file: switch in place (tracks are in file order).
            player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
                .setOverrideForType(TrackSelectionOverride(groups[which].mediaTrackGroup, 0))
                .build()
            showOsd("Audio: ${audioLabel(track)}", 2500)
            return
        }
        // A converted stream carries one track, and the TV can't decode some: ask the server.
        showOsd("Switching audio…", 3000)
        start(pendingTarget ?: currentAbs())
    }

    private fun showOsd(text: String, ms: Long) {
        osd.text = text
        osd.visibility = View.VISIBLE
        osdJob?.cancel()
        osdJob = lifecycleScope.launch { delay(ms); osd.visibility = View.GONE }
    }

    private fun startProgressLoop() {
        progressJob?.cancel()
        progressJob = lifecycleScope.launch {
            while (true) {
                delay(10_000)
                if (player.isPlaying) reportProgress()
            }
        }
    }

    private fun reportProgress() {
        if (!::mediaId.isInitialized) return
        val pos = currentAbs()
        val dur = totalDuration()
        if (dur > 0) lifecycleScope.launch {
            if (Api.progress(mediaId, pos, dur) && maintenanceJob?.isActive != true) {
                runCatching { Api.maintenanceNote() }.getOrNull()?.let { note -> waitOutMaintenance(note) { start(pos) } }
            }
        }
    }

    override fun onPause() {
        super.onPause()
        player.playWhenReady = false
        reportProgress()
    }

    override fun onDestroy() {
        super.onDestroy()
        progressJob?.cancel()
        val pos = currentAbs(); val dur = totalDuration(); val sid = info?.sessionId
        val id = if (::mediaId.isInitialized) mediaId else null
        player.release()
        // Fire-and-forget: save position and tell the server to stop transcoding.
        Thread {
            runBlocking {
                if (dur > 0 && id != null) Api.progress(id, pos, dur)
                sid?.let { Api.stopHls(it) }
            }
        }.start()
    }
}
