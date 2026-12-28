package app.torsher.androidtv

import android.content.Context
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import androidx.core.content.edit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/** One instance per foreground playback session. Probe callbacks run on main. */
internal class PlaybackHealth(start: Long) {
    @Volatile private var pulseAt = start
    @Volatile private var waitingSince = -1L
    @Volatile var overlay = "unknown"
        private set
    private var nextProbe = start
    private var reported: String? = null

    fun pulse(now: Long): Boolean {
        pulseAt = now
        if (waitingSince >= 0 || now < nextProbe) return false
        waitingSince = now
        nextProbe = now + 5000
        return true
    }

    fun reply(result: String?) {
        overlay = when (result) {
            "2" -> "canvas2d"
            "true" -> "present"
            "false" -> "absent"
            else -> "unknown"
        }
        waitingSince = -1L
    }

    // Only the background sampler changes reported.
    fun change(now: Long): String? {
        val pending = waitingSince
        val state = when {
            now - pulseAt >= 3000 -> "ui-stall"
            pending >= 0 && now - pending >= 6000 -> "webview-stall"
            else -> null
        }
        if (state == reported) return null
        reported = state
        return state ?: "responsive"
    }
}

internal class PlaybackMonitor(private val app: Context) {
    private var confirmedCanvas = false
    private var session: PlaybackHealth? = null
    private var job: Job? = null
    private var readHistory = false

    fun start(frame: () -> Long?) {
        if (session != null) return
        val health = PlaybackHealth(SystemClock.uptimeMillis())
        session = health
        val replay = !readHistory
        readHistory = true
        job = CoroutineScope(Dispatchers.IO).launch {
            val prefs = app.getSharedPreferences("playback_health", Context.MODE_PRIVATE)
            if (replay) prefs.getString("events", null)?.lines()?.forEach { Log.i(TAG, "history $it") }
            var lastFrame = frame()
            var lastWrite = -60000L
            while (isActive) {
                delay(2000)
                val now = SystemClock.uptimeMillis()
                val current = frame()
                val moving = current != null && lastFrame != null && current != lastFrame
                lastFrame = current
                val event = health.change(now) ?: continue
                val drawing = event == "ui-stall" && Looper.getMainLooper().thread.stackTrace.any {
                    it.className == "android.graphics.HardwareRenderer" || it.methodName == "performDraw"
                }
                if (!isActive) break
                val runtime = Runtime.getRuntime()
                val heap = (runtime.totalMemory() - runtime.freeMemory()) / 1048576
                val line = "${System.currentTimeMillis()} $event drawing=$drawing framesChanged=$moving " +
                    "lastAssCanvas=${health.overlay} javaHeapMiB=$heap"
                Log.i(TAG, line)
                if (event == "responsive" || now - lastWrite < 60000) continue
                lastWrite = now
                val history = prefs.getString("events", null)?.lines().orEmpty().takeLast(7)
                prefs.edit { putString("events", (history + line).joinToString("\n")) }
            }
        }
    }

    fun pulse(probe: ((String?) -> Unit) -> Unit) {
        val health = session ?: return
        if (health.pulse(SystemClock.uptimeMillis())) {
            try {
                probe { result ->
                    if (session === health) {
                        health.reply(result)
                        if (result == "2" && !confirmedCanvas) {
                            confirmedCanvas = true
                            Log.i(TAG, "ASS Canvas2D ready")
                        }
                    }
                }
            } catch (_: RuntimeException) {
                health.reply(null)
            }
        }
    }

    fun stop() {
        job?.cancel()
        job = null
        session = null
    }

    private companion object {
        const val TAG = "TorsherHealth"
    }
}
