/**
 * Issue #481 probe 2: does the conversion dialog appear BEFORE close()?
 * launch → open fixture → renderFrame → guiState snapshots → close(discard)
 * with polls. Read-only observation; never presses anything.
 *
 * Run: node probe-before-close.mjs <label>
 */
import { AfterEffects } from "../../../../dist/index.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const EVIDENCE = join(HERE, "..");
const FIXTURE = join(EVIDENCE, "fixtures", "fixture.aep");
const AE_2027_INSTALL = "/Applications/Adobe After Effects 2027";
const label = process.argv[2] ?? "probe2";
const outDir = join(EVIDENCE, "captures", label);
mkdirSync(outDir, { recursive: true });

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
const t0 = Date.now();
const elapsed = () => `${Date.now() - t0}ms`;

const snap = async (ae, tag) => {
  try {
    const gs = await ae.guiState({ readings: true });
    const slim = {
      status: gs.status,
      windows: (gs.windows ?? []).map((w) => ({
        title: w.title, blocking: w.blocking, role: w.role,
        classification: w.classification?.kind ?? null,
        dialogClass: w.classification?.dialogClass ?? null,
        tier: w.classification?.tier ?? null,
        texts: (w.texts ?? []).slice(0, 4), buttons: w.buttons,
      })),
      axSuspect: gs.axSuspect, axSuspectReason: gs.axSuspectReason,
      assessment: gs.assessment,
      dialogReadings: (gs.dialogReadings ?? []).map((r) => ({
        surfaceId: r.surfaceId, confidence: r.confidence,
        bodyText: r.bodyText?.slice(0, 400), buttons: r.buttons,
        unreadableReason: r.unreadableReason,
      })),
    };
    writeFileSync(join(outDir, `${tag}.json`), JSON.stringify(slim, null, 2));
    log(tag, gs.status, "windows=", (gs.windows ?? []).length,
      "blocking=", (gs.windows ?? []).filter((w) => w.blocking).length,
      "assessment=", gs.assessment?.action, gs.assessment?.code ?? "");
    return slim;
  } catch (e) {
    log(tag, "guiState error:", e?.name, String(e?.message ?? e).slice(0, 200));
    return null;
  }
};

let ae = null;
try {
  log("launch…");
  ae = await AfterEffects.launch({
    sessionRoot: `/tmp/a8n481-${label}`,
    installDir: AE_2027_INSTALL,
    readinessTimeoutMs: 180000,
    timeoutMs: 60000,
    recoveryGraceMs: 60000,
  });
  log("launched", elapsed());
  await snap(ae, "00-after-launch");

  log("openProject…");
  await ae.openProject(FIXTURE, { unsavedChanges: "discard" });
  log("project open returned", elapsed());
  await snap(ae, "01-right-after-open");

  const project = await ae.project();
  const comp = await project.comp("A8N Acceptance");
  const frame = await comp.renderFrame(0, { prefix: `${label}-frame` });
  log("renderFrame done", elapsed());

  await snap(ae, "02-right-after-render");
  await new Promise((r) => setTimeout(r, 5000));
  await snap(ae, "03-after-5s");

  log("close(discard)…", elapsed());
  const closePromise = ae.close({ unsavedChanges: "discard" })
    .then((r) => ({ ok: true, result: r }))
    .catch((e) => ({ ok: false, error: { name: e?.name, message: String(e?.message ?? e) } }));
  let settled = false;
  closePromise.then(() => { settled = true; });
  const until = Date.now() + 160_000;
  let poll = 3;
  while (Date.now() < until && !settled) {
    await new Promise((r) => setTimeout(r, 8000));
    poll += 1;
    await snap(ae, `close-poll-${poll}`);
  }
  const outcome = await closePromise;
  log("close outcome:", JSON.stringify(outcome).slice(0, 500), elapsed());
  writeFileSync(join(outDir, "summary.json"), JSON.stringify({ label, outcome, elapsedMs: Date.now() - t0 }, null, 2));
} catch (e) {
  log("FATAL", e?.name, String(e?.message ?? e).slice(0, 400));
} finally {
  // Leave a stalled host for inspection; the caller cleans up.
}
process.exit(0);
