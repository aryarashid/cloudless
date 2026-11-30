plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

fun secret(name: String): String? =
    (findProperty(name) as? String)?.takeIf { it.isNotBlank() }
        ?: System.getenv(name)?.takeIf { it.isNotBlank() }

android {
    namespace = "ai.cloudless.android"
    compileSdk = 37

    defaultConfig {
        applicationId = "ai.cloudless.android"
        minSdk = 29
        targetSdk = 36
        versionCode = (secret("CLOUDLESS_ANDROID_VERSION_CODE") ?: "1").toInt()
        versionName = secret("CLOUDLESS_ANDROID_VERSION_NAME") ?: "1.0.0"

        ndk {
            abiFilters += listOf("arm64-v8a")
        }
    }

    signingConfigs {
        create("release") {
            secret("CLOUDLESS_ANDROID_STORE_FILE")?.let { storeFile = file(it) }
            storePassword = secret("CLOUDLESS_ANDROID_STORE_PASSWORD")
            keyAlias = secret("CLOUDLESS_ANDROID_KEY_ALIAS") ?: "upload"
            keyPassword = secret("CLOUDLESS_ANDROID_KEY_PASSWORD") ?: secret("CLOUDLESS_ANDROID_STORE_PASSWORD")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            if (secret("CLOUDLESS_ANDROID_STORE_FILE") != null) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    buildFeatures {
        compose = true
    }

    packaging {
        jniLibs {
            // Keep llama-server extracted in nativeLibraryDir so Android grants +x under SELinux.
            useLegacyPackaging = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2026.09.00")
    implementation(composeBom)
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.lifecycle:lifecycle-viewmodel-ktx:2.8.7")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
}
