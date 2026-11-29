/**
 * Issue #481 probe: WHEN does the project-conversion dialog appear?
 * Opens the 26.5 fixture on AE 2027 and polls ae.guiState({readings:true})
 * at open time, after a settle, and again right before close — read-only.
 *
 * Run: node probe-conversion-dialog.mjs <label>
 */
import { AfterEffects } from "../../../../dist/index.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const EVIDENCE = join(HERE, "..");
const FIXTURE = join(EVIDENCE, "fixtures", "fixture.aep");
const AE_2027_INSTALL = "/Applications/Adobe After Effects 2027";
const label = process.argv[2] ?? "probe1";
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
        title: w.title, blocking: w.blocking,
        classification: w.classification?.kind ?? w.classification,
        dialogClass: w.classification?.dialogClass ?? null,
        texts: (w.texts ?? []).slice(0, 4), buttons: w.buttons,
      })),
      assessment: gs.assessment,
      dialogReadings: (gs.dialogReadings ?? []).map((r) => ({
        surfaceId: r.surfaceId, confidence: r.confidence,
        bodyText: r.bodyText?.slice(0, 400), buttons: r.buttons,
      })),
    };
    writeFileSync(join(outDir, `${tag}.json`), JSON.stringify(slim, null, 2));
    log(tag, gs.status, "windows=", (gs.windows ?? []).length,
      "blocking=", (gs.windows ?? []).filter((w) => w.blocking).length,
      "assessment=", gs.assessment?.action);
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
  const opened = await ae.openProject(FIXTURE, { unsavedChanges: "discard" });
  log("project open returned", elapsed());
  await snap(ae, "01-right-after-open");

  await new Promise((r) => setTimeout(r, 8000));
  await snap(ae, "02-after-8s");

  const pinfo = await opened.info();
  log("project.info", JSON.stringify(pinfo), elapsed());
  await snap(ae, "03-after-info");

  await new Promise((r) => setTimeout(r, 15000));
  await snap(ae, "04-after-15s-more");

  log("close(discard)…", elapsed());
  const closePromise = ae.close({ unsavedChanges: "discard" })
    .then((r) => ({ ok: true, result: r }))
    .catch((e) => ({ ok: false, error: { name: e?.name, message: String(e?.message ?? e) } }));
  let settled = false;
  closePromise.then(() => { settled = true; });
  const until = Date.now() + 150_000;
  let poll = 5;
  while (Date.now() < until && !settled) {
    await new Promise((r) => setTimeout(r, 10000));
    poll += 1;
    await snap(ae, `close-poll-${poll}`);
  }
  const outcome = await closePromise;
  log("close outcome:", JSON.stringify(outcome).slice(0, 400), elapsed());
  writeFileSync(join(outDir, "summary.json"), JSON.stringify({ label, outcome, elapsedMs: Date.now() - t0 }, null, 2));
} catch (e) {
  log("FATAL", e?.name, String(e?.message ?? e).slice(0, 400));
} finally {
  // Leave a stalled host for inspection; the caller cleans up.
}
process.exit(0);
