#!/bin/sh
# build.sh — build the ae-a8n A8NReceiver AEGP plug-in (Issue #728)
# into a .plugin bundle on macOS.
#
# This proves the *build/artifact* path only: plug-in load,
# registration and execution inside After Effects remain UNVERIFIED
# until a real-AE session (see specs/in-ae-receiver.md).
#
# Usage:
#   AE_SDK_ROOT=/path/to/AeSDK ./build.sh [outdir]
#
# AE_SDK_ROOT must point at the After Effects SDK distribution root
# (the directory containing Examples/). The SDK is operator-supplied
# and never vendored.
set -eu

SDK_ROOT="${AE_SDK_ROOT:-}"
if [ -z "$SDK_ROOT" ]; then
  echo "error: AE_SDK_ROOT is not set — point it at the local AE SDK root" >&2
  exit 2
fi
if [ ! -d "$SDK_ROOT/Examples/Headers" ]; then
  echo "error: $SDK_ROOT does not look like an AE SDK root (no Examples/Headers)" >&2
  exit 2
fi

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
OUT="${1:-$HERE/build}"
NAME=A8NReceiver
PLUGIN="$OUT/$NAME.plugin"
WORK="$OUT/.build-work"

HEADERS="$SDK_ROOT/Examples/Headers"
RES="$SDK_ROOT/Examples/Resources"

rm -rf "$PLUGIN" "$WORK"
mkdir -p "$PLUGIN/Contents/MacOS" "$PLUGIN/Contents/Resources" "$WORK"

echo "=== compiling $NAME (C++, arm64 host) ==="
: > "$OUT/$NAME.compile.log"
SOURCES="src/receiver.cpp
src/channel/receiver_state.cpp
src/channel/receiver_support.cpp
src/channel/receiver_json.cpp
src/channel/receiver_sha256.cpp
src/channel/receiver_suites.cpp
src/intake/receiver_job.cpp"
for src in $SOURCES; do
  obj="$WORK/$(basename "$src" .cpp).o"
  clang++ -std=c++17 -O2 -Wall -Wextra -Werror \
    -D__MACH__=1 \
    -I"$HERE/src" \
    -I"$HEADERS" -I"$HEADERS/SP" \
    -c "$HERE/$src" -o "$obj" \
    >> "$OUT/$NAME.compile.log" 2>&1 \
    || { echo "compile FAILED: $src (see $OUT/$NAME.compile.log)"; tail -40 "$OUT/$NAME.compile.log"; exit 1; }
done

echo "=== linking $NAME.bundle ==="
clang -bundle -arch arm64 \
  -o "$PLUGIN/Contents/MacOS/$NAME" \
  "$WORK"/*.o \
  > "$OUT/$NAME.link.log" 2>&1 \
  || { echo "link FAILED (see $OUT/$NAME.link.log)"; cat "$OUT/$NAME.link.log"; exit 1; }

echo "=== compiling PiPL resource ==="
Rez -useDF -i "$HEADERS" -i "$RES" \
  -o "$PLUGIN/Contents/Resources/$NAME.rsrc" "$HERE/PiPL.r" \
  > "$OUT/$NAME.rez.log" 2>&1 \
  || { echo "Rez FAILED (see $OUT/$NAME.rez.log)"; cat "$OUT/$NAME.rez.log"; exit 1; }

cp "$HERE/plugin-Info.plist" "$PLUGIN/Contents/Info.plist"
printf 'AEgxFXTC' > "$PLUGIN/Contents/PkgInfo"

# Ad-hoc "Sign to Run Locally" — same posture as the SDK samples.
# Whether AE accepts ad-hoc signatures is UNVERIFIED until a real
# load test (see specs/in-ae-receiver.md verification state).
codesign --force --sign - "$PLUGIN" > "$OUT/$NAME.codesign.log" 2>&1 \
  || { echo "codesign FAILED (see $OUT/$NAME.codesign.log)"; cat "$OUT/$NAME.codesign.log"; exit 1; }

rm -rf "$WORK"
echo "=== $NAME.plugin built: $PLUGIN ==="
file "$PLUGIN/Contents/MacOS/$NAME"
shasum -a 256 "$PLUGIN/Contents/MacOS/$NAME" | tee "$OUT/$NAME.sha256"
