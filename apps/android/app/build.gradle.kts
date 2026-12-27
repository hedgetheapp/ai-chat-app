import java.net.URI

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val apiEndpoint = providers.gradleProperty("apiBaseUrl")
    .orElse("https://ai-chat-app-worker-staging.taskfulness-sync.workers.dev").get()
val endpointUri = URI(apiEndpoint)
require(endpointUri.host != null && endpointUri.scheme in setOf("https", "http")) {
    "apiBaseUrl must be an absolute HTTP(S) URL with a host"
}

android {
    namespace = "dev.hedgetheapp.aichat"
    compileSdk = 35
    defaultConfig {
        applicationId = "dev.hedgetheapp.aichat"
        minSdk = 33
        targetSdk = 35
        versionCode = 1
        versionName = "0.1"
        buildConfigField("String", "API_BASE_URL", "\"" + endpointUri.toASCIIString() + "\"")
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    // Release signing: active only when the keystore file and credentials are
    // supplied (CI decodes them from repository secrets; see .github/workflows/android.yml).
    // Without them the release build stays unsigned and is not produced by CI.
    val keystoreFile = System.getenv("ANDROID_KEYSTORE_FILE")?.let { file(it) }
    if (keystoreFile != null && keystoreFile.exists()) {
        signingConfigs {
            create("release") {
                storeFile = keystoreFile
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }
    buildTypes {
        getByName("release") {
            signingConfigs.findByName("release")?.let { signingConfig = it }
        }
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
}
dependencies {
    implementation(project(":core-model"))
    implementation(project(":core-session"))
    implementation(project(":core-network"))
    implementation(project(":core-sync"))
    implementation(project(":core-outbox"))
    implementation(platform("androidx.compose:compose-bom:2024.09.03"))
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-text")
    implementation("androidx.compose.foundation:foundation-layout")
    implementation("androidx.compose.material3:material3")
    testImplementation("junit:junit:4.13.2")
}
