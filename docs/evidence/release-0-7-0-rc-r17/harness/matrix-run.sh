#!/usr/bin/env bash
# RC attempt-12 matrix runner — scenarios s2..s15 + plan-b (s1 streak done separately).
# Consumer-side scenarios run against the packed tarball in /tmp/rc-r17-consumer;
# plan-b runs repo-side (swift GUI helpers resolve only from a checkout).
# recover-leftover sweeps after EVERY scenario (public terminate path only).
set -uo pipefail

CONSUMER=/tmp/rc-r17-consumer
REPO=/Users/rebui/work/ae-a8n
RC_DIR=$REPO/docs/evidence/release-0-7-0-rc-r17
export RC_DIR RC_SESSIONS_ROOT=/tmp/rc-r17-sessions
HARNESS=$RC_DIR/harness

run_consumer() { # file label
  echo "=== $2 ($1) $(date '+%H:%M:%S') ==="
  (cd "$CONSUMER" && node "harness/$1" "$2")
  local rc=$?
  (cd "$CONSUMER" && node harness/recover-leftover.mjs --label "sweep-$2")
  echo "--- $2 rc=$rc $(date '+%H:%M:%S') ---"
}

run_repo() { # file label
  echo "=== $2 ($1, repo-side) $(date '+%H:%M:%S') ==="
  (cd "$REPO" && node "$HARNESS/$1" "$2")
  local rc=$?
  (cd "$CONSUMER" && node harness/recover-leftover.mjs --label "sweep-$2")
  echo "--- $2 rc=$rc $(date '+%H:%M:%S') ---"
}

run_consumer s2-crash-rebuild.mjs   r17-s2
run_consumer s3-expected-modal.mjs  r17-s3
run_consumer s4-human-modal.mjs     r17-s4
run_consumer s5-unknown-modal.mjs   r17-s5
run_consumer s6-ax-invisible.mjs    r17-s6
run_consumer s7-unknown-nonresend.mjs r17-s7
run_consumer s8-wrong-focus.mjs     r17-s8
run_consumer s9-permission.mjs      r17-s9
run_consumer s10-midop-abort.mjs    r17-s10
run_consumer s11-ax-nonvend.mjs     r17-s11
run_consumer s12-monitor-loss.mjs   r17-s12
run_consumer s13-op-battery.mjs     r17-s13
run_consumer s14-recording.mjs      r17-s14
run_consumer s15-multi-instance.mjs r17-s15
run_repo     plan-b-gui.mjs         r17-planb
run_repo     plan-b-gui-r2.mjs      r17-planb-r2

echo "MATRIX DONE $(date '+%H:%M:%S')"
