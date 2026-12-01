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
