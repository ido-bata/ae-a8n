#!/usr/bin/env node
/**
 * Real-host PoC for #510 isolation-profile non-contact: run an owned
 * After Effects session (launch -> reads -> one gated window move ->
 * close) and prove the automation's write boundary — auth/licence
 * stores and other AE versions' preferences stay byte-identical,
 * while AE's own runtime areas (caches, logs, own-version prefs) may
 * change and are recorded, not asserted.
 *
 * Boundary source: specs/isolated-ae/spec.md §6 confirmed deltas
 * (PoC-E docs/evidence/poc-dirty-quit-499-2026-11-30/).
 *
 *   node scripts/poc/ops/isolation-profile.mjs \
 *     --install "/Users/rebui/.ae-a8n-verify/Adobe After Effects 2027" \
 *     --out docs/evidence/realhost-2026-12-01/isolation-profile.json
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");
const { AfterEffects } = await import(resolve(root, "dist", "index.js"));
const { psProcesses } = await import(
  resolve(root, "dist", "driver", "hosts", "host-processes.js")
);
const { resolveInstall } = await import(
  resolve(root, "dist", "driver", "hosts", "install-path.js")
);
const { aeVersionFromInstallDir } = await import(
  resolve(root, "dist", "driver", "dispatch", "dispatcher-transport.js")
);

function parseArgs(argv) {
  const o = { install: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--install") o.install = argv[++i];
    else if (argv[i] === "--out") o.out = argv[++i];
    else {
      console.error(`unknown argument "${argv[i]}"`);
      process.exit(2);
    }
  }
  if (!o.install || !o.out) {
    console.error("--install and --out are required");
    process.exit(2);
  }
  return o;
}

const options = parseArgs(process.argv.slice(2));
const evidence = {
  schema: "a8n.poc-isolation-profile/v1",
  issue: 510,
  recordedAt: new Date().toISOString(),
  steps: [],
  outcome: "fail",
};
const step = (name, data) => {
  evidence.steps.push({ name, at: new Date().toISOString(), ...data });
};
const emit = () => {
  const text = JSON.stringify(evidence, null, 2);
  writeFileSync(options.out, `${text}\n`, "utf-8");
  console.log(text);
};

const home = homedir();
const HASH_LIMIT = 32 * 1024 * 1024;
const MAX_ENTRIES = 200_000;

/** path (absolute) -> { size, sha256? } for every file under dir. */
function snapshotDir(absDir) {
  const out = new Map();
  let entries = 0;
  const walk = (dir) => {
    let names;
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of names) {
      if (entries >= MAX_ENTRIES) return;
      const p = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!ent.isSymbolicLink()) walk(p);
        continue;
      }
      if (!ent.isFile() && !ent.isSymbolicLink()) continue;
      entries += 1;
      try {
        const st = statSync(p);
        const rec = { size: st.size };
        if (st.size <= HASH_LIMIT && !ent.isSymbolicLink()) {
          rec.sha256 = createHash("sha256").update(readFileSync(p)).digest("hex");
        } else {
          rec.mtimeMs = Math.round(st.mtimeMs);
        }
        out.set(p, rec);
      } catch {
        /* vanished mid-walk */
      }
    }
  };
  if (existsSync(absDir)) walk(absDir);
  return out;
}

function snapshotFile(absPath) {
  const out = new Map();
  try {
    const st = statSync(absPath);
    const rec = { size: st.size };
    if (st.size <= HASH_LIMIT) {
      rec.sha256 = createHash("sha256").update(readFileSync(absPath)).digest("hex");
    } else {
      rec.mtimeMs = Math.round(st.mtimeMs);
    }
    out.set(absPath, rec);
  } catch {
    /* absent */
  }
  return out;
}

function diffSnapshots(before, after) {
  const changed = [];
  const touched = [];
  for (const [p, rec] of after) {
    const prev = before.get(p);
    if (prev === undefined) {
      changed.push({ path: p, kind: "added" });
      continue;
    }
    if (prev.sha256 !== undefined && rec.sha256 !== undefined) {
      if (prev.sha256 !== rec.sha256) changed.push({ path: p, kind: "modified" });
      else if (prev.size !== rec.size) changed.push({ path: p, kind: "modified" });
      continue;
    }
    if (prev.size !== rec.size || prev.mtimeMs !== rec.mtimeMs) {
      // No content hash (large file): mtime/size delta is the only signal.
      touched.push({ path: p, kind: "mtime-or-size" });
    }
  }
  for (const p of before.keys()) {
    if (!after.has(p)) changed.push({ path: p, kind: "removed" });
  }
  return { changed, touched };
}

// --- watch sets -----------------------------------------------------------
// mustNotChange: automation-attributable writes here are contract
// violations. otherVersion prefs prove non-contact with AE versions the
// session does not own (incl. the user's running AE).
const ownVersionRaw = (() => {
  try {
    return aeVersionFromInstallDir(process.platform, options.install);
  } catch {
    return null;
  }
})();
// Preferences are keyed by major.minor ("27.0"), not the full bundle
// version ("27.0.0").
const ownVersion =
  ownVersionRaw === null
    ? null
    : ownVersionRaw.split(".").slice(0, 2).join(".");

const prefsRoot = join(home, "Library", "Preferences");
const adobeSupport = join(home, "Library", "Application Support", "Adobe");

const mustNotChangeDirs = [join(adobeSupport, "OOBE")];
const mustNotChangeFiles = [
  join(prefsRoot, "com.adobe.acc.AdobeDesktopService.plist"),
  join(prefsRoot, "com.adobe.dunamis.plist"),
  join(prefsRoot, "com.adobe.cc.Install.plist"),
];
// Every AE-version plist/prefs dir except the launched version's.
const aePlists = existsSync(prefsRoot)
  ? readdirSync(prefsRoot).filter(
      (n) => /^com\.Adobe\.After Effects\.\d+\.\d+\.plist$/.test(n),
    )
  : [];
const aeVersionDirs = existsSync(join(prefsRoot, "Adobe", "After Effects"))
  ? readdirSync(join(prefsRoot, "Adobe", "After Effects"), {
      withFileTypes: true,
    })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  : [];
const otherVersionPlists = aePlists.filter(
  (n) => ownVersion !== null && !n.includes(`After Effects.${ownVersion}.plist`),
);
const otherVersionDirs = aeVersionDirs.filter(
  (n) => ownVersion === null || n !== ownVersion,
);
const sharedDomainPlist = join(prefsRoot, "com.Adobe.After Effects.plist");
const ownVersionPlist =
  ownVersion === null
    ? null
    : join(prefsRoot, `com.Adobe.After Effects.${ownVersion}.plist`);

// recorded: Adobe/AE runtime areas where writes are expected (caches,
// licence-adjacent logs, own-version prefs). Diffs are evidence, not
// violations — automation vs AE attribution is not separable here.
const recordedDirs = [
  join(adobeSupport, "UPI"),
  join(adobeSupport, "GUDE"),
  join(adobeSupport, "Common"),
  join(adobeSupport, "CEP"),
  // dunamis is Adobe's telemetry/event store — AE writes it on every
  // launch regardless of automation; recorded, not asserted.
  join(home, "Library", "Application Support", "com.adobe.dunamis"),
  join(home, "Library", "Caches", "Adobe"),
];
const recordedOwnVersionDirs = [
  ownVersionPlist,
  ownVersion === null
    ? null
    : join(prefsRoot, "Adobe", "After Effects", ownVersion),
].filter(Boolean);

// --- run ------------------------------------------------------------------
const install = resolveInstall(process.platform, { installDir: options.install });
const preexisting = psProcesses()
  .filter((p) => p.executable === install.executable)
  .map((p) => p.pid);
step("preflight", {
  install: install.executable,
  preexisting,
  ownVersion,
  otherVersionPlists,
  otherVersionDirs,
});
if (preexisting.length > 0) {
  evidence.outcome = "refused";
  emit();
  process.exit(0);
}

// Shared-domain plist key snapshot (AppStates management is contracted;
// every other top-level key must survive unchanged).
const sharedBefore = (() => {
  try {
    return JSON.parse(
      execFileSync("plutil", ["-convert", "json", "-o", "-", sharedDomainPlist], {
        encoding: "utf-8",
      }),
    );
  } catch {
    return null;
  }
})();

const before = {
  mustNotChange: new Map(),
  otherVersion: new Map(),
  recorded: new Map(),
};
for (const d of mustNotChangeDirs) {
  for (const [k, v] of snapshotDir(d)) before.mustNotChange.set(k, v);
}
for (const f of mustNotChangeFiles) {
  for (const [k, v] of snapshotFile(f)) before.mustNotChange.set(k, v);
}
for (const n of otherVersionPlists) {
  for (const [k, v] of snapshotFile(join(prefsRoot, n)))
    before.otherVersion.set(k, v);
}
for (const n of otherVersionDirs) {
  for (const [k, v] of snapshotDir(join(prefsRoot, "Adobe", "After Effects", n)))
    before.otherVersion.set(k, v);
}
for (const d of recordedDirs) {
  for (const [k, v] of snapshotDir(d)) before.recorded.set(k, v);
}
for (const p of recordedOwnVersionDirs) {
  const snap = statSyncSafeIsDir(p) ? snapshotDir(p) : snapshotFile(p);
  for (const [k, v] of snap) before.recorded.set(k, v);
}
step("snapshot-before", {
  mustNotChange: before.mustNotChange.size,
  otherVersion: before.otherVersion.size,
  recorded: before.recorded.size,
});

function statSyncSafeIsDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

const sessionRoot = mkdtempSync(join(tmpdir(), "ae-a8n-isolation-"));
const ae = await AfterEffects.launch({
  installDir: options.install,
  sessionRoot,
  timeoutMs: 300_000,
  readinessTimeoutMs: 240_000,
});
step("launch", { pid: ae.recoveryTarget()?.pid ?? null, sessionRoot });

const sessionResults = {};
try {
  try {
    const info = ae.info();
    sessionResults.info = { ok: true, version: info?.version ?? null };
  } catch (e) {
    sessionResults.info = { ok: false, error: String(e?.message ?? e).slice(0, 200) };
  }
  const ops = ae.windowOps({ role: "AXLayoutArea", subrole: "AXDialog" });
  const state = await ops.state();
  const frame = state.window?.frame;
  if (frame) {
    const moved = await ops.move({ x: frame.x + 30, y: frame.y + 30 });
    sessionResults.windowMove = { verdict: moved?.verdict ?? "returned" };
    await ops.move({ x: frame.x, y: frame.y });
  } else {
    sessionResults.windowMove = { verdict: "skipped-no-frame" };
  }
} catch (error) {
  sessionResults.error = String(error?.message ?? error).slice(0, 300);
} finally {
  try {
    await ae.close();
    step("close", { closed: true });
  } catch (error) {
    step("close", { closed: false, error: String(error?.message ?? error).slice(0, 300) });
  }
  const remaining = psProcesses()
    .filter((p) => p.executable === install.executable)
    .map((p) => p.pid);
  step("postflight", { remaining });
  evidence.remainingInstances = remaining;
}

// --- after snapshot + diff ----------------------------------------------
const after = {
  mustNotChange: new Map(),
  otherVersion: new Map(),
  recorded: new Map(),
};
for (const d of mustNotChangeDirs) {
  for (const [k, v] of snapshotDir(d)) after.mustNotChange.set(k, v);
}
for (const f of mustNotChangeFiles) {
  for (const [k, v] of snapshotFile(f)) after.mustNotChange.set(k, v);
}
for (const n of otherVersionPlists) {
  for (const [k, v] of snapshotFile(join(prefsRoot, n)))
    after.otherVersion.set(k, v);
}
for (const n of otherVersionDirs) {
  for (const [k, v] of snapshotDir(join(prefsRoot, "Adobe", "After Effects", n)))
    after.otherVersion.set(k, v);
}
for (const d of recordedDirs) {
  for (const [k, v] of snapshotDir(d)) after.recorded.set(k, v);
}
for (const p of recordedOwnVersionDirs) {
  const snap = statSyncSafeIsDir(p) ? snapshotDir(p) : snapshotFile(p);
  for (const [k, v] of snap) after.recorded.set(k, v);
}

const diffs = {
  mustNotChange: diffSnapshots(before.mustNotChange, after.mustNotChange),
  otherVersion: diffSnapshots(before.otherVersion, after.otherVersion),
  recorded: diffSnapshots(before.recorded, after.recorded),
};
for (const area of Object.values(diffs)) {
  for (const list of Object.values(area)) {
    for (const item of list) item.path = relative(home, item.path);
  }
}

// Shared-domain key diff.
const sharedAfter = (() => {
  try {
    return JSON.parse(
      execFileSync("plutil", ["-convert", "json", "-o", "-", sharedDomainPlist], {
        encoding: "utf-8",
      }),
    );
  } catch {
    return null;
  }
})();
const CONTRACTED_SHARED_KEYS = new Set(["AppStates", "ForceQuitOccured", "CrashOccurred"]);
const sharedKeyDiff = { added: [], removed: [], changed: [], contractedOnly: true };
if (sharedBefore && sharedAfter) {
  for (const k of Object.keys(sharedAfter)) {
    if (!(k in sharedBefore)) {
      sharedKeyDiff.added.push(k);
      if (!CONTRACTED_SHARED_KEYS.has(k)) sharedKeyDiff.contractedOnly = false;
    } else if (JSON.stringify(sharedBefore[k]) !== JSON.stringify(sharedAfter[k])) {
      sharedKeyDiff.changed.push(k);
      if (!CONTRACTED_SHARED_KEYS.has(k)) sharedKeyDiff.contractedOnly = false;
    }
  }
  for (const k of Object.keys(sharedBefore)) {
    if (!(k in sharedAfter)) {
      sharedKeyDiff.removed.push(k);
      if (!CONTRACTED_SHARED_KEYS.has(k)) sharedKeyDiff.contractedOnly = false;
    }
  }
} else {
  sharedKeyDiff.contractedOnly = null; // plist unreadable — cannot assert
}

step("snapshot-after", {
  diffs: {
    mustNotChange: {
      changed: diffs.mustNotChange.changed.length,
      touched: diffs.mustNotChange.touched.length,
    },
    otherVersion: {
      changed: diffs.otherVersion.changed.length,
      touched: diffs.otherVersion.touched.length,
    },
    recorded: {
      changed: diffs.recorded.changed.length,
      touched: diffs.recorded.touched.length,
    },
  },
  sharedKeyDiff: {
    added: sharedKeyDiff.added,
    removed: sharedKeyDiff.removed,
    changed: sharedKeyDiff.changed,
    contractedOnly: sharedKeyDiff.contractedOnly,
  },
  sessionResults,
});

const pass =
  diffs.mustNotChange.changed.length === 0 &&
  diffs.mustNotChange.touched.length === 0 &&
  diffs.otherVersion.changed.length === 0 &&
  diffs.otherVersion.touched.length === 0 &&
  sharedKeyDiff.contractedOnly === true;
evidence.diffDetail = diffs;
evidence.sharedKeyDiff = sharedKeyDiff;
evidence.sessionResults = sessionResults;
evidence.outcome = pass ? "pass" : "fail";
emit();
