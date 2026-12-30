#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TEST_DIR="$(mktemp -d /tmp/ft_local_server_test.XXXXXX)"
trap 'rm -rf "$TEST_DIR"' EXIT
export FEITIAN_DATA_DIR="$TEST_DIR/data"
mkdir -p "$FEITIAN_DATA_DIR" "$TEST_DIR/clang-modules"
cp "$ROOT/macos/Tests/LocalServerTests.swift" "$TEST_DIR/main.swift"
export CLANG_MODULE_CACHE_PATH="$TEST_DIR/clang-modules"
swiftc -O -D STORAGE_TESTS -suppress-warnings \
  "$ROOT/macos/Sources/StorageManager.swift" \
  "$ROOT/macos/Sources/LocalServer.swift" \
  "$TEST_DIR/main.swift" \
  -o "$TEST_DIR/local_server_tests" \
  -framework Cocoa -framework AVFoundation -framework CoreMedia -framework CoreVideo
"$TEST_DIR/local_server_tests"
