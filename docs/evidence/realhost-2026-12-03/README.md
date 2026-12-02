# Real-host evidence — 2026-12-03

Owned AE 2027 (`~/.ae-a8n-verify/` clone) on the `346` worktree
(`release-0-7-0` + this change). All runs launch their own instance and
close with `unsavedChanges: "discard"`; postflight census is clean.

## evidence-346*.json — GUI evidence recording / join e2e (#346)

`scripts/poc-evidence-346.mjs` drives the production `ae.record` /
`ae.evidence` surfaces end-to-end and checks the items #346's close
record left `unverified`:

- **§5.7 authorization on real host**: `record.start({kind:"display"})`
  with no grant refuses `RecordingError/unauthorized` and lands in the
  index gaps; the session kind resolves `console` honestly.
- **SCStream (`screen-record.swift`) delivery**: `window`/`display`
  scopes produce playable `.mov` segments (`playable: true`), honest
  `actualScope`, `recorderResidue: "none"`, fps/cpu stats in the
  receipt.
- **Exclusion honesty (§7.2)**: a `window` exclusion the tier cannot
  honor is recorded verbatim on the segment AND reported in
  `unhonoredExclusions` — never silent.
- **Wide-scope leakage**: `display` scope artifacts carry
  `leakage: "full-display"`.
- **Render-evidence same-run join (#385)**: a `comp.renderFrame` inside
  a covering segment joins Channel R (`render-frame` artifact) +
  Channel S (`screen-recording` segment) — `joinOperation(requestId)`
  returns `sameRun.verified: true`, `coverage: "both"`.

### Outcome: `pass` — `evidence-346-run4.json` (8/8 checks)

### Real-host defects this run found and fixed

The earlier runs in this directory are the honest crash→fix history:

1. **`evidence-346.json` / `-run2.json` — SCStream `desktopIndependentWindow`
   aborts on macOS 27** (`CGS_REQUIRE_INIT`, SIGABRT before any receipt
   past `starting`). Reproduced standalone against a live shareable
   window. Fix: `window` scope is always delivered as a region crop of
   the surface frame; `actualScope` reports `region` (requested ≠
   delivered stays explicit). The helper's `--scope window` mode remains
   for older macOS, marked UNVERIFIED.
2. **`evidence-346-run3.json` — evidence-index lost update**:
   `RecordingController`'s long-lived `GuiEvidenceIndex` instance
   clobbered render-frame bindings persisted mid-segment by the
   load-modify-save writers. Fix: `adoptDiskMerge` unions on-disk rows
   under the live writer's state before every controller save.
3. **`coversOperations: false` on GUI work**: `traceRowRequestId` read
   only `args.requestId`, but GUI ops carry the telemetry id at the top
   level — every GUI op inside a segment counted unbound. Fix: fall
   back to the top-level `requestId`.

Verification level: `verified on real host` for the macOS recording
lane (console session). Still `unverified`: `screencapture -V` fallback
tier, TCC prompting inside an *isolated* session, multi-display/Retina
fps and point→pixel scaling, and the entire Windows lane (#500).

## evidence-346-overhead.json — §11 overhead measurement (#346 AC)

`scripts/poc-evidence-overhead.mjs` measures recording's effect on the
operations it evidences, per spec §11:

- `window`-scope segment @30fps, 4s, owned AE main window: achievedFps
  **29.64** (ratio 0.988 vs requested 30), encodeCpu ≈**2.9%** of wall
  time, `droppedFrames` honestly `null` (SCStream receipt reports frame
  statuses as informational only).
- Concurrent-op latency, median of 12 samples each phase:
  `panel.measure` 137.4ms unrecorded vs 123.1ms recorded
  (**−14.2ms — noise**); `windowOps.move` round-trip 613.0ms vs
  616.6ms (**+3.6ms ≈ 0.6%**).
- Verdict: no measurable op-latency regression; frame-drop budget
  judged on fps ratio since `droppedFrames` is unreported. Segment
  playable, `coversOperations: true`, `recorderResidue: "none"`.

## evidence-346-stills.json — stills evidence binding (#346/#380)

`scripts/poc-evidence-stills.mjs` drives `panel().identify()` →
`panel().capture()` → `ae.evidence.document()`/`joinOperation()` on the
production surfaces. Outcome `pass` 6/6:

- `capture()` returned `kind: "original"`, `vehicle: "window"`
  (`screencapture -l <CGWindowID>`), real PNG 419 KB with sha256.
- Index gained a `screen-still` artifact (path/sha256/bytes/session
  pid+startIdentity/sessionKind/scope recorded) whose `operationIds`
  bind both the evidence envelope requestId and the capture operationId.
- `operations[]` row `panel.capture` with `coverage: "screen"` and
  `evidenceRefs` → the still; the evidence trace row carries
  `result.evidenceId` (its own `requestId` field stays null — the
  envelope id lives on the index row, correlation is via evidenceId).
- `joinOperation(envelopeRequestId)` returns the still on the screen
  channel; `sameRun.verified` is honestly `false` — only the
  render-channel check fails, correct for a non-render op.

Real-host flakes observed (both handled honestly by the harness):
- `attribution: "unmatched"` when the user's AE 2026 window sits at an
  identical frame — census twin ambiguity; resolved on retry /
  `windowNumber` locator.
- #406 non-vending AX shape (0 AX windows while census lists them) —
  recovered by the frontmost+`open` activation dance.
