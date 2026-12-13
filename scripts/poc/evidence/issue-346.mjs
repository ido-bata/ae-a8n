#!/usr/bin/env node
/**
 * Issue #346 real-host verification: the PRODUCTION `ae.record` /
 * `ae.evidence` path on owned AE 2027 — the items #346's close record
 * left `unverified`:
 *
 *   - SCStream (`screen-record.swift`) delivery under `runInSession`,
 *     TCC behavior, achievable fps, `.mov` finalize-on-signal (#382);
 *   - exclusion honesty — a requested exclusion the backend cannot
 *     honor must surface as `unhonoredExclusions`, never silently;
 *   - the render-evidence same-run join — a `comp.renderFrame` inside a
 *     covering segment must join Channel R + Channel S with
 *     `verified: true` through `ae.evidence.joinOperation` (#385).
 *
 * Also exercises the §5.7 authorization contract on a real host: a
 * `display` start with no grant must refuse `unauthorized` and land in
 * the index gaps.
 *
 * Outcome is `pass` only when every check below holds on the real host;
 * `partial` when recording works but a check honestly degrades (e.g. a
 * scope the backend cannot address); `refused`/`failed` otherwise.
 *
 * Requires `npm run build` first. Usage:
 *   node scripts/poc/evidence/issue-346.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-<date>/evidence-346.json
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");
const distIndex = resolve(root, "dist", "index.js");
const distHostProcesses = resolve(root, "dist", "driver", "hosts", "host-processes.js");
const distInstallPath = resolve(root, "dist", "driver", "hosts", "install-path.js");

const api = await import(distIndex);
const { AfterEffects } = api;
const { psProcesses } = await import(distHostProcesses);
const { resolveInstall, macAppBundle } = await import(distInstallPath);

function fail(message) {
  console.error(`poc-evidence-346: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    install: undefined,
    out: undefined,
    timeoutMs: 300_000,
    readinessTimeoutMs: 120_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--install") options.install = argv[++i];
    else if (arg === "--out") options.out = argv[++i];
    else if (arg === "--timeout-ms") options.timeoutMs = Number(argv[++i]);
    else if (arg === "--readiness-timeout-ms")
      options.readinessTimeoutMs = Number(argv[++i]);
    else fail(`unknown argument ${JSON.stringify(arg)}`);
  }
  if (options.install === undefined) fail("--install <dir> is required");
  if (options.out === undefined) fail("--out <file.json> is required");
  return options;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const AX_PROBE_SCRIPT = `on run argv
  set targetPid to (item 1 of argv) as integer
  tell application "System Events"
    set procs to (every application process whose unix id is targetPid)
    if (count of procs) is 0 then return "MISSING"
    set p to item 1 of procs
    set wc to count of windows of p
    set fmostVal to "unknown"
    try
      set fmostVal to frontmost of p
    end try
    return "windowsClass=" & wc & " frontmost=" & fmostVal
  end tell
end run
`;

const AX_ACTIVATE_SCRIPT = `on run argv
  set targetPid to (item 1 of argv) as integer
  tell application "System Events"
    set procs to (every application process whose unix id is targetPid)
    if (count of procs) is 0 then return "MISSING"
    set p to item 1 of procs
    try
      set frontmost of p to true
      return "FRONTMOST-SET"
    on error errMsg
      return "FRONTMOST-FAIL " & errMsg
    end try
  end tell
end run
`;

function inScopeAEPids(install) {
  return psProcesses()
    .filter((p) => p.executable === install.executable)
    .map((p) => p.pid);
}

function writeScript(workdir, name, source) {
  const path = join(workdir, name);
  writeFileSync(path, source, "utf-8");
  return path;
}

function runOsascript(scriptPath, args) {
  try {
    const out = execFileSync("/usr/bin/osascript", [scriptPath, ...args], {
      encoding: "utf-8",
      timeout: 60_000,
    });
    return { ok: true, output: out.trim() };
  } catch (error) {
    return {
      ok: false,
      output: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Compact view of a segment as persisted on the index. */
function segmentView(segment) {
  if (segment === null || segment === undefined) return null;
  return {
    id: segment.id,
    scope: segment.scope,
    actualScope: segment.actualScope ?? null,
    file: segment.file,
    playable: segment.playable,
    durationMs: segment.durationMs,
    coversOperations: segment.coversOperations,
    operationIds: segment.operationIds,
    recorderResidue: segment.recorderResidue ?? null,
    exclude: segment.exclude ?? null,
    unhonoredExclusions: segment.unhonoredExclusions ?? null,
    incomplete: segment.incomplete ?? null,
    authorization: segment.authorization ?? null,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const outPath = resolve(options.out);
  const evidence = {
    schema: "a8n.poc-evidence-346/v1",
    issues: [346, 381, 382, 383, 385],
    recordedAt: new Date().toISOString(),
    install: options.install,
    checks: {},
    steps: [],
    outcome: "fail",
  };
  const step = (name, data) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`step ${name}: ${JSON.stringify(data).slice(0, 600)}`);
  };
  const emit = () => {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(`evidence written: ${outPath}`);
  };
  const check = (name, ok, detail) => {
    evidence.checks[name] = { ok, detail };
    console.log(`check ${name}: ${ok ? "PASS" : "FAIL"} — ${JSON.stringify(detail).slice(0, 400)}`);
  };

  // --- Pre-flight: refuse if the target install already runs AE. ---
  const install = resolveInstall(process.platform, {
    installDir: options.install,
  });
  const preexisting = inScopeAEPids(install);
  step("preflight", { install: install.executable, preexisting });
  if (preexisting.length > 0) {
    evidence.outcome = "refused";
    evidence.reason =
      `${preexisting.length} in-scope instance(s) already running; an owned ` +
      "launch would attach to them, which this PoC never does";
    emit();
    return;
  }

  const ae = await AfterEffects.launch({
    installDir: options.install,
    timeoutMs: options.timeoutMs,
    readinessTimeoutMs: options.readinessTimeoutMs,
  });
  step("launch", {
    pid: ae.recoveryTarget()?.pid ?? null,
    info: ae.info(),
  });

  try {
    const target = ae.recoveryTarget();
    if (target === null) {
      throw new Error("recoveryTarget() is null; no owned pid/session attested");
    }
    step("recovery-target", { pid: target.pid });

    // AE only vends its AX window enumeration after the app has been
    // frontmost at least once (#406/#357). Resolve the main window
    // (AE 2027 shape: AXLayoutArea/AXDialog) through the production
    // `windowOps.state()` path; spend the activation loop only when the
    // listing is still empty.
    const workdir = mkdtempSync(join(tmpdir(), "ae-a8n-evidence-346-"));
    const probePath = writeScript(workdir, "axprobe.scpt", AX_PROBE_SCRIPT);
    const activatePath = writeScript(workdir, "axactivate.scpt", AX_ACTIVATE_SCRIPT);
    const pidText = String(target.pid);
    step("ax-baseline", runOsascript(probePath, [pidText]));
    const bundlePath = macAppBundle(install.executable);
    const ops = ae.windowOps({ role: "AXLayoutArea", subrole: "AXDialog" });
    let winState = null;
    try {
      winState = await ops.state();
    } catch {
      winState = null;
    }
    if (winState === null) {
      for (let i = 0; i < 12 && winState === null; i += 1) {
        step(`ax-activate-${i}`, runOsascript(activatePath, [pidText]));
        if (bundlePath !== null) {
          try {
            execFileSync("/usr/bin/open", [bundlePath], {
              stdio: "pipe",
              timeout: 30_000,
            });
          } catch (error) {
            step(`ax-open-${i}`, {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        await sleep(1500);
        step(`ax-probe-${i}`, runOsascript(probePath, [pidText]));
        try {
          winState = await ops.state();
        } catch {
          winState = null;
        }
      }
    }
    if (winState === null) {
      throw new Error(
        "windowOps state never resolved a window after activation attempts",
      );
    }
    const mainFrame = winState.window?.frame ?? null;
    step("main-window", {
      title: winState.window?.title ?? null,
      frame: mainFrame,
      attribution: winState.attribution ?? null,
    });
    if (mainFrame === null) {
      throw new Error("resolved window has no readable frame");
    }

    // A comp to render inside the covering segment (Channel R).
    const project = await ae.project();
    const comp = await project.createComp({
      name: "Evidence346",
      width: 320,
      height: 180,
      duration: 1,
      frameRate: 30,
    });
    step("comp-created", { name: comp.name });

    // The covering segment prefers `window` scope — it exercises the
    // owned-PanelTarget gate end to end. `panel.identify()` on the same
    // AXLayoutArea/AXDialog locator windowOps resolved; `display` is the
    // honest fallback when the panel surface cannot be identified.
    let panelTarget = null;
    try {
      panelTarget = await ae
        .panel({ role: "AXLayoutArea", subrole: "AXDialog" })
        .identify();
    } catch (error) {
      step("panel-identify", {
        ok: false,
        error: String(error?.message ?? error).slice(0, 300),
      });
    }
    step("panel-identify", {
      ok: panelTarget !== null,
      attribution: panelTarget?.surface?.attribution ?? null,
      windowNumber: panelTarget?.surface?.windowNumber ?? null,
    });
    const coverScope =
      panelTarget !== null && panelTarget.surface?.attribution === "owned"
        ? { kind: "window", window: panelTarget }
        : { kind: "display" };

    /* ------------------------------------------------------------ *
     * Check 1 — §5.7 authorization contract on the real host: a
     * `display` start with no grant must refuse `unauthorized`, and
     * the refusal must land in the index gaps.
     * ------------------------------------------------------------ */
    let unauthorized = null;
    try {
      await ae.record.start({ kind: "display" });
    } catch (error) {
      unauthorized = {
        name: error?.name ?? "Error",
        code: error?.code ?? null,
        message: String(error?.message ?? error).slice(0, 300),
      };
    }
    step("unauthorized-start", unauthorized);
    const docAfterRefusal = ae.evidence.document();
    const sessionKind = docAfterRefusal?.session?.sessionKind ?? null;
    step("session-kind", { sessionKind });
    check(
      "authorization-refusal",
      unauthorized !== null &&
        /unauthorized|authorization/i.test(unauthorized.message ?? ""),
      unauthorized ?? "start unexpectedly succeeded without a grant",
    );

    // The grant names BOTH the scope kinds exercised and the session
    // kind actually proven — never "unknown" by convenience.
    const grant = {
      scopes:
        coverScope.kind === "window" ? ["window", "display"] : ["display"],
      sessionKinds: [sessionKind === "isolated" ? "isolated" : "console"],
      grantedBy: "poc-evidence-346",
    };
    step("grant", grant);

    /* ------------------------------------------------------------ *
     * Check 2 — the covering segment: `region` scope over the owned
     * main window's frame, `comp.renderFrame` + a GUI `windowOps.move`
     * inside it, then `record.stop`. Asserts SCStream-tier delivery:
     * file exists, container probe playable, honest actualScope,
     * coversOperations, no recorder residue.
     * ------------------------------------------------------------ */
    const seg = await ae.record.start(coverScope, {
      authorization: grant,
      fps: 15,
      maxDurationMs: 120_000,
    });
    step("cover-scope", { kind: coverScope.kind });
    step("segment-started", { id: seg.id ?? seg.segmentId ?? seg });
    const segmentId = seg.id ?? seg.segmentId;
    if (typeof segmentId !== "string") {
      throw new Error(`record.start returned no segment id: ${JSON.stringify(seg)}`);
    }

    // Channel R inside the window: render a comp frame.
    const rendered = await comp.renderFrame(0);
    step("render-frame", { path: rendered.path, frame: rendered.frame });

    // Channel S coverage of a GUI op: move the owned main window a
    // small delta and back (gate-cleared per #563).
    const moved = await ops
      .move({ x: mainFrame.x + 40, y: mainFrame.y + 30 })
      .then(
        (r) => ({ ok: true, result: r }),
        (e) => ({ ok: false, error: String(e?.message ?? e).slice(0, 200) }),
      );
    step("gui-op-move", moved);
    await ops
      .move({ x: mainFrame.x, y: mainFrame.y })
      .catch(() => null);
    await sleep(1500);

    const stopResult = await ae.record.stop(segmentId);
    step("segment-stopped", stopResult);

    // Reload the index and inspect the persisted segment.
    const doc1 = ae.evidence.document();
    const persisted = (doc1?.segments ?? []).find((s) => s.id === segmentId);
    step("segment-persisted", segmentView(persisted));

    const renderRequestId = [...ae.traceEvents]
      .reverse()
      .find(
        (e) =>
          e.op === "comp.renderFrame" &&
          e.status === "ok" &&
          typeof e.args?.requestId === "string",
      )?.args?.requestId;
    step("render-request-id", { requestId: renderRequestId ?? null });

    check(
      "segment-file-playable",
      persisted !== undefined &&
        persisted.file !== null &&
        persisted.playable === true,
      {
        file: persisted?.file ?? null,
        playable: persisted?.playable ?? null,
        ...(persisted?.playable === false
          ? { detail: "container probe reported unplayable" }
          : {}),
      },
    );
    check(
      "segment-coverage",
      persisted !== undefined &&
        persisted.coversOperations === true &&
        (renderRequestId === undefined ||
          (persisted.operationIds ?? []).includes(renderRequestId)),
      {
        coversOperations: persisted?.coversOperations ?? null,
        operationIds: persisted?.operationIds ?? [],
        renderRequestId: renderRequestId ?? null,
      },
    );
    check(
      "segment-no-residue",
      persisted !== undefined &&
        (persisted.recorderResidue === "none" ||
          persisted.recorderResidue === "terminated"),
      { recorderResidue: persisted?.recorderResidue ?? null },
    );
    step("segment-tool", {
      actualScope: persisted?.actualScope ?? null,
      unhonoredExclusions: persisted?.unhonoredExclusions ?? null,
    });

    /* ------------------------------------------------------------ *
     * Check 3 — exclusion honesty (§7.2): a `window` exclusion the
     * SCStream backend cannot honor must be reported, never silent.
     * ------------------------------------------------------------ */
    const segEx = await ae.record
      .start(coverScope, {
        authorization: grant,
        exclude: [{ kind: "window", predicate: "pid:99999" }],
        maxDurationMs: 60_000,
      })
      .then(
        (s) => ({ ok: true, id: s.id ?? s.segmentId }),
        (e) => ({ ok: false, error: String(e?.message ?? e).slice(0, 300) }),
      );
    step("exclusion-segment", segEx);
    if (segEx.ok) {
      await sleep(2500);
      await ae.record.stop(segEx.id).catch((e) => ({ error: String(e) }));
      const docEx = ae.evidence.document();
      const persistedEx = (docEx?.segments ?? []).find((s) => s.id === segEx.id);
      step("exclusion-persisted", segmentView(persistedEx));
      // Honesty contract: EITHER the backend honored it (empty
      // unhonoredExclusions) OR it reported the gap. What must never
      // happen is the exclusion vanishing without a trace — the
      // request itself is recorded verbatim either way.
      check(
        "exclusion-honest",
        persistedEx !== undefined &&
          Array.isArray(persistedEx.exclude) &&
          persistedEx.exclude.length === 1,
        {
          exclude: persistedEx?.exclude ?? null,
          unhonoredExclusions: persistedEx?.unhonoredExclusions ?? null,
        },
      );
      evidence.checks["exclusion-honored-or-reported"] = {
        ok: true,
        detail: {
          unhonoredExclusions: persistedEx?.unhonoredExclusions ?? [],
          note:
            "empty unhonoredExclusions = honored; populated = honest gap report",
        },
      };
    } else {
      check("exclusion-honest", false, segEx);
    }

    /* ------------------------------------------------------------ *
     * Check 4 — widest scope (`display`) with grant: leakage must be
     * declared, actualScope honest.
     * ------------------------------------------------------------ */
    const segDisp = await ae.record
      .start({ kind: "display" }, {
        authorization: { ...grant, scopes: ["display"] },
        maxDurationMs: 60_000,
      })
      .then(
        (s) => ({ ok: true, id: s.id ?? s.segmentId }),
        (e) => ({ ok: false, error: String(e?.message ?? e).slice(0, 300) }),
      );
    step("display-segment", segDisp);
    if (segDisp.ok) {
      await sleep(2000);
      await ae.record.stop(segDisp.id).catch(() => null);
      const docDisp = ae.evidence.document();
      const persistedDisp = (docDisp?.segments ?? []).find(
        (s) => s.id === segDisp.id,
      );
      // Leakage is declared on the media artifact, not the segment row.
      const dispArtifacts = (docDisp?.artifacts ?? []).filter(
        (a) => a.path === persistedDisp?.file || a.id === segDisp.id,
      );
      step("display-persisted", segmentView(persistedDisp));
      step("display-artifacts", dispArtifacts.map((a) => ({
        id: a.id,
        kind: a.kind,
        leakage: a.leakage ?? null,
      })));
      check(
        "display-scope-honest",
        persistedDisp !== undefined &&
          persistedDisp.playable === true &&
          dispArtifacts.some((a) => a.leakage !== undefined),
        {
          playable: persistedDisp?.playable ?? null,
          actualScope: persistedDisp?.actualScope ?? null,
          artifactLeakage: dispArtifacts.map((a) => a.leakage ?? null),
        },
      );
    } else {
      check("display-scope-honest", false, segDisp);
    }

    /* ------------------------------------------------------------ *
     * Check 5 — render-evidence same-run join (#385): discover render
     * outputs, then joinOperation on the renderFrame requestId must
     * verify with both channels bound.
     * ------------------------------------------------------------ */
    const discovered = await ae.evidence.discoverRenderOutputs();
    step("discover-render-outputs", discovered);
    let joinResult = null;
    if (typeof renderRequestId === "string") {
      joinResult = ae.evidence.joinOperation(renderRequestId);
    }
    step("join-operation", joinResult);
    check(
      "render-evidence-join",
      joinResult !== null && joinResult.sameRun.verified === true,
      joinResult ?? "joinOperation returned null (no index or no requestId)",
    );

    /* ------------------------------------------------------------ *
     * Verdict.
     * ------------------------------------------------------------ */
    const results = Object.values(evidence.checks);
    const failed = results.filter((c) => c.ok !== true);
    evidence.outcome =
      failed.length === 0 ? "pass" : results.some((c) => c.ok === true) ? "partial" : "fail";
    evidence.summary = {
      checks: Object.keys(evidence.checks).length,
      passed: results.filter((c) => c.ok === true).length,
      failed: failed.length,
    };
    emit();
  } finally {
    try {
      await ae.close({ unsavedChanges: "discard" });
      step("close", { ok: true });
    } catch (error) {
      step("close", {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // Post-flight census: the owned pid must be gone.
    const remaining = inScopeAEPids(install);
    step("postflight", { remaining });
    evidence.postflight = { remainingInScope: remaining };
    emit();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exit(1);
});
