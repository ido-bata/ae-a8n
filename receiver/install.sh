#!/bin/sh
# install.sh — managed install / verify / uninstall of the A8NReceiver
# plug-in bundle (#729, issue #754).
#
# The only approved shared placement on the operator Mac is the user
# MediaCore directory that every AE 2026/2027 load scans:
#
#   ~/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/
#
# Conditions carried from the #729 approval: only the product bundle
# is touched, the installed bytes are hash-verified against the
# artifact manifest, an existing placement is replaced or removed only
# when it provably is one of ours, and nothing else in the directory —
# or any running After Effects — is disturbed.
#
# Usage:
#   install.sh install    <build-outdir> [--target-root <dir>]
#   install.sh verify     [--target-root <dir>]
#   install.sh uninstall  [--target-root <dir>]
#
# <build-outdir> is the directory receiver/build.sh wrote:
#   A8NReceiver.plugin/            the bundle
#   A8NReceiver.artifact.json      the manifest (executableSha256 etc.)
#
# --target-root exists for tests and staging; the default is the
# approved MediaCore directory. Quit After Effects before install or
# uninstall — the script refuses while any AE process is running
# (#729: no update while a plug-in scan could be in flight).
#
# Exit codes: 0 ok, 2 usage, 3 refused, 4 verify failed.
set -eu

NAME=A8NReceiver
BUNDLE="$NAME.plugin"
MANIFEST="$NAME.artifact.json"
# Sits NEXT to the bundle, never inside it: the bundle's code signature
# must stay exactly what build.sh produced. AE ignores non-.plugin
# entries in MediaCore.
MARKER="$NAME.ae-a8n.json"
RETAINED_PREFIX="$NAME.retained-"

usage() {
  sed -n '2,32p' "$0" >&2
  exit 2
}

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

bundle_binary() {
  echo "$1/$BUNDLE/Contents/MacOS/$NAME"
}

json_sha() {
  # executableSha256 out of a manifest-shaped JSON file.
  sed -n 's/.*"executableSha256"[[:space:]]*:[[:space:]]*"\([0-9a-fA-F]*\)".*/\1/p' "$1" | head -1
}

refuse() {
  echo "install.sh: REFUSED: $1" >&2
  exit 3
}

ae_running() {
  # Any After Effects process — user instance or owned — means a
  # plug-in scan could be in flight; #729 forbids updating while
  # loading. A8N_INSTALL_SKIP_AE_CHECK=1 is a test hook for hosts
  # where the census cannot run.
  [ "${A8N_INSTALL_SKIP_AE_CHECK:-}" = "1" ] && return 1
  pgrep -f "After Effects" >/dev/null 2>&1
}

# Argument parsing: command first, flags anywhere after.
cmd="${1:-}"
[ $# -ge 1 ] && shift
case "$cmd" in
  install|verify|uninstall) ;;
  *) usage ;;
esac

target_root=""
pos1=""
poscount=0
while [ $# -gt 0 ]; do
  case "$1" in
    --target-root)
      [ $# -ge 2 ] || usage
      target_root="$2"; shift 2 ;;
    -h|--help) usage ;;
    --*) usage ;;
    *)
      poscount=$((poscount + 1))
      [ $poscount -eq 1 ] && pos1="$1"
      shift ;;
  esac
done
[ $poscount -le 1 ] || usage
{ [ "$cmd" = install ] && [ $poscount -eq 1 ]; } || { [ "$cmd" != install ] && [ $poscount -eq 0 ]; } || usage
if [ -n "$pos1" ]; then set -- "$pos1"; else set --; fi

if [ -z "$target_root" ]; then
  target_root="$HOME/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore"
fi

installed_binary_sha() {
  # sha256 of the deployed binary, or empty when absent/unreadable.
  if [ -f "$(bundle_binary "$target_root")" ]; then
    sha256_file "$(bundle_binary "$target_root")"
  else
    echo ""
  fi
}

# ours_proof <sha> <want> — is the deployed bundle with binary sha
# `<sha>` provably one of ours? Proof is byte-identity with the
# manifest being installed/verified, or the marker recorded at install
# time. Anything else is foreign and must not be touched.
ours_proof() {
  local sha="$1" want="$2"
  [ -n "$sha" ] || return 1
  [ "$sha" = "$want" ] && return 0
  if [ -f "$target_root/$MARKER" ]; then
    [ "$(json_sha "$target_root/$MARKER")" = "$sha" ] && return 0
  fi
  return 1
}

case "$cmd" in
  install)
    src="${1:-}"; [ -n "$src" ] || usage
    [ -f "$src/$MANIFEST" ] || refuse "no artifact manifest at $src/$MANIFEST — build with receiver/build.sh first"
    [ -d "$src/$BUNDLE" ] || refuse "no bundle at $src/$BUNDLE"
    want=$(json_sha "$src/$MANIFEST")
    [ -n "$want" ] || refuse "artifact manifest has no executableSha256"
    have=$(sha256_file "$(bundle_binary "$src")")
    [ "$have" = "$want" ] || refuse "build output hash mismatch: manifest $want, binary $have"
    ae_running && refuse "an After Effects process is running — quit AE before installing (#729: no update while loading)"

    mkdir -p "$target_root"
    cur=$(installed_binary_sha)
    if [ -n "$cur" ] && ! ours_proof "$cur" "$want"; then
      refuse "existing $BUNDLE at $target_root is not provably ours (sha256 $cur) — leaving it untouched"
    fi
    if [ -n "$cur" ] && [ "$cur" != "$want" ]; then
      # Preserve the pre-update artifact for restore (#729 condition):
      # the retained copy carries no .plugin suffix so AE never scans it.
      rm -rf "$target_root"/$RETAINED_PREFIX*
      short=$(printf '%s' "$cur" | cut -c1-12)
      mv "$target_root/$BUNDLE" "$target_root/$RETAINED_PREFIX$short"
    fi
    rm -rf "$target_root/$BUNDLE"
    cp -R "$src/$BUNDLE" "$target_root/$BUNDLE"
    got=$(installed_binary_sha)
    [ "$got" = "$want" ] || refuse "post-install hash mismatch at $target_root (manifest $want, deployed $got)"
    cp "$src/$MANIFEST" "$target_root/$MANIFEST"
    # The marker is the manifest plus install provenance; it lives next
    # to the bundle so the signed bundle stays byte-identical.
    if command -v node >/dev/null 2>&1; then
      node -e 'const fs=require("fs");const f=process.argv[1],o=process.argv[2];const m=JSON.parse(fs.readFileSync(f,"utf8"));m.installedAt=Date.now();fs.writeFileSync(o,JSON.stringify(m))' \
        "$src/$MANIFEST" "$target_root/$MARKER"
    else
      cp "$src/$MANIFEST" "$target_root/$MARKER"
    fi
    echo "installed $BUNDLE -> $target_root (sha256 $got)"
    ;;

  verify)
    [ -d "$target_root/$BUNDLE" ] || { echo "verify: MISSING $target_root/$BUNDLE"; exit 4; }
    cur=$(installed_binary_sha)
    [ -n "$cur" ] || { echo "verify: MISSING binary in $target_root/$BUNDLE"; exit 4; }
    want=""
    for f in "$target_root/$MANIFEST" "$target_root/$MARKER"; do
      if [ -f "$f" ]; then want=$(json_sha "$f"); [ -n "$want" ] && break; fi
    done
    if [ -z "$want" ]; then
      echo "verify: deployed sha256 $cur — no manifest/marker to attest against"
      exit 4
    fi
    if [ "$cur" != "$want" ]; then
      echo "verify: MISMATCH deployed $cur != manifest $want"
      exit 4
    fi
    ours_proof "$cur" "$want" || { echo "verify: FOREIGN bundle (no marker, sha $cur)"; exit 4; }
    echo "verify: OK $BUNDLE sha256 $cur"
    ;;

  uninstall)
    ae_running && refuse "an After Effects process is running — quit AE before uninstalling"
    cur=$(installed_binary_sha)
    [ -n "$cur" ] || refuse "nothing installed at $target_root/$BUNDLE"
    want=""
    for f in "$target_root/$MANIFEST" "$target_root/$MARKER"; do
      if [ -f "$f" ]; then want=$(json_sha "$f"); [ -n "$want" ] && break; fi
    done
    if [ -z "$want" ] || ! ours_proof "$cur" "$want"; then
      refuse "deployed bundle (sha256 $cur) is not provably ours — leaving it untouched"
    fi
    rm -rf "$target_root/$BUNDLE"
    rm -f "$target_root/$MANIFEST" "$target_root/$MARKER"
    rm -rf "$target_root"/$RETAINED_PREFIX*
    echo "uninstalled $BUNDLE from $target_root"
    ;;
esac
