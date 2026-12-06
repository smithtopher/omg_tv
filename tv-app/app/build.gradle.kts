plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// Version comes from the release tag in CI (APP_VERSION=1.2.3); local builds are 0.0.0-dev.
val appVersion: String = System.getenv("APP_VERSION")?.removePrefix("v") ?: "0.0.0-dev"
val appVersionCode: Int = appVersion.substringBefore('-').split('.').map { it.toIntOrNull() ?: 0 }
    .let { (it.getOrElse(0) { 0 } * 10000) + (it.getOrElse(1) { 0 } * 100) + it.getOrElse(2) { 0 } }.coerceAtLeast(1)

// Release signing key, from the environment so it never lives in the repo:
// WTFLICKS_KEYSTORE (path), WTFLICKS_KEYSTORE_PASSWORD, WTFLICKS_KEY_ALIAS, WTFLICKS_KEY_PASSWORD.
// Every release must use the same key, or Fire TVs refuse to install the update.
val releaseKeystore: String? = System.getenv("WTFLICKS_KEYSTORE")?.takeIf { file(it).exists() }

android {
    namespace = "com.omgtv"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.omgtv"
        minSdk = 25 // Fire OS 6+
        targetSdk = 34
        versionCode = appVersionCode
        versionName = appVersion
        // Where the app looks for updates: the releases of the repo they're published to.
        // UPDATE_URL overrides it for testing against a local copy.
        val updateRepo = System.getenv("UPDATE_REPO")?.takeIf { it.isNotBlank() } ?: "smithtopher/omg_tv"
        val updateUrl = System.getenv("UPDATE_URL")?.takeIf { it.isNotBlank() } ?: "https://github.com/$updateRepo/releases/download"
        buildConfigField("String", "UPDATE_URL", "\"$updateUrl\"")
    }
    signingConfigs {
        if (releaseKeystore != null) create("release") {
            storeFile = file(releaseKeystore)
            storePassword = System.getenv("WTFLICKS_KEYSTORE_PASSWORD")
            keyAlias = System.getenv("WTFLICKS_KEY_ALIAS") ?: "wtflicks"
            keyPassword = System.getenv("WTFLICKS_KEY_PASSWORD") ?: System.getenv("WTFLICKS_KEYSTORE_PASSWORD")
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            // Without the release key (e.g. a local build) fall back to the debug key.
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures { compose = true; buildConfig = true }
}

kotlin { jvmToolchain(17) }

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2025.11.01")
    implementation(composeBom)
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.tv:tv-material:1.0.1")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("io.coil-kt:coil-compose:2.7.0")

    val media3 = "1.9.1"
    implementation("androidx.media3:media3-exoplayer:$media3")
    implementation("androidx.media3:media3-exoplayer-hls:$media3")
    implementation("androidx.media3:media3-ui:$media3")
}
