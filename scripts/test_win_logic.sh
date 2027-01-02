#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$(mktemp -d "${TMPDIR:-/tmp}/ft_win_logic_test.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT
CXX="${CXX:-clang++}"
JSON_INCLUDE="${JSON_INCLUDE:-$ROOT/windows/third_party}"
if [[ ! -f "$JSON_INCLUDE/nlohmann/json.hpp" ]]; then
  echo 'Missing nlohmann/json.hpp. Run scripts/fetch_win_deps.sh or set JSON_INCLUDE.' >&2
  exit 1
fi
for name in MediaTranscoderLogicTests StorageLogicTests UpdateLogicTests; do
  "$CXX" -std=c++17 -O1 -Wall -Wextra -I"$ROOT/windows/src" -I"$JSON_INCLUDE" \
    "$ROOT/windows/tests/$name.cpp" -o "$OUT/$name"
  "$OUT/$name"
done
