package app.torsher.androidtv

import android.app.Activity
import android.hardware.display.DisplayManager
import android.os.Build
import android.util.Log
import android.view.Surface
import android.view.SurfaceView
import kotlin.math.abs

/** Measure media timestamps, not the compositor cadence or the codec's default 30 fps. */
internal class Cadence {
    private var start = -1L
    private var last = -1L
    private var frames = 0

    fun sample(pts: Long): Float? {
        if (pts < 0 || pts - last !in 10_000L..55_000L || start < 0) {
            start = pts
            last = pts
            frames = 0
            return null
        }
        last = pts
        // Two seconds distinguish fractional cadence even with millisecond time bases.
        frames++
        if (pts - start < 1_999_000L) return null
        val fps = frames * 1_000_000.0 / (pts - start)
        start = pts
        frames = 0
        return listOf(24000f / 1001, 24f, 25f, 30000f / 1001, 30f, 50f, 60000f / 1001, 60f)
            .minByOrNull { abs(it - fps) }?.takeIf { abs(it - fps) < 0.011 }
    }
}

internal class CinemaMode(private val view: SurfaceView) {
    private val window get() = (view.context as? Activity)?.window
    private var previous: Int? = null
    private var requested = 0

    fun match(rate: Float) {
        if (Build.VERSION.SDK_INT < 31 || !view.isShown || !view.surfaceReady()) return
        val manager = view.context.getSystemService(DisplayManager::class.java) ?: return
        if (manager.matchContentFrameRateUserPreference != DisplayManager.MATCH_CONTENT_FRAMERATE_ALWAYS) return
        val display = view.display ?: return
        val current = display.mode
        val target = display.supportedModes.firstOrNull {
            it.physicalWidth == current.physicalWidth && it.physicalHeight == current.physicalHeight &&
                abs(it.refreshRate - rate) < 0.01f
        } ?: return
        if (target.modeId == requested || (previous == null && current.modeId == target.modeId)) return
        val w = window ?: return
        if (previous == null) previous = w.attributes.preferredDisplayModeId
        requested = target.modeId
        w.attributes = w.attributes.apply { preferredDisplayModeId = requested }
        runCatching {
            view.holder.surface.setFrameRate(rate, Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE, Surface.CHANGE_FRAME_RATE_ALWAYS)
        }
        Log.i("TorsherAFR", "requested fps=$rate mode=$requested")
    }

    private fun SurfaceView.surfaceReady() = holder.surface.isValid

    fun reset() {
        val old = previous ?: return
        previous = null
        requested = 0
        window?.let { it.attributes = it.attributes.apply { preferredDisplayModeId = old } }
        if (Build.VERSION.SDK_INT >= 31 && view.surfaceReady()) {
            runCatching { view.holder.surface.setFrameRate(0f, Surface.FRAME_RATE_COMPATIBILITY_DEFAULT, Surface.CHANGE_FRAME_RATE_ALWAYS) }
        }
        Log.i("TorsherAFR", "released mode request")
    }
}
