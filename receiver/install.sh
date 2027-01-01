#!/bin/sh
# install.sh — managed install / verify / uninstall of the A8NReceiver
# plug-in bundle (#729, issue #754, hardened under #766).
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
# (#729: no update while a plug-in scan could be in flight), and also
# refuses when the process census itself cannot run.
#
# A8N_INSTALL_SKIP_AE_CHECK=1 is a test hook honored ONLY together with
# an explicit --target-root that resolves — after symlink and `..`
# canonicalization — to a DIFFERENT directory than the approved
# MediaCore destination. An empty, implicit, or aliased spelling of the
# default path is the production destination and the census always
# runs (#766).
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
  sed -n '2,35p' "$0" >&2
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

# canon_path <path> — the physical (symlink-resolved) absolute path.
# The final component may not exist yet; every existing ancestor is
# resolved through `cd`/`pwd -P`, so `..`, `.`, and symlinked parents
# all collapse to the same canonical spelling. Fails only when an
# existing ancestor cannot be entered.
canon_path() {
  p=$1
  case "$p" in
    /*) ;;
    *) p="$PWD/$p" ;;
  esac
  while [ "$p" != "/" ] && [ "${p%/}" != "$p" ]; do p=${p%/}; done
  if [ -d "$p" ]; then
    CDPATH= cd "$p" 2>/dev/null && pwd -P
    return
  fi
  parent=${p%/*}
  base=${p##*/}
  [ -z "$parent" ] && parent="/"
  cparent=$(canon_path "$parent") || return 1
  printf '%s/%s\n' "${cparent%/}" "$base"
}

# Argument parsing: command first, flags anywhere after.
cmd="${1:-}"
[ $# -ge 1 ] && shift
case "$cmd" in
  install|verify|uninstall) ;;
  *) usage ;;
esac

target_root=""
target_root_explicit=0
pos1=""
poscount=0
while [ $# -gt 0 ]; do
  case "$1" in
    --target-root)
      [ $# -ge 2 ] || usage
      target_root="$2"; target_root_explicit=1; shift 2 ;;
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

# ae_census — 0: an After Effects process is running, 1: none running,
# 2: the census cannot run. Any After Effects process — user instance
# or owned — means a plug-in scan could be in flight; #729 forbids
# updating while loading, and #766 refuses when the census itself is
# impossible rather than guessing "none".
ae_census() {
  # A8N_INSTALL_SKIP_AE_CHECK=1 is a test hook, honored only when the
  # resolved target is provably NOT the approved default destination —
  # an explicit --target-root that canonicalizes to the same directory
  # (empty value, `..`, symlink, or trailing-slash alias) is the
  # production placement and the census always runs (#766).
  if [ "${A8N_INSTALL_SKIP_AE_CHECK:-}" = "1" ]; then
    default_root="$HOME/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore"
    tcanon=$(canon_path "$target_root") || tcanon="__canon_unresolved__"
    dcanon=$(canon_path "$default_root") || dcanon="__canon_unresolved__"
    if [ "$tcanon" != "$dcanon" ]; then
      return 1
    fi
    echo "install.sh: note: A8N_INSTALL_SKIP_AE_CHECK ignored — the census always runs at the default install destination" >&2
  fi
  command -v pgrep >/dev/null 2>&1 || return 2
  pgrep -f "After Effects" >/dev/null 2>&1 && return 0
  rc=$?
  [ "$rc" -eq 1 ] && return 1
  return 2
}

# refuse_unless_ae_quiet — shared gate for install/uninstall.
refuse_unless_ae_quiet() {
  if ae_census; then
    refuse "an After Effects process is running — quit AE before ${cmd}ing (#729: no update while loading)"
  else
    rc=$?
    if [ "$rc" -eq 2 ]; then
      refuse "cannot census After Effects processes (pgrep unavailable or failed) — refusing rather than guessing none are running"
    fi
  fi
  return 0
}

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

# retained_proven <dir> — a retained generation may be deleted only
# when its provenance is proven (#766): the directory name must carry
# the full sha256 of the bundle binary it holds, and the binary must
# hash to exactly that value. Retained names are only ever written by
# this script after the bundle it preserves was proven ours, so a
# matching name+content pair is the ownership record. Anything else —
# foreign name, missing binary, hash mismatch, a link — is unproven
# and must be left untouched.
retained_proof_sha() {
  local d="$1" base sha bin
  # A symlinked retained entry is unproven even when its target would
  # hash correctly — provenance must live in the directory itself.
  [ -L "$d" ] && return 1
  base=${d##*/}
  case "$base" in
    "$RETAINED_PREFIX"*) ;;
    *) return 1 ;;
  esac
  sha=${base#"$RETAINED_PREFIX"}
  # The name carries a prefix of the binary's SHA-256: 64 hex under the
  # current scheme, 12 hex under the pre-#766 short form still present
  # on upgraded machines. Anything shorter is not proof.
  [ "${#sha}" -ge 12 ] && [ "${#sha}" -le 64 ] || return 1
  case "$sha" in
    *[!0-9a-f]*) return 1 ;;
  esac
  # A retained entry IS the renamed bundle directory, so the binary
  # sits at Contents/MacOS directly inside it.
  bin="$d/Contents/MacOS/$NAME"
  [ -f "$bin" ] || return 1
  [ -L "$bin" ] && return 1
  case "$(sha256_file "$bin")" in
    "$sha"*) return 0 ;;
    *) return 1 ;;
  esac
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
    refuse_unless_ae_quiet

    mkdir -p "$target_root"

    # ---- classify the existing deployment BEFORE mutating anything.
    # An existing bundle whose binary cannot be read is unproven — it
    # may be foreign, broken, or a link; #766 refuses to touch it.
    if [ -L "$target_root/$BUNDLE" ]; then
      refuse "existing $BUNDLE at $target_root is a symbolic link — leaving it untouched"
    fi
    if [ -e "$target_root/$BUNDLE" ] && [ ! -d "$target_root/$BUNDLE" ]; then
      refuse "existing $BUNDLE at $target_root is not a directory — leaving it untouched"
    fi
    bundle_present=0
    [ -d "$target_root/$BUNDLE" ] && bundle_present=1
    cur=$(installed_binary_sha)
    if [ "$bundle_present" -eq 1 ] && [ -z "$cur" ]; then
      refuse "existing $BUNDLE at $target_root has no readable binary — refusing to touch an unproven deployment"
    fi
    if [ -n "$cur" ] && ! ours_proof "$cur" "$want"; then
      refuse "existing $BUNDLE at $target_root is not provably ours (sha256 $cur) — leaving it untouched"
    fi
    # Manifest/marker must be regular files when present — a directory
    # or link squatting on those names is unproven state (#766).
    for f in "$MANIFEST" "$MARKER"; do
      if [ -e "$target_root/$f" ] && [ ! -f "$target_root/$f" ]; then
        refuse "existing $f at $target_root is not a regular file — leaving everything untouched"
      fi
      [ -L "$target_root/$f" ] && refuse "existing $f at $target_root is a symbolic link — leaving everything untouched"
    done
    # Retained generations: every entry must prove itself before this
    # run touches ANY of them; an unproven entry (including a symlink,
    # which retained_proof_sha refuses) refuses the install with zero
    # changes (#766).
    unproven_retained=""
    for d in "$target_root"/$RETAINED_PREFIX*; do
      [ -e "$d" ] || [ -L "$d" ] || continue
      retained_proof_sha "$d" || unproven_retained="$d"
    done
    [ -z "$unproven_retained" ] || refuse "retained entry $unproven_retained is not provably ours — leaving everything untouched"

    # ---- stage inside target_root so every swap is a same-volume mv.
    stage=$(mktemp -d "$target_root/.A8NReceiver.staging.XXXXXX") || refuse "cannot create staging dir in $target_root"

    placed_new=0 moved_old=0 removed_old=0
    retained_name=""
    install_done=0
    # Which pre-existing sidecars were snapshotted, and which deployed
    # sidecars this run actually replaced. Rollback touches a sidecar
    # ONLY when installed_*=1 — a failure before the atomic rename must
    # never delete a file this run did not create (#766).
    had_manifest=0 had_marker=0
    installed_manifest=0 installed_marker=0

    rollback_failed=0
    rollback() {
      # Best-effort restore of the pre-install state. Only runs on the
      # failure path (install_done stays 0); every step's failure is
      # recorded and reported — a partially-restored state is never
      # hidden behind a forced success.
      if [ "$placed_new" = "1" ]; then
        rm -rf "$target_root/$BUNDLE" 2>/dev/null || rollback_failed=1
      fi
      if [ "$moved_old" = "1" ] && [ -n "$retained_name" ]; then
        mv "$target_root/$retained_name" "$target_root/$BUNDLE" 2>/dev/null || rollback_failed=1
      elif [ "$removed_old" = "1" ] && [ -d "$stage/prev-bundle/$BUNDLE" ]; then
        cp -R "$stage/prev-bundle/$BUNDLE" "$target_root/$BUNDLE" 2>/dev/null || rollback_failed=1
      fi
      # Sidecars: only a file this run actually replaced is restored —
      # from the snapshot when one existed, removed when none did. A
      # sidecar never touched stays exactly as found.
      if [ "$installed_manifest" = "1" ]; then
        if [ "$had_manifest" = "1" ]; then
          cp "$stage/prev.$MANIFEST" "$target_root/$MANIFEST" 2>/dev/null || rollback_failed=1
        else
          rm -f "$target_root/$MANIFEST" 2>/dev/null || rollback_failed=1
        fi
      fi
      if [ "$installed_marker" = "1" ]; then
        if [ "$had_marker" = "1" ]; then
          cp "$stage/prev.$MARKER" "$target_root/$MARKER" 2>/dev/null || rollback_failed=1
        else
          rm -f "$target_root/$MARKER" 2>/dev/null || rollback_failed=1
        fi
      fi
      rm -f "$target_root"/.$MANIFEST.tmp-* "$target_root"/.$MARKER.tmp-* 2>/dev/null || rollback_failed=1
      if [ "$rollback_failed" = "1" ]; then
        echo "install.sh: WARNING: rollback incomplete — $target_root may hold a mix of old and new state; inspect it manually" >&2
      fi
    }
    on_exit() {
      rc=$?
      if [ "$install_done" = "0" ] && [ "$rc" -ne 0 ] && [ -n "$stage" ]; then
        rollback
        if [ "$rollback_failed" = "1" ]; then
          # Keep the staging dir: it holds the pre-install manifest,
          # marker and bundle copy — the only recovery material left.
          echo "install.sh: install failed and rollback is incomplete — recovery material kept at $stage" >&2
        else
          echo "install.sh: install failed — previous state restored where possible" >&2
        fi
      fi
      if [ -n "$stage" ] && [ "$rollback_failed" = "0" ]; then
        rm -rf "$stage" 2>/dev/null || echo "install.sh: warning: could not remove staging dir $stage" >&2
      fi
      exit "$rc"
    }
    trap on_exit EXIT

    # Every read/copy that can fail happens BEFORE the first target
    # mutation: staging the new bytes, then snapshotting ALL rollback
    # material (previous sidecars and a full copy of the current
    # bundle). Any failure here leaves the deployed state untouched.
    cp -R "$src/$BUNDLE" "$stage/$BUNDLE" || refuse "cannot stage $BUNDLE into $target_root"
    cp "$src/$MANIFEST" "$stage/$MANIFEST" || refuse "cannot stage $MANIFEST into $target_root"
    ssha=$(sha256_file "$(bundle_binary "$stage")")
    [ "$ssha" = "$want" ] || refuse "staged bundle hash mismatch (manifest $want, staged $ssha)"
    if [ -f "$target_root/$MANIFEST" ]; then
      cp "$target_root/$MANIFEST" "$stage/prev.$MANIFEST" || refuse "cannot back up $MANIFEST"
      had_manifest=1
    fi
    if [ -f "$target_root/$MARKER" ]; then
      cp "$target_root/$MARKER" "$stage/prev.$MARKER" || refuse "cannot back up $MARKER"
      had_marker=1
    fi
    if [ "$bundle_present" -eq 1 ]; then
      mkdir -p "$stage/prev-bundle"
      cp -R "$target_root/$BUNDLE" "$stage/prev-bundle/$BUNDLE" || refuse "cannot back up the existing $BUNDLE"
    fi

    # Preserve the pre-update bundle under its content hash. When a
    # proven retained entry already carries that hash the bytes are
    # identical — removing the live bundle is enough and the retained
    # copy stays as the previous generation. `mv` onto an existing
    # directory would nest instead of rename, so the collision is
    # handled explicitly (#766).
    if [ "$bundle_present" -eq 1 ] && [ -n "$cur" ] && [ "$cur" != "$want" ]; then
      retained_name="$RETAINED_PREFIX$cur"
      if [ -e "$target_root/$retained_name" ] || [ -L "$target_root/$retained_name" ]; then
        rm -rf "$target_root/$BUNDLE" || refuse "cannot remove the existing $BUNDLE"
        removed_old=1
      else
        mv "$target_root/$BUNDLE" "$target_root/$retained_name" || refuse "cannot retain the previous $BUNDLE"
        moved_old=1
      fi
    elif [ "$bundle_present" -eq 1 ]; then
      rm -rf "$target_root/$BUNDLE" || refuse "cannot remove the existing $BUNDLE"
      removed_old=1
    fi

    mv "$stage/$BUNDLE" "$target_root/$BUNDLE" || refuse "cannot place staged $BUNDLE"
    placed_new=1
    # Manifest and marker land via same-directory temp + rename so a
    # reader never sees a half-written file.
    cp "$stage/$MANIFEST" "$target_root/.$MANIFEST.tmp-$$" && mv "$target_root/.$MANIFEST.tmp-$$" "$target_root/$MANIFEST" \
      || refuse "cannot install $MANIFEST"
    installed_manifest=1
    # The marker is the manifest plus install provenance; it lives next
    # to the bundle so the signed bundle stays byte-identical.
    if command -v node >/dev/null 2>&1; then
      node -e 'const fs=require("fs");const f=process.argv[1],o=process.argv[2];const m=JSON.parse(fs.readFileSync(f,"utf8"));m.installedAt=Date.now();fs.writeFileSync(o,JSON.stringify(m))' \
        "$stage/$MANIFEST" "$target_root/.$MARKER.tmp-$$" \
        && mv "$target_root/.$MARKER.tmp-$$" "$target_root/$MARKER" \
        || refuse "cannot install $MARKER"
    else
      cp "$stage/$MANIFEST" "$target_root/.$MARKER.tmp-$$" && mv "$target_root/.$MARKER.tmp-$$" "$target_root/$MARKER" \
        || refuse "cannot install $MARKER"
    fi
    installed_marker=1

    # Post-install attestation: deployed binary, manifest and marker
    # must all name the same artifact hash.
    got=$(installed_binary_sha)
    [ "$got" = "$want" ] || refuse "post-install hash mismatch at $target_root (manifest $want, deployed $got)"
    [ "$(json_sha "$target_root/$MANIFEST")" = "$want" ] || refuse "installed $MANIFEST does not attest sha256 $want"
    [ "$(json_sha "$target_root/$MARKER")" = "$want" ] || refuse "installed $MARKER does not attest sha256 $want"

    # Retained pruning runs ONLY after the new deployment is fully
    # attested: a proven old generation is deleted once the replacement
    # is verified, never before — so no failure path can strand the
    # rollback without its retained material (#766). The just-created
    # previous generation (retained_name) always survives; a same-sha
    # reinstall keeps no new generation and prunes all proven entries,
    # matching the pre-#766 contract. A prune failure is reported but
    # does not undo a verified install — leftovers are proven ours and
    # the next install prunes them again.
    for d in "$target_root"/$RETAINED_PREFIX*; do
      [ -e "$d" ] || [ -L "$d" ] || continue
      if [ -n "$retained_name" ] && [ "${d##*/}" = "$retained_name" ]; then
        continue
      fi
      if retained_proof_sha "$d"; then
        rm -rf "$d" || echo "install.sh: warning: could not prune proven retained entry $d" >&2
      fi
    done

    install_done=1
    echo "installed $BUNDLE -> $target_root (sha256 $got)"
    ;;

  verify)
    [ -d "$target_root/$BUNDLE" ] || { echo "verify: MISSING $target_root/$BUNDLE"; exit 4; }
    [ ! -L "$target_root/$BUNDLE" ] || { echo "verify: FOREIGN $BUNDLE is a symbolic link"; exit 4; }
    # Sidecars must be regular files, never links or other node types —
    # the same unproven-state refusal install applies (#766).
    for f in "$MANIFEST" "$MARKER"; do
      if [ -L "$target_root/$f" ]; then
        echo "verify: FOREIGN $f is a symbolic link"; exit 4
      fi
      if [ -e "$target_root/$f" ] && [ ! -f "$target_root/$f" ]; then
        echo "verify: FOREIGN $f is not a regular file"; exit 4
      fi
    done
    cur=$(installed_binary_sha)
    [ -n "$cur" ] || { echo "verify: MISSING binary in $target_root/$BUNDLE"; exit 4; }
    # Every present attestation must agree with the deployed bytes —
    # a manifest/marker pair that disagrees with each other or with
    # the bundle is not a verified deployment (#766).
    want=""
    for f in "$target_root/$MANIFEST" "$target_root/$MARKER"; do
      if [ -f "$f" ]; then
        fsha=$(json_sha "$f")
        if [ -z "$fsha" ]; then
          echo "verify: $f has no executableSha256"
          exit 4
        fi
        if [ -z "$want" ]; then
          want=$fsha
        elif [ "$fsha" != "$want" ]; then
          echo "verify: MISMATCH $f attests $fsha but the deployment attests $want"
          exit 4
        fi
      fi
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
    refuse_unless_ae_quiet
    cur=$(installed_binary_sha)
    [ -n "$cur" ] || refuse "nothing installed at $target_root/$BUNDLE"
    want=""
    # Sidecars must be regular files and mutually consistent — the
    # same verdict install and verify apply (#766). A foreign,
    # unreadable, or disagreeing attestation refuses the whole
    # uninstall rather than deleting on partial evidence.
    for f in "$MANIFEST" "$MARKER"; do
      [ -L "$target_root/$f" ] && refuse "existing $f at $target_root is a symbolic link — leaving everything untouched"
      if [ -e "$target_root/$f" ] && [ ! -f "$target_root/$f" ]; then
        refuse "existing $f at $target_root is not a regular file — leaving everything untouched"
      fi
    done
    for f in "$target_root/$MANIFEST" "$target_root/$MARKER"; do
      [ -f "$f" ] || continue
      fsha=$(json_sha "$f")
      [ -n "$fsha" ] || refuse "$f has no executableSha256 — leaving everything untouched"
      if [ -z "$want" ]; then
        want=$fsha
      elif [ "$fsha" != "$want" ]; then
        refuse "$f attests $fsha but the deployment attests $want — inconsistent sidecars, leaving everything untouched"
      fi
    done
    [ -z "$want" ] && refuse "no manifest or marker attests the deployment — leaving everything untouched"
    if ! ours_proof "$cur" "$want"; then
      refuse "deployed bundle (sha256 $cur) is not provably ours — leaving it untouched"
    fi
    rm -rf "$target_root/$BUNDLE"
    rm -f "$target_root/$MANIFEST" "$target_root/$MARKER"
    # Retained generations are removed only when proven (#766); an
    # unproven entry is left in place and reported, never deleted.
    for d in "$target_root"/$RETAINED_PREFIX*; do
      [ -e "$d" ] || [ -L "$d" ] || continue
      if retained_proof_sha "$d"; then
        rm -rf "$d"
      else
        echo "install.sh: note: leaving unproven retained entry $d untouched" >&2
      fi
    done
    echo "uninstalled $BUNDLE from $target_root"
    ;;
esac
