package app.torsher.androidtv

import androidx.activity.ComponentActivity

@Suppress("UNUSED_PARAMETER")
internal class AfrUpdates(activity: ComponentActivity, idle: () -> Boolean) {
    fun start() = Unit
    fun resume() = Unit
    fun pause() = Unit
    fun close() = Unit
}
