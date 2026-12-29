#!/usr/bin/env node
/**
 * U4 disposable-comp scenario for the real-host acceptance lane (#682).
 *
 *   A  launch → app info + disposable comp via the public API →
 *      independent oracle readback (DoScriptFile probe, not the bridge)
 *   B  same real path, response controlled past the deadline →
 *      TimeoutError/UNKNOWN retained, no resend, late result observed,
 *      oracle proves the mutation landed exactly once
 *   C  close → new session root → fresh launch → second disposable
 *      comp via the public API → oracle readback → clean close
 *
 * The oracle (`./probe.mjs` + `./judge.mjs`) observes `app.project`
 * through an AppleScript `DoScriptFile` evaluation that shares neither
 * the bridge's request ids, result files, queueing nor its in-AE
 * dispatcher. It is still the same AE process and the same Apple Event
 * family as the script-invocation transport — that residual is recorded
 * in the report, not hidden.
 *
 * macOS only. Usage:
 *
 *   node scripts/realhost-oracle/u4-comp.mjs \
 *     --package /path/to/installed/@ido-bata/ae-a8n \
 *     --install-dir "/path/to/Adobe After Effects 2027" \
 *     --work-dir /path/to/work \
 *     [--host-script /path/to/prebuilt-host.jsx] \
 *     [--app-path "/path/to/Adobe After Effects 2027.app"]
 *
 * `--host-script` is required for leg B (the `u4.slowComp` injection);
 * without it leg B reports `skipped` and the run is not a U4 pass.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertOracleAdmission, assertOracleQualification } from "./admission.mjs";
import { runProbe } from "./probe.mjs";
import { judgeExpectedAddition, evaluateU4Legs, U4_REQUESTED_BUDGET_MS } from "./judge.mjs";

const args = {};
for (let i = 2; i < process.argv.length; i += 2) {
  args[process.argv[i].replace(/^--/, "")] = process.argv[i + 1];
}
for (const required of ["package", "install-dir", "work-dir"]) {
  if (args[required] === undefined) {
    console.error(`missing --${required}`);
    process.exit(2);
  }
}

const PKG = args.package;
const INSTALL_DIR = args["install-dir"];
const WORK = args["work-dir"];
const HOST_SCRIPT = args["host-script"];

mkdirSync(WORK, { recursive: true });
const PROBE_DIR = join(WORK, "oracle");
mkdirSync(PROBE_DIR, { recursive: true });

// The .app the probe addresses: explicit --app-path wins, else the one
// After Effects bundle inside the install dir (never the Render Engine).
let APP_PATH = args["app-path"];
if (APP_PATH === undefined) {
  const candidates = readdirSync(INSTALL_DIR)
    .filter((name) => name.endsWith(".app") && /After Effects(?!.*Render)/.test(name))
    .map((name) => join(INSTALL_DIR, name));
  if (candidates.length !== 1) {
    console.error(`cannot resolve the AE .app under ${INSTALL_DIR}: ${JSON.stringify(candidates)}`);
    process.exit(2);
  }
  APP_PATH = candidates[0];
}

// Admission before anything that can reach a real host: package import,
// AfterEffects.launch, or a probe Apple Event. Unqualified, mismatched,
// or unauthorized runs stop here (#682 O-b). The env listing selects the
// target; the route gate decides qualification — an unqualified run
// performs zero launches and zero Apple Events even with a correct path.
let admission;
try {
  admission = assertOracleAdmission({ appPath: APP_PATH });
  await assertOracleQualification();
} catch (error) {
  console.error(`u4-comp: ${error.message}`);
  process.exit(2);
}

// Capability refusal comes after admission: an unauthorized or
// mismatched run is refused with the admission reason on every
// platform, before any platform-specific capability is even considered.
if (process.platform !== "darwin") {
  console.error("u4-comp: macOS only (probe uses osascript DoScriptFile)");
  process.exit(2);
}

const { AfterEffects } = await import(pathToFileURL(join(PKG, "dist/index.js")).href);

const runId = `u4${Date.now().toString(36)}`;
const nameA = `${runId}-a`;
const nameB = `${runId}-b`;
const nameC = `${runId}-c`;
const COMP = { width: 64, height: 64, duration: 1, frameRate: 30 };

const sha256File = (path) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

// Deterministic identity of a directory tree: sha256 over sorted
// "<relative-path>\0<sha256>\n" lines. node_modules is excluded — it is
// the consumer's dependency closure, not the artifact under test.
const hashTree = (dir) => {
  const lines = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.name === "node_modules") continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) lines.push(`${relative(dir, full)}\0${sha256File(full)}\n`);
    }
  };
  walk(dir);
  return { sha256: createHash("sha256").update(lines.join("")).digest("hex"), fileCount: lines.length };
};

const HERE = dirname(fileURLToPath(import.meta.url));
const pkgJson = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8"));
const packageTree = hashTree(PKG);

const report = {
  schema: "ae-a8n.u4-oracle-report/v1",
  runId,
  startedAt: new Date().toISOString(),
  package: PKG,
  packageVersion: pkgJson.version ?? null,
  artifacts: {
    packageTreeSha256: packageTree.sha256,
    packageFileCount: packageTree.fileCount,
    hostScriptSha256: HOST_SCRIPT !== undefined && existsSync(HOST_SCRIPT) ? sha256File(HOST_SCRIPT) : null,
    oracleScripts: Object.fromEntries(
      ["admission.mjs", "probe.mjs", "judge.mjs", "u4-comp.mjs", "u4-extension.mjs"]
        .filter((name) => existsSync(join(HERE, name)))
        .map((name) => [name, sha256File(join(HERE, name))]),
    ),
  },
  appPath: APP_PATH,
  installDir: INSTALL_DIR,
  hostScript: HOST_SCRIPT ?? null,
  oracleChannel: "osascript DoScriptFile → app.project dump (outside bridge protocol)",
  admission,
  residualCaveat:
    "probe shares the Apple Event family with the script-invocation transport; it does not share request ids, result files, queueing or the in-AE dispatcher",
  observationLimits: [
    "probe and bridge share the Apple Event family and the same AE process on the script-invocation transport; on the in-AE-dispatcher transport the send path is fully independent",
    "AE serializes script evaluation: a probe queues behind any in-AE work still running, so a snapshot can lag the mutation it is meant to observe",
    "the oracle cannot observe intra-AE dispatch ordering or prove which request produced a mutation; exactly-once rests on run-unique names, pinned attributes, prior-snapshot absence, project-file identity when the project is saved, monotonic snapshot times, outbox results joined by requestId AND result-envelope id, the host-side execCount stamped by the scenario extension (persistence self-checked by u4.execProbe), and send-side dispatch artifacts (inbox envelope, staging entry, trace rows) correlated by requestId and session epoch",
    "the same-generation timed-out dispatch gate (#693) bounds every post-timeout send inside this scenario — leg B's sessionStillUsable read exercises its wait-then-proceed path on a real host; the gate's own regression lives in test/ops/holds/timeout-hold.test.ts",
    "the U4 project is never saved, so `file` is empty on every snapshot and the project-file identity check is vacuous for this run — cross-project confusion is instead bounded by run-unique names, the full item-set diff and the single-instance launch discipline",
    "if a second instance of the same .app were already running, DoScriptFile could reach either; the scenario launches exactly one instance per leg and the user's other-version AE is a different bundle path, but same-app multi-instance is not excluded by the probe itself",
    "an item deleted and re-created with identical type, name and attributes inside one observation window is indistinguishable from no mutation",
    "every wait is finite: osascript timeout, probe timeoutMs, bounded leg poll loops",
  ],
  legs: {},
};

const snapshots = [];
const probe = async (label) => {
  const snap = await runProbe({ appPath: APP_PATH, workDir: PROBE_DIR });
  const entry = { label, ...snap };
  snapshots.push(entry);
  return entry;
};
// Snapshots recorded before `snap` — the stale-generation evidence a
// judge may consult. Peeks taken while a leg's own mutation could
// already have landed are after the leg boundary and never priors.
const priorsOf = (snap) => snapshots.slice(0, snapshots.indexOf(snap));

const countName = (snap, name) => snap.items.filter((item) => item.n === name).length;

const leg = (id, data) => {
  report.legs[id] = { at: new Date().toISOString(), ...data };
  console.log(`[${id}] ${JSON.stringify(data).slice(0, 400)}`);
};

const pendingFor = (root) => {
  const outbox = join(root, "outbox");
  if (!existsSync(outbox)) return [];
  return readdirSync(outbox)
    .filter((f) => f.endsWith(".result.json"))
    .map((f) => {
      try {
        const parsed = JSON.parse(readFileSync(join(outbox, f), "utf8"));
        const result =
          typeof parsed.result === "object" && parsed.result !== null
            ? parsed.result
            : null;
        return {
          file: f,
          method: parsed.method ?? parsed.request?.method ?? null,
          requestId: parsed.requestId ?? parsed.request?.id ?? parsed.id ?? null,
          // The result envelope's own `id` and the host-side execution
          // counter the scenario extension stamps into `result` — the
          // joins a file-name match alone cannot prove (#682 re-audit).
          resultId: typeof parsed.id === "string" ? parsed.id : null,
          execCount:
            result !== null && typeof result.execCount === "number"
              ? result.execCount
              : null,
          // Outbox publish is atomic; mtime is when the host-side result
          // landed — the B/C timeline join between dispatch and mutation.
          landedAtMs: Math.round(statSync(join(outbox, f)).mtimeMs),
        };
      } catch {
        return {
          file: f,
          method: null,
          requestId: null,
          resultId: null,
          execCount: null,
          landedAtMs: null,
        };
      }
    });
};

// Sessions the run opened, closed on every exit path — a failed leg
// must not leave a real After Effects running. Sessions whose quit was
// already attempted but never proven are in `quitUnverified`: the
// finally cleanup must NOT re-send that quit (#682 re-audit 1).
const openSessions = [];
const quitUnverified = new WeakSet();
const closeQuietly = async (ae) => {
  if (quitUnverified.has(ae)) return;
  try {
    await ae.close({ unsavedChanges: "discard" });
  } catch { /* already gone or never owned */ }
};

// OS-level census for the .app's main executable — independent of the
// bridge and of the probe (a DoScriptFile against a non-running app
// would LAUNCH it, so absence can never be probed that way). Used to
// verify host-gone when close() cannot prove it itself. The pgrep child
// itself is bounded: a wedged census resolves "not gone" rather than
// hanging the run (#682 re-audit 2).
const hostExecutable = join(APP_PATH, "Contents", "MacOS", "After Effects");
const CENSUS_TIMEOUT_MS = 10_000;
const hostGone = () =>
  new Promise((resolve) => {
    const child = spawn("pgrep", ["-f", hostExecutable], { stdio: "ignore" });
    const killer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch { /* already exited */ }
    }, CENSUS_TIMEOUT_MS);
    killer.unref();
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve(code === 1);
    });
    child.on("error", () => {
      clearTimeout(killer);
      resolve(false);
    });
  });

// close() can fail AFTER app.quit was already delivered: the host exits
// before the quit ack lands and supervision quarantines the session
// (#686, observed on real host in run6/run7). The driver now marks that
// shape with `quitLoss` — still an error, never a success.
//
// A resolved CloseResult is not proof either (#682 re-audit 1):
// `driver.stop` answers `quit:false` for a target mismatch, an unowned
// host or an already-closed session, and even `quit:true` is the
// driver's own claim. "closed" therefore requires ALL of: no throw,
// `result.quit === true`, and the independent OS census finding no host
// process. Anything less is `unverified` — recorded with its evidence
// (close result or error + quitLoss + census) and returning false so
// the caller issues zero next legs. A still-running unidentified host
// throws outright. Once a close was attempted without proof, the
// session joins `quitUnverified` and cleanup never re-sends the quit.
const closeSession = async (ae, legId) => {
  let result = null;
  let thrown = null;
  try {
    result = await ae.close({ unsavedChanges: "discard" });
  } catch (error) {
    thrown = error;
  }
  const quitLoss = thrown?.quitLoss ?? thrown?.cause?.quitLoss ?? null;
  const gone = await hostGone();
  const closed = thrown === null && result?.quit === true && gone === true;
  leg(legId, {
    closeOutcome: closed ? "closed" : "unverified",
    ...(thrown === null
      ? {
          closeResult: {
            quit: result?.quit ?? null,
            ownership: result?.ownership?.kind ?? null,
            reason: result?.reason ?? null,
          },
        }
      : {
          closeError: {
            name: thrown?.name,
            message: String(thrown?.message ?? thrown).slice(0, 300),
          },
          quitLoss,
        }),
    hostGoneAfterClose: gone,
  });
  if (closed) return true;
  quitUnverified.add(ae);
  if (!gone) {
    throw (
      thrown ??
      new Error(
        `close resolved but the host is still running (quit=${result?.quit ?? "?"})`,
      )
    );
  }
  return false;
};

try {
  // ---------- A ----------
  const rootA = join(WORK, "session-a");
  const aeA = await AfterEffects.launch({
    sessionRoot: rootA,
    installDir: INSTALL_DIR,
    hostScript: HOST_SCRIPT,
    ...(HOST_SCRIPT === undefined ? {} : { authorization: { extensionMethods: true } }),
    timeoutMs: 30_000,
    readinessTimeoutMs: 180_000,
  });
  openSessions.push(aeA);

  // Ownership is a precondition for every operation (#682 re-audit 1):
  // an unowned session is never operated on — stop before the first call.
  const ownershipA = aeA.ownership()?.kind ?? null;
  leg("A.launch", { ownership: ownershipA });
  if (ownershipA !== "owned") {
    throw new Error(`A launch did not establish ownership (${ownershipA}) — refusing to operate`);
  }

  const projectA = await aeA.project();
  const infoA = await projectA.info();
  leg("A.project.info", infoA);

  const s0 = await probe("s0-baseline");
  leg("A.oracle.baseline", { numItems: s0.numItems });

  await projectA.createComp({ name: nameA, ...COMP });
  const s1 = await probe("s1-after-comp-a");
  const judgeA = judgeExpectedAddition({
    before: s0,
    after: s1,
    priorSnapshots: priorsOf(s0),
    expected: { name: nameA, kind: "comp", ...COMP },
  });
  leg("A.oracle.readback", { judge: judgeA.verdict, reasons: judgeA.reasons, nameCount: countName(s1, nameA) });
  if (judgeA.verdict !== "ok") throw new Error(`A oracle refused: ${judgeA.reasons.join("; ")}`);

  // ---------- B ----------
  if (HOST_SCRIPT === undefined) {
    leg("B", { verdict: "skipped", reason: "no --host-script: u4.slowComp injection unavailable" });
  } else {
    const slowMs = 20_000;
    const budgetMs = U4_REQUESTED_BUDGET_MS;
    // Execution-counter self-check (#682 re-audit): `u4.slowComp`'s
    // execCount is only exactly-once evidence if `$.global` actually
    // persists inside this AE session. Two side-effect-free probes must
    // answer 1 then 2; anything else leaves the counter unproven and the
    // judge refuses the leg. Their result files land before the outbox
    // baseline below, so they never count as this operation's results.
    const execProbeCounts = [];
    for (let i = 0; i < 2; i += 1) {
      try {
        const probeResult = await aeA.call("u4.execProbe", {});
        execProbeCounts.push(probeResult?.execCount ?? null);
      } catch {
        execProbeCounts.push(null);
      }
    }
    const execCounterVerified =
      execProbeCounts[0] === 1 && execProbeCounts[1] === 2;
    leg("B.execCounter", { counts: execProbeCounts, verified: execCounterVerified });
    // Dispatch-count evidence: result files already in the outbox before
    // the call are not this operation's; only files appearing inside the
    // leg window count toward exactly-once.
    const outboxBefore = new Set(pendingFor(rootA).map((p) => p.file));
    // Two clocks, both anchored at the call start (#682 re-audit): the
    // wall-clock epoch places outbox mtimes on the deadline axis, and the
    // monotonic clock measures the caller-visible receipt — reconstructing
    // the epoch after the return (`Date.now() - returnedMs`) let clock
    // adjustments and measurement order shift the origin.
    const bStartEpochMs = Date.now();
    const bStartMonoMs = performance.now();
    let bError = null;
    let bResult = null;
    try {
      bResult = await aeA.call(
        "u4.slowComp",
        { name: nameB, ms: slowMs, ...COMP },
        { timeoutMs: budgetMs },
      );
    } catch (error) {
      bError = error;
    }
    const returnedMs = Math.round(performance.now() - bStartMonoMs);
    leg("B.timeout.return", {
      returnedMs,
      budgetMs,
      slowMs,
      errorName: bError?.name ?? null,
      causeName: bError?.cause?.name ?? null,
      elapsedMs: bError?.cause?.elapsedMs ?? bError?.elapsedMs ?? null,
      result: bResult,
    });

    const pend = aeA.pendingRequests().map((p) => ({
      requestId: p.requestId ?? p.id ?? null,
      status: p.status ?? p.state ?? null,
    }));
    leg("B.pending", { pending: pend });
    // The timed-out request's own id: TimeoutError carries it, so the
    // late-result join is requestId → `${requestId}.result.json`, not
    // "any new file in the outbox" — unrelated bridge results (version
    // probes, pendingRequests polls) legitimately land in the same
    // window and must not count as duplicates of THIS operation.
    const timedOutRequestId =
      bError?.cause?.requestId ?? bError?.requestId ?? null;

    // Give the in-AE work its full duration plus margin, then observe.
    const waitUntil = Date.now() + slowMs + 15_000;
    while (Date.now() < waitUntil && countName(s1, nameB) === 0) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const peek = await runProbe({ appPath: APP_PATH, workDir: PROBE_DIR });
        snapshots.push({ label: "b-peek", ...peek });
        if (countName(peek, nameB) > 0) break;
      } catch { /* AE busy — probe queues behind the running script */ }
    }
    const s2 = await probe("s2-after-slow-comp-b");
    const judgeB = judgeExpectedAddition({
      before: s1,
      after: s2,
      priorSnapshots: priorsOf(s1),
      expected: { name: nameB, kind: "comp", ...COMP },
    });
    const allResults = pendingFor(rootA);
    const lateResults = allResults.filter((p) => !outboxBefore.has(p.file));
    const matchedResults =
      timedOutRequestId === null
        ? []
        : lateResults.filter(
            (p) =>
              p.requestId === timedOutRequestId ||
              p.file === `${timedOutRequestId}.result.json`,
          );
    // Send-side dispatch evidence for the timed-out request (#682
    // re-audit): a matched result file count of 1 cannot exclude a
    // same-id redelivery, so the durable artifacts of THIS dispatch are
    // correlated instead — the inbox request envelope (id / method /
    // session marker / target params), the staging entry script, and the
    // trace rows carrying this requestId. The trace `epoch` must equal
    // the envelope's session marker: both are the driver's session id,
    // so the join proves the dispatch belonged to this session
    // generation, not a stale one. Anything unreadable stays null and
    // the judge treats it as unproven.
    const sendSide = {
      requestFileCount: 0,
      entryScriptCount: 0,
      traceRowCount: 0,
      traceEpoch: null,
      requestEnvelopeId: null,
      requestMethod: null,
      requestSessionId: null,
      requestParamName: null,
    };
    if (timedOutRequestId !== null) {
      const requestFile = join(rootA, "inbox", `${timedOutRequestId}.request.json`);
      const entryFile = join(rootA, "staging", `${timedOutRequestId}.entry.jsx`);
      sendSide.requestFileCount = existsSync(requestFile) ? 1 : 0;
      sendSide.entryScriptCount = existsSync(entryFile) ? 1 : 0;
      if (sendSide.requestFileCount === 1) {
        try {
          const envelope = JSON.parse(readFileSync(requestFile, "utf8"));
          sendSide.requestEnvelopeId =
            typeof envelope.id === "string" ? envelope.id : null;
          sendSide.requestMethod =
            typeof envelope.method === "string" ? envelope.method : null;
          sendSide.requestSessionId =
            typeof envelope.session?.id === "string" ? envelope.session.id : null;
          sendSide.requestParamName =
            typeof envelope.params?.name === "string" ? envelope.params.name : null;
        } catch { /* unreadable envelope — fields stay null, unproven */ }
      }
      const tracePath = join(rootA, "trace.jsonl");
      if (existsSync(tracePath)) {
        const rows = readFileSync(tracePath, "utf8")
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => {
            try {
              return JSON.parse(line);
            } catch {
              return null;
            }
          })
          .filter((event) => event?.requestId === timedOutRequestId);
        sendSide.traceRowCount = rows.length;
        if (rows.length === 1) {
          sendSide.traceEpoch = typeof rows[0].epoch === "string" ? rows[0].epoch : null;
        }
      }
    }
    // B timeline: dispatch → budget deadline → host-side late result
    // landing → caller-visible return. `bStartEpochMs` was captured at
    // the call start, so `landedAtMs - bStartEpochMs - budgetMs` places
    // the result strictly after the deadline on the same wall clock.
    // Note the result may land BEFORE the caller-visible return: the
    // driver waits out its recovery grace for a pending result, so
    // "late" means after the budget deadline, not after the return.
    leg("B.oracle.exactlyOnce", {
      judge: judgeB.verdict,
      reasons: judgeB.reasons,
      nameCount: countName(s2, nameB),
      priorOutboxCount: outboxBefore.size,
      newResultCount: lateResults.length,
      timedOutRequestId,
      matchedResultFiles: matchedResults.map((p) => p.file),
      matchedResultEnvelopeIds: matchedResults.map((p) => p.resultId),
      matchedResultExecCounts: matchedResults.map((p) => p.execCount),
      matchedResultLandedAtMs: matchedResults.map((p) => p.landedAtMs),
      matchedResultLandedAfterDeadlineMs: matchedResults.map((p) =>
        p.landedAtMs === null ? null : p.landedAtMs - bStartEpochMs - budgetMs,
      ),
      execCounterVerified,
      sendSide,
      unrelatedNewResults: lateResults.length - matchedResults.length,
      pending: pend,
      sessionStillUsable: await aeA.version().then(() => true).catch(() => false),
    });
    // Exactly-once needs BOTH halves: the oracle diff proves the mutation
    // landed once, and the outbox proves the timed-out request produced
    // exactly one late result — a final +1 diff alone cannot assert the
    // execution count, and unrelated results cannot masquerade as its
    // duplicate. The matched result must land strictly AFTER the budget
    // deadline, or it was not a late result at all.
    const lateConfirmed =
      matchedResults.length === 1 &&
      matchedResults[0].landedAtMs !== null &&
      matchedResults[0].landedAtMs > bStartEpochMs + budgetMs;
    // The caller-visible receipt is part of the verdict (#687, #682
    // re-audit 2): the fixed requested budget, no slack — recovery grace
    // and diagnostics are never billed to the caller, and any overage
    // fails. The judge re-checks the same rule on the recorded leg.
    const receiptOk =
      Number.isFinite(returnedMs) && returnedMs >= 0 && returnedMs <= budgetMs;
    if (
      judgeB.verdict !== "ok" ||
      timedOutRequestId === null ||
      !lateConfirmed ||
      !receiptOk
    ) {
      throw new Error(
        `B oracle refused: judge=${judgeB.verdict} (${judgeB.reasons.join("; ")}), ` +
          `timedOutRequestId=${timedOutRequestId}, matchedResults=${matchedResults.length}, ` +
          `lateConfirmed=${lateConfirmed}, returnedMs=${returnedMs} (budget ${budgetMs})`,
      );
    }
  }

  // ---------- C ----------
  // #686 contract sync: an unverified close means zero C issuance — the
  // next job is never launched against a host whose exit was not proven.
  const closedA = await closeSession(aeA, "C.close-a");
  openSessions.splice(openSessions.indexOf(aeA), 1);
  if (!closedA) {
    throw new Error("C.close-a unverified: refusing to issue the C leg");
  }

  const rootC = join(WORK, "session-c");
  const aeC = await AfterEffects.launch({
    sessionRoot: rootC,
    installDir: INSTALL_DIR,
    hostScript: HOST_SCRIPT,
    ...(HOST_SCRIPT === undefined ? {} : { authorization: { extensionMethods: true } }),
    timeoutMs: 30_000,
    readinessTimeoutMs: 180_000,
  });
  leg("C.launch", { ownership: aeC.ownership()?.kind ?? null });
  openSessions.push(aeC);
  const ownershipC = aeC.ownership()?.kind ?? null;
  if (ownershipC !== "owned") {
    throw new Error(`C launch did not establish ownership (${ownershipC}) — refusing to operate`);
  }

  const projectC = await aeC.project();
  const s3 = await probe("s3-fresh-baseline");
  leg("C.oracle.baseline", { numItems: s3.numItems });

  await projectC.createComp({ name: nameC, ...COMP });
  const s4 = await probe("s4-after-comp-c");
  const judgeC = judgeExpectedAddition({
    before: s3,
    after: s4,
    priorSnapshots: priorsOf(s3),
    expected: { name: nameC, kind: "comp", ...COMP },
  });
  leg("C.oracle.readback", { judge: judgeC.verdict, reasons: judgeC.reasons, nameCount: countName(s4, nameC) });
  if (judgeC.verdict !== "ok") throw new Error(`C oracle refused: ${judgeC.reasons.join("; ")}`);

  const closedC = await closeSession(aeC, "C.close-c");
  openSessions.splice(openSessions.indexOf(aeC), 1);
  if (!closedC) {
    throw new Error("C.close-c unverified: the final close is unknown, no pass");
  }
} catch (error) {
  report.error = { name: error?.name, message: String(error?.message ?? error).slice(0, 500) };
  console.error("FAILED:", report.error);
} finally {
  for (const ae of openSessions.splice(0)) {
    await closeQuietly(ae);
  }
  // Honest residual disclosure: if any session could not prove its host
  // gone, say so in the report rather than killing an unidentified
  // process or claiming a clean exit. The bounded census resolves
  // "not gone" on spawn failure or timeout — never hangs the run.
  if (!(await hostGone())) {
    report.residualHostProcess = true;
  }
  // The verdict is computed from the recorded legs AND the run context
  // — a recorded error or a residual host process fails the run even
  // when every leg passed (#682 re-audit 2). The same pure evaluator
  // re-judges a saved report identically.
  const evaluation = evaluateU4Legs(report.legs, {
    error: report.error,
    residualHostProcess: report.residualHostProcess === true,
  });
  report.verdict = evaluation.verdict;
  if (evaluation.failures.length > 0) {
    report.verdictFailures = evaluation.failures;
  }
  report.endedAt = new Date().toISOString();
  report.snapshots = snapshots.map((s) => ({
    label: s.label,
    capturedAtMs: s.capturedAtMs,
    receivedAtMs: s.receivedAtMs,
    numItems: s.numItems,
    items: s.items,
  }));
  const out = join(WORK, "u4-report.json");
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`report -> ${out} (${report.verdict})`);
  // The CLI's exit status is the report's verdict — never a silent 0 on
  // a failed run (#682 re-audit 2).
  process.exitCode = report.verdict === "pass" ? 0 : 1;
}
