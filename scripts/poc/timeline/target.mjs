#!/usr/bin/env node
/**
 * Targeted timeline-ruler probe for #509: attach to a live owned AE,
 * read comp.time, fire ONE session-tap drag at a given screen point,
 * read comp.time again. Repeatable per invocation so each gesture is
 * isolated and the ExtendScript queue stays responsive.
 *
 *   node scripts/poc/timeline/target.mjs --install DIR --pid PID \
 *     --comp NAME --x N --y N --dx N [--tap session|hid] [--hold-ms N]
 *
 * Prints JSON: { before, after, moved }.
 */
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { admitRouteOrBlock } from "../../admission.mjs";

await admitRouteOrBlock({ routeId: "native-raw-poc" });

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..", "..");
const api = await import(resolve(root, "dist", "index.js"));
const { AfterEffects } = api;

const argv = process.argv.slice(2);
const opt = { install: undefined, pid: undefined, comp: undefined, x: undefined, y: undefined, dx: 120, tap: "session", steps: 12, holdMs: 400 };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === "--install") opt.install = argv[++i];
  else if (a === "--pid") opt.pid = Number(argv[++i]);
  else if (a === "--comp") opt.comp = argv[++i];
  else if (a === "--x") opt.x = Number(argv[++i]);
  else if (a === "--y") opt.y = Number(argv[++i]);
  else if (a === "--dx") opt.dx = Number(argv[++i]);
  else if (a === "--tap") opt.tap = argv[++i];
  else if (a === "--steps") opt.steps = Number(argv[++i]);
  else if (a === "--hold-ms") opt.holdMs = Number(argv[++i]);
  else if (a === "--no-gesture") opt.noGesture = true;
  else { console.error(`unknown arg ${a}`); process.exit(2); }
}
if (!opt.install || !opt.pid || !opt.comp || opt.x === undefined || opt.y === undefined) {
  console.error("need --install --pid --comp --x --y");
  process.exit(2);
}

const drag = "/tmp/ae-a8n-poc-input-drag";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sessionRoot = `/tmp/ae-a8n-target-${process.pid}`;
const ae = await AfterEffects.attach({ installDir: opt.install, sessionRoot });
const project = await ae.project();
const comp = await project.comp(opt.comp);

async function compTime() {
  const t = await comp.time();
  return { seconds: t.time, frame: t.frame };
}

const before = await compTime();
if (opt.noGesture) {
  console.log(JSON.stringify({ before, after: before, note: "read-only" }));
  process.exit(0);
}
const tGesture0 = Date.now();
// press -> stepped moves -> release, all session-tap at global points
const x0 = Math.round(opt.x), y0 = Math.round(opt.y);
execFileSync(drag, ["press", "--x", String(x0), "--y", String(y0), "--tap", opt.tap], { timeout: 15_000 });
await sleep(opt.holdMs);
for (let i = 1; i <= opt.steps; i += 1) {
  const xi = Math.round(x0 + (opt.dx * i) / opt.steps);
  execFileSync(drag, ["move", "--x", String(xi), "--y", String(y0), "--tap", opt.tap], { timeout: 15_000 });
  await sleep(30);
}
await sleep(opt.holdMs);
execFileSync(drag, ["release", "--x", String(Math.round(x0 + opt.dx)), "--y", String(y0), "--tap", opt.tap], { timeout: 15_000 });
const tGesture1 = Date.now();
await sleep(600);
const after = await compTime();
console.log(JSON.stringify({
  before, after, dx: opt.dx, x: x0, y: y0, tap: opt.tap,
  perf: { gestureMs: tGesture1 - tGesture0, settleMs: 600 },
}));
process.exit(0);
