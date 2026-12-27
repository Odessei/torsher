package app.torsher.androidtv

import org.junit.Assert.*
import org.junit.Test

class PlaybackHealthTest {
    @Test fun healthyPlaybackLimitsProbes() {
        val health = PlaybackHealth(0)
        var probes = 0
        for (tick in 0L until 14400) {
            val now = tick * 250
            if (health.pulse(now)) {
                probes++
                health.reply("true")
            }
            assertNull(health.change(now))
        }
        assertEquals(720, probes)
        assertEquals("present", health.overlay)
    }

    @Test fun uiStallTakesPriorityAndLogsOnce() {
        val health = PlaybackHealth(0)
        health.pulse(0)
        assertNull(health.change(2999))
        assertEquals("ui-stall", health.change(3000))
        assertNull(health.change(8000))
        health.reply("false")
        assertTrue(health.pulse(8250))
        assertEquals("responsive", health.change(8300))
        assertNull(health.change(8500))
    }

    @Test fun noProbeBacklogAndNoArbitraryText() {
        val health = PlaybackHealth(0)
        assertTrue(health.pulse(0))
        assertFalse(health.pulse(5500))
        assertEquals("webview-stall", health.change(6000))
        assertFalse(health.pulse(9000))
        assertNull(health.change(9000))
        health.reply("untrusted")
        assertEquals("unknown", health.overlay)
        assertEquals("responsive", health.change(9100))
    }
}
