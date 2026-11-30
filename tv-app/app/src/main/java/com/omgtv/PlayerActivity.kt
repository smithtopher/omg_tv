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

    private lateinit var mediaId: String
    private var info: PlayInfo? = null
    private var offset = 0.0 // seconds into the file where the current HLS session starts
    private var triedHlsFallback = false
    private var progressJob: Job? = null
    private var osdJob: Job? = null
    private val clientId by lazy {
        getSharedPreferences("omgtv", MODE_PRIVATE).let { p ->
            p.getString("clientId", null) ?: UUID.randomUUID().toString().also { p.edit().putString("clientId", it).apply() }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        mediaId = intent.getStringExtra("id")!!

        val httpFactory = DefaultHttpDataSource.Factory().setAllowCrossProtocolRedirects(true).setConnectTimeoutMs(10_000).setReadTimeoutMs(30_000)
        if (Api.token.isNotEmpty()) httpFactory.setDefaultRequestProperties(mapOf("X-Token" to Api.token))

        player = ExoPlayer.Builder(this)
            .setRenderersFactory(DefaultRenderersFactory(this).setEnableDecoderFallback(true))
            .setMediaSourceFactory(DefaultMediaSourceFactory(httpFactory))
            .build()
        player.addListener(object : Player.Listener {
            override fun onPlayerError(error: PlaybackException) = handleError(error)
            override fun onPlaybackStateChanged(state: Int) {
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
        setContentView(FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            addView(view)
            addView(osd, FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.END).apply { setMargins(0, 48, 48, 0) })
        })

        val resumeAt = intent.getDoubleExtra("position", 0.0).let { if (it > 30) it - 5 else 0.0 }
        showOsd(intent.getStringExtra("name") ?: "", 3000)
        start(resumeAt)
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
            } catch (e: Exception) {
                Toast.makeText(this@PlayerActivity, "Playback failed: ${e.message}", Toast.LENGTH_LONG).show()
                finish()
            }
        }
    }

    private fun handleError(error: PlaybackException) {
        // Device couldn't decode the direct stream after all (e.g. odd profile) -> ask the server to transcode.
        if (info?.mode == "direct" && !triedHlsFallback) {
            triedHlsFallback = true
            showOsd("Switching to transcode…", 3000)
            start(currentAbs(), forceHls = true)
            return
        }
        Toast.makeText(this, "Playback error: ${error.errorCodeName}", Toast.LENGTH_LONG).show()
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
        if (pendingTarget == null && rel in 0.0..(available - 2)) {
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
        val pos = currentAbs()
        val dur = totalDuration()
        if (dur > 0) lifecycleScope.launch { Api.progress(mediaId, pos, dur) }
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
        player.release()
        // Fire-and-forget: save position and tell the server to stop transcoding.
        Thread {
            runBlocking {
                if (dur > 0) Api.progress(mediaId, pos, dur)
                sid?.let { Api.stopHls(it) }
            }
        }.start()
    }
}
