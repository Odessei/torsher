package app.torsher.androidtv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AfrUpdatesTest {
    private val hash = "ac".repeat(32)
    private fun release(tag: String = "afr-11", digest: String = hash, bytes: Long = 2048) =
        """{"draft":false,"prerelease":false,"tag_name":"$tag","assets":[
        {"name":"Torsher-AFR.apk","size":$bytes,"digest":"sha256:$digest"}]}"""

    @Test fun picksHighestVerifiedChannelVersion() {
        val selected = parseAfrRelease("[${release()},${release("afr-14")},${release("v2.0.0")}]", 10)
        assertEquals(AfrRelease(14, hash, 2048), selected)
        assertEquals("https://github.com/Odessei/torsher/releases/download/afr-14/Torsher-AFR.apk", selected?.path)
    }

    @Test fun refusesInvalidOffers() {
        for (row in listOf(release("afr-10"), release("afr-9"), release("afr-9999999999"), release("afr-01"),
            release("main"), release(digest = "bad"), release(bytes = 0), release(bytes = 999999999),
            release().replace("false", "true"), release().replace("AFR", "Guest"), "{}")) {
            assertNull(parseAfrRelease("[$row]", 10))
        }
        assertNull(parseAfrRelease("not-json", 10))
    }
}
