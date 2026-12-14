/**
 * The dispatcher consumer acceptance harness (#148): install the packed
 * candidate into a clean project and drive the in-AE dispatcher path the
 * way ae-test and Aulymo will — static extension calls, project editing,
 * rendering, authorization refusal, instance pinning, reconnect, and safe
 * shutdown.
 *
 * `scripts/check/consumer-smoke.js` proves the package surface and a
 * read-only launch. This script proves the *dispatcher* contract end to
 * end, in two explicitly separated lanes:
 *
 *   - `fake` lane (always runs, no After Effects needed): the packed
 *     `@ido-bata/ae-a8n/testing` fake host plays the AE peer. The real
 *     `host/a8n.js` dispatcher code runs unmodified inside it, the
 *     channel files are real, and every scenario below executes. Evidence:
 *     `fake/mock only` — never report it as real-host verification.
 *   - `real` lane (opt-in, human activation required): the same scenarios
 *     against a real After Effects. The probe prepares the channel — staging
 *     the consumer extension host script built by the packed CLI — prints
 *     the `activate.jsx` path, and waits for a human to run it via
 *     File > Scripts > Run Script File. No heartbeat within the wait
 *     budget is `blocked`, not a pass.
 *
 * Channel lifecycle (#155): the real lane's channel is the unit that binds
 * human activation to consumer operations — the `activate.jsx` a human runs
 * and the `AfterEffects.launch` the probe performs must name the same
 * channelDir and the same staged host script. By default the lane uses a
 * fresh temporary channel per run; `--channel-dir <abs>` reuses a durable
 * one instead, which is what makes re-runs work: `prepare()` is idempotent
 * (the channel token is created once), so a dispatcher activated earlier
 * keeps answering and a second activation is never needed. `--prepare-only`
 * stops after staging and printing the activation instructions, so the
 * human can activate before the scenario run. A channel that already has a
 * fresh heartbeat is reused as-is — the lane never asks for a second
 * activation on it. The staged host script lives inside the channel
 * (`a8n.js`), so what After Effects runs is fixed at `prepare()` time;
 * rebuilding the fixture later does not change a running dispatcher.
 * Cleanup is the operator's: remove the channel directory when done
 * (`rm -rf <channelDir>`); the default temporary channel is left for the OS
 * tmp cleaner. Point `--channel-dir` at a dedicated directory — never at a
 * channel another consumer uses — because the lane connects to whatever
 * dispatcher answers there (the extension-set check still refuses a
 * dispatcher running different staged bytes, and `--install-dir` refuses a
 * different AE version).
 *
 * Project cleanup on the real lane is fixture-scoped and honest: an
 * attached session never quits AE and `unsavedChanges:"discard"` only
 * applies to a quit this session would perform, so it does NOT revert
 * project edits. Before closing, the lane verifies the open project is
 * provably the `--project` fixture and only then reopens it with
 * `unsavedChanges:"discard"` — dropping the in-memory edits without writing
 * the file. If the open project is anything else, nothing is discarded and
 * the leftover is reported in `A8N_RESULT`.
 *
 * Result contract: every probe prints a final `A8N_RESULT <json>` line and
 * exits 0 (pass / prepared / skipped), 1 (a scenario failed) or 3 (blocked —
 * no heartbeat inside the wait budget). The wrapper prints one
 * `A8N_RESULT {"fake":…,"real":…}` on every terminal path — including
 * harness-level failures, where the affected lane reads "fail" or
 * "unknown" — and exits 3 when the real lane is blocked. Exit code 0
 * therefore never means "real-host verified" on its own: `real:"skipped"`
 * and `real:"blocked"` are explicit in the JSON, and only `real:"pass"` is
 * real-host evidence.
 *
 * The extension fixture is a consumer-side module built by the packed CLI
 * (`ae-a8n extension build`), exactly as a downstream consumer would.
 *
 * Usage:
 *   node scripts/check/dispatcher-acceptance.js [--project <abs .aep>]
 *         [--channel-dir <abs dir>] [--install-dir <abs dir>]
 *         [--ae-version <v>] [--prepare-only]
 *
 * `--project` is required for the real lane: editing and rendering need an
 * explicit disposable fixture project, never whatever happens to be open.
 * `--install-dir` pins the AE *version* the lane accepts answers from: the
 * dispatcher transport never launches or owns an AE process, so the check
 * compares the answering heartbeat's `aeVersion` against the version
 * derived from the named install — at the precision the heartbeat
 * reports, so a patch-level difference is refused whenever `app.version`
 * carries one — and refuses a mismatch. It is a
 * version pin, not executable identity — the heartbeat carries no pid or
 * install path, so same-version installs cannot be told apart. With
 * several versions installed, pass it explicitly and run activate.jsx
 * inside that same install. Where the version cannot be derived from an
 * install dir (non-macOS), `--ae-version <v>` pins it explicitly instead;
 * the two flags are alternatives, never combined.
 * `A8N_ACCEPTANCE_SKIP_REAL=1` skips the real lane entirely;
 * `A8N_ACCEPTANCE_WAIT_MS` bounds the human-activation wait (default 10 min).
 * Neither can manufacture a pass.
 */

import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { npmCommand } from "../npm-cli.js";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const args = process.argv.slice(2);
let projectPath = null;
let channelDir = null;
let installDir = null;
let aeVersion = null;
let prepareOnly = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--project") {
    projectPath = args[i + 1];
    i += 1;
  } else if (args[i] === "--channel-dir") {
    channelDir = args[i + 1];
    i += 1;
  } else if (args[i] === "--install-dir") {
    installDir = args[i + 1];
    i += 1;
  } else if (args[i] === "--ae-version") {
    aeVersion = args[i + 1];
    i += 1;
  } else if (args[i] === "--prepare-only") {
    prepareOnly = true;
  } else {
    console.error(
      `::error::unknown argument ${args[i]}; usage: node scripts/check/dispatcher-acceptance.js [--project <path>] [--channel-dir <dir>] [--install-dir <dir>] [--ae-version <v>] [--prepare-only]`,
    );
    process.exit(1);
  }
}
if (projectPath !== null && !isAbsolute(projectPath)) {
  console.error("::error::--project must be an absolute path");
  process.exit(1);
}
if (channelDir !== null && !isAbsolute(channelDir)) {
  console.error("::error::--channel-dir must be an absolute path");
  process.exit(1);
}
if (installDir !== null && !isAbsolute(installDir)) {
  console.error("::error::--install-dir must be an absolute path");
  process.exit(1);
}
if (aeVersion !== null && (typeof aeVersion !== "string" || aeVersion.length === 0)) {
  console.error("::error::--ae-version needs a non-empty version, e.g. 26.5");
  process.exit(1);
}
if (installDir !== null && aeVersion !== null) {
  console.error("::error::--install-dir and --ae-version are alternative pins; pass one");
  process.exit(1);
}

function run(command, cmdArgs, options = {}) {
  return execFileSync(command, cmdArgs, { encoding: "utf-8", ...options });
}

/* The lane verdicts the wrapper reports: "pass" | "fail" | "blocked" |
 * "prepared" | "skipped" | "unknown". Only "pass" is real-host evidence;
 * the final A8N_RESULT line is the machine-readable contract callers must
 * read — exit code 0 alone never means the real lane was verified. */
const EXPECTED_PROBE_EXIT = { pass: 0, prepared: 0, skipped: 0, blocked: 3, fail: 1 };

let fakeStatus = "unknown";
let realStatus = "skipped";
let harnessFailed = false;
let workdir = null;
let tarball = null;

try {
  const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf-8"));

  console.log(`packing ${manifest.name}@${manifest.version}…`);
  // Same rule as scripts/check/consumer-smoke.js: npm runs as `node <npm-cli.js>`,
  // never through a shell (scripts/npm-cli.js).
  const npm = npmCommand();
  const tarballName = run(npm.command, [...npm.args, "pack", "--silent"], { cwd: PACKAGE_ROOT })
    .trim()
    .split("\n")
    .at(-1);
  tarball = join(PACKAGE_ROOT, tarballName);

  workdir = mkdtempSync(join(tmpdir(), "a8n-dispatcher-acceptance-"));
  writeFileSync(
    join(workdir, "package.json"),
    `${JSON.stringify({ name: "dispatcher-acceptance", private: true, type: "module" }, null, 2)}\n`,
    "utf-8",
  );
  run(npm.command, [...npm.args, "install", "--silent", tarball], { cwd: workdir });

  // --- The consumer-side extension fixture and the probe. --------------

  writeFileSync(
    join(workdir, "extension.mjs"),
    `// Consumer-side static extension fixture (#148 T3). A real consumer
// ships a module like this and builds it with \`ae-a8n extension build\`.
export default {
  name: "dispatcher-acceptance-fixture",
  version: "1.0.0",
  methods: [
    {
      name: "acceptance.ping",
      source:
        "function (params) { var v = params === undefined ? 0 : params.value; return v * 2; }",
    },
  ],
};
`,
    "utf-8",
  );

  // Build the effective host script through the packed CLI — the same
  // command a consumer runs — so the probe exercises staged-extension
  // activation, not a source-checkout shortcut.
  const cliJs = join(workdir, "node_modules", manifest.name, "dist", "cli.js");
  const hostScriptPath = join(workdir, "a8n-acceptance-host.jsx");
  run(process.execPath, [
    cliJs,
    "extension",
    "build",
    "--extension",
    join(workdir, "extension.mjs"),
    "--out",
    hostScriptPath,
  ]);
  console.log(`extension host built: ${hostScriptPath}`);

  const probePath = join(workdir, "acceptance.mjs");
  writeFileSync(
    probePath,
    `
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setInterval, clearInterval } from "node:timers";

import {
  AfterEffects,
  DispatcherTransport,
  HostNotOwnedError,
  TimeoutError,
} from ${JSON.stringify(manifest.name)};
import {
  FakeApplication,
  createDefaultComp,
  createFakeGlobals,
  runHostScript,
} from ${JSON.stringify(`${manifest.name}/testing`)};

const HOST_SCRIPT = ${JSON.stringify(hostScriptPath)};
const VERSION = ${JSON.stringify(manifest.version)};
const PROJECT = ${JSON.stringify(projectPath)};
const CHANNEL_DIR = ${JSON.stringify(channelDir)};
const INSTALL_DIR = ${JSON.stringify(installDir)};
const AE_VERSION = ${JSON.stringify(aeVersion)};
const PREPARE_ONLY = ${JSON.stringify(prepareOnly)};
const WAIT_MS = Number(process.env.A8N_ACCEPTANCE_WAIT_MS ?? 600000);

/* The fake lane's dispatcher heartbeat is rewritten by a timer inside
 * THIS process — unlike a real AE-hosted dispatcher, whose heartbeat is
 * written by AE's own idle ticks and cannot be starved by consumer-side
 * work. When exactly one After Effects app instance exists in the OS
 * census, session supervision attributes it and its monitor runs
 * synchronous Accessibility queries that can hold this event loop well
 * past the production 10s freshness budget (#472: observed on RC
 * attempt-5, where a busy foreign AE stalled the fake tick until the
 * isolation-check launch read "no fresh state.json"). The fake lane
 * therefore gives its transports an explicit, larger budget; the real
 * lane keeps the default because its heartbeat never depends on this
 * process. */
const IN_PROCESS_PEER_HEARTBEAT_STALE_MS = 120_000;

const results = [];
let failures = 0;
let scenario = null;
async function check(name, fn) {
  try {
    await fn();
    results.push("ok   " + name);
  } catch (error) {
    failures += 1;
    results.push("FAIL " + name + " — " + (error && error.message ? error.message : String(error)));
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
const tmp = (prefix) => mkdtempSync(join(tmpdir(), prefix));

/* Shared scenario suite. Runs identically in both lanes; only the way the
 * dispatcher gets activated inside AE differs (fake peer vs. human). */
async function runScenarios(ae) {
  // 1. Connection + capability handshake + instance identity.
  const handshake = await ae.capabilities();
  assert(handshake.contractVersion, "handshake missing contractVersion");
  const instance = handshake.target.dispatcherInstance;
  assert(typeof instance === "string" && instance.length > 0, "no dispatcher instance reported");

  // 2. Composition / layer operations (edit).
  const comps = await ae.comps();
  assert(comps.length > 0, "no compositions in the project");
  const compName = comps[0].name;
  const project = await ae.project();
  const compApi = await project.comp(compName);
  const layersBefore = await compApi.layers();
  const added = await compApi.addTextLayer({ text: "a8n-acceptance", name: "A8N Acceptance" });
  const layersAfter = await compApi.layers();
  assert(
    layersAfter.length === layersBefore.length + 1,
    "addTextLayer did not add a layer",
  );
  await added.layer.setEnabled(false);
  await added.layer.setEnabled(true);

  // 3. Frame rendering + PNG artifact.
  const frame = await compApi.renderFrame(0);
  const png = readFileSync(frame.path);
  assert(
    png.length > 8 && png[0] === 0x89 && png[1] === 0x50,
    "rendered frame is not a PNG",
  );
  const pngSha256 = createHash("sha256").update(png).digest("hex");

  // 4. Static extension call through the dispatcher.
  assert(
    ae.extensionMethods().includes("acceptance.ping"),
    "acceptance.ping not exposed",
  );
  const pong = await ae.call("acceptance.ping", { value: 21 });
  assert(pong === 42, "acceptance.ping returned " + JSON.stringify(pong));

  // 5. Expected refusals: undeclared name, unauthorized session (below),
  //    wrong instance pin (below).
  let undeclared = null;
  try {
    await ae.call("acceptance.undeclared", {});
  } catch (error) {
    undeclared = error;
  }
  assert(undeclared !== null, "undeclared extension name was not refused");
  assert(
    undeclared.name === "ExtensionMethodNotFoundError",
    "undeclared name refused with " + undeclared.name,
  );

  return { instance, pngSha256 };
}

/* Isolation checks shared by both lanes: an unauthorized session is refused,
 * a wrong instance pin never launches, and the reported pin reconnects to
 * the same dispatcher instance. */
async function runIsolationChecks({ channelDir, instance, heartbeatStaleMs }) {
  // Transport instances (not the {kind} selection) so the fake lane's
  // in-process-peer freshness budget reaches every launch below; with
  // heartbeatStaleMs unset this is exactly what the selection built.
  const dispatcher = (expectedInstance) =>
    new DispatcherTransport({
      channelDir,
      hostScriptPath: HOST_SCRIPT,
      ...(expectedInstance === undefined ? {} : { expectedInstance }),
      ...(heartbeatStaleMs === undefined ? {} : { heartbeatStaleMs }),
    });
  const transport2 = dispatcher();
  const ae2 = await AfterEffects.launch({
    transport: transport2,
    sessionRoot: tmp("a8n-acc-session2-"),
  });
  await check("unauthorized extension call refused", async () => {
    let refused = null;
    try {
      await ae2.call("acceptance.ping", { value: 1 });
    } catch (error) {
      refused = error;
    }
    assert(refused instanceof HostNotOwnedError, "expected HostNotOwnedError, got " + (refused && refused.name));
  });
  await ae2.close();

  await check("wrong instance pin refused", async () => {
    let refused = null;
    try {
      await AfterEffects.launch({
        transport: dispatcher("not-the-instance"),
        hostScript: HOST_SCRIPT,
        sessionRoot: tmp("a8n-acc-session3-"),
      });
    } catch (error) {
      refused = error;
    }
    assert(refused !== null, "launch with a wrong instance pin was not refused");
  });

  if (typeof instance === "string" && instance.length > 0) {
    const ae3 = await AfterEffects.launch({
      transport: dispatcher(instance),
      hostScript: HOST_SCRIPT,
      sessionRoot: tmp("a8n-acc-session4-"),
      authorization: { extensionMethods: true },
    });
    await check("pinned reconnect reaches the same instance", async () => {
      const hs3 = await ae3.capabilities();
      assert(
        hs3.target.dispatcherInstance === instance,
        "reconnect bound a different instance",
      );
    });
    await ae3.close();
  }
}

async function fakeLane() {
  const channelDir = join(tmp("a8n-acc-channel-"), "channel");
  const sessionRoot = tmp("a8n-acc-session-");
  const transport = new DispatcherTransport({
    channelDir,
    hostScriptPath: HOST_SCRIPT,
    heartbeatStaleMs: IN_PROCESS_PEER_HEARTBEAT_STALE_MS,
  });
  await transport.prepare();

  // Activate the dispatcher inside the fake AE engine, exactly as a human's
  // Run Script File would, then drive the scheduler by hand.
  const app = new FakeApplication();
  if (app.project.numItems === 0) {
    app.project.load(createDefaultComp(), null);
  }
  const engineGlobal = {};
  const outcome = runHostScript(join(channelDir, "activate.jsx"), createFakeGlobals(app), {
    engineGlobal,
  });
  assert(outcome.success, "activate.jsx failed in the fake host: " + JSON.stringify(outcome));
  const tick = engineGlobal["__a8nDispatcherTick"];
  assert(typeof tick === "function", "dispatcher tick was not scheduled");
  const timer = setInterval(() => {
    try { tick(); } catch { /* a tick error surfaces via the channel, not here */ }
  }, 25);

  const launchOptions = {
    transport,
    sessionRoot,
    authorization: { extensionMethods: true },
  };
  const ae = await AfterEffects.launch(launchOptions);
  // The main session stays open for every scenario and is closed last, with
  // the edits we made discarded — the fixture project on disk is never
  // written.
  let boundInstance = null;
  await check("handshake, edit, render, extension call, undeclared refusal", async () => {
    scenario = await runScenarios(ae);
    boundInstance = scenario.instance;
  });

  // Sessions below need the dispatcher answering. The in-process peer's
  // heartbeat can be starved by this process's own synchronous GUI
  // supervision, so the fake lane passes the larger freshness budget.
  await runIsolationChecks({
    channelDir,
    instance: boundInstance,
    heartbeatStaleMs: IN_PROCESS_PEER_HEARTBEAT_STALE_MS,
  });

  // 8. UNKNOWN is never resent: with the dispatcher stopped, a call times
  //    out and exactly one request file remains — nothing is retried.
  clearInterval(timer);
  const inbox = join(channelDir, "inbox");
  const requestsBefore = readdirSync(inbox).filter((n) => n.endsWith(".request.json")).length;
  await check("timeout is UNKNOWN and not resent", async () => {
    let timedOut = null;
    try {
      await ae.call("acceptance.ping", { value: 1 }, { timeoutMs: 400 });
    } catch (error) {
      timedOut = error;
    }
    // The API surfaces a call timeout as AfterEffectsError whose cause is
    // the driver's TimeoutError — both shapes mean UNKNOWN, never resent.
    const timedOutCause = timedOut instanceof Error ? timedOut.cause : undefined;
    assert(
      timedOut instanceof TimeoutError || timedOutCause instanceof TimeoutError,
      "expected a timeout (UNKNOWN), got " + (timedOut && timedOut.name),
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    const requestsAfter = readdirSync(inbox).filter((n) => n.endsWith(".request.json")).length;
    assert(
      requestsAfter === requestsBefore + 1,
      "expected exactly one unclaimed request, found " + (requestsAfter - requestsBefore),
    );
  });
  // Let the dispatcher refuse the stale request so close() is not left
  // waiting on a dead channel.
  const resumeTimer = setInterval(() => {
    try { tick(); } catch { /* same as above */ }
  }, 25);

  // 9. Safe shutdown: attached ownership never quits the host. The fake
  //    app's in-memory edits die with the process; there is no disk project
  //    to discard, so plain close() is the whole contract here.
  await check("close does not quit an attached host", async () => {
    const closed = await ae.close();
    assert(closed.quit === false, "close() reported quit on an attached session");
    assert(app.quitCount === 0, "the fake AE was quit");
  });
  clearInterval(resumeTimer);

  console.log("fake lane results:");
  for (const line of results) console.log("  " + line);
  console.log(failures === 0 ? "RESULT: fake pass (fake/mock only — not real-host evidence)" : "RESULT: fake FAIL");
  return failures;
}

/* Prints the machine-readable lane result. It must stay the last stdout
 * line: the wrapper and operators parse the A8N_RESULT json rather than
 * exit codes or prose. Exactly one line per lane run — emit once, after
 * every override (e.g. a failed close) has been applied. */
function emitResult(lane, status, extra = {}) {
  console.log(
    "A8N_RESULT " +
      JSON.stringify({ lane, status, failures, ...extra }),
  );
}

function activationInstructions(transport, channelDir) {
  console.log("real lane: activate the dispatcher inside After Effects:");
  console.log("  File > Scripts > Run Script File");
  console.log("  " + transport.activateScriptPath);
  console.log("channel: " + channelDir);
  if (INSTALL_DIR !== null) {
    console.log(
      "target install: " + INSTALL_DIR +
        " — run activate.jsx inside this After Effects only. The lane " +
        "never launches AE; it refuses answers whose reported version does " +
        "not match this install (a version pin, not executable identity).",
    );
  }
  console.log(
    "rules: run activate.jsx once per After Effects process — never twice on " +
      "the same AE, and never on a second AE while this channel is in use; " +
      "the channel identifies one dispatcher instance.",
  );
}

/* Every terminal path of the real lane must end in exactly one A8N_RESULT
 * line — including harness-level throws (a refused launch, a prepare
 * failure). The inner function emits on its own paths; the wrapper only
 * fires when it threw before emitting, so the "one line per lane" contract
 * holds either way. */
async function realLane() {
  try {
    return await realLaneRun();
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    console.log("RESULT: real-host FAIL — " + message);
    emitResult("real", "fail", { reason: "harness error: " + message });
    return 1;
  }
}

async function realLaneRun() {
  // CHANNEL_DIR reuses a durable channel across runs (prepare() is
  // idempotent: the token survives, the staged host script is refreshed);
  // without it each run gets a fresh temporary channel.
  const channelDir = CHANNEL_DIR ?? join(tmp("a8n-acc-channel-"), "channel");
  const sessionRoot = tmp("a8n-acc-session-");
  const transport = new DispatcherTransport({ channelDir, hostScriptPath: HOST_SCRIPT });
  await transport.prepare();

  if (PREPARE_ONLY) {
    activationInstructions(transport, channelDir);
    console.log(
      "real lane: --prepare-only — channel staged, activation left to the " +
        "human. Re-run without --prepare-only once the heartbeat is fresh.",
    );
    emitResult("real", "prepared", { channelDir });
    return 0;
  }

  let status = transport.status();
  if (status.heartbeat && status.heartbeat.fresh) {
    // A dispatcher is already answering this channel — almost always a
    // previous run's activation. Reuse it; asking for a second activation
    // would be wrong (the host refuses doubles anyway) and connecting to a
    // *different* instance is what the pin checks below guard against.
    console.log(
      "dispatcher already answering on this channel (instance " +
        status.heartbeat.instance +
        ", ae " + status.heartbeat.aeVersion +
        ") — reusing it; do not run activate.jsx again.",
    );
  } else {
    activationInstructions(transport, channelDir);
    console.log("waiting up to " + WAIT_MS + "ms for a heartbeat…");
    const deadline = Date.now() + WAIT_MS;
    while (!(status.heartbeat && status.heartbeat.fresh)) {
      if (Date.now() > deadline) {
        console.log("RESULT: blocked — no dispatcher heartbeat within the wait budget (human activation did not happen or AE is not running)");
        emitResult("real", "blocked", { channelDir });
        return 3;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
      status = transport.status();
    }
  }
  console.log("dispatcher heartbeat fresh (instance " + status.heartbeat.instance + ")");

  // The named selection (not a transport instance) is what carries the
  // install/version pin: launch() refuses when the answering dispatcher's
  // reported AE version does not match the pin. hostScript names
  // the same staged build so the registered-set check still applies.
  const ae = await AfterEffects.launch({
    transport: {
      kind: "in-ae-dispatcher",
      channelDir,
      ...(INSTALL_DIR === null ? {} : { installDir: INSTALL_DIR }),
      ...(AE_VERSION === null ? {} : { aeVersion: AE_VERSION }),
    },
    hostScript: HOST_SCRIPT,
    sessionRoot,
    authorization: { extensionMethods: true },
  });
  // The lane verdict is computed inside try and can still be overridden by
  // the close check in finally; A8N_RESULT is emitted exactly once, after.
  const heartbeatVersion = status.heartbeat?.aeVersion ?? null;
  let laneStatus = "fail";
  let laneExtra = { channelDir };
  let cleanupNote = "not attempted";
  try {
    if (PROJECT !== null) {
      await ae.openProject(PROJECT);
    }
    let boundInstance = null;
    let laneScenario = null;
    await check("handshake, edit, render, extension call, undeclared refusal", async () => {
      laneScenario = await runScenarios(ae);
      boundInstance = laneScenario.instance;
    });
    // The same isolation checks as the fake lane: unauthorized refusal,
    // wrong-pin refusal, pinned reconnect. UNKNOWN non-resend stays
    // fake-lane-only — a human cannot be asked to stop the dispatcher.
    await runIsolationChecks({ channelDir, instance: boundInstance });

    console.log("real lane results:");
    for (const line of results) console.log("  " + line);
    laneStatus = failures === 0 ? "pass" : "fail";
    laneExtra = {
      channelDir,
      instance: boundInstance,
      version: VERSION,
      aeVersion: heartbeatVersion,
      checks: results,
      ...(laneScenario === null ? {} : { pngSha256: laneScenario.pngSha256 }),
    };
    console.log(failures === 0 ? "RESULT: real-host pass" : "RESULT: real-host FAIL");
  } finally {
    // Attached sessions never quit AE, and unsavedChanges:"discard" only
    // applies to a quit this session would perform — it does NOT revert
    // project edits. The honest cleanup is fixture-scoped: only when the
    // project AE reports open is provably the --project fixture do we
    // reopen it with unsavedChanges:"discard", which closes the in-memory
    // edits (DO_NOT_SAVE_CHANGES) and reopens the file clean — the fixture
    // on disk is never written. Anything else is left untouched and the
    // leftover is reported in A8N_RESULT.
    try {
      const info = await (await ae.project()).info();
      const sameFile = (a, b) => {
        try {
          return realpathSync(a) === realpathSync(b);
        } catch {
          return a === b;
        }
      };
      if (info.file !== null && sameFile(info.file, PROJECT)) {
        await ae.openProject(PROJECT, { unsavedChanges: "discard" });
        cleanupNote = "fixture edits discarded by reopen; project left open clean";
      } else {
        cleanupNote =
          "open project is " + (info.file === null ? "none" : JSON.stringify(info.file)) +
          ", not the fixture — nothing discarded";
      }
    } catch (error) {
      cleanupNote =
        "cleanup check failed: " + (error && error.message ? error.message : String(error));
    }
    console.log("project cleanup: " + cleanupNote);
    const closed = await ae.close();
    console.log(
      "closed: quit=" + closed.quit +
        " ownership=" + closed.ownership.kind +
        (closed.reason === undefined ? "" : " reason=" + closed.reason),
    );
    if (closed.quit !== false) {
      console.log("RESULT: real-host FAIL — close() quit an attached host");
      laneStatus = "fail";
      laneExtra = {
        ...laneExtra,
        reason: "close quit an attached host",
        cleanup: cleanupNote,
      };
    } else {
      laneExtra = { ...laneExtra, cleanup: cleanupNote };
    }
  }
  emitResult("real", laneStatus, laneExtra);
  return laneStatus === "pass" ? 0 : 1;
}

const mode = process.argv[2];
if (mode === "fake") {
  const fakeFailures = await fakeLane();
  emitResult("fake", fakeFailures === 0 ? "pass" : "fail", {
    version: VERSION,
    checks: results,
    ...(scenario === null ? {} : { pngSha256: scenario.pngSha256 }),
  });
  process.exitCode = fakeFailures === 0 ? 0 : 1;
} else if (mode === "real") {
  if (PROJECT === null && !PREPARE_ONLY) {
    console.log("RESULT: skipped — the real lane needs --project <abs .aep> (an explicit disposable fixture; editing and rendering must not touch whatever project happens to be open)");
    console.log('A8N_RESULT {"lane":"real","status":"skipped","reason":"no --project fixture"}');
    process.exitCode = 0;
  } else {
    process.exitCode = await realLane();
  }
} else {
  console.error("usage: acceptance.mjs fake|real");
  process.exitCode = 2;
}
`,
    "utf-8",
  );

  function runProbe(mode) {
    try {
      const output = run(process.execPath, [probePath, mode], {
        cwd: workdir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { ok: true, status: 0, output: String(output) };
    } catch (error) {
      return {
        ok: false,
        status: typeof error.status === "number" ? error.status : 1,
        output: `${String(error.stdout ?? "")}\n${String(error.stderr ?? "")}`,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /* The probe's last `A8N_RESULT <json>` line is the lane's machine-readable
   * verdict; prose and exit codes only back it up. */
  function probeResult(output) {
    const line = output
      .trim()
      .split("\n")
      .filter((l) => l.startsWith("A8N_RESULT "))
      .at(-1);
    if (line === undefined) return null;
    try {
      return JSON.parse(line.slice("A8N_RESULT ".length));
    } catch {
      return null;
    }
  }

  // --- Fake lane: always runs; evidence is fake/mock only. ----------------

  console.log("\nfake lane (packed package + fake AE host)…");
  const fake = runProbe("fake");
  console.log(fake.output.trim());
  const fakeVerdict = probeResult(fake.output);
  fakeStatus =
    fake.ok && fakeVerdict !== null && fakeVerdict.status === "pass" ? "pass" : "fail";
  if (fakeStatus !== "pass") {
    console.log("fake lane failed — the real lane is not attempted on a broken candidate.");
  }

  // --- Real lane: needs an explicit fixture project and a human to
  //     activate the dispatcher inside After Effects. ----------------------

  const skipReal = process.env.A8N_ACCEPTANCE_SKIP_REAL === "1";
  if (fakeStatus !== "pass") {
    // realStatus stays "skipped": the lane never ran.
  } else if (skipReal) {
    console.log("\nreal lane: skipped (A8N_ACCEPTANCE_SKIP_REAL=1)");
  } else if (projectPath === null && !prepareOnly) {
    console.log(
      "\nreal lane: skipped — no --project <abs .aep> fixture given. " +
        "The real lane edits and renders, so it never runs against an " +
        "unspecified project. Pass --project to enable it.",
    );
  } else {
    console.log("\nreal lane (packed package + real After Effects)…");
    console.log("A human must run the printed activate.jsx inside AE.");
    const real = runProbe("real");
    console.log(real.output.trim());
    const verdict = probeResult(real.output);
    const status =
      verdict !== null && typeof verdict.status === "string" ? verdict.status : null;
    // A verdict only counts when the probe's exit status agrees with the
    // documented mapping — a "pass" line from a crashed probe is a fail.
    realStatus =
      status !== null && EXPECTED_PROBE_EXIT[status] === real.status ? status : "fail";
    if (realStatus === "pass") {
      console.log("\nconsumer dispatcher acceptance passed against a real After Effects.");
    } else if (realStatus === "blocked") {
      console.log(
        "\nconsumer dispatcher acceptance: real lane blocked — no dispatcher " +
          "heartbeat inside the wait budget. That is unverified, not a pass; " +
          "re-run once a human has activated the printed activate.jsx.",
      );
    } else {
      console.log(
        "\nconsumer dispatcher acceptance: fake lane verified from a clean " +
          `install; real lane ${realStatus} (verification level: ` +
          "fake/mock only for the dispatcher scenarios — not real-host evidence).",
      );
    }
  }
} catch (error) {
  harnessFailed = true;
  console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
} finally {
  if (workdir !== null) rmSync(workdir, { recursive: true, force: true });
  if (tarball !== null) rmSync(tarball, { force: true });
  // The wrapper's own A8N_RESULT is the last line on every terminal path —
  // pass, fail, blocked, skipped, or a harness-level failure above.
  console.log("A8N_RESULT " + JSON.stringify({ fake: fakeStatus, real: realStatus }));
  if (
    harnessFailed ||
    fakeStatus !== "pass" ||
    realStatus === "fail" ||
    realStatus === "unknown"
  ) {
    process.exitCode = 1;
  } else if (realStatus === "blocked") {
    // Blocked is not a pass and not a harness failure: exit 3 matches the
    // CLI's blocked code so automation cannot mistake it for success.
    process.exitCode = 3;
  }
}
