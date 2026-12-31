#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_VERSION="1.3dev"
APP_EXE="补天云课堂.exe"
OUT_STAGE="$ROOT/build/.cache/win64"
SETUP_EXE="$ROOT/补天云课堂-v${APP_VERSION}-Setup-win64.exe"
PORTABLE_ZIP="$ROOT/补天云课堂-v${APP_VERSION}-Portable-win64.zip"
OBJ_DIR="$ROOT/build/.cache/win64-obj"

CXX="${MINGW_CXX:-x86_64-w64-mingw32-g++}"
WINDRES="${MINGW_WINDRES:-x86_64-w64-mingw32-windres}"

echo "[1/6] Building frontend (web/dist)..."
(cd "$ROOT/web" && npm run build)

echo "[2/6] Generating Windows AppIcon.ico..."
python3 "$ROOT/scripts/generate_win_icon.py"

echo "[3/6] Checking Windows third-party headers..."
"$ROOT/scripts/fetch_win_deps.sh"

echo "[4/6] Cross-compiling native Win64 C++17 shell..."
rm -rf "$OBJ_DIR" "$OUT_STAGE"
mkdir -p "$OBJ_DIR" "$OUT_STAGE/web"

"$WINDRES" -I "$ROOT/windows/resources" "$ROOT/windows/resources/app.rc" -O coff -o "$OBJ_DIR/app_res.o"

SRC_FILES=(
  "$ROOT/windows/src/Common.cpp"
  "$ROOT/windows/src/CookieStore.cpp"
  "$ROOT/windows/src/MediaTranscoder.cpp"
  "$ROOT/windows/src/StorageManager.cpp"
  "$ROOT/windows/src/LocalServer.cpp"
  "$ROOT/windows/src/LoginWindow.cpp"
  "$ROOT/windows/src/UpdateManager.cpp"
  "$ROOT/windows/src/MainWindow.cpp"
  "$ROOT/windows/src/main.cpp"
)

CXXFLAGS=(
  -O2
  -std=c++17
  -DUNICODE
  -D_UNICODE
  -DWIN32_LEAN_AND_MEAN
  -DNOMINMAX
  -D_WIN32_WINNT=0x0A00
  -I"$ROOT/windows/src"
  -I"$ROOT/windows/third_party"
  -I"$ROOT/windows/third_party/webview2"
  -Wall
  -Wextra
  -Wno-unused-parameter
)

UPDATE_MANIFEST_URL="${FEITIAN_UPDATE_MANIFEST_URL:-https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/update.json}"
CURRENT_APP_VERSION="${FEITIAN_CURRENT_APP_VERSION:-1.3.0-dev}"
CXXFLAGS+=("-DFEITIAN_UPDATE_MANIFEST_URL=\"${UPDATE_MANIFEST_URL}\"")
CXXFLAGS+=("-DFEITIAN_CURRENT_APP_VERSION=\"${CURRENT_APP_VERSION}\"")

OBJ_FILES=("$OBJ_DIR/app_res.o")
for src in "${SRC_FILES[@]}"; do
  base="$(basename "${src%.cpp}")"
  echo "  CC $base.cpp"
  "$CXX" "${CXXFLAGS[@]}" -c "$src" -o "$OBJ_DIR/${base}.o"
  OBJ_FILES+=("$OBJ_DIR/${base}.o")
done

"$CXX" -O2 -s -mwindows -municode -static -static-libgcc -static-libstdc++ \
  -Wl,--gc-sections \
  -o "$OUT_STAGE/$APP_EXE" \
  "${OBJ_FILES[@]}" \
  -lws2_32 -lwinhttp -ldwmapi -lcomdlg32 -lcomctl32 -lole32 -loleaut32 -lshell32 -lshlwapi -luuid \
  -lmfplat -lmfreadwrite -lmfuuid -lpropsys -lgdi32 -luser32 -ladvapi32 -lbcrypt

cp "$ROOT/windows/third_party/webview2/WebView2Loader.dll" "$OUT_STAGE/WebView2Loader.dll"
cp -R "$ROOT/web/dist/." "$OUT_STAGE/web/"

echo "[5/6] Building NSIS installer ($SETUP_EXE)..."
rm -f "$SETUP_EXE" "$PORTABLE_ZIP"
makensis -V2 "$ROOT/windows/installer.nsi"

echo "[6/6] Packaging portable zip ($PORTABLE_ZIP)..."
python3 - "$OUT_STAGE" "$PORTABLE_ZIP" <<'PY'
import pathlib, sys, zipfile
stage = pathlib.Path(sys.argv[1])
out_zip = pathlib.Path(sys.argv[2])
with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for p in sorted(stage.rglob("*")):
        if p.is_file():
            arc = pathlib.PurePosixPath("win64") / p.relative_to(stage).as_posix()
            zf.write(p, str(arc))
PY

echo "✅ Windows build ready:"
ls -lh "$OUT_STAGE/$APP_EXE" "$OUT_STAGE/WebView2Loader.dll" "$SETUP_EXE" "$PORTABLE_ZIP"
