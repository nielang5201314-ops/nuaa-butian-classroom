#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
THIRD_PARTY="$ROOT/windows/third_party"
WV2_DIR="$THIRD_PARTY/webview2"
JSON_DIR="$THIRD_PARTY/nlohmann"

mkdir -p "$WV2_DIR" "$JSON_DIR"

WEBVIEW2_VERSION="${WEBVIEW2_VERSION:-1.0.2903.40}"
JSON_VERSION="${JSON_VERSION:-3.11.3}"

if [[ ! -f "$WV2_DIR/WebView2.h" || ! -f "$WV2_DIR/WebView2Loader.dll" ]]; then
  echo "[deps] Downloading Microsoft.Web.WebView2 ${WEBVIEW2_VERSION}..."
  TMP_ZIP="$(mktemp -t webview2.XXXXXX.zip)"
  TMP_DIR="$(mktemp -d -t webview2.XXXXXX)"
  trap 'rm -f "$TMP_ZIP"; rm -rf "$TMP_DIR"' EXIT

  if ! curl -fSL "https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/${WEBVIEW2_VERSION}" -o "$TMP_ZIP"; then
    echo "[deps] Specific version failed, falling back to latest..."
    curl -fSL "https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2" -o "$TMP_ZIP"
  fi

  unzip -q "$TMP_ZIP" "build/native/include/WebView2.h" "build/native/x64/WebView2Loader.dll" -d "$TMP_DIR"
  cp "$TMP_DIR/build/native/include/WebView2.h" "$WV2_DIR/WebView2.h"
  cp "$TMP_DIR/build/native/x64/WebView2Loader.dll" "$WV2_DIR/WebView2Loader.dll"
  rm -f "$TMP_ZIP"
  rm -rf "$TMP_DIR"
  trap - EXIT
else
  echo "[deps] WebView2 SDK already present."
fi

# WebView2.h imports EventToken.h, which is supplied by the Windows SDK but is
# absent from the NuGet package and from MinGW. Provide the small ABI-compatible
# declaration required by both toolchains so clean CI runners can compile.
cat > "$WV2_DIR/EventToken.h" <<'EOF'
#ifndef FEITIAN_EVENT_TOKEN_H
#define FEITIAN_EVENT_TOKEN_H

typedef struct EventRegistrationToken {
    __int64 value;
} EventRegistrationToken;

#endif
EOF

if [[ ! -f "$JSON_DIR/json.hpp" ]]; then
  echo "[deps] Downloading nlohmann/json v${JSON_VERSION}..."
  curl -fSL "https://github.com/nlohmann/json/releases/download/v${JSON_VERSION}/json.hpp" -o "$JSON_DIR/json.hpp"
else
  echo "[deps] nlohmann/json already present."
fi

ls -lh "$WV2_DIR/WebView2.h" "$WV2_DIR/WebView2Loader.dll" "$JSON_DIR/json.hpp"
