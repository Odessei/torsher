import groovy.json.JsonSlurper
import java.net.URI

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.licensee)
}

// Версия APK — версия продукта: один тег выпускает образ, IPK и APK
val productVersion = (JsonSlurper().parse(rootDir.resolve("../server/package.json")) as Map<*, *>)["version"] as String

fun versionCodeOf(version: String): Int {
    val (major, minor, patch) = version.substringBefore('-').split('.').map(String::toInt)
    return major * 1_000_000 + minor * 1_000 + patch
}

// Подпись релиза — из окружения CI; без него релиз собирается неподписанным
val releaseKeystore = System.getenv("ANDROID_KEYSTORE_PATH")
val afrCode = providers.gradleProperty("afrCode").orNull?.toInt()
if (afrCode != null) {
    require(afrCode in 1011001..2100000000)
    require(releaseKeystore == null) { "AFR is signed separately after the build" }
}

val defaultServer = providers.gradleProperty("torsherAndroidTvServer")
    .orElse(providers.environmentVariable("TORSHER_ANDROID_TV_DEFAULT_SERVER"))
    .orElse("")
    .get()
    .trim()
if (defaultServer.isNotEmpty()) {
    val uri = runCatching { URI(defaultServer) }.getOrNull()
    require(uri != null && uri.scheme.equals("https", ignoreCase = true) && !uri.host.isNullOrEmpty() &&
        (uri.port == -1 || uri.port in 1..65_535) && uri.rawPath in listOf("", "/") &&
        uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null
    ) { "The preconfigured TV server must be an HTTPS origin." }
}

android {
    namespace = "app.torsher.androidtv"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        applicationId = "app.torsher.androidtv"
        // Ниже 24 нет androidx.webkit
        minSdk = 24
        // 37 требует запрашивать доступ к локальной сети (ACCESS_LOCAL_NETWORK)
        targetSdk = 36
        versionName = productVersion
        versionCode = versionCodeOf(productVersion)
        buildConfigField("String", "DEFAULT_SERVER_ADDRESS", "\"$defaultServer\"")
    }

    if (afrCode != null) {
        require(defaultServer.isEmpty()) { "Public AFR builds must not embed a private server" }
        defaultConfig {
            applicationId = "app.torsher.androidtv.afr"
            versionCode = afrCode
        }
        sourceSets.getByName("main").kotlin.srcDir("src/afr/java")
        for (variant in listOf("debug", "release")) {
            sourceSets.getByName(variant).manifest.srcFile("src/afr/AndroidManifest.xml")
            sourceSets.getByName(variant).res.srcDir("src/afr/res")
        }
        sourceSets.getByName("test").kotlin.srcDir("src/afrTest/java")
    } else {
        sourceSets.getByName("main").kotlin.srcDir("src/standard/java")
    }

    signingConfigs {
        if (releaseKeystore != null) {
            create("release") {
                storeFile = file(releaseKeystore)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }

    lint {
        // targetSdk 36 осознанно (см. defaultConfig); баннер ТВ рисуется только в xhdpi
        disable += setOf("OldTargetApi", "IconMissingDensityFolder")
        // «Вышла новая версия» зависит от дня запуска, а не от кода: с
        // warningsAsErrors такие проверки роняют CI без единой правки
        disable += setOf("AndroidGradlePluginVersion", "GradleDependency", "NewerVersionAvailable")
        warningsAsErrors = true
    }
}

// Список библиотек APK с их лицензиями генерируется в assets/licenses/artifacts.json, а тексты
// лицензий и NOTICE лежат рядом в src/main/assets/licenses. Разрешена только Apache-2.0:
// зависимость под другой лицензией валит сборку, пока её текст не добавлен туда же
licensee {
    allow("Apache-2.0")
    bundleAndroidAsset = true
    androidAssetReportPath = "licenses/artifacts.json"
}

dependencies {
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.compose.foundation)
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.core)
    implementation(libs.androidx.media3.exoplayer)
    implementation(libs.androidx.media3.exoplayer.hls)
    implementation(libs.androidx.webkit)
    implementation(libs.kotlinx.coroutines.android)

    testImplementation(libs.junit)
    // org.json в android.jar — заглушки; в JVM-тестах нужна настоящая реализация
    testImplementation(libs.json)
}
