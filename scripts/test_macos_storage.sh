#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TEST_DIR="$(mktemp -d /tmp/ft_macos_storage_test.XXXXXX)"
trap 'chmod -R u+w "$TEST_DIR" 2>/dev/null || true; rm -rf "$TEST_DIR"' EXIT

DATA_DIR="$TEST_DIR/data"
export CLANG_MODULE_CACHE_PATH="${CLANG_MODULE_CACHE_PATH:-$TEST_DIR/clang-modules}"
mkdir -p "$DATA_DIR" "$CLANG_MODULE_CACHE_PATH"

cp "$ROOT/macos/Tests/StorageManagerTests.swift" "$TEST_DIR/main.swift"
echo "[test_macos_storage] Compiling StorageManager.swift + StorageManagerTests.swift..."
swiftc -O -D STORAGE_TESTS -suppress-warnings \
  "$ROOT/macos/Sources/StorageManager.swift" \
  "$TEST_DIR/main.swift" \
  -o "$TEST_DIR/storage_tests" \
  -framework Cocoa \
  -framework AVFoundation \
  -framework CoreMedia \
  -framework CoreVideo \
  -framework ImageIO

echo "[test_macos_storage] Running in isolated FEITIAN_DATA_DIR=$DATA_DIR"
FEITIAN_DATA_DIR="$DATA_DIR" "$TEST_DIR/storage_tests"
