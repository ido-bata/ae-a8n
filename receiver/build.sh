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

# Build identity (#729): the artifact manifest binds the plug-in
# version, protocol and architecture to the binary's SHA-256 so the
# Node side can attest what it is talking to. The generated header
# shadows src/build_identity.h's dev fallback on the include path.
PKG_VERSION=$(node -p "require('$HERE/../package.json').version" 2>/dev/null || echo "0.0.0-dev")
BUILD_ID=$(git -C "$HERE" rev-parse --short HEAD 2>/dev/null || echo "unknown")
case "$(uname -m)" in
  arm64)  BUILD_ARCH="arm64" ;;
  x86_64) BUILD_ARCH="x86_64" ;;
  *)      BUILD_ARCH="unknown" ;;
esac
# The generated header has its own guard and defines every RX_* macro
# itself, so src/build_identity.h's dev fallback never conflicts.
cat > "$WORK/build_identity.h" <<EOF
#ifndef RX_BUILD_IDENTITY_GENERATED_H
#define RX_BUILD_IDENTITY_GENERATED_H
#define RX_PLUGIN_VERSION "$PKG_VERSION"
#define RX_PROTOCOL_VERSION 1
#define RX_BUILD_ARCH "arm64"
#define RX_BUILD_ID "$BUILD_ID"
#endif
EOF

echo "=== compiling $NAME (C++, $BUILD_ARCH host) ==="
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
    -I"$WORK" \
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
EXE_SHA=$(shasum -a 256 "$PLUGIN/Contents/MacOS/$NAME" | awk '{print $1}')
printf '%s  %s\n' "$EXE_SHA" "$PLUGIN/Contents/MacOS/$NAME" | tee "$OUT/$NAME.sha256"

# Artifact manifest (#729): the Node side reads this to attest the
# plug-in it expects — os/arch/protocol/version bound to the binary
# digest the heartbeat re-computes at runtime.
cat > "$OUT/$NAME.artifact.json" <<EOF
{"v":1,"name":"$NAME","os":"darwin","arch":"arm64","pluginVersion":"$PKG_VERSION","buildId":"$BUILD_ID","protocol":1,"executableSha256":"$EXE_SHA","builtAt":$(date +%s)000}
EOF
echo "=== artifact manifest: $OUT/$NAME.artifact.json ==="
