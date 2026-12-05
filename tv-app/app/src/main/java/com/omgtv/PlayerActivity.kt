package com.omgtv

import android.graphics.Color
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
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
import java.util.UUID

/**
 * Plays either the original file (direct play, full seeking) or a server-side HLS transcode.
 *
 * For HLS the server starts ffmpeg at [offset] seconds, so the player's own clock is relative to that.
 * Seeking past what's been transcoded so far restarts the transcode at the target time.
 */
@UnstableApi
class PlayerActivity : ComponentActivity() {
    private lateinit var player: ExoPlayer
    private lateinit var view: PlayerView
    private lateinit var osd: TextView
    private lateinit var status: TextView // big centred message while a stream is being opened

    private lateinit var mediaId: String
    private var info: PlayInfo? = null
    private var offset = 0.0 // seconds into the file where the current HLS session starts
    private var triedHlsFallback = false
    private var progressJob: Job? = null
    private var osdJob: Job? = null
    private var maintenanceJob: Job? = null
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
            override fun onPlaybackStateChanged(state: Int) {
                if (state == Player.STATE_READY) status.visibility = View.GONE
                if (state == Player.STATE_ENDED) { reportProgress(); finish() }
            }
        })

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
        })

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
        status.text = "$name\n\n" + if (req.releaseId != null) "Opening release…" else "Finding the best release…"
        lifecycleScope.launch {
            try {
                val item = Api.openStream(req)
                mediaId = item.id
                status.text = "${item.name}\n\nStarting…\n${item.release}"
                start(if (intent.getBooleanExtra("fromStart", false)) 0.0 else resumeFrom(item.position))
            } catch (e: MaintenanceException) {
                waitOutMaintenance(e.note) { openStream(name) }
            } catch (e: Exception) {
                status.text = "Can't stream this one\n\n${e.message}\n\nHold OK on it to pick another release or download it."
                delay(9000)
                finish()
            }
        }
    }

    private fun start(at: Double, forceHls: Boolean = false) {
        lifecycleScope.launch {
            try {
                info?.sessionId?.let { Api.stopHls(it) }
                val pi = Api.play(mediaId, DeviceCaps.query(), at, clientId, forceHls)
                info = pi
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
                if (pi.mode == "hls") showOsd("Transcoding on server", 2500)
                startProgressLoop()
            } catch (e: MaintenanceException) {
                waitOutMaintenance(e.note) { start(at, forceHls) }
            } catch (e: Exception) {
                status.visibility = View.VISIBLE
                status.text = "Playback failed\n\n${e.message}"
                delay(6000)
                finish()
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
        if (event.action == KeyEvent.ACTION_DOWN) {
            val controlsHidden = !view.isControllerFullyVisible
            when (event.keyCode) {
                KeyEvent.KEYCODE_DPAD_RIGHT -> if (controlsHidden) { seekBy(if (event.repeatCount > 2) 60.0 else 10.0); return true }
                KeyEvent.KEYCODE_DPAD_LEFT -> if (controlsHidden) { seekBy(-10.0); return true }
                KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> { seekBy(30.0); return true }
                KeyEvent.KEYCODE_MEDIA_REWIND -> { seekBy(-30.0); return true }
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> { player.playWhenReady = !player.playWhenReady; view.showController(); return true }
            }
        }
        return view.dispatchKeyEvent(event) || super.dispatchKeyEvent(event)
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
