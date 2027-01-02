#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
MODE="${1:-debug}"

case "$MODE" in
  debug|release)
    ;;
  *)
    echo "Error: mode must be 'debug' or 'release' (got: $MODE)" >&2
    exit 2
    ;;
esac

# Auto-detect JDK 17 or 21 (avoid incompatible JDK 27 system default)
java_major_version() {
  local java_bin="$1"
  "$java_bin" -version 2>&1 | awk -F'[\".]' '/version/ {print ($2 == "1" ? $3 : $2); exit}'
}

if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/java" ]; then
  JAVA_MAJOR="$(java_major_version "$JAVA_HOME/bin/java")"
  if [ "$JAVA_MAJOR" != "17" ] && [ "$JAVA_MAJOR" != "21" ]; then
    unset JAVA_HOME
  fi
fi

if [ -z "${JAVA_HOME:-}" ]; then
  if [ -d "/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home" ]; then
    export JAVA_HOME="/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home"
  elif [ -d "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home" ]; then
    export JAVA_HOME="/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home"
  elif [ -x "/usr/libexec/java_home" ]; then
    JAVA_HOME="$(/usr/libexec/java_home -v 21 2>/dev/null || /usr/libexec/java_home -v 17 2>/dev/null || true)"
    export JAVA_HOME
  fi
fi

if [ -z "${JAVA_HOME:-}" ] || [ ! -x "$JAVA_HOME/bin/java" ]; then
  echo "Error: JDK 17 or 21 is required. Install with: brew install openjdk@21" >&2
  exit 1
fi

export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"

if [ ! -d "$ANDROID_HOME/platforms/android-35" ]; then
  echo "Error: Android SDK Platform 35 not found at $ANDROID_HOME" >&2
  echo "Run: android sdk install platform-tools build-tools/35.0.0 platforms/android-35" >&2
  exit 1
fi

echo "==> Building shared web frontend..."
(cd "$ROOT_DIR/web" && npm run build)

echo "==> Syncing web/dist -> android/app/src/main/assets/web/..."
rm -rf "$ROOT_DIR/android/app/src/main/assets/web"
mkdir -p "$ROOT_DIR/android/app/src/main/assets/web"
cp -R "$ROOT_DIR/web/dist/." "$ROOT_DIR/android/app/src/main/assets/web/"

if [ "$MODE" = "release" ]; then
  echo "==> Building Android Release APK..."
  (cd "$ROOT_DIR/android" && ./gradlew :app:assembleRelease)
  APK_PATH="$ROOT_DIR/android/app/build/outputs/apk/release/app-release-unsigned.apk"
  if [ ! -f "$APK_PATH" ]; then
    APK_PATH="$ROOT_DIR/android/app/build/outputs/apk/release/app-release.apk"
  fi
else
  echo "==> Building Android Debug APK..."
  (cd "$ROOT_DIR/android" && ./gradlew :app:assembleDebug)
  APK_PATH="$ROOT_DIR/android/app/build/outputs/apk/debug/app-debug.apk"
fi

echo "==> Done: $APK_PATH"
ls -lh "$APK_PATH"
