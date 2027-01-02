#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="补天云课堂.app"
LEGACY_APP="$ROOT/飞天云课堂.app"
LEGACY_APP_2="$ROOT/云翼课堂.app"
APP_DIR="$ROOT/$APP_NAME"
BUILD_DIR="$ROOT/build"
CACHE_DIR="$BUILD_DIR/.cache"
MACOS_BIN="$APP_DIR/Contents/MacOS/FeitianClassroom"
RES_DIR="$APP_DIR/Contents/Resources"

echo "[1/5] Building frontend (web/dist)..."
(cd "$ROOT/web" && npm run build)

echo "[2/5] Generating macOS AppIcon.icns..."
mkdir -p "$BUILD_DIR"
python3 "$ROOT/scripts/generate_icon.py"

echo "[3/5] Preparing app bundle layout..."
rm -rf "$APP_DIR" "$LEGACY_APP" "$LEGACY_APP_2"
mkdir -p "$APP_DIR/Contents/MacOS" "$RES_DIR/web"
cp "$ROOT/macos/Info.plist" "$APP_DIR/Contents/Info.plist"
# Set the public Gitee manifest URL at build time when provided. Keeping this
# configurable lets the same source build test, staging, and production feeds.
if [[ -n "${FEITIAN_UPDATE_MANIFEST_URL:-}" ]]; then
  /usr/libexec/PlistBuddy -c "Set :FeitianUpdateManifestURL ${FEITIAN_UPDATE_MANIFEST_URL}" "$APP_DIR/Contents/Info.plist"
fi
if [[ -n "${FEITIAN_CURRENT_APP_VERSION:-}" ]]; then
  /usr/libexec/PlistBuddy -c "Set :FeitianAppVersion ${FEITIAN_CURRENT_APP_VERSION}" "$APP_DIR/Contents/Info.plist"
  SHORT_VER="$(printf '%s' "${FEITIAN_CURRENT_APP_VERSION}" | sed -E 's/^v//; s/[-+].*$//')"
  if [[ -n "$SHORT_VER" ]]; then
    /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString ${SHORT_VER}" "$APP_DIR/Contents/Info.plist"
  fi
fi
cp "$CACHE_DIR/AppIcon.icns" "$RES_DIR/AppIcon.icns"
cp -R "$ROOT/web/dist/." "$RES_DIR/web/"

echo "[4/5] Compiling native Swift shell (arm64 macOS 14+)..."
swiftc \
  -swift-version 5 \
  -O \
  -target arm64-apple-macosx14.0 \
  -framework Cocoa \
  -framework WebKit \
  -framework AVFoundation \
  "$ROOT/macos/Sources/StorageManager.swift" \
  "$ROOT/macos/Sources/LocalServer.swift" \
  "$ROOT/macos/Sources/LoginSheet.swift" \
  "$ROOT/macos/Sources/UpdateManager.swift" \
  "$ROOT/macos/Sources/AppDelegate.swift" \
  "$ROOT/macos/Sources/main.swift" \
  -o "$MACOS_BIN"

chmod +x "$MACOS_BIN"

echo "[5/5] Ad-hoc signing $APP_NAME..."
codesign --force --deep --sign - "$APP_DIR"
codesign --verify --deep --strict "$APP_DIR"

echo "✅ Done! App ready at: $APP_DIR"
