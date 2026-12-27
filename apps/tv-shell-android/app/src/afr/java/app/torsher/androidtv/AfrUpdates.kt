package app.torsher.androidtv

import android.app.AlertDialog
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.annotation.RequiresApi
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import java.io.File
import java.net.URL
import java.security.MessageDigest
import javax.net.ssl.HttpsURLConnection

private const val CHECK_INTERVAL = 4 * 60 * 60 * 1000L
private const val RETRY_INTERVAL = 30 * 60 * 1000L
private const val MAX_APK_BYTES = 64 * 1024 * 1024L
private const val REPO = "Odessei/torsher"
private const val METADATA = "https://api.github.com/repos/$REPO/releases?per_page=20"

internal data class AfrRelease(val code: Long, val sha256: String, val bytes: Long) {
    val path get() = "https://github.com/$REPO/releases/download/afr-$code/Torsher-AFR.apk"
}

internal fun parseAfrRelease(text: String, installed: Long): AfrRelease? = runCatching {
    val list = JSONArray(text)
    (0 until list.length()).mapNotNull { i ->
        val release = list.optJSONObject(i) ?: return@mapNotNull null
        if (release.optBoolean("draft", true) || release.optBoolean("prerelease", true)) return@mapNotNull null
        val tag = release.optString("tag_name")
        val code = Regex("afr-([1-9][0-9]{0,9})").matchEntire(tag)?.groupValues?.get(1)?.toLong()
            ?: return@mapNotNull null
        if (code <= installed || code > 2_100_000_000L) return@mapNotNull null
        val assets = release.optJSONArray("assets") ?: return@mapNotNull null
        val apk = (0 until assets.length()).mapNotNull { assets.optJSONObject(it) }
            .singleOrNull { it.optString("name") == "Torsher-AFR.apk" } ?: return@mapNotNull null
        val digest = apk.optString("digest")
        val size = apk.optLong("size", 0)
        if (!digest.matches(Regex("sha256:[0-9a-f]{64}")) || size !in 1..MAX_APK_BYTES) return@mapNotNull null
        AfrRelease(code, digest.substringAfter(':'), size)
    }.maxByOrNull { it.code }
}.getOrNull()

internal class AfrUpdates(
    private val activity: ComponentActivity,
    private val idle: () -> Boolean,
) {
    private val installer = activity.packageManager.packageInstaller
    private var nextCheck = 0L
    private var checking = false
    private var staged: Int? = null
    private var askedFor: Long? = null
    private var confirmation: Intent? = null
    private var resumed = false

    fun start() {
        AfrUpdateReceiver.status = ::onStatus
        activity.lifecycleScope.launch {
            delay(15_000)
            while (true) {
                advance()
                delay(60_000)
            }
        }
    }

    fun resume() {
        resumed = true
        if (nextCheck == 0L || confirmation != null) advance()
    }

    fun pause() { resumed = false }

    fun close() {
        AfrUpdateReceiver.status = null
        staged?.let { runCatching { installer.abandonSession(it) } }
        staged = null
    }

    fun advance() {
        if (!resumed || !idle() || activity.isFinishing) return
        confirmation?.let { intent ->
            confirmation = null
            runCatching { activity.startActivity(intent) }
            return
        }
        staged?.let { id ->
            staged = null
            runCatching { commit(id) }.onFailure { runCatching { installer.abandonSession(id) } }
            nextCheck = SystemClock.elapsedRealtime() + RETRY_INTERVAL
            return
        }
        if (checking || SystemClock.elapsedRealtime() < nextCheck) return
        checking = true
        activity.lifecycleScope.launch {
            try {
                val release = withContext(Dispatchers.IO) { runCatching { lookup() }.getOrNull() } ?: return@launch
                if (Build.VERSION.SDK_INT >= 26 && !activity.packageManager.canRequestPackageInstalls()) {
                    if (resumed && idle() && askedFor != release.code) {
                        askedFor = release.code
                        offerPermission()
                    }
                    return@launch
                }
                staged = withContext(Dispatchers.IO) { runCatching { downloadAndStage(release) }.getOrNull() }
            } finally {
                checking = false
                nextCheck = SystemClock.elapsedRealtime() + CHECK_INTERVAL
                advance()
            }
        }
    }

    @RequiresApi(26)
    private fun offerPermission() {
        AlertDialog.Builder(activity)
            .setMessage("Разрешите Torsher AFR устанавливать свои обновления.")
            .setPositiveButton("Открыть настройки") { _, _ ->
                try {
                    activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.fromParts("package", activity.packageName, null)))
                    nextCheck = 0
                } catch (_: ActivityNotFoundException) {
                    // Some TV firmware provides only the general settings screen.
                    nextCheck = SystemClock.elapsedRealtime() + RETRY_INTERVAL
                }
            }
            .setNegativeButton("Позже", null)
            .show()
    }

    private fun lookup(): AfrRelease? = request(METADATA) { connection ->
        val data = ByteArray(512 * 1024 + 1)
        val size = connection.inputStream.use { input ->
            var used = 0
            while (used < data.size) {
                val count = input.read(data, used, data.size - used)
                if (count < 0) break
                used += count
            }
            used
        }
        if (size == data.size) return@request null
        parseAfrRelease(String(data, 0, size, Charsets.UTF_8), BuildConfig.VERSION_CODE.toLong())
    }

    private fun downloadAndStage(release: AfrRelease): Int {
        val apk = File.createTempFile("torsher-update-", ".apk", activity.cacheDir)
        try {
            val digest = MessageDigest.getInstance("SHA-256")
            request(release.path) { connection ->
                val length = connection.getHeaderField("Content-Length")?.toLongOrNull()
                require(length == null || length == release.bytes)
                connection.inputStream.use { input ->
                    apk.outputStream().use { output ->
                        var size = 0L
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val count = input.read(buffer)
                            if (count < 0) break
                            size += count
                            require(size <= release.bytes)
                            digest.update(buffer, 0, count)
                            output.write(buffer, 0, count)
                        }
                        require(size == release.bytes)
                    }
                }
            }
            require(digest.digest().joinToString("") { "%02x".format(it) } == release.sha256)
            require(sameApplication(apk, release))
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
            params.setAppPackageName(activity.packageName)
            params.setSize(release.bytes)
            if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
            val id = installer.createSession(params)
            try {
                installer.openSession(id).use { session ->
                    session.openWrite("base.apk", 0, release.bytes).use { output ->
                        apk.inputStream().use { it.copyTo(output) }
                        session.fsync(output)
                    }
                }
            } catch (error: Exception) {
                installer.abandonSession(id)
                throw error
            }
            return id
        } finally {
            apk.delete()
        }
    }

    @Suppress("DEPRECATION")
    private fun sameApplication(apk: File, release: AfrRelease): Boolean {
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        val pm = activity.packageManager
        val update = pm.getPackageArchiveInfo(apk.absolutePath, flags) ?: return false
        val installed = pm.getPackageInfo(activity.packageName, flags)
        val code = if (Build.VERSION.SDK_INT >= 28) update.longVersionCode else update.versionCode.toLong()
        fun signers(info: PackageInfo) = (if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners
            else info.signatures)?.map { it.toCharsString() }?.toSet().orEmpty()
        val expected = signers(installed)
        return update.packageName == activity.packageName && code == release.code && expected.isNotEmpty() && signers(update) == expected
    }

    private fun commit(id: Int) {
        val callback = Intent(activity, AfrUpdateReceiver::class.java)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
        val result = PendingIntent.getBroadcast(activity, id, callback, flags)
        installer.openSession(id).use { it.commit(result.intentSender) }
    }

    @Suppress("DEPRECATION")
    private fun onStatus(intent: Intent) {
        if (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE) == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            confirmation = intent.getParcelableExtra(Intent.EXTRA_INTENT) as? Intent
            advance()
        }
    }

    private fun <T> request(path: String, redirects: Int = 0, read: (HttpsURLConnection) -> T): T {
        val connection = URL(path).openConnection() as HttpsURLConnection
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 5000
        connection.readTimeout = 8000
        connection.useCaches = false
        connection.setRequestProperty("Cache-Control", "no-cache")
        connection.setRequestProperty("Accept-Encoding", "identity")
        try {
            connection.setRequestProperty("User-Agent", "Torsher-AFR")
            if (connection.responseCode in listOf(301, 302, 303, 307, 308)) {
                require(redirects < 3 && path != METADATA)
                val target = URL(connection.getHeaderField("Location"))
                require(target.protocol == "https" && target.port in listOf(-1, 443) &&
                    target.userInfo == null && target.host == "release-assets.githubusercontent.com")
                return request(target.toString(), redirects + 1, read)
            }
            require(connection.responseCode == 200)
            return read(connection)
        } finally {
            connection.disconnect()
        }
    }
}

internal class AfrUpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) { status?.invoke(intent) }

    companion object {
        var status: ((Intent) -> Unit)? = null
    }
}
