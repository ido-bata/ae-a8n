/**
 * Post-mortem observer for a stalled AE 2027 (issue #481): reads the
 * pid/session straight from the OS — no script invoke, so it works while a
 * modal blocks the host — then runs the same dialog-perception pipeline
 * ae.guiState({readings:true}) uses, and writes captures + OCR text.
 *
 * Read-only: AX listing, WindowServer census, screencapture, tesseract.
 * Never presses anything.
 *
 * Run: node observe-stalled.mjs <pid> <outDir>
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const pid = Number(process.argv[2]);
const outDir = process.argv[3] ?? "/tmp/a8n481-observe";
mkdirSync(outDir, { recursive: true });
if (!Number.isInteger(pid) || pid <= 0) {
  console.error("usage: observe-stalled.mjs <pid> [outDir]");
  process.exit(2);
}

const DIST = new URL("../../../../dist/", import.meta.url);
const { readGuiSession, consoleSessionUid } = await import(
  pathToFileURL(join(DIST.pathname, "driver/mac-session.js")).href
);
const { guiStateReport } = await import(
  pathToFileURL(join(DIST.pathname, "api/gui-state.js")).href
);

// Find the uid that owns the pid.
const ps = execFileSync("ps", ["-o", "uid=", "-p", String(pid)], { encoding: "utf-8" }).trim();
const uid = Number(ps);
console.log("pid", pid, "uid", uid);

let session = null;
try {
  session = readGuiSession(uid);
} catch (e) {
  console.log("readGuiSession failed:", e?.message ?? e);
}
if (session === null) {
  // Fall back: the console session's owner may differ; try current uid's session.
  try {
    session = readGuiSession(consoleSessionUid());
  } catch (e) {
    console.log("console readGuiSession failed:", e?.message ?? e);
  }
}
if (session === null) {
  console.error("no GUI session resolvable for uid", uid);
  process.exit(1);
}
console.log("session", JSON.stringify(session));

const report = await guiStateReport(
  { pid, session },
  undefined,
  { evidenceDir: join(outDir, "captures") },
  { readings: true },
);
writeFileSync(join(outDir, "gui-state.json"), JSON.stringify(report, null, 2));
console.log("status:", report.status, report.status === "observed" ? "" : report.reason);
if (report.status === "observed") {
  for (const w of report.windows ?? []) {
    console.log("WIN", JSON.stringify({ title: w.title, role: w.role, subrole: w.subrole, blocking: w.blocking, texts: w.texts, buttons: w.buttons, classification: w.classification }));
  }
  for (const r of report.dialogReadings ?? []) {
    console.log("READ", JSON.stringify({ surfaceId: r.surfaceId, source: r.source, modality: r.modality, confidence: r.confidence, title: r.title, bodyText: r.bodyText, buttons: r.buttons, unreadableReason: r.unreadableReason, capturePath: r.evidence?.capturePath }));
  }
  console.log("assessment:", JSON.stringify(report.assessment));
}
