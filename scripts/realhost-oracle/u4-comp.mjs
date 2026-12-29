#!/usr/bin/env node
/**
 * U4 disposable-comp scenario for the real-host acceptance lane (#682).
 *
 *   A  launch → app info + disposable comp via the public API →
 *      independent oracle readback (target-managed, not the bridge)
 *   B  same real path, response controlled past the deadline →
 *      TimeoutError/UNKNOWN retained, no resend, late result observed,
 *      oracle proves the mutation landed exactly once
 *   C  close → new session root → fresh launch → second disposable
 *      comp via the public API → oracle readback → clean close
 *
 * The controller never launches a host or dispatches observations locally.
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

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertOracleAdmission, OracleAdmissionError } from "./admission.mjs";
import { currentEpoch, observeAfterCompletion } from "./completion.mjs";
import { connectU4, monotonicMs, U4OperationError } from "./managed/execution.mjs";
import { judgeExpectedAddition, evaluateU4Legs, U4_REQUESTED_BUDGET_MS } from "./judge.mjs";

export async function runU4(argv) {
  const args = Object.create(null);
  for (let i = 0; i < argv.length; i += 2) {
    args[argv[i].replace(/^--/, "")] = argv[i + 1];
  }
  for (const required of ["package", "install-dir", "work-dir"]) {
    if (!args[required]) throw new OracleAdmissionError(`missing --${required}`);
  }
  const packagePath = resolve(args.package);
  const installDir = resolve(args["install-dir"]);
  const workDir = resolve(args["work-dir"]);
  const hostScriptPath = args["host-script"] === undefined ? null : resolve(args["host-script"]);
  mkdirSync(join(workDir, "oracle"), { recursive: true });

  let appPath = Object.hasOwn(args, "app-path") ? args["app-path"] ?? "" : undefined;
  if (appPath === undefined) {
    const candidates = readdirSync(installDir)
      .filter((name) => name.endsWith(".app") && /After Effects(?!.*Render)/.test(name))
      .map((name) => join(installDir, name));
    if (candidates.length !== 1) {
      throw new OracleAdmissionError(`cannot resolve the AE .app under ${installDir}: ${JSON.stringify(candidates)}`);
    }
    appPath = candidates[0];
  }

  if (appPath) appPath = resolve(appPath);
  const admission = assertOracleAdmission({ appPath });
  if (dirname(appPath) !== installDir) {
    throw new OracleAdmissionError("oracle admission refused: appPath must be directly under installDir");
  }
  const beginLeg = await connectU4();
  return runScenario({ packagePath, installDir, workDir, hostScriptPath, appPath, admission, beginLeg });
}

const COMP = { width: 64, height: 64, duration: 1, frameRate: 30 };
const LAUNCH_BUDGETS = Object.freeze({ timeoutMs: 30_000, readinessTimeoutMs: 180_000 });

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

async function runScenario({ packagePath, installDir, workDir, hostScriptPath, appPath, admission, beginLeg }) {
  const protocol = await import("./managed/protocol.mjs");
  const { TimeoutError } = protocol;
  const runId = `u4-${randomUUID()}`;
  const nameA = `${runId}-a`;
  const nameB = `${runId}-b`;
  const nameC = `${runId}-c`;
  const pkgJson = JSON.parse(readFileSync(join(packagePath, "package.json"), "utf8"));
  const packageTree = hashTree(packagePath);
  const hostScriptSha256 = hostScriptPath === null ? null : sha256File(hostScriptPath);
  const oracleScripts = Object.fromEntries(
    ["admission.mjs", "completion.mjs", "managed/execution.mjs", "probe.mjs", "managed/protocol.mjs", "judge.mjs", "u4-comp.mjs", "u4-extension.mjs"]
      .map((name) => [name, sha256File(join(HERE, name))]),
  );
  const candidate = createHash("sha256")
    .update(JSON.stringify([packageTree.sha256, hostScriptSha256, oracleScripts])).digest("hex");
  const scope = { runId, candidate, appPath, installDir, packagePath, hostScriptPath };
  const report = {
    schema: "ae-a8n.u4-oracle-report/v1",
    runId,
    startedAt: new Date().toISOString(),
    package: packagePath,
    packageVersion: pkgJson.version ?? null,
    artifacts: {
      packageTreeSha256: packageTree.sha256,
      packageFileCount: packageTree.fileCount,
      candidate,
      hostScriptSha256,
      oracleScripts,
    },
    appPath,
    installDir,
    hostScript: hostScriptPath,
    oracleChannel: "managed independent observation of app.project (outside bridge protocol)",
    admission,
    residualCaveat: "the manager's observation transport is not qualified; independent readback must bypass the bridge protocol",
    observationLimits: [
      "B waits passively for a matching completion before a single independent probe; response loss prohibits further scripts, including cleanup quit",
      "the oracle cannot observe intra-AE dispatch ordering or prove which request produced a mutation; exactly-once rests on run-unique names, pinned attributes, prior-snapshot absence, project-file identity when the project is saved, monotonic snapshot times, outbox results joined by requestId AND result-envelope id, the host-side execCount stamped by the scenario extension (persistence self-checked by u4.execProbe), and send-side dispatch artifacts (inbox envelope, staging entry, trace rows) correlated by requestId and session epoch",
      "the driver gate covers bridge calls only; a separate completion check guards the independent observation",
      "the U4 project is never saved, so `file` is empty on every snapshot and the project-file identity check is vacuous for this run — cross-project confusion is instead bounded by run-unique names, the full item-set diff and the single-instance launch discipline",
      "the target manager must bind observation to the live generation; an app path alone cannot disambiguate instances",
      "an item deleted and re-created with identical type, name and attributes inside one observation window is indistinguishable from no mutation",
      "controller wait bounds do not substitute for the target's independent stop and closure deadlines",
    ],
    legs: {},
  };

  const snapshots = [];
  let scriptUnresolved = false;
  let execution;
  const probe = async (label, deadline) => {
    scriptUnresolved = true;
    const snap = await execution.observe(label, deadline);
    scriptUnresolved = false;
    const entry = { ...snap, label };
    snapshots.push(entry);
    return entry;
  };
  // Snapshots recorded before `snap` — the stale-generation evidence a
  // judge may consult.
  const priorsOf = (snap) => snapshots.slice(0, snapshots.indexOf(snap));

  const countName = (snap, name) => snap.items.filter((item) => item.n === name).length;

  const leg = (id, data) => {
    report.legs[id] = { at: new Date().toISOString(), ...data };
    console.log(`[${id}] ${JSON.stringify(data).slice(0, 400)}`);
  };

  const outboxResults = (root) => {
    const outbox = join(root, "outbox");
    if (!existsSync(outbox)) return [];
    return readdirSync(outbox)
      .filter((f) => f.endsWith(".result.json"))
      .map((f) => {
        try {
          const parsed = JSON.parse(readFileSync(join(outbox, f), "utf8"));
          const result = typeof parsed.result === "object" && parsed.result !== null
            ? parsed.result : null;
          return {
            file: f,
            method: parsed.method ?? parsed.request?.method ?? null,
            requestId: parsed.requestId ?? parsed.request?.id ?? parsed.id ?? null,
            // The result envelope's own `id` and the host-side execution
            // counter the scenario extension stamps into `result` — the
            // joins a file-name match alone cannot prove (#682 re-audit).
            resultId: typeof parsed.id === "string" ? parsed.id : null,
            execCount: typeof result?.execCount === "number" ? result.execCount : null,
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

  const closeSession = async (legId) => {
    let result = null;
    let thrown = null;
    let closure = null;
    try {
      if (scriptUnresolved) throw new Error("cannot quit while a script is unresolved");
      result = await execution.execute("close", { unsavedChanges: "discard" });
      if (result?.quit !== true) throw new Error("quit unverified");
      closure = await execution.reconcile();
    } catch (error) {
      thrown = error;
    }
    const quitLoss = thrown?.quitLoss ?? thrown?.cause?.quitLoss ?? null;
    leg(legId, {
      closeOutcome: closure === null ? "unverified" : "closed",
      closeResult: {
        quit: result?.quit ?? null,
        ownership: result?.ownership?.kind ?? null,
        reason: result?.reason ?? null,
      },
      ...(thrown === null ? {} : {
        closeError: { name: thrown?.name, message: String(thrown?.message ?? thrown).slice(0, 300) },
        quitLoss,
      }),
      hostGoneAfterClose: closure !== null,
      ...(closure === null ? {} : { closure }),
    });
    if (thrown !== null) throw thrown;
  };

  try {
  // ---------- A ----------
    const rootA = join(workDir, "session-a");
    execution = beginLeg({ ...scope, leg: "A", sessionRoot: rootA });
    await execution.acquire();
    const launchA = await execution.execute("launch", LAUNCH_BUDGETS);
    leg("A.launch", { ownership: launchA.ownership, authority: execution.binding, driverEpoch: execution.driverEpoch });

    await execution.execute("project");
    const infoA = await execution.execute("project.info");
    leg("A.project.info", infoA);

    const s0 = await probe("s0-baseline");
    leg("A.oracle.baseline", { numItems: s0.numItems });

    await execution.execute("project.createComp", { name: nameA, ...COMP });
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
    if (hostScriptPath === null) {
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
        scriptUnresolved = true;
        const probeResult = await execution.execute("u4.execProbe");
        scriptUnresolved = false;
        execProbeCounts.push(probeResult?.execCount ?? null);
      }
      const execCounterVerified =
      execProbeCounts[0] === 1 && execProbeCounts[1] === 2;
      leg("B.execCounter", { counts: execProbeCounts, verified: execCounterVerified });
      if (!execCounterVerified) throw new Error("B execution counter unverified");
      // Dispatch-count evidence: result files already in the outbox before
      // the call are not this operation's; only files appearing inside the
      // leg window count toward exactly-once.
      const outboxBefore = new Set(outboxResults(rootA).map((p) => p.file));
      const epoch = currentEpoch(rootA);
      if (epoch !== execution.driverEpoch) throw new Error("B driver epoch not bound to the managed session");
      // Two clocks, both anchored at the call start (#682 re-audit): the
      // wall-clock epoch places outbox mtimes on the deadline axis, and the
      // monotonic clock measures the caller-visible receipt — reconstructing
      // the epoch after the return (`Date.now() - returnedMs`) let clock
      // adjustments and measurement order shift the origin.
      const bStartEpochMs = Date.now();
      const bStartMonoMs = monotonicMs();
      const bDeadline = bStartMonoMs + budgetMs;
      let bError = null;
      let bResult = null;
      scriptUnresolved = true;
      try {
        bResult = await execution.execute("u4.slowComp", {
          params: { name: nameB, ms: slowMs, ...COMP },
          timeoutMs: budgetMs,
        }, bDeadline);
      } catch (error) {
        bError = error;
      }
      const returnedMs = monotonicMs() - bStartMonoMs;
      const publicError = bError instanceof U4OperationError ? bError.cause : undefined;
      const receiptError = publicError ?? bError;
      leg("B.timeout.return", {
        returnedMs,
        budgetMs,
        slowMs,
        errorName: receiptError?.name ?? null,
        causeName: receiptError?.cause?.name ?? null,
        elapsedMs: receiptError?.cause?.elapsedMs ?? receiptError?.elapsedMs ?? null,
        result: bResult,
      });

      const timeout = publicError instanceof TimeoutError ? publicError : publicError?.cause;
      if (!(timeout instanceof TimeoutError) || timeout.method !== "u4.slowComp" ||
          timeout.requestId !== bError.requestId || !/^[\w-]+$/.test(timeout.requestId ?? "") ||
          !Number.isFinite(returnedMs) || returnedMs < 0 || returnedMs > budgetMs) {
        throw bError ?? new Error("B slow call did not return a typed timeout");
      }
      const pending = await execution.execute("pendingRequests");
      const pend = pending.map((p) => ({
        requestId: p.id,
        status: p.state,
      }));
      leg("B.pending", { pending: pend });
      // The timed-out request's own id: TimeoutError carries it, so the
      // late-result join is requestId → `${requestId}.result.json`, not
      // "any new file in the outbox"; only this request can release B.
      const timedOutRequestId = timeout.requestId;

      const s2 = await observeAfterCompletion({
        root: rootA, epoch, id: timedOutRequestId, name: nameB,
        pending, baseline: outboxBefore,
        deadline: Math.min(execution.scope.terminateAt, bStartMonoMs + slowMs + 15_000), protocol,
        now: monotonicMs,
        check: (deadline) => execution.check(deadline),
        observe: (deadline) => probe("s2-after-slow-comp-b", deadline),
      });
      const judgeB = judgeExpectedAddition({
        before: s1,
        after: s2,
        priorSnapshots: priorsOf(s1),
        expected: { name: nameB, kind: "comp", ...COMP },
      });
      const lateResults = outboxResults(rootA).filter((p) => !outboxBefore.has(p.file));
      const matchedResults = timedOutRequestId === null ? [] : lateResults.filter((p) =>
        p.requestId === timedOutRequestId || p.file === `${timedOutRequestId}.result.json`);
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
            const envelope = protocol.parseRequestEnvelope(JSON.parse(readFileSync(requestFile, "utf8")));
            sendSide.requestEnvelopeId = envelope.id;
            sendSide.requestMethod = envelope.method;
            sendSide.requestSessionId = envelope.session?.id ?? null;
            sendSide.requestParamName = typeof envelope.params.name === "string" ? envelope.params.name : null;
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
      const evidence = {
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
      };
      // Exactly-once needs BOTH halves: the oracle diff proves the mutation
      // landed once, and the outbox proves the timed-out request produced
      // exactly one late result — a final +1 diff alone cannot assert the
      // execution count, and unrelated results cannot masquerade as its
      // duplicate. The matched result must land strictly AFTER the budget
      // deadline, or it was not a late result at all.
      const lateConfirmed =
        matchedResults.length === 1 &&
        matchedResults[0].resultId === timedOutRequestId &&
        matchedResults[0].execCount === 1 &&
        matchedResults[0].landedAtMs !== null &&
        matchedResults[0].landedAtMs > bStartEpochMs + budgetMs;
      const dispatchConfirmed =
        sendSide.requestFileCount === 1 && sendSide.entryScriptCount === 1 && sendSide.traceRowCount === 1 &&
        sendSide.traceEpoch === epoch && sendSide.requestSessionId === epoch &&
        sendSide.requestEnvelopeId === timedOutRequestId &&
        sendSide.requestMethod === "u4.slowComp" && sendSide.requestParamName === nameB;
      if (judgeB.verdict !== "ok" || !lateConfirmed || !dispatchConfirmed) {
        leg("B.oracle.exactlyOnce", evidence);
        throw new Error(
          `B oracle refused: judge=${judgeB.verdict} (${judgeB.reasons.join("; ")}), ` +
          `timedOutRequestId=${timedOutRequestId}, matchedResults=${matchedResults.length}, ` +
          `lateConfirmed=${lateConfirmed}, dispatchConfirmed=${dispatchConfirmed}`,
        );
      }
      scriptUnresolved = true;
      let version;
      try {
        version = await execution.execute("version");
      } catch (error) {
        leg("B.oracle.exactlyOnce", evidence);
        throw error;
      }
      scriptUnresolved = false;
      const sessionStillUsable = typeof version === "string" && version.trim() !== "";
      leg("B.oracle.exactlyOnce", { ...evidence, sessionStillUsable, ...(sessionStillUsable ? { version } : {}) });
      if (!sessionStillUsable) throw new Error("B session version unproven");
    }

    // ---------- C ----------
    // #686 contract sync: an unverified close means zero C issuance — the
    // next job is never launched against a host whose exit was not proven.
    await closeSession("C.close-a");

    const rootC = join(workDir, "session-c");
    execution = beginLeg({ ...scope, leg: "C", sessionRoot: rootC });
    await execution.acquire();
    const launchC = await execution.execute("launch", LAUNCH_BUDGETS);
    leg("C.launch", { ownership: launchC.ownership, authority: execution.binding, driverEpoch: execution.driverEpoch });

    await execution.execute("project");
    const s3 = await probe("s3-fresh-baseline");
    leg("C.oracle.baseline", { numItems: s3.numItems });

    await execution.execute("project.createComp", { name: nameC, ...COMP });
    const s4 = await probe("s4-after-comp-c");
    const judgeC = judgeExpectedAddition({
      before: s3,
      after: s4,
      priorSnapshots: priorsOf(s3),
      expected: { name: nameC, kind: "comp", ...COMP },
    });
    leg("C.oracle.readback", { judge: judgeC.verdict, reasons: judgeC.reasons, nameCount: countName(s4, nameC) });
    if (judgeC.verdict !== "ok") throw new Error(`C oracle refused: ${judgeC.reasons.join("; ")}`);

    await closeSession("C.close-c");
  } catch (error) {
    report.error = { name: error?.name, message: String(error?.message ?? error).slice(0, 500) };
    console.error("FAILED:", report.error);
  } finally {
    if (execution !== undefined && !execution.closed) {
      report.cleanupPending = true;
      report.scriptUnresolved = scriptUnresolved;
      report.residualHostProcess = true;
      try {
        await execution.quarantine();
      } catch (error) {
        report.quarantineError = String(error?.message ?? error);
      }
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
    const out = join(workDir, "u4-report.json");
    writeFileSync(out, JSON.stringify(report, null, 2));
    console.log(`report -> ${out} (${report.verdict})`);
  }
  return report;
}

function isMain() {
  if (typeof import.meta.main === "boolean") return import.meta.main;
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    const report = await runU4(process.argv.slice(2));
    process.exitCode = report.verdict === "pass" ? 0 : 1;
  } catch (error) {
    console.error(`u4-comp: ${error?.message ?? error}`);
    process.exitCode = 2;
  }
}
