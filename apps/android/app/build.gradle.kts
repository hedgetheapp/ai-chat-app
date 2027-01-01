import java.net.URI

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

val stagingOrigin = "https://ai-chat-app-worker-staging.taskfulness-sync.workers.dev"
val productionOrigin = "https://ai-chat-app-worker-prod.taskfulness-sync.workers.dev"
val approvedReleaseEndpoints = setOf(stagingOrigin, "$stagingOrigin/", productionOrigin, "$productionOrigin/")
val apiEndpoint = providers.gradleProperty("apiBaseUrl").orElse(stagingOrigin).get()
val endpointUri = URI(apiEndpoint)
require(endpointUri.host != null && endpointUri.scheme in setOf("https", "http")) {
    "apiBaseUrl must be an absolute HTTP(S) URL with a host"
}

// Validate the exact requested value used by the release constant below. Wiring the gate into the release graph also covers aggregate builds.
val verifyReleaseApiBaseUrl = tasks.register("verifyReleaseApiBaseUrl") {
    inputs.property("apiBaseUrl", apiEndpoint)
    doLast {
        require(apiEndpoint in approvedReleaseEndpoints) {
            "Release apiBaseUrl must be an approved HTTPS origin (staging or production)"
        }
    }
}
tasks.matching { it.name in setOf("preReleaseBuild", "generateReleaseBuildConfig", "packageRelease", "packageReleaseBundle") }
    .configureEach { dependsOn(verifyReleaseApiBaseUrl) }

android {
    namespace = "dev.hedgetheapp.aichat"
    compileSdk = 35
    defaultConfig {
        applicationId = "dev.hedgetheapp.aichat"
        minSdk = 33
        targetSdk = 35
        versionCode = 1
        versionName = "0.1"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    // All absent = intentional unsigned local build; partial = configuration error.
    val keyPath = System.getenv("ANDROID_KEYSTORE_FILE")
    val storePass = System.getenv("ANDROID_KEYSTORE_PASSWORD")
    val alias = System.getenv("ANDROID_KEY_ALIAS")
    val keyPass = System.getenv("ANDROID_KEY_PASSWORD")
    val signingInputs = listOf(keyPath, storePass, alias, keyPass)
    val releaseKey = if (signingInputs.any { !it.isNullOrEmpty() }) {
        require(signingInputs.all { !it.isNullOrBlank() }) {
            "Release signing configuration is incomplete"
        }
        val keyFile = file(requireNotNull(keyPath))
        require(keyFile.isFile && keyFile.canRead()) {
            "Release signing requires a readable keystore file"
        }
        signingConfigs.create("release") {
            storeFile = keyFile
            storePassword = storePass
            keyAlias = alias
            keyPassword = keyPass
        }
    } else null
    buildTypes {
        getByName("debug") {
            buildConfigField("String", "API_BASE_URL", "\"" + endpointUri.toASCIIString() + "\"")
        }
        getByName("release") {
            buildConfigField("String", "API_BASE_URL", "\"" + apiEndpoint + "\"")
            signingConfig = releaseKey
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
    implementation("androidx.work:work-runtime-ktx:2.9.1")
    implementation(platform("androidx.compose:compose-bom:2024.09.03"))
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-text")
    implementation("androidx.compose.foundation:foundation-layout")
    implementation("androidx.compose.material3:material3")
    testImplementation("junit:junit:4.13.2")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
    androidTestImplementation(platform("androidx.compose:compose-bom:2024.09.03"))
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    debugImplementation("androidx.compose.ui:ui-test-manifest")
}
