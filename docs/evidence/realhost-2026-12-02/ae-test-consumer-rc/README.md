# ae-test consumer × ae-a8n RC — real-host verification (#511 / G5)

Date: 2026-12-02. Host: owned AE 2027 verify clone
(`~/.ae-a8n-verify/Adobe After Effects 2027`, `27.0x78` build 78),
launched and quit by the run itself (`cleanup.quit: true`).

## Candidates under test

- **ae-a8n**: `release-0-7-0` @ `428920e` (post-#585), `npm pack`
  tarball `ido-bata-ae-a8n-0.6.0.tgz`,
  sha256 `31619f559aa970374bcc3aaf3af9e902d87f989e0213e917d9df3f044759118a`.
  The `version` field still reads `0.6.0` — the 0.7.0 bump happens at
  release; the tarball content is the 0.7.0 train (verified: packed
  `dist/api/workspace.js` etc. present).
- **ae-test**: `release/1.3.0` @ `5c50ba8`, built from source
  (`tsc -p tsconfig.build.json`). Its pinned dep was swapped to the RC
  tarball via `npm install <tarball>` — the documented local experiment
  in `docs/dependency-on-ae-a8n.md` ("Trying an unpublished ae-a8n"),
  never committed. `@ido-bata/ae-test` was linked into `node_modules`
  so the spec's package-name import resolves to the worktree build.

## Run

`node dist/cli.js --config ae-test.rc-verify.config.json`
(`host: "real"`, `installDir` → verify clone, specs →
`examples/consumer/real-host/smoke.spec.mjs` — the repo's own
real-consumer lane).

| run | flags | result |
| --- | --- | --- |
| 1 | `--update-snapshots` | **pass**, 18.2 s — baseline recorded |
| 2 | (compare) | **pass**, 9.2 s — `toMatchSnapshot` compared against run-1 baseline |

Spec coverage (all through the public consumer API): untitled
`ae.project()` → `createComp` → `addTextLayer` → `comp.info()` →
`renderFrame` ×3 (before/applied/after) → `layer.effects.apply` →
`effect.parameters()`/`parameter().set/.get` by match name →
pixel-diff assertions (`toDifferFromFrame`) + snapshot + trace.jsonl +
render PNG artifacts. Report: `report-run2.json`; trace:
`trace-run2.jsonl`; baseline: `baseline-real-gaussian-blur.{png,sha256}`.

## What this proves / does not prove

- Proves: a real downstream consumer (ae-test's runner + spec DSL +
  assertions + artifacts) completes a representative development
  operation against real AE 2027 using only the normal public path of
  the fixed RC candidate — launch ownership, operation dispatch,
  render retrieval, pixel evidence, snapshot compare, clean teardown.
  Two consecutive runs (record + compare) — G5's "consumer が通常公開
  経路のみで代表操作を完了" at `verified on real host` level for this
  slice.
- Does not prove: the full ae-test suite, ae-devtools CLI/MCP/VSCode
  lanes, the operation-contract unification of #511 (that is the
  remaining implementation scope), or Windows (#500 lane).
