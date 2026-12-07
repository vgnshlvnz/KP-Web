#!/usr/bin/env bash
# Build kp-server against the KP-Qt clone's libkpreports.so.
# Usage: ./build.sh [repo-dir]   (default: ../../../src-kpqt/repo)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="${1:-$here/../../../src-kpqt/repo}"
repo="$(cd "$repo" && pwd)"

if [ ! -f "$repo/build/libkpreports.so" ]; then
  echo "building libkpreports in $repo ..." >&2
  cmake -S "$repo" -B "$repo/build" -DCMAKE_BUILD_TYPE=Release >/dev/null
  cmake --build "$repo/build" -j"$(nproc)" --target kpreports >&2
fi

qtcflags=$(pkg-config --cflags Qt6Core Qt6Sql Qt6Widgets 2>/dev/null) \
  || qtcflags="$(qmake6 -query QT_INSTALL_HEADERS)"
qtlib=$(pkg-config --libs Qt6Core Qt6Sql Qt6Widgets 2>/dev/null) \
  || qtlib="-lQt6Core -lQt6Sql -lQt6Widgets"

g++ -std=c++20 -O2 -Wall -o "$here/kp-server" "$here/kp-server.cpp" \
  -I"$repo/src/reports" -I"$repo/src/livedata" -I"$repo/src/ephemeris" \
  -I"$repo/src/dialogs" \
  $qtcflags \
  "$repo/build/libkpreports.so" $qtlib \
  -Wl,-rpath,"$repo/build"

echo "built $here/kp-server"