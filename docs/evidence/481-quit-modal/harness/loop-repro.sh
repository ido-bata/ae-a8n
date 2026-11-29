#!/bin/bash
# Loop the #481 repro until a quit stall reproduces (or N attempts).
# Usage: loop-repro.sh <start-label> <attempts>
set -u
START="${1:-run}"
N="${2:-6}"
for i in $(seq 1 "$N"); do
  label="${START}-a$(printf '%02d' "$i")"
  echo "=== attempt $label $(date -u +%H:%M:%S) ==="
  node "$(dirname "$0")/repro-quit-modal.mjs" "$label"
  rc=$?
  echo "=== $label exit=$rc $(date -u +%H:%M:%S) ==="
  # If AE 2027 is still alive after the script, census-check before next attempt.
  if pgrep -f "Adobe After Effects 2027.app/Contents/MacOS/After Effects" >/dev/null; then
    echo "!!! AE 2027 still running after $label — leaving for inspection; stopping loop"
    exit 2
  fi
done
