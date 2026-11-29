/**
 * Issue #481 repro: representative session ops, then ae.close(discard),
 * polling ae.guiState({readings:true}) while the quit wait runs so the
 * blocking modal (「警告」 / 「名称未設定プロジェクト」) is captured with
 * AX + census + OCR evidence before the 120 s EXIT_TIMEOUT_MS fires.
 *
 * Public API only: AfterEffects.launch + ae.* + ae.guiState.
 * Run: node docs/evidence/481-quit-modal/harness/repro-quit-modal.mjs <label>
 */
import { AfterEffects } from "../../../../dist/index.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const EVIDENCE = join(HERE, "..");
const FIXTURE = join(EVIDENCE, "fixtures", "fixture.aep");
const AE_2027_INSTALL = "/Applications/Adobe After Effects 2027";
const label = process.argv[2] ?? "run1";
const outDir = join(EVIDENCE, "captures", label);
mkdirSync(outDir, { recursive: true });

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
const t0 = Date.now();
const elapsed = () => `${Date.now() - t0}ms`;

let ae = null;
const guiSnapshots = [];
let closeOutcome = null;

try {
  log("launch…");
  ae = await AfterEffects.launch({
    sessionRoot: `/tmp/a8n481-${label}`,
    installDir: AE_2027_INSTALL,
    readinessTimeoutMs: 180000,
    timeoutMs: 60000,
    recoveryGraceMs: 60000,
  });
  log("launched", elapsed(), "ownership=", ae.ownership()?.kind);

  const hs = await ae.capabilities();
  log("capabilities ok", hs.contractVersion);
  log("version", await ae.version());

  const opened = await ae.openProject(FIXTURE, { unsavedChanges: "discard" });
  log("project open", elapsed());
  const pinfo = await opened.info();
  const pstate = await opened.state();
  log("project.info", JSON.stringify(pinfo), "state", JSON.stringify(pstate));
  const comps = await ae.comps();
  log("comps", JSON.stringify(comps).slice(0, 200));

  const project = await ae.project();
  const comp = await project.comp("A8N Acceptance");
  const frame = await comp.renderFrame(0, { prefix: `${label}-frame` });
  log("renderFrame", JSON.stringify(frame).slice(0, 200), elapsed());

  // ERRORS=1: deliberately run expected-failure ops first, to test whether
  // host-side errors (caught into failure envelopes) accumulate into AE's
  // posted-error queue and surface as the quit-time 警告 modal (#481).
  if (process.env.ERRORS === "1") {
    const failures = [];
    const attempt = async (name, fn) => {
      try {
        await fn();
        failures.push(`${name}: unexpectedly succeeded`);
      } catch (e) {
        failures.push(`${name}: ${e?.name}: ${String(e?.message ?? e).slice(0, 120)}`);
      }
    };
    await attempt("openProject-missing", () => ae.openProject("/tmp/definitely-not-here.aep", { unsavedChanges: "discard" }));
    await attempt("comp-missing", () => project.comp("No Such Comp"));
    await attempt("openProject-unsaved-refuse", async () => {
      // Make the project dirty first via createComp, then refuse discard.
      await project.createComp({ name: "DirtyProbe", width: 16, height: 16, duration: 1, frameRate: 30 });
      await ae.openProject(FIXTURE, { unsavedChanges: "refuse" });
    });
    await attempt("comp-info-missing-raw", () => ae.comps().then(() => project.comp("Still Missing")));
    log("injected expected failures:", JSON.stringify(failures));
    // Re-open the fixture cleanly for the quit path.
    await ae.openProject(FIXTURE, { unsavedChanges: "discard" });
    log("re-opened fixture after error injection", elapsed());
  }

  // Start close WITHOUT awaiting; poll guiState while the quit wait runs.
  log("close(discard) starting…", elapsed());
  const closePromise = ae
    .close({ unsavedChanges: "discard" })
    .then((r) => ({ ok: true, result: r }))
    .catch((e) => ({ ok: false, error: { name: e?.name, message: String(e?.message ?? e) } }));
  let closeSettled = false;
  closePromise.then(() => { closeSettled = true; });

  // Poll GUI state for the whole quit window (up to ~150 s).
  const pollUntil = Date.now() + 150_000;
  let poll = 0;
  while (Date.now() < pollUntil && !closeSettled) {
    await new Promise((r) => setTimeout(r, 5000));
    poll += 1;
    try {
      const gs = await ae.guiState({ readings: true });
      const snap = {
        at: elapsed(),
        poll,
        status: gs.status,
        windows: (gs.windows ?? []).map((w) => ({
          title: w.title, blocking: w.blocking, classification: w.classification?.kind,
          texts: w.texts?.slice(0, 6), buttons: w.buttons,
        })),
        unaccounted: gs.axUnaccountedCensusWindows,
        assessment: gs.assessment,
        dialogReadings: (gs.dialogReadings ?? []).map((r) => ({
          surfaceId: r.surfaceId, source: r.source, modality: r.modality,
          confidence: r.confidence, title: r.title,
          bodyText: r.bodyText?.slice(0, 800), buttons: r.buttons,
          unreadableReason: r.unreadableReason,
          capturePath: r.evidence?.capturePath,
        })),
      };
      guiSnapshots.push(snap);
      writeFileSync(join(outDir, `gui-${String(poll).padStart(2, "0")}.json`), JSON.stringify(snap, null, 2));
      log(`poll ${poll}`, gs.status, "windows=", (gs.windows ?? []).length,
        "readings=", (gs.dialogReadings ?? []).length,
        "titles=", (gs.windows ?? []).map((w) => w.title).join(" | ").slice(0, 200));
      if (closeSettled) break;
    } catch (e) {
      log(`poll ${poll} guiState error:`, e?.name, String(e?.message ?? e).slice(0, 200));
      if (closeSettled) break;
    }
  }

  closeOutcome = await closePromise;
  log("close outcome:", JSON.stringify(closeOutcome).slice(0, 500), elapsed());
} catch (e) {
  log("FATAL", e?.name, String(e?.message ?? e).slice(0, 500));
  closeOutcome = { ok: false, error: { name: e?.name, message: String(e?.message ?? e) } };
} finally {
  writeFileSync(join(outDir, "summary.json"), JSON.stringify({
    label, elapsedMs: Date.now() - t0, closeOutcome, guiSnapshotCount: guiSnapshots.length,
  }, null, 2));
  // If AE is still running (quit stalled), leave it for manual inspection
  // or census-verified cleanup by the caller — do NOT kill blindly here.
}
process.exit(closeOutcome?.ok ? 0 : 1);
