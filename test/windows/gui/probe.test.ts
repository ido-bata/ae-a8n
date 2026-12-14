/**
 * Windows GUI probe (#282): parsing, mapping and honesty rules for the
 * Win32 census + UIA observation, driven entirely by fake NDJSON fixtures.
 * No Windows host is required or claimed — real-host verification is
 * recorded separately as pending.
 */

import { describe, expect, it } from "vitest";

import type { CommandResult, CommandRunner, ProbeCommand } from "../../../src/platform/windows/session/probe.js";
import {
  WindowsGuiProbe,
  isBlockingWindowsWindow,
  parseWindowsGuiObservation,
  windowsGuiHostState,
  windowsGuiWindowToDialog,
  type WindowsWindowCensus,
} from "../../../src/platform/windows/gui-probe.js";
import { windowsGuiObserveScript } from "../../../src/platform/windows/gui/observe-script.js";
import { snapshotToBlocking } from "../../../src/supervision/observe/probe.js";

function line(record: unknown): string {
  return `${JSON.stringify(record)}\n`;
}

function meta(overrides: Record<string, unknown> = {}): string {
  return line({
    type: "meta",
    pid: 4321,
    exists: true,
    responding: true,
    sessionId: 1,
    startTime: "2026-11-20T00:00:00.0000000Z",
    imageName: "AfterFX",
    ...overrides,
  });
}

function session(overrides: Record<string, unknown> = {}): string {
  return line({ type: "session", foregroundPid: 9999, locked: false, ...overrides });
}

function windowRecord(overrides: Record<string, unknown> = {}): string {
  return line({
    type: "window",
    hwnd: "65538",
    title: "After Effects",
    className: "AE_MainWindow",
    visible: true,
    enabled: true,
    iconic: false,
    rect: [0, 0, 1920, 1040],
    ownerPid: 4321,
    ownerHwnd: "0",
    ownerEnabled: null,
    threadId: 777,
    responding: true,
    sessionId: 1,
    ...overrides,
  });
}

function uiaRecord(hwnd: string, overrides: Record<string, unknown> = {}): string {
  return line({
    type: "uia",
    hwnd,
    ok: true,
    controlType: "ControlType.Window",
    name: "After Effects",
    automationId: "",
    enabled: true,
    texts: [],
    buttons: [],
    elementCount: 12,
    ...overrides,
  });
}

function done(overrides: Record<string, unknown> = {}): string {
  return line({
    type: "done",
    windows: 1,
    uiaOk: 1,
    uiaFailed: 0,
    truncated: false,
    timedOut: false,
    censusComplete: true,
    uiaComplete: true,
    ...overrides,
  });
}

function census(overrides: Partial<WindowsWindowCensus> = {}): WindowsWindowCensus {
  return {
    hwnd: "65538",
    title: "",
    className: "#32770",
    visible: true,
    enabled: true,
    iconic: false,
    rect: [10, 10, 210, 110],
    ownerPid: 4321,
    ownerHwnd: "65536",
    ownerEnabled: false,
    threadId: 777,
    responding: true,
    sessionId: 1,
    ...overrides,
  };
}

function fakeRunner(stdout: string, exitCode = 0, stderr = ""): CommandRunner & { calls: ProbeCommand[] } {
  const calls: ProbeCommand[] = [];
  return {
    calls,
    run(command: ProbeCommand): Promise<CommandResult> {
      calls.push(command);
      return Promise.resolve({ stdout, stderr, exitCode });
    },
  };
}

describe("parseWindowsGuiObservation", () => {
  it("returns null without a meta record", () => {
    expect(parseWindowsGuiObservation("")).toBeNull();
    expect(parseWindowsGuiObservation("not json\n{\"type\":\"window\"}\n")).toBeNull();
  });

  it("parses meta, session, windows, uia and done records", () => {
    const observation = parseWindowsGuiObservation(
      meta() +
        session() +
        windowRecord() +
        uiaRecord("65538", { texts: ["Save changes?"], buttons: ["Save", "Don't Save"] }) +
        done(),
    );
    expect(observation).not.toBeNull();
    expect(observation!.pid).toBe(4321);
    expect(observation!.process.exists).toBe(true);
    expect(observation!.process.responding).toBe(true);
    expect(observation!.locked).toBe(false);
    expect(observation!.foregroundPid).toBe(9999);
    expect(observation!.windows).toHaveLength(1);
    expect(observation!.windows[0]!.className).toBe("AE_MainWindow");
    const uia = observation!.uia.get("65538");
    expect(uia?.ok).toBe(true);
    if (uia?.ok) {
      expect(uia.texts).toEqual(["Save changes?"]);
      expect(uia.buttons).toEqual(["Save", "Don't Save"]);
    }
    expect(observation!.malformedLines).toBe(0);
  });

  it("counts malformed lines and keeps the good records", () => {
    const observation = parseWindowsGuiObservation(
      meta() + "garbage{\n" + windowRecord() + session() + done(),
    );
    expect(observation).not.toBeNull();
    expect(observation!.malformedLines).toBe(1);
    expect(observation!.windows).toHaveLength(1);
  });

  it("treats a missing session record as unknown lock/foreground, not false", () => {
    const observation = parseWindowsGuiObservation(meta() + windowRecord() + done());
    expect(observation!.locked).toBeNull();
    expect(observation!.foregroundPid).toBeNull();
  });

  it("reads census-error and uia-unavailable records", () => {
    const observation = parseWindowsGuiObservation(
      meta() +
        line({ type: "census-error", error: "Add-Type failed" }) +
        line({ type: "uia-unavailable", error: "assembly missing" }) +
        done(),
    );
    expect(observation!.censusError).toBe("Add-Type failed");
    expect(observation!.uiaUnavailable).toBe("assembly missing");
  });
});

describe("windowsGuiWindowToDialog / isBlockingWindowsWindow", () => {
  it("marks a visible #32770 dialog blocking", () => {
    expect(isBlockingWindowsWindow(census())).toBe(true);
    const dialog = windowsGuiWindowToDialog(census(), undefined);
    expect(dialog.blocking).toBe(true);
    expect(dialog.role).toBe("#32770");
  });

  it("marks an owned window blocking only when its owner is disabled", () => {
    const modal = census({ className: "AE_Dialog", ownerEnabled: false });
    expect(isBlockingWindowsWindow(modal)).toBe(true);
    const popup = census({ className: "AE_Popup", ownerEnabled: true });
    expect(isBlockingWindowsWindow(popup)).toBe(false);
  });

  it("never marks an invisible window blocking", () => {
    expect(isBlockingWindowsWindow(census({ visible: false }))).toBe(false);
    expect(isBlockingWindowsWindow(census({ visible: false, ownerEnabled: false }))).toBe(false);
  });

  it("never marks measured app-chrome classes blocking, even under a disabled owner (#329)", () => {
    // device-windows evidence: a floating `DroverLord - Window Class`
    // panel owned by the modal-disabled main window was counted as a
    // second blocking window next to the real #32770 Script Alert.
    for (const className of ["DroverLord - Window Class", "DroverLord - Frame Window"]) {
      const chrome = census({ className, ownerEnabled: false });
      expect(isBlockingWindowsWindow(chrome)).toBe(false);
      expect(windowsGuiWindowToDialog(chrome, undefined).blocking).toBe(false);
    }
  });

  it("still marks an unmeasured class blocking under a disabled owner (#329)", () => {
    // Only measured chrome is excluded: an unknown helper keeps the
    // safe over-detection until census evidence classifies it.
    const unknown = census({ className: "SomeHelper_Window", ownerEnabled: false });
    expect(isBlockingWindowsWindow(unknown)).toBe(true);
  });

  it("maps UIA control type, texts and buttons through", () => {
    const uia = {
      ok: true as const,
      controlType: "ControlType.Pane",
      name: "Dialog",
      automationId: "dlgSave",
      enabled: true,
      texts: ["Do you want to save?"],
      buttons: ["Save", "Don't Save", "Cancel"],
      elementCount: 30,
    };
    const dialog = windowsGuiWindowToDialog(census(), uia);
    expect(dialog.subrole).toBe("ControlType.Pane");
    expect(dialog.texts).toEqual(["Do you want to save?"]);
    expect(dialog.buttons).toEqual(["Save", "Don't Save", "Cancel"]);
  });

  it("preserves census evidence and names the UIA failure when UIA fails", () => {
    const dialog = windowsGuiWindowToDialog(census({ title: "Crash Repair" }), {
      ok: false,
      error: "access denied",
    });
    expect(dialog.title).toBe("Crash Repair");
    expect(dialog.role).toBe("#32770");
    expect(dialog.blocking).toBe(true);
    expect(dialog.texts[0]).toContain("UIA inspection unavailable");
  });
});

describe("windowsGuiHostState", () => {
  function observation(overrides: {
    exists?: boolean;
    locked?: boolean | null;
    responding?: boolean | null;
    censusError?: string | null;
    completed?: boolean;
    censusComplete?: boolean;
  }): Parameters<typeof windowsGuiHostState>[0] {
    return {
      pid: 4321,
      process: {
        exists: overrides.exists ?? true,
        responding: overrides.responding === undefined ? true : overrides.responding,
        sessionId: 1,
        startTime: null,
        imageName: "AfterFX",
      },
      foregroundPid: null,
      locked: overrides.locked === undefined ? false : overrides.locked,
      windows: [],
      uia: new Map(),
      censusError: overrides.censusError ?? null,
      uiaUnavailable: null,
      truncated: false,
      completed: overrides.completed ?? true,
      timedOut: false,
      censusComplete: overrides.censusComplete ?? true,
      uiaComplete: true,
      malformedLines: 0,
    };
  }

  it("reports process-gone for a dead pid", () => {
    expect(windowsGuiHostState(observation({ exists: false }))).toBe("process-gone");
  });

  it("reports gui-session-lost when the session is locked", () => {
    expect(windowsGuiHostState(observation({ locked: true }))).toBe("gui-session-lost");
  });

  it("reports not-responding when the process does not answer", () => {
    expect(windowsGuiHostState(observation({ responding: false }))).toBe("not-responding");
  });

  it("reports unknown when the census failed or responsiveness is unreadable", () => {
    expect(windowsGuiHostState(observation({ censusError: "Add-Type failed" }))).toBe("unknown");
    expect(windowsGuiHostState(observation({ responding: null }))).toBe("unknown");
  });

  it("reports unknown — never none — when the census did not complete (#324)", () => {
    // A killed observer leaves meta/session/window rows but no done record:
    // "no blocking window seen so far" is not "no blocking window".
    expect(windowsGuiHostState(observation({ completed: false }))).toBe("unknown");
    expect(windowsGuiHostState(observation({ censusComplete: false }))).toBe("unknown");
  });

  it("reports none only when everything answered", () => {
    expect(windowsGuiHostState(observation({}))).toBe("none");
  });
});

describe("WindowsGuiProbe", () => {
  const healthy = meta() + session() + windowRecord() + uiaRecord("65538") + done();

  it("refuses off-win32 without running anything", async () => {
    const runner = fakeRunner(healthy);
    const probe = new WindowsGuiProbe(4321, { runner, platform: "darwin" });
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(false);
    expect(runner.calls).toHaveLength(0);
  });

  it("maps a healthy observation into a ProbeSnapshot", async () => {
    const probe = new WindowsGuiProbe(4321, { runner: fakeRunner(healthy), platform: "win32" });
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) {
      return;
    }
    expect(snapshot.host).toBe("none");
    expect(snapshot.windows).toHaveLength(1);
    expect(snapshot.windows[0]!.blocking).toBe(false);
    expect(snapshot.frontmost).toBe(false);
    expect(snapshot.degraded).toBeUndefined();
  });

  it("reports frontmost when the foreground window belongs to the pid", async () => {
    const probe = new WindowsGuiProbe(4321, {
      runner: fakeRunner(meta() + session({ foregroundPid: 4321 }) + windowRecord() + done()),
      platform: "win32",
    });
    const snapshot = await probe.observe();
    expect(snapshot.ok && snapshot.frontmost).toBe(true);
  });

  it("surfaces a blocking dialog window with census evidence", async () => {
    const fixture =
      meta() +
      session() +
      windowRecord({
        hwnd: "65540",
        title: "After Effects",
        className: "#32770",
        ownerHwnd: "65538",
        ownerEnabled: false,
      }) +
      line({ type: "uia", hwnd: "65540", ok: false, error: "access denied" }) +
      done({ windows: 2 });
    const probe = new WindowsGuiProbe(4321, { runner: fakeRunner(fixture), platform: "win32" });
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) {
      return;
    }
    const blocking = snapshot.windows.filter((window) => window.blocking);
    expect(blocking).toHaveLength(1);
    expect(blocking[0]!.role).toBe("#32770");
    expect(snapshot.host).toBe("none");
    expect(snapshot.degraded).toBeDefined();
    const blockingInfo = snapshotToBlocking(snapshot);
    expect(blockingInfo.windows.find((window) => window.blocking)?.tier).toBe("unknown");
  });

  it("counts only the real dialog when app chrome shares the disabled owner (#329)", async () => {
    // The device-windows defect: Script Alert (#32770) plus a floating
    // DroverLord panel, both owned by the disabled main window, reported
    // "2 blocking window(s)". The panel is measured app chrome — it must
    // stay a report-only row and never hold the session blocked.
    const fixture =
      meta() +
      session() +
      windowRecord({
        hwnd: "65538",
        title: "After Effects",
        className: "DroverLord - Window Class",
        ownerHwnd: "0",
        ownerEnabled: null,
      }) +
      windowRecord({
        hwnd: "65540",
        title: "",
        className: "DroverLord - Window Class",
        ownerHwnd: "65538",
        ownerEnabled: false,
      }) +
      windowRecord({
        hwnd: "65542",
        title: "Script Alert",
        className: "#32770",
        ownerHwnd: "65538",
        ownerEnabled: false,
      }) +
      done({ windows: 3 });
    const probe = new WindowsGuiProbe(4321, { runner: fakeRunner(fixture), platform: "win32" });
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) {
      return;
    }
    const blocking = snapshot.windows.filter((window) => window.blocking);
    expect(blocking).toHaveLength(1);
    expect(blocking[0]!.role).toBe("#32770");
    // Both DroverLord rows — the unowned main window and the panel owned
    // by the disabled owner — stay report-only.
    const chrome = snapshot.windows.filter(
      (window) => window.role === "DroverLord - Window Class",
    );
    expect(chrome).toHaveLength(2);
    expect(chrome.every((window) => !window.blocking)).toBe(true);
    expect(snapshotToBlocking(snapshot).detail).toContain("1 blocking window(s)");
  });

  it("reports process-gone without window evidence", async () => {
    const probe = new WindowsGuiProbe(4321, {
      runner: fakeRunner(line({ type: "meta", pid: 4321, exists: false }) + done()),
      platform: "win32",
    });
    const snapshot = await probe.observe();
    expect(snapshot.ok && snapshot.host).toBe("process-gone");
    expect(snapshot.ok && snapshot.windows).toHaveLength(0);
  });

  it("reports gui-session-lost when the session record says locked", async () => {
    const probe = new WindowsGuiProbe(4321, {
      runner: fakeRunner(meta() + session({ locked: true }) + windowRecord() + done()),
      platform: "win32",
    });
    const snapshot = await probe.observe();
    expect(snapshot.ok && snapshot.host).toBe("gui-session-lost");
  });

  it("reports not-responding from process and window evidence", async () => {
    const probe = new WindowsGuiProbe(4321, {
      runner: fakeRunner(
        meta({ responding: false }) +
          session() +
          windowRecord({ responding: false }) +
          done(),
      ),
      platform: "win32",
    });
    const snapshot = await probe.observe();
    expect(snapshot.ok && snapshot.host).toBe("not-responding");
  });

  it("keeps census evidence and marks degraded when the census failed", async () => {
    const probe = new WindowsGuiProbe(4321, {
      runner: fakeRunner(
        meta() +
          line({ type: "census-error", error: "Add-Type compilation failed" }) +
          done({ windows: 0 }),
      ),
      platform: "win32",
    });
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) {
      return;
    }
    expect(snapshot.host).toBe("unknown");
    expect(snapshot.degraded?.join(" ")).toContain("window census failed");
  });

  it("marks degraded when UIA is unavailable but the census answered", async () => {
    const probe = new WindowsGuiProbe(4321, {
      runner: fakeRunner(
        meta() +
          session() +
          windowRecord() +
          line({ type: "uia-unavailable", error: "UIAutomationClient not found" }) +
          done({ uiaOk: 0, uiaFailed: 0 }),
      ),
      platform: "win32",
    });
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) {
      return;
    }
    expect(snapshot.host).toBe("none");
    expect(snapshot.degraded?.join(" ")).toContain("UIA detail missing");
  });

  it("fails closed when the observer output has no meta record", async () => {
    const probe = new WindowsGuiProbe(4321, {
      runner: fakeRunner("", 1, "powershell exploded"),
      platform: "win32",
    });
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(false);
    if (snapshot.ok) {
      return;
    }
    expect(snapshot.reason).toContain("no readable meta");
  });

  it("uses partial NDJSON from a killed observer without fabricating a clean screen", async () => {
    // A timeout kill still leaves the records already proven on stdout;
    // the probe must use them and flag the exit. But with no `done` record
    // the census is incomplete, so host state is unknown — the rows seen so
    // far are evidence, never proof that nothing blocks (#324).
    const probe = new WindowsGuiProbe(4321, {
      runner: fakeRunner(meta() + session() + windowRecord(), 124),
      platform: "win32",
    });
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) {
      return;
    }
    expect(snapshot.host).toBe("unknown");
    expect(snapshot.windows).toHaveLength(1);
    const degraded = snapshot.degraded?.join(" ") ?? "";
    expect(degraded).toContain("observer exited 124");
    expect(degraded).toContain("done record");
  });

  it("returns a bounded degraded snapshot when the observer hits its own deadline", async () => {
    // The script's internal deadline fires mid-census: `done` arrives with
    // timedOut/censusComplete=false. The probe reports the partial evidence
    // honestly — host unknown, degraded notes — instead of none (#324).
    const probe = new WindowsGuiProbe(4321, {
      runner: fakeRunner(
        meta() +
          session() +
          windowRecord() +
          done({ timedOut: true, censusComplete: false, uiaComplete: false, windows: 3 }),
        0,
      ),
      platform: "win32",
    });
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) {
      return;
    }
    expect(snapshot.host).toBe("unknown");
    expect(snapshot.windows).toHaveLength(1);
    const degraded = snapshot.degraded?.join(" ") ?? "";
    expect(degraded).toContain("time budget");
    expect(degraded).toContain("did not cover every enumerated window");
  });

  it("keeps host none when only the UIA walk timed out — the census still completed", async () => {
    const probe = new WindowsGuiProbe(4321, {
      runner: fakeRunner(
        meta() +
          session() +
          windowRecord() +
          line({ type: "uia", hwnd: "65538", ok: false, error: "deadline" }) +
          done({ timedOut: true, censusComplete: true, uiaComplete: false }),
      ),
      platform: "win32",
    });
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(true);
    if (!snapshot.ok) {
      return;
    }
    expect(snapshot.host).toBe("none");
    const degraded = snapshot.degraded?.join(" ") ?? "";
    expect(degraded).toContain("time budget");
    expect(degraded).toContain("UIA walk");
  });

  it("fails closed in bounded time when the runner never answers", async () => {
    // The real runner kills its child at its own timeout, but observe() must
    // stay finite even if the channel itself stalls (#324).
    const stalled: CommandRunner = { run: () => new Promise<CommandResult>(() => {}) };
    const probe = new WindowsGuiProbe(4321, {
      runner: stalled,
      platform: "win32",
      observeDeadlineMs: 50,
    });
    const began = Date.now();
    const snapshot = await probe.observe();
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(snapshot.ok).toBe(false);
    if (snapshot.ok) {
      return;
    }
    expect(snapshot.reason).toContain("did not finish within 50ms");
  });

  it("rejects an invalid pid before spawning", async () => {
    const runner = fakeRunner(healthy);
    const probe = new WindowsGuiProbe(-3, { runner, platform: "win32" });
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(false);
    expect(runner.calls).toHaveLength(0);
  });

  it("accepts a target whose session id matches expectedSessionId", async () => {
    const probe = new WindowsGuiProbe(4321, {
      runner: fakeRunner(healthy),
      platform: "win32",
      expectedSessionId: 1,
    });
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(true);
    if (snapshot.ok) {
      expect(snapshot.host).toBe("none");
      expect(snapshot.degraded).toBeUndefined();
    }
  });

  it("fails closed when the live pid reports a different session (#316)", async () => {
    // The pid was reused by a process on another desktop: this observer's
    // window census cannot see its windows, so any "clean" answer would be
    // fabricated. The snapshot is refused instead.
    const probe = new WindowsGuiProbe(4321, {
      runner: fakeRunner(meta({ sessionId: 7 }) + session() + windowRecord({ sessionId: 7 }) + done()),
      platform: "win32",
      expectedSessionId: 1,
    });
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(false);
    if (!snapshot.ok) {
      expect(snapshot.reason).toContain("session 7");
      expect(snapshot.reason).toContain("session 1");
    }
  });

  it("marks degraded — not refused — when the target session id is unreadable", async () => {
    const probe = new WindowsGuiProbe(4321, {
      runner: fakeRunner(meta({ sessionId: null }) + session() + windowRecord() + done()),
      platform: "win32",
      expectedSessionId: 1,
    });
    const snapshot = await probe.observe();
    expect(snapshot.ok).toBe(true);
    if (snapshot.ok) {
      expect(snapshot.host).toBe("none");
      expect(snapshot.degraded?.join(" ")).toContain("session id unreadable");
    }
  });

  it("still reports process-gone for a dead pid under expectedSessionId", async () => {
    const probe = new WindowsGuiProbe(4321, {
      runner: fakeRunner(line({ type: "meta", pid: 4321, exists: false }) + done()),
      platform: "win32",
      expectedSessionId: 1,
    });
    const snapshot = await probe.observe();
    expect(snapshot.ok && snapshot.host).toBe("process-gone");
  });
});

describe("windowsGuiObserveScript", () => {
  it("interpolates the pid and stays observation-only", () => {
    const script = windowsGuiObserveScript(4321);
    expect(script).toContain("$script:targetPid = 4321");
    // No mutation surface: no input injection, no window manipulation, no
    // UIA invoke patterns.
    for (const forbidden of [
      "SendInput",
      "SendKeys",
      "SetForegroundWindow",
      "SetWindowPos",
      "ShowWindow",
      ".Invoke(",
      "SetFocus",
      "taskkill",
    ]) {
      expect(script).not.toContain(forbidden);
    }
  });

  it("bounds itself with an internal deadline and reports partial evidence (#324)", () => {
    const script = windowsGuiObserveScript(4321);
    // A wall-clock deadline checked before each census row and each UIA
    // walk, and a `done` record that says whether the evidence is complete.
    expect(script).toContain("$script:deadline");
    expect(script).toContain("censusTimedOut");
    expect(script).toContain("uiaTimedOut");
    expect(script).toContain("timedOut");
    expect(script).toContain("censusComplete");
    expect(script).toContain("uiaComplete");
    // The per-window liveness probe keeps its own bound.
    expect(script).toContain("SendMessageTimeout");
  });

  it("re-checks the deadline inside the sibling traversal loop (#332)", () => {
    const script = windowsGuiObserveScript(4321);
    // A sibling scan can run hundreds of elements between dequeues; the
    // deadline must be checked inside that inner loop too, and expiry must
    // leave both traversal loops.
    const siblingWhile = script.indexOf(
      "while ($null -ne $child -and $count -lt $script:maxUiaElements)",
    );
    expect(siblingWhile).toBeGreaterThan(-1);
    const innerDeadline = script.indexOf(
      "if ([DateTime]::UtcNow -gt $script:deadline) { $script:uiaTimedOut = $true; break }",
      siblingWhile,
    );
    const countIncrement = script.indexOf("$count++", siblingWhile);
    expect(innerDeadline).toBeGreaterThan(siblingWhile);
    expect(innerDeadline).toBeLessThan(countIncrement);
    // The outer queue loop also stops once uiaTimedOut is set.
    expect(script).toContain("-and -not $script:uiaTimedOut");
  });

  it("contains only PowerShell comments — `//` is a parse error in PS 5.1 (#332)", () => {
    const cStyle = windowsGuiObserveScript(4321)
      .split("\n")
      .filter((line) => /^\s*\/\//.test(line));
    expect(cStyle).toEqual([]);
  });
});
