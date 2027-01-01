/**
 * Public workspace API (#363, W1 of `specs/workspace-editing.md`
 * §3; parent #345 / program #337).
 *
 * `ae.workspace()` returns a handle whose operations run the W1
 * contract: `observe`/`listWorkspaces`/`verifyRestore` are observe-class
 * (menu checkmark identity, panel frames, read-only workspace XML);
 * `switchTo`/`arrange` are mutate-gui and stay gated — the production
 * gate refuses them until the A-SAFETY review clears a workspace
 * mutation class (`docs/gui-supervision-safety-gates.md`).
 *
 * Honesty rules carried from `ae.menuBar()`/`ae.panel()`:
 *
 *   - No owned, attested target → construction throws `WorkspaceError`
 *     `unavailable`; there is no honest screen to observe.
 *   - macOS only in this slice. Windows reports `unsupported`.
 *   - `arrange` additionally needs the drag vehicle, which does not
 *     exist yet (the B-IME `mouse-drag` poster is unimplemented) — it
 *     reports `unsupported` even where the gate would allow.
 *   - AE's menu checkmark fidelity, real drag docking and workspace XML
 *     write timing are all unverified on a real host; every capability
 *     reports `automated test` at most.
 */

import { MacGuiRecovery, type GuiRecoveryOptions } from "../../driver/recover/gui-recovery.js";
import { censusRunnerInSession } from "../../driver/recover/gui-recovery.js";
import { displayCensus } from "../../platform/darwin/observe/display-census.js";
import type { CensusRunner } from "../../platform/darwin/observe/window-census.js";
import { MacMenuSurface, type MacMenuSurfaceOptions } from "../../menus/darwin.js";
import {
  DockedPaneObserver,
} from "../../panels/docked/observer.js";
import { resolvePanelTarget } from "../../panels/resolve.js";
import type {
  DockedPaneLocator,
} from "../../panels/docked/resolve.js";
import type { PanelLocator, PanelTarget } from "../../panels/types.js";
import { WorkspaceController } from "../../workspace/controller.js";
import { workspaceMutationGate } from "../../workspace/gate.js";
import type { MenuMutationGate } from "../../menus/controller.js";
import { resolveMenuAxHelperPath } from "../../platform/darwin/vendor/menu-assets.js";
import {
  WorkspaceError,
  type WorkspaceArrangeRequest,
  type WorkspaceArrangeResult,
  type WorkspaceMenuEntry,
  type WorkspaceMenuPath,
  type WorkspaceMonitorReport,
  type WorkspaceMutationGate,
  type WorkspaceObservation,
  type WorkspacePollOptions,
  type WorkspaceRestoreReport,
  type WorkspaceSurfaceOps,
  type WorkspaceSwitchResult,
} from "../../workspace/types.js";
import type { GuiObservationTarget, GuiObservationSeams } from "../lifecycle/gui-state.js";
import { observeOp, type OpTelemetry } from "../../observability/telemetry.js";
import { macDockedPaneOps } from "../dialogs/docked-pane.js";
import type { DockedPaneSeams } from "../dialogs/docked-pane.js";
import {
  snapshotWorkspaceStore,
} from "../../workspace-xml/reader.js";
import type {
  DiscoverOptions,
} from "../../workspace-xml/paths.js";

export type {
  WorkspaceArrangeDestination,
  WorkspaceArrangeExpectation,
  WorkspaceArrangeRequest,
  WorkspaceArrangeResult,
  WorkspaceDragRequest,
  WorkspaceDragVerdict,
  WorkspaceErrorCode,
  WorkspaceIdentity,
  WorkspaceMenuEntry,
  WorkspaceMenuPath,
  WorkspaceMonitorReport,
  WorkspaceObservation,
  WorkspaceObservationFailure,
  WorkspacePanelFrame,
  WorkspacePollOptions,
  WorkspaceRestoreReport,
  WorkspaceSurfaceOps,
  WorkspaceSwitchResult,
  WorkspaceTarget,
  WorkspaceXmlComparison,
  WorkspaceXmlEvidence,
} from "../../workspace/types.js";
export { WorkspaceError } from "../../workspace/types.js";
export { workspaceFramesMatch, compareWorkspaceFrames } from "../../workspace/controller.js";
export { DEFAULT_WORKSPACE_MENU_PATH } from "../../workspace/types.js";
export {
  discoverWorkspaceXml,
  resolveWorkspacePreferencesDir,
  compareVersionDirNames,
  WORKSPACE_STORE_NAMES,
} from "../../workspace-xml/paths.js";
export {
  inspectWorkspaceXml,
  snapshotWorkspaceStore,
  workspaceXmlRef,
  extractWorkspaceNames,
} from "../../workspace-xml/reader.js";
export type {
  DiscoverOptions,
  ResolvePreferencesOptions,
} from "../../workspace-xml/paths.js";
export type {
  InspectedWorkspaceXml,
  MissingWorkspaceStore,
  WorkspaceDiscovery,
  WorkspaceLayout,
  WorkspaceStoreKind,
  WorkspaceStoreSnapshot,
  WorkspaceXmlErrorCode,
  WorkspaceXmlFile,
  WorkspaceXmlInspection,
  WorkspaceXmlRef,
} from "../../workspace-xml/types.js";
export { WorkspaceXmlError } from "../../workspace-xml/types.js";

/*
 * Multi-monitor / DPI surface (#370, spec §9 "Multi-monitor / DPI"; W4+
 * of specs/workspace-editing.md). The contract types live in
 * src/workspace/monitors/; the macOS census probe is
 * src/platform/darwin/observe/display-census.ts. All observe-class.
 */
export {
  assessFrameMonitors,
  classifyTopology,
  displaysForFrame,
  monitorEvidence,
  toMonitorDisplay,
} from "../../workspace/monitors/index.js";
export type {
  FrameMonitorInfo,
  MonitorCensus,
  MonitorDisplay,
  MonitorEvidence,
  MonitorTopology,
} from "../../workspace/monitors/types.js";
export {
  DISPLAY_CENSUS_SCRIPT,
  displayCensus,
  parseDisplayCensus,
} from "../../platform/darwin/observe/display-census.js";
export type { DisplayCensus, DisplayInfo } from "../../platform/darwin/observe/display-census.js";

/** Per-capability honesty record, same shape as `PanelCapability`. */
export type WorkspaceCapability = {
  readonly support: "implemented" | "partial" | "unsupported" | "unavailable";
  readonly verification:
    | "implemented"
    | "automated test"
    | "fake/mock only"
    | "verified on real host";
  readonly reason: string | null;
};

/** What this build can do with workspaces on this platform. */
export type WorkspaceCapabilities = {
  readonly platform: "darwin" | "win32";
  readonly observe: WorkspaceCapability;
  readonly switchWorkspace: WorkspaceCapability;
  readonly arrange: WorkspaceCapability;
  readonly verifyRestore: WorkspaceCapability;
  /**
   * Multi-monitor / DPI evidence (#370): display census, per-frame
   * display membership and mixed-DPI flags recorded on observations and
   * restore reports. Observe-class.
   */
  readonly monitors: WorkspaceCapability;
};

/** The verification level every workspace claim carries until real-host proof. */
const VERIFICATION: WorkspaceCapability["verification"] = "automated test";

/**
 * What this build supports for workspace editing on `platform`.
 * Windows is deliberately all-unsupported: the menu-bar, pane-walk and
 * drag vehicles are macOS-only in this slice.
 */
export function workspaceCapabilities(platform: NodeJS.Platform): WorkspaceCapabilities {
  if (platform !== "darwin") {
    const unsupported: WorkspaceCapability = {
      support: "unsupported",
      verification: "implemented",
      reason:
        "workspace editing is implemented for macOS only in this slice; " +
        "the Windows menu/pane/drag vehicles are separate tickets",
    };
    return {
      platform: "win32",
      observe: unsupported,
      switchWorkspace: unsupported,
      arrange: unsupported,
      verifyRestore: unsupported,
      monitors: {
        support: "unsupported",
        verification: "implemented",
        reason:
          "multi-monitor/DPI restore is design + contract only on Windows: " +
          "the census is physical px and needs GetDpiForWindow / an " +
          "awareness context (spec §9); no real-host claim is made",
      },
    };
  }
  return {
    platform: "darwin",
    observe: {
      support: "implemented",
      verification: VERIFICATION,
      reason:
        "menu checkmark identity + panel frames + read-only workspace XML " +
        "are wired but AE's menu AX fidelity and the XML layout are " +
        "unverified on a real host",
    },
    switchWorkspace: {
      support: "implemented",
      verification: "verified on real host",
      reason:
        "permitted by workspaceMutationGate() on the #509-cleared " +
        "menu-invoke class; verified end-to-end on owned AE 2027 — " +
        "ja menu path resolved through the declared candidates, " +
        "AXPress dispatched, and the checkmark postcondition flipped " +
        "to the requested workspace with panel-frame deltas " +
        "(docs/evidence/realhost-2026-12-02/workspace-switch-509.json)",
    },
    arrange: {
      support: "unsupported",
      verification: VERIFICATION,
      reason:
        "no drag vehicle exists yet — the B-IME mouse-drag poster " +
        "(specs/ime-input.md §6, #372) is unimplemented, so arrange " +
        "refuses unsupported even where the mutation gate would allow",
    },
    verifyRestore: {
      support: "implemented",
      verification: VERIFICATION,
      reason:
        "frame-equality + XML-record comparison is observe-class and runs " +
        "wherever an owned target is attested; what it proves about a real " +
        "AE restore is unverified on a real host",
    },
    monitors: {
      support: "implemented",
      verification: VERIFICATION,
      reason:
        "display census (CGGetActiveDisplayList bounds/pixels/backingScale) " +
        "+ per-frame display membership and mixed-DPI flags are observe-" +
        "class evidence; single-display hosts report topology \"single\" " +
        "honestly, and per-monitor restore fidelity stays unverified on a " +
        "real host (spec §11)",
    },
  };
}

/** Seams the production adapter needs; mirrors `MenuSeams`/`PanelSeams`. */
export type WorkspaceSeams = GuiObservationSeams &
  DockedPaneSeams & {
    /** Mutation gate override — production falls back to the A-SAFETY gate (switch permitted, arrange refused). */
    readonly authorizeMutation?: WorkspaceMutationGate;
    /** Where the Workspace submenu lives; defaults to English "Window > Workspace". */
    readonly menuPath?: WorkspaceMenuPath;
    /**
     * Declared menu-path candidates (locales) probed in order; defaults
     * to `DEFAULT_WORKSPACE_MENU_PATHS` (en + ja). `menuPath` wins when
     * both are set.
     */
    readonly menuPaths?: readonly WorkspaceMenuPath[];
    /**
     * Menu-invoke allowlist applied to resolved titles before the press;
     * defaults to the #509 `menuInvokeGate()` cleared-scope check.
     */
    readonly authorizeMenuInvoke?: MenuMutationGate;
    /**
     * `menu-ax` helper override forwarded to `MacMenuSurface`: a path
     * forces the compiled vehicle, `null` forces osascript, and absent
     * auto-resolves via `ensureDarwinMenuHelper` (memoized). Without it
     * the osascript listing cannot enumerate AE's ~1200-item menu tree
     * in reasonable time.
     */
    readonly menuAxPath?: string | null;
    /** Bounded postcondition polling overrides (defaults in the controller). */
    readonly poll?: WorkspacePollOptions;
    /** Docked panes tracked by every observation (bounded AX walk each). */
    readonly dockedPanes?: readonly DockedPaneLocator[];
    /** Workspace-XML discovery overrides (explicit preferencesDir/aeVersion for tests). */
    readonly xml?: DiscoverOptions;
    /**
     * Display-census exec seam (#370). Production runs the CLT-python
     * CoreGraphics probe inside the target session via
     * `censusRunnerInSession`; tests inject a stub. An unavailable
     * census degrades monitor evidence to `unknown`, never to a guess.
     */
    readonly displayCensusRun?: CensusRunner;
    readonly ownerId?: string;
    /** Pid-identity re-check, forwarded to the macOS surfaces. */
    readonly verifyProcess?: GuiRecoveryOptions["verifyProcess"];
  };

function menuSurfaceOptions(
  target: GuiObservationTarget,
  seams: WorkspaceSeams,
  allowConsoleSession: boolean,
): MacMenuSurfaceOptions {
  return {
    session: target.session,
    pid: target.pid,
    allowConsoleSession,
    ...(seams.stateRoot === undefined ? {} : { stateRoot: seams.stateRoot }),
    ...(seams.ownerId === undefined ? {} : { ownerId: seams.ownerId }),
    ...(seams.lease === undefined ? {} : { lease: seams.lease }),
    ...(seams.runSession === undefined ? {} : { runSession: seams.runSession }),
    ...(seams.verifyProcess === undefined
      ? {}
      : { verifyProcess: seams.verifyProcess }),
    ...(seams.readTargetSession === undefined
      ? {}
      : { readTargetSession: seams.readTargetSession }),
    ...(seams.consoleUid === undefined ? {} : { consoleUid: seams.consoleUid }),
    ...(resolveMenuAxHelperPath(seams.menuAxPath) === null
      ? {}
      : { menuAxPath: resolveMenuAxHelperPath(seams.menuAxPath) as string }),
  };
}

/**
 * Bind the platform-neutral controller to the macOS surfaces. Two
 * `MacMenuSurface` views share the target like `menuBarForTarget`:
 * observation may run in the console session; the mutator does too —
 * the #509 A-SAFETY decision cleared the menu-ax `AXPress` vehicle as
 * target-scoped (it moves neither cursor nor focus, and dispatch was
 * proven with the target inactive), the same posture `ae.menuBar()`
 * adopted. The resolved titles still pass the menu-invoke allowlist in
 * the controller before any press.
 */
function macWorkspaceOps(
  target: GuiObservationTarget,
  seams: WorkspaceSeams,
): WorkspaceSurfaceOps {
  const {
    authorizeMutation: _gate,
    menuPath: _menuPath,
    menuPaths: _menuPaths,
    authorizeMenuInvoke: _menuInvokeGate,
    menuAxPath: _menuAxPath,
    poll: _poll,
    dockedPanes: _panes,
    xml: _xml,
    displayCensusRun: _displayRun,
    bounds: _bounds,
    ...surfaceSeams
  } = seams;
  const guiBase: GuiRecoveryOptions = {
    session: target.session,
    pid: target.pid,
    allowConsoleSession: true,
    ...surfaceSeams,
  };
  const observer = new MacGuiRecovery(guiBase);
  const paneObserver = new DockedPaneObserver({
    pid: target.pid,
    ops: macDockedPaneOps(target, seams),
  });
  let mutator: MacMenuSurface | null = null;
  return {
    observeMenuBar: () =>
      new MacMenuSurface(menuSurfaceOptions(target, seams, true)).listMenuBar(),
    invokeMenuItem: (invoke) => {
      if (mutator === null) {
        mutator = new MacMenuSurface(menuSurfaceOptions(target, seams, true));
      }
      return mutator.invokeMenuItem(invoke);
    },
    observeWindows: () => observer.listWindows(),
    resolvePanel: (locator: PanelLocator): PanelTarget => {
      const state = observer.listWindows();
      const census = observer.windowServerWindows();
      return resolvePanelTarget({
        pid: target.pid,
        state,
        census: census.available ? census.windows : [],
        locator,
      }).target;
    },
    resolveDockedPane: (locator: DockedPaneLocator) => paneObserver.identify(locator),
    // No `drag`: the B-IME mouse-drag poster does not exist yet, so
    // `arrange` reports `unsupported` — deliberately absent, not stubbed.
    snapshotXml: () => snapshotWorkspaceStore(seams.xml ?? {}),
    // #370: the display census runs inside the target session like the
    // window census — the session's own WindowServer view, never the
    // caller's desktop by accident. Observe-class; a failed probe is
    // `available: false`, not an empty ("single display") guess.
    enumerateDisplays: () => {
      const census = displayCensus(
        seams.displayCensusRun ??
          censusRunnerInSession(target.session, seams.runSession),
      );
      return census.available
        ? { available: true, displays: census.displays }
        : { available: false, reason: census.reason };
    },
  };
}

/**
 * A handle to the session's owned After Effects workspace (#363). Every
 * method re-observes — a `Workspace` is a locator, not a handle, so a
 * workspace that changed is re-proven or refused rather than silently
 * retargeted.
 */
export class Workspace {
  readonly #controller: WorkspaceController;
  readonly #telemetry: OpTelemetry | undefined;

  constructor(controller: WorkspaceController, telemetry?: OpTelemetry) {
    this.#controller = controller;
    this.#telemetry = telemetry;
  }

  /**
   * One observe pass: active-workspace identity from the menu checkmark,
   * panel frames (windows plus the configured docked panes), and the
   * read-only workspace-XML store. Observe-class.
   */
  observe(options?: {
    readonly dockedPanes?: readonly DockedPaneLocator[];
  }): Promise<WorkspaceObservation> {
    return observeOp(this.#telemetry, "workspace.observe", options, () =>
      Promise.resolve().then(() => this.#controller.observe(options)),
    );
  }

  /**
   * The Workspace submenu's leaf entries with check state and XML
   * persistence — the discovery read for picking a `switchTo` target.
   * Observe-class.
   */
  listWorkspaces(): Promise<WorkspaceMenuEntry[]> {
    return observeOp(this.#telemetry, "workspace.listWorkspaces", undefined, () =>
      Promise.resolve().then(() => this.#controller.listWorkspaces()),
    );
  }

  /**
   * Switch the active workspace through the Window > Workspace menu —
   * the GUI path only. Mutate-gui: permitted by `workspaceMutationGate()`
   * on the #509-cleared menu-invoke class, re-resolved before the act,
   * bounded checkmark poll,
   * never resent.
   */
  switchTo(name: string): Promise<WorkspaceSwitchResult> {
    return observeOp(this.#telemetry, "workspace.switchTo", { name }, () =>
      this.#controller.switchTo(name),
    );
  }

  /**
   * Arrange a panel by real drag (dock↔float, tab regroup, window move).
   * Mutate-gui and vehicle-dependent: reports `unsupported` until the
   * B-IME drag poster lands, `refused` while the A-SAFETY gate holds.
   */
  arrange(request: WorkspaceArrangeRequest): Promise<WorkspaceArrangeResult> {
    return observeOp(this.#telemetry, "workspace.arrange", { request }, () =>
      this.#controller.arrange(request),
    );
  }

  /**
   * Verify a prior `observe()` against the live screen — active
   * workspace name, panel frames within tolerance, XML persistence
   * records. Observe-class; this is the restore-verification half of
   * the save/restore AC.
   */
  verifyRestore(
    expected: WorkspaceObservation,
    options?: { readonly tolerance?: number },
  ): Promise<WorkspaceRestoreReport> {
    return observeOp(this.#telemetry, "workspace.verifyRestore", options, () =>
      Promise.resolve().then(() =>
        this.#controller.verifyRestore(expected, options),
      ),
    );
  }

  /**
   * A fresh observe pass plus its monitor/DPI assessment (#370):
   * display topology (single/multi/unknown), which displays each panel
   * frame intersects, and mixed-DPI flags for frames straddling
   * displays with different backing scales. Observe-class — the
   * pre-flight read before trusting a restore verdict on a
   * mixed-resolution desktop. On a single-display host this honestly
   * reports `topology.status: "single"`; an unavailable census reports
   * `"unknown"`, never a guessed topology.
   */
  monitorReport(options?: {
    readonly dockedPanes?: readonly DockedPaneLocator[];
  }): Promise<WorkspaceMonitorReport> {
    return observeOp(this.#telemetry, "workspace.monitorReport", options, () =>
      Promise.resolve().then(() => this.#controller.monitorReport(options)),
    );
  }
}

/**
 * The `ae.workspace()` body: attest the owned target, refuse
 * unsupported platforms, and bind the controller. `target === null`
 * means no owned pid/session is provable — same fail-closed shape as
 * `menuBarForTarget`/`panelForTarget`.
 */
export function workspaceForTarget(
  target: GuiObservationTarget | null,
  seams: WorkspaceSeams = {},
  telemetry?: OpTelemetry,
): Workspace {
  if (target === null) {
    throw new WorkspaceError(
      "unavailable",
      "no owned After Effects process and GUI session is attested for this session " +
        "(ownership must be \"owned\" and the transport must name its target); " +
        "there is no proven screen to observe a workspace on",
    );
  }
  if (process.platform !== "darwin") {
    throw new WorkspaceError(
      "unsupported",
      `workspace editing is implemented for macOS only in this slice; ` +
        `platform is ${process.platform}`,
    );
  }
  const controller = new WorkspaceController({
    pid: target.pid,
    ops: macWorkspaceOps(target, seams),
    // The A-SAFETY gate is wired explicitly, not left to the
    // controller's fail-closed default: docs/gui-supervision-safety-gates.md
    // is the policy source and src/workspace/gate.ts its flip point.
    authorizeMutation: seams.authorizeMutation ?? workspaceMutationGate(),
    ...(seams.menuPath === undefined ? {} : { menuPath: seams.menuPath }),
    ...(seams.menuPaths === undefined ? {} : { menuPaths: seams.menuPaths }),
    ...(seams.authorizeMenuInvoke === undefined
      ? {}
      : { authorizeMenuInvoke: seams.authorizeMenuInvoke }),
    ...(seams.poll === undefined ? {} : { poll: seams.poll }),
    ...(seams.dockedPanes === undefined ? {} : { dockedPanes: seams.dockedPanes }),
  });
  return new Workspace(controller, telemetry);
}
