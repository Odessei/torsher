package app.torsher.androidtv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import kotlin.math.roundToLong

class CadenceTest {
    @Test fun distinguishesRatesWithMillisecondRounding() {
        for (rate in listOf(24000f / 1001, 24f, 25f, 30000f / 1001, 30f, 50f, 60000f / 1001, 60f)) {
            val detector = Cadence()
            val detected = (0..240).mapNotNull { detector.sample((it * 1000.0 / rate).roundToLong() * 1000) }
            check(detected.isNotEmpty())
            detected.forEach { assertEquals(rate, it, 0.001f) }
        }
    }

    @Test fun rejectsSeeksAndShortSequences() {
        val detector = Cadence()
        for (base in listOf(0L, 95000000L, 1000000L))
            for (i in 0..40) assertNull(detector.sample(base + i * 41667L))
    }
}
