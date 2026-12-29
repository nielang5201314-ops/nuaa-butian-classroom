#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_VERSION="${APP_VERSION:-1.0}"
VOL_NAME="补天云课堂"
APP_NAME="补天云课堂.app"
APP_PATH="$ROOT/$APP_NAME"
BUILD_DIR="$ROOT/build"
ICON_PATH="$BUILD_DIR/AppIcon.icns"
STAGE_DIR="$BUILD_DIR/dmg-stage"
RW_DMG="$BUILD_DIR/dmg-rw.dmg"
OUT_DMG="$BUILD_DIR/butian-classroom-v${APP_VERSION}-macOS-arm64.dmg"
MOUNT_DIR=""

if [ ! -d "$APP_PATH" ] || [ ! -f "$ICON_PATH" ]; then
  echo "Missing $APP_PATH or $ICON_PATH. Please run ./scripts/build_app.sh first." >&2
  exit 1
fi

cleanup() {
  if [ -n "$MOUNT_DIR" ] && [ -d "$MOUNT_DIR" ]; then
    hdiutil detach "$MOUNT_DIR" -force -quiet 2>/dev/null || true
  fi
  rm -f "$RW_DMG"
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

echo "[1/5] Generating Retina DMG background (Minimalist Apple Light)..."
python3 "$ROOT/scripts/generate_dmg_bg.py" --version "$APP_VERSION"

echo "[2/5] Preparing staging folder..."
hdiutil detach "/Volumes/$VOL_NAME" -quiet 2>/dev/null || true
rm -rf "$STAGE_DIR" "$RW_DMG"
mkdir -p "$STAGE_DIR/.background"
cp -R "$APP_PATH" "$STAGE_DIR/"
ln -s /Applications "$STAGE_DIR/Applications"
cp "$BUILD_DIR/dmg-bg.tiff" "$STAGE_DIR/.background/bg.tiff"
cp "$ICON_PATH" "$STAGE_DIR/.VolumeIcon.icns"

echo "[3/5] Creating writable HFS+ disk image..."
hdiutil create \
  -fs HFS+ \
  -volname "$VOL_NAME" \
  -srcfolder "$STAGE_DIR" \
  -ov \
  -format UDRW \
  -size 40m \
  "$RW_DMG"

echo "[4/5] Applying Finder window layout, background & custom volume icon..."
ATTACH_OUT="$(hdiutil attach -readwrite -noverify -noautoopen "$RW_DMG")"
MOUNT_DIR="$(echo "$ATTACH_OUT" | awk '/\/Volumes\//{sub(/^.*\/Volumes\//, "/Volumes/"); sub(/[[:space:]]*$/, ""); p=$0} END{print p}')"
echo "  Mounted at: [$MOUNT_DIR]"

SetFile -a V "$MOUNT_DIR/.background" || true

osascript <<OSA
tell application "Finder"
  tell disk "$VOL_NAME"
    open
    delay 0.5
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set pathbar visible of container window to false
    set sidebar width of container window to 0
    set the bounds of container window to {180, 120, 840, 568}
    set viewOptions to the icon view options of container window
    set arrangement of viewOptions to not arranged
    set icon size of viewOptions to 112
    set text size of viewOptions to 13
    set background picture of viewOptions to file ".background:bg.tiff"
    set position of item "$APP_NAME" of container window to {157, 212}
    set position of item "Applications" of container window to {503, 212}
    update without registering applications
    delay 2
    close
    open
    delay 1
    close
  end tell
end tell
OSA

# Apply custom volume icon after Finder flushes .DS_Store so Finder does not strip it
cp -f "$ICON_PATH" "$MOUNT_DIR/.VolumeIcon.icns"
SetFile -a C "$MOUNT_DIR"
sync
if [ ! -s "$MOUNT_DIR/.DS_Store" ]; then
  echo "Warning: .DS_Store was not generated or is empty!" >&2
  exit 1
fi
echo "  Verified .DS_Store ($(wc -c < "$MOUNT_DIR/.DS_Store") bytes)"

chmod -Rf go-w "$MOUNT_DIR" 2>/dev/null || true
hdiutil detach "$MOUNT_DIR" -quiet
MOUNT_DIR=""

echo "[5/5] Compressing final read-only DMG ($OUT_DMG)..."
rm -f "$OUT_DMG"
hdiutil convert "$RW_DMG" -format UDZO -imagekey zlib-level=9 -ov -o "$OUT_DMG"
hdiutil verify "$OUT_DMG"

echo "✅ Styled DMG ready:"
ls -lh "$OUT_DMG"
