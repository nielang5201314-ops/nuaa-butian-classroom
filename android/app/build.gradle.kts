plugins {
  alias(libs.plugins.android.application)
}

android {
  namespace = "edu.nuaa.butian"
  compileSdk = 35

  defaultConfig {
    applicationId = "edu.nuaa.butian"
    minSdk = 26
    targetSdk = 35
    versionCode = 13
    versionName = "1.3.0-dev"
    val manifestUrl = (System.getenv("FEITIAN_UPDATE_MANIFEST_URL")
      ?: "https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/update.json")
      .replace("\"", "\\\"")
    buildConfigField("String", "UPDATE_MANIFEST_URL", "\"$manifestUrl\"")
  }

  val keystorePath = System.getenv("ANDROID_KEYSTORE_PATH")?.takeIf { it.isNotBlank() }
  val keystorePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")?.takeIf { it.isNotBlank() }
  val keyAliasEnv = System.getenv("ANDROID_KEY_ALIAS")?.takeIf { it.isNotBlank() }
  val keyPasswordEnv = System.getenv("ANDROID_KEY_PASSWORD")?.takeIf { it.isNotBlank() }
  val hasReleaseSigning = keystorePath != null &&
    keystorePassword != null &&
    keyAliasEnv != null &&
    keyPasswordEnv != null &&
    file(keystorePath).isFile

  if (hasReleaseSigning) {
    signingConfigs {
      create("release") {
        storeFile = file(keystorePath!!)
        storePassword = keystorePassword
        keyAlias = keyAliasEnv
        keyPassword = keyPasswordEnv
      }
    }
  }

  buildTypes {
    debug {
      isDebuggable = true
    }
    release {
      isMinifyEnabled = false
      if (hasReleaseSigning) {
        signingConfig = signingConfigs.getByName("release")
      }
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
    }
  }

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }

  buildFeatures {
    compose = false
    aidl = false
    buildConfig = true
    shaders = false
  }

  packaging {
    resources {
      excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
  }

  testOptions {
    unitTests.isReturnDefaultValues = true
  }
}

kotlin {
  jvmToolchain(21)
}

dependencies {
  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.appcompat)
  implementation(libs.androidx.activity.ktx)
  implementation(libs.androidx.webkit)
  implementation(libs.kotlinx.coroutines.android)
  implementation(libs.okhttp)

  testImplementation(libs.junit)
  testImplementation(libs.org.json)
}
