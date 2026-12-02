#!/usr/bin/env node
/**
 * Brute-force timeline-ruler locator for #509: attach to a live owned AE,
 * then session-tap drag a grid over the whole main window, reading
 * comp.time after each gesture. The first point whose drag moves
 * comp.time names the ruler; everything else is a negative control.
 *
 *   node scripts/poc-timeline-scan.mjs --install DIR --comp NAME \
 *     [--pid PID] [--tap session|hid] [--dx 150] [--step-y 50]
 *
 * Setup-only note: this performs GUI drags (the thing under test) and
 * read-only comp.time calls. No ExtendScript mutation.
 */
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const api = await import(resolve(root, "dist", "index.js"));
const { AfterEffects } = api;
const { resolveInstall } = await import(resolve(root, "dist", "driver", "install-path.js"));

const argv = process.argv.slice(2);
const opt = {
  install: undefined, comp: undefined, tap: "session", dx: 150,
  stepY: 50, y0: 100, y1: 1100, xs: "400,900,1400", steps: 10, holdMs: 250,
};
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === "--install") opt.install = argv[++i];
  else if (a === "--comp") opt.comp = argv[++i];
  else if (a === "--tap") opt.tap = argv[++i];
  else if (a === "--dx") opt.dx = Number(argv[++i]);
  else if (a === "--step-y") opt.stepY = Number(argv[++i]);
  else if (a === "--y0") opt.y0 = Number(argv[++i]);
  else if (a === "--y1") opt.y1 = Number(argv[++i]);
  else if (a === "--xs") opt.xs = argv[++i];
  else if (a === "--steps") opt.steps = Number(argv[++i]);
  else if (a === "--hold-ms") opt.holdMs = Number(argv[++i]);
  else { console.error(`unknown arg ${a}`); process.exit(2); }
}
if (!opt.install || !opt.comp) { console.error("need --install --comp"); process.exit(2); }

const install = resolveInstall(process.platform, { installDir: opt.install });
const drag = "/tmp/ae-a8n-poc-input-drag";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sessionRoot = `/tmp/ae-a8n-scan-${process.pid}`;
const ae = await AfterEffects.attach({ installDir: opt.install, sessionRoot });
const project = await ae.project();
const comp = await project.comp(opt.comp);
const time = async () => {
  const t = await comp.time();
  return { s: t.time, f: t.frame };
};

function gesture(x, y) {
  const x0 = Math.round(x), y0 = Math.round(y);
  execFileSync(drag, ["press", "--x", String(x0), "--y", String(y0), "--tap", opt.tap], { timeout: 15_000 });
  sleepSync(opt.holdMs);
  for (let i = 1; i <= opt.steps; i += 1) {
    execFileSync(drag, ["move", "--x", String(Math.round(x0 + (opt.dx * i) / opt.steps)), "--y", String(y0), "--tap", opt.tap], { timeout: 15_000 });
    sleepSync(25);
  }
  sleepSync(opt.holdMs);
  execFileSync(drag, ["release", "--x", String(Math.round(x0 + opt.dx)), "--y", String(y0), "--tap", opt.tap], { timeout: 15_000 });
}
function sleepSync(ms) { execFileSync("/bin/sleep", [String(ms / 1000)], { timeout: 10_000 }); }

const xs = opt.xs.split(",").map(Number);
const hits = [];
const rows = [];
let baseline = await time();
console.log(`baseline ${JSON.stringify(baseline)}`);
for (let y = opt.y0; y <= opt.y1; y += opt.stepY) {
  for (const x of xs) {
    let before, after;
    try { before = await time(); } catch (e) { console.log(`y${y} x${x} time-read-fail ${String(e?.message ?? e).slice(0, 120)}`); continue; }
    try {
      gesture(x, y);
      await sleep(500);
      after = await time();
    } catch (e) {
      console.log(`y${y} x${x} gesture-fail ${String(e?.message ?? e).slice(0, 120)}`);
      continue;
    }
    const moved = Math.abs(after.f - before.f) > 0.5;
    rows.push({ x, y, before: before.f, after: after.f, moved });
    console.log(`y${y} x${x} ${before.f.toFixed(1)} -> ${after.f.toFixed(1)}${moved ? "  <<< HIT" : ""}`);
    if (moved) hits.push({ x, y, before: before.f, after: after.f });
    // restore CTI near start so hits stay comparable
    if (Math.abs(after.f - baseline.f) > 1) {
      try { await comp.setTime?.(0); } catch {}
    }
  }
}
console.log(JSON.stringify({ tap: opt.tap, dx: opt.dx, hits, rows }, null, 1));
process.exit(0);
