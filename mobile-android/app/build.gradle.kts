plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
  id("org.jetbrains.kotlin.plugin.compose")
  id("io.github.takahirom.roborazzi")
}

android {
  namespace = "com.operator.android"
  compileSdk = 36

  defaultConfig {
    applicationId = "com.operator.android"
    minSdk = 26
    targetSdk = 36
    versionCode = 11
    versionName = "0.11.0"
  }

  buildTypes {
    debug {
      isMinifyEnabled = false
    }
    release {
      isMinifyEnabled = true
      isShrinkResources = true
      proguardFiles(
        getDefaultProguardFile("proguard-android-optimize.txt"),
        "proguard-rules.pro"
      )
    }
  }

  buildFeatures {
    compose = true
    // In-app update check compares the published versionCode with BuildConfig.VERSION_CODE.
    buildConfig = true
  }

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }

  kotlinOptions {
    jvmTarget = "17"
  }

  testOptions { unitTests { isIncludeAndroidResources = true } }
  lint {
    // Promote critical correctness, permission, and Compose layout checks to errors.
    abortOnError = true
    checkReleaseBuilds = true
    enable += "UnusedMaterial3ScaffoldPaddingParameter"
    error += setOf(
      "UnusedMaterial3ScaffoldPaddingParameter",
      "NewApi",
      "MissingPermission",
      "ModifierParameter",
      "MutableCollectionMutableState",
      "AutoboxingStateCreation"
    )
  }
}

dependencies {
  val composeBom = platform("androidx.compose:compose-bom:2024.12.01")
  implementation(composeBom)
  implementation("androidx.activity:activity-compose:1.9.3")
  implementation("androidx.core:core-ktx:1.13.1")
  implementation("androidx.compose.ui:ui")
  implementation("androidx.compose.ui:ui-tooling-preview")
  implementation("androidx.compose.material3:material3")
  implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
  implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
  implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.9.0")
  implementation("com.caverock:androidsvg-aar:1.4")
  debugImplementation("androidx.compose.ui:ui-tooling")
  testImplementation("junit:junit:4.13.2")
  testImplementation("org.robolectric:robolectric:4.14.1")
  testImplementation(platform("androidx.compose:compose-bom:2024.12.01"))
  testImplementation("androidx.compose.ui:ui-test-junit4")
  debugImplementation("androidx.compose.ui:ui-test-manifest")
  testImplementation("io.github.takahirom.roborazzi:roborazzi:1.51.0")
  testImplementation("io.github.takahirom.roborazzi:roborazzi-compose:1.51.0")
  testImplementation("io.github.takahirom.roborazzi:roborazzi-junit-rule:1.51.0")
}