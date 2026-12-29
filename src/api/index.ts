/**
 * The public automation API.
 *
 * The one thing this layer guarantees: a caller never sees a method name, an
 * envelope, a host script, or a file path used for IPC. Everything below is
 * `ae-a8n`'s business.
 *
 * ```ts
 * const ae = await AfterEffects.launch();
 * const project = await ae.openProject("fixture.aep");
 * const comp = await project.comp("Main");
 * const layer = await comp.layer("Solid 1");
 * const effect = await layer.effects.apply("Example Plugin");
 * await effect.parameter("Amount").set(50);
 * const frame = await comp.renderFrame(0);
 * await ae.close();
 * ```
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { writeOrStorageError } from "../platform/storage-diagnostic.js";
import { dirname, join, resolve } from "node:path";

import { consoleSessionUid, type MacSession } from "../driver/runtime/mac-session.js";
import {
  readLaunchProvenance,
  type LaunchProvenance,
} from "../driver/hosts/launch-provenance.js";
import { errorMessage } from "../errors.js";
import type { TraceEvent } from "../trace.js";
import {
  buildCapabilityHandshake,
  newCapabilityHostNonce,
  type HandshakeResponse,
} from "./capabilities.js";
import { guiStateReport } from "./lifecycle/gui-state.js";
import {
  type Panel,
  panelCapabilities,
  panelForTarget,
  type PanelCapabilities,
  type PanelLocator,
} from "./dialogs/panels.js";
import {
  type MenuBar,
  menuBarForTarget,
  menuCapabilities,
  type MenuCapabilities,
} from "./scene/menus.js";
import {
  type DockedPane,
  dockedPaneForTarget,
  type DockedPaneLocator,
} from "./dialogs/docked-pane.js";
import {
  type Input,
  inputCapabilities,
  inputForTarget,
  inputSessionKind,
} from "./scene/input.js";
import type { GlobalInputAuthorization } from "../input/types.js";
import type { InputCapabilities } from "../input/capabilities.js";
import {
  type FileDialog,
  fileDialogCapabilities,
  fileDialogForTarget,
  type FileDialogCapabilities,
} from "./dialogs/file-dialog.js";
import {
  type ContextMenu,
  contextMenuCapabilities,
  contextMenuForTarget,
  type ContextMenuCapabilities,
} from "./dialogs/context-menu.js";
import {
  type ProjectDialog,
  projectDialogCapabilities,
  projectDialogForTarget,
  type ProjectDialogCapabilities,
} from "./dialogs/project-dialog.js";
import {
  dragDropCapabilities,
  dragDropForTarget,
  type DragDrop,
  type DragDropCapabilities,
} from "./scene/drag-drop.js";
import {
  type RenderQueue,
  renderQueueCapabilities,
  renderQueueForTarget,
  type RenderQueueCapabilities,
} from "./rendering/render-queue.js";
import {
  createRecordingController,
  recordingApiForController,
  type RecordingApi,
} from "./scene/record.js";
import {
  evidenceApiFor,
  type EvidenceApi,
} from "./rendering/render-evidence.js";
import type { RecordingController } from "../evidence/recording.js";
import {
  type Timeline,
  timelineCapabilities,
  timelineForTarget,
  type TimelineCapabilities,
} from "./scene/timeline.js";
import {
  type Workspace,
  workspaceCapabilities,
  workspaceForTarget,
  type WorkspaceCapabilities,
} from "./scene/workspace.js";
import {
  type WindowOps,
  windowOpsCapabilities,
  windowOpsForTarget,
  type WindowOpsCapabilities,
  type WindowOpsOptions,
} from "./scene/window-ops.js";
import {
  type CompView,
  compViewCapabilities,
  compViewForTarget,
  type CompViewCapabilities,
} from "./scene/comp-view.js";
import {
  type EffectControls,
  effectControlsCapabilities,
  effectControlsForTarget,
  type EffectControlsCapabilities,
} from "./scene/effect-controls.js";
import {
  supervisionReport,
} from "../supervision/state.js";
import type {
  PendingRequest,
  SupervisionReport,
} from "../supervision/types.js";
import { writeTeardownVerdict } from "../observability/teardown.js";
import { observeOp } from "../observability/telemetry.js";
import type { StillEvidenceContext } from "../evidence/stills.js";
import type {
  EvidenceIndexSession,
  EvidenceSessionKind,
} from "../evidence/types.js";
import {
  AfterEffectsError,
  EntityNotFoundError,
  ExtensionMethodNotFoundError,
  HostError,
  contextualise,
} from "./errors.js";
import { armInvocation, TimeoutError, waitCutoff, type StopDeadline, type StopOptions, type StopResult } from "../driver/core.js";
import type { HostOwnership } from "../driver/transport.js";
import { HostQuitTimeoutError } from "../driver/script-invocation.js";
import { activateDispatcherForSession } from "./lifecycle/dispatcher-activation.js";
import { attachAfterEffects } from "./lifecycle/attach.js";
import { assertHostSelection, openAfterEffects } from "./lifecycle/launch.js";
import { openRebuiltSession } from "./lifecycle/rebuild.js";
import { terminateSessionHost } from "./lifecycle/terminate.js";
import {
  grantedScopes,
  requireAuthorized,
  requirePositive,
  type Session,
} from "./lifecycle/session.js";

/** What `AfterEffects.close` did. */
export type CloseResult = StopResult;
export type CloseOptions = StopOptions & { readonly timeoutMs?: number };
type CloseAttempt = { readonly result: Promise<CloseResult>; quitAttempted: boolean };
export type { HostOwnership,};
import type { ExpectedModalSpec } from "../driver/recover/expected-modals.js";
import type {
  ActivateDispatcherOptions,
  ApplicationInfo,
  AttachOptions,
  CommandExecution,
  CompInfo,
  DiagnosticsOptions,
  DispatcherActivation,
  GuiStateOptions,
  GuiStateReport,
  LaunchOptions,
  OpenProjectOptions,
  OperationOptions,
  RebuildOptions,
  ResumeOptions,
  TerminateOptions,
  TerminateReport,
  ProjectInfo,
  SessionDiagnostics,
} from "./types.js";

export * from "./errors.js";
export type * from "./types.js";
export type {
  ExpectedModalSpec,
} from "../driver/recover/expected-modals.js";
;
;
export type { EvidenceApi,} from "./rendering/render-evidence.js";
;
export type {
  ConsumerArtifact,

  ConsumerArtifactKind,

  OperationEvidenceCheck,

  OperationEvidenceJoin,
} from "../evidence/consumer.js";
import {
  Comp,
  Effect,
  Effects,
  Layer,
  MenuCommand,
  Parameter,
  Project,
  requireString,
} from "./entities.js";
export { Comp,
 Effect,
 Effects,
 Layer,
 MenuCommand,
 Parameter,
 Project,};
export {
  Panel,

  type PanelCapabilities,

  type PanelLocator,
} from "./dialogs/panels.js";
export {
  MenuBar,

  type MenuCapabilities,
} from "./scene/menus.js";
export {
  DockedPane,

  type DockedPaneBounds,

  type DockedPaneLocator,

  type DockedPaneOps,

  type DockedPaneResolution,

  type DockedPaneRow,

  type DockedPaneSeams,

  type DockedPaneTree,
} from "./dialogs/docked-pane.js";
export {
  Input,

  type InputOps,

  type InputOpsContext,

  type InputOpsFactory,

  type InputSeams,

  type InputSessionKind,

  type InputSurfaceOps,
} from "./scene/input.js";
export {
  type ClipboardSnapshot,

  type ExpectedFocus,

  type FocusHolder,

  type GlobalInputAuthorization,

  type ImeModeSnapshot,

  type InputAuditRecord,

  type InputAuthorizationRequest,

  type InputAuthorizationVerdict,

  type InputCleanupAction,

  type InputCleanupReport,

  type InputCleanupResult,

  type InputErrorCode,

  type InputFocusEvidence,

  type InputMouseEvent,

  type InputOperationClass,

  type InputOperationGate,

  type InputOperationKind,

  type InputOperationScope,

  type InputPlan,

  type InputPlatform,

  type InputPoster,

  type InputStep,

  type InputStepKind,

  type InputStepRecord,

  type InputVerdict,
} from "../input/types.js";
export {
  type InputCapabilities,

  type InputCapability,

  type InputGateState,

  type InputVerification,
} from "../input/capabilities.js";
export {
  FileDialog,

  FileDialogError,

  fileDialogCapabilities,

  fileDialogForTarget,

  matchFileDialog,

  type AwaitFileDialogOptions,

  type FileDialogActResult,

  type FileDialogCapabilities,

  type FileDialogCapability,

  type FileDialogErrorCode,

  type FileDialogMatch,

  type FileDialogMutationGate,

  type FileDialogOps,

  type FileDialogResolution,

  type FileDialogTitles,

  type FilenameEntryVerdict,
} from "./dialogs/file-dialog.js";
export {
  ContextMenu,

  ContextMenuError,

  contextMenuCapabilities,

  contextMenuForTarget,

  contextMenuExposedTitles,

  contextMenuItems,

  contextMenuMutationGate,

  contextMenuWindowKey,

  matchContextMenu,

  type ContextMenuActResult,

  type ContextMenuCapabilities,

  type ContextMenuCapability,

  type ContextMenuControllerOptions,

  type ContextMenuErrorCode,

  type ContextMenuItem,

  type ContextMenuMatch,

  type ContextMenuMutationGate,

  type ContextMenuMutationOp,

  type ContextMenuOps,

  type ContextMenuPostVerdict,

  type ContextMenuResolution,

  type ContextMenuSurface,

  type ContextMenuTargetLocator,

  type ContextMenuTitles,

  type OpenContextMenuOptions,
} from "./dialogs/context-menu.js";
export {
  DragDrop,

  DragDropError,

  dragDropCapabilities,

  dragDropForTarget,

  dragDropMutationGate,

  type DragDropCapabilities,

  type DragDropCapability,

  type DragDropControllerOptions,

  type DragDropDelta,

  type DragDropElementRequest,

  type DragDropElementTarget,

  type DragDropErrorCode,

  type DragDropFilePayload,

  type DragDropFileProbe,

  type DragDropFileRequest,

  type DragDropMutationGate,

  type DragDropMutationOp,

  type DragDropOps,

  type DragDropPoint,

  type DragDropPollOptions,

  type DragDropProjectItem,

  type DragDropRequest,

  type DragDropResult,

  type DragDropSegmentCheck,

  type DragDropSnapshot,

  type DragDropSurfaceLocator,

  type DragDropTopmost,

  type DragDropVerdict,

  type GuiAppStateLike,
} from "./scene/drag-drop.js";
export {
  ProjectDialog,

  ProjectDialogError,

  projectDialogCapabilities,

  projectDialogForTarget,

  projectDialogMutationGate,

  type CancelProjectDialogRequest,

  type OpenProjectDialogRequest,

  type ProjectDialogCapabilities,

  type ProjectDialogCapability,

  type ProjectDialogChannel,

  type ProjectDialogControllerOptions,

  type ProjectDialogErrorCode,

  type ProjectDialogEvidence,

  type ProjectDialogFileStat,

  type ProjectDialogLegResult,

  type ProjectDialogMutationGate,

  type ProjectDialogMutationOp,

  type ProjectDialogOps,

  type ProjectDialogProjectInfo,

  type ProjectDialogRoundTripResult,

  type SaveProjectDialogRequest,
} from "./dialogs/project-dialog.js";
export {
  RenderQueue,

  RenderQueueError,

  renderQueueCapabilities,

  renderQueueForTarget,

  RENDER_QUEUE_ORACLE,

  type AddToRenderQueueOptions,

  type RenderQueueAddResult,

  type RenderQueueCapabilities,

  type RenderQueueCapability,

  type RenderQueueErrorCode,

  type RenderQueueItem,

  type RenderQueueOracle,

  type RenderQueueSnapshot,

  type RenderQueueWalkInfo,
} from "./rendering/render-queue.js";
export {
  Timeline,

  TimelineError,

  timelineCapabilities,

  type NavigateKeyframeRequest,

  type NavigateKeyframeResult,

  type ScrubRequest,

  type ScrubResult,

  type SelectRowRequest,

  type SelectRowResult,

  type TimelineCapabilities,

  type TimelineCapability,

  type TimelineErrorCode,

  type TimelineKeyTarget,

  type TimelineKeyframeVia,

  type TimelineMouseOps,

  type TimelineOpRecord,

  type TimelinePoint,

  type TimelinePostcondition,

  type TimelineRulerGeometry,

  type TimelineRowLocator,

  type TimelineRowVerify,

  type TimelineSeams,

  type TimelineVerdict,
} from "./scene/timeline.js";
export {
  Workspace,

  WorkspaceError,

  workspaceCapabilities,

  workspaceForTarget,

  DEFAULT_WORKSPACE_MENU_PATH,

  compareWorkspaceFrames,

  workspaceFramesMatch,

  WorkspaceXmlError,

  discoverWorkspaceXml,

  inspectWorkspaceXml,

  resolveWorkspacePreferencesDir,

  snapshotWorkspaceStore,

  workspaceXmlRef,

  extractWorkspaceNames,

  compareVersionDirNames,

  WORKSPACE_STORE_NAMES,

  assessFrameMonitors,

  classifyTopology,

  displaysForFrame,

  monitorEvidence,

  toMonitorDisplay,

  DISPLAY_CENSUS_SCRIPT,

  displayCensus,

  parseDisplayCensus,

  type WorkspaceArrangeDestination,

  type WorkspaceArrangeExpectation,

  type WorkspaceArrangeRequest,

  type WorkspaceArrangeResult,

  type WorkspaceCapability,

  type WorkspaceCapabilities,

  type WorkspaceDragRequest,

  type WorkspaceDragVerdict,

  type WorkspaceErrorCode,

  type WorkspaceIdentity,

  type WorkspaceMenuEntry,

  type WorkspaceMenuPath,

  type WorkspaceMonitorReport,

  type WorkspaceObservation,

  type WorkspaceObservationFailure,

  type WorkspacePanelFrame,

  type WorkspacePollOptions,

  type WorkspaceRestoreReport,

  type WorkspaceSeams,

  type WorkspaceSurfaceOps,

  type WorkspaceSwitchResult,

  type WorkspaceTarget,

  type WorkspaceXmlComparison,

  type WorkspaceXmlEvidence,

  type FrameMonitorInfo,

  type MonitorCensus,

  type MonitorDisplay,

  type MonitorEvidence,

  type MonitorTopology,

  type DisplayCensus,

  type DisplayInfo,

  type DiscoverOptions,

  type InspectedWorkspaceXml,

  type MissingWorkspaceStore,

  type ResolvePreferencesOptions,

  type WorkspaceDiscovery,

  type WorkspaceLayout,

  type WorkspaceStoreKind,

  type WorkspaceStoreSnapshot,

  type WorkspaceXmlErrorCode,

  type WorkspaceXmlFile,

  type WorkspaceXmlInspection,

  type WorkspaceXmlRef,
} from "./scene/workspace.js";
export {
  WindowOps,

  WindowOpsError,

  windowOpsCapabilities,

  windowOpsForTarget,

  windowOpsFramesMatch,

  windowOpsMutationGate,

  DEFAULT_WINDOW_OPS_POLL,

  type WindowOpsActRequest,

  type WindowOpsActResult,

  type WindowOpsActVerdict,

  type WindowOpsCapabilities,

  type WindowOpsCapability,

  type WindowOpsCensusView,

  type WindowOpsErrorCode,

  type WindowOpsListing,

  type WindowOpsMutationGate,

  type WindowOpsOp,

  type WindowOpsOpsContext,

  type WindowOpsOpsFactory,

  type WindowOpsOptions,

  type WindowOpsPollOptions,

  type WindowOpsSeams,

  type WindowOpsState,

  type WindowOpsSurfaceOps,

  type WindowOpsWindowInfo,

  type WindowOpResult,
} from "./scene/window-ops.js";
export {
  CompView,

  CompViewError,

  compViewCapabilities,

  type CompViewAxLocator,

  type CompViewCapabilities,

  type CompViewCapability,

  type CompViewCapture,

  type CompViewCaptureDelta,

  type CompViewErrorCode,

  type CompViewMouseOps,

  type CompViewOpRecord,

  type CompViewPanRequest,

  type CompViewSeams,

  type CompViewVerdict,

  type CompViewZoomRequest,

  type PanResult,

  type ZoomResult,
} from "./scene/comp-view.js";
export {
  EffectControls,

  EffectControlsError,

  effectControlsCapabilities,

  formatParameterValue,

  parameterValueMatches,

  type EffectControlsCapabilities,

  type EffectControlsCapability,

  type EffectControlsErrorCode,

  type EffectControlsMouseOps,

  type EffectControlsOpRecord,

  type EffectControlsReadback,

  type EffectControlsRowLocator,

  type EffectControlsSeams,

  type EffectControlsVerdict,

  type SetFoldedRequest,

  type SetFoldedResult,

  type SetParameterRequest,

  type SetParameterResult,
} from "./scene/effect-controls.js";
// The capability-handshake surface is exported once, from the package
// entry point (src/index.ts → ./api/capabilities.js); re-exporting it here
// too would duplicate the list and leak test-only symbols twice.

/**
 * Whether a path is absolute in the host's terms, decided from the text
 * alone so it does not depend on the caller's OS (a transport may run After
 * Effects on another machine). Absolute: POSIX `/…`; Windows `C:\…` or
 * `C:/…`; UNC `\\server\share\…` (and `\\?\…`). Everything else is
 * resolved by After Effects against *its own* working directory, which is
 * not the caller's: `copy.aep`, `./x`, `../x`, `~/x`, drive-relative `C:x`,
 * and rooted-without-drive `\x`.
 */
export function isAbsoluteProjectPath(path: string): boolean {
  return /^\//.test(path) || /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\]/.test(path);
}

/** Rejects a relative project path before anything is sent; never resolves it. */
function requireAbsoluteProjectPath(value: unknown): string {
  const path = requireString(value, "path");
  if (!isAbsoluteProjectPath(path)) {
    throw new TypeError(
      `project path must be absolute, got ${JSON.stringify(path)}: After Effects would resolve it against its own ` +
        `working directory, not yours. Resolve it first, e.g. path.resolve(${JSON.stringify(path)}).`,
    );
  }
  return path;
}

/** Edit › Undo and Edit › Redo, as AE 26.5x89 numbers them. */
export const UNDO_COMMAND_ID = 16;
export const REDO_COMMAND_ID = 2035;

/**
 * Budget for the post-deadline GUI observation a quit timeout triggers
 * (#481). The quit already spent its exit budget; this is evidence about
 * what held it, not another wait on the host — a slow observation
 * degrades to an `unavailable` report rather than delaying the error.
 */
const QUIT_BLOCKER_OBSERVATION_BUDGET_MS = 60_000;

export class AfterEffects {
  readonly #session: Session;
  readonly #probe: ApplicationInfo;
  /** Names the loaded host script declares; empty for the built-in host. */
  readonly #extensionMethods: readonly string[];
  /** Fallback `hostId` when the transport cannot attest a process identity. */
  readonly #hostNonce = newCapabilityHostNonce();
  #closed = false;
  /**
   * The session's recording lifecycle (#381), created lazily on first
   * `ae.record` use and finalized by `close()` — the `finally` stop the
   * spec requires on session teardown.
   */
  #recordingController: RecordingController | null = null;

  constructor(session: Session, probe: ApplicationInfo, extensionMethods: readonly string[] = []) {
    this.#session = session;
    this.#probe = probe;
    // Copied and frozen: `extensionMethods()` and the `declared` list on
    // ExtensionMethodNotFoundError hand this array to callers, and a
    // mutated list would let an undeclared name pass the pre-dispatch check.
    this.#extensionMethods = Object.freeze([...extensionMethods]);
  }

  /**
   * Launches After Effects, or attaches to a running instance, and waits until
   * it answers a readiness probe.
   *
   * On a cold start this is not instant: AE has to become scriptable before the
   * probe succeeds. A failure here means AE did not become usable, and the
   * error names the operation rather than surfacing a raw bridge message.
   */
  static async launch(options: LaunchOptions = {}): Promise<AfterEffects> {
    const opened = await openAfterEffects(options, null, "session.launch");
    return new AfterEffects(opened.session, opened.probe, opened.extensionMethods);
  }

  /**
   * Connects to an After Effects that is already running — and only that.
   *
   * Unlike `launch()`, which detects a running instance but falls back to
   * starting one, `attach()` has no launch path at all: the default
   * script transport is built attach-only, so its `launch()` selects a
   * census target and the spawn branches are unreachable. On Windows the
   * script lane cannot attach (every script delivery there is an
   * `AfterFX.exe -r` spawn), so attach goes through
   * `transport: "in-ae-dispatcher"` or a caller-supplied transport.
   *
   * Target selection is fail-closed. With no `target`, exactly one
   * in-scope instance of the selected install must be running; `target.pid`
   * pins one process. No candidate, several candidates, a pid in another
   * login session, an unreadable process list, or a target that never
   * answers the probe all reject with `AttachTargetError` — and nothing is
   * resent or retried afterwards.
   *
   * The returned session's ownership is `attached` (or `unknown` when the
   * target stops being provable), so `close()` never quits the host.
   */
  static async attach(options: AttachOptions = {}): Promise<AfterEffects> {
    const opened = await attachAfterEffects(options);
    return new AfterEffects(opened.session, opened.probe, opened.extensionMethods);
  }

  /**
   * Rebinds to the After Effects an earlier `launch()` in the same
   * `sessionRoot` started and proved it owned — for example after the
   * calling process restarted.
   *
   * The launch-provenance record is checked against the live process list:
   * the recorded pid must still be the same process (pid, start time, and
   * the Windows creation identity), running the same install's executable,
   * and the only instance of that install in scope. The readiness probe
   * must then answer before ownership is claimed. Anything less refuses —
   * resume never starts a replacement host and never quits what it cannot
   * prove.
   *
   * A caller-supplied `transport` is used as-is: adoption is then the
   * transport's own contract (the fake host, a remote worker), and the
   * provenance record is not consulted.
   */
  static async resume(options: ResumeOptions): Promise<AfterEffects> {
    assertHostSelection(options.transport);
    const sessionRoot = resolve(options.sessionRoot);
    let provenance: LaunchProvenance | null;
    try {
      provenance = readLaunchProvenance(sessionRoot);
    } catch (error) {
      throw new AfterEffectsError(
        errorMessage(error),
        "session.resume",
      );
    }
    if (provenance === null) {
      throw new AfterEffectsError(
        `no launch provenance in ${sessionRoot}: nothing this tooling owned was recorded there, ` +
          "so there is no host to resume. Use launch() for a new session.",
        "session.resume",
      );
    }
    const opened = await openAfterEffects({ ...options, sessionRoot }, provenance, "session.resume");
    return new AfterEffects(opened.session, opened.probe, opened.extensionMethods);
  }

  /**
   * Rebuilds the session `options.sessionRoot` names after its owned
   * After Effects process is proven gone (#286,
   * `specs/gui-supervision.md` US5).
   *
   * Unlike `resume` — which rebinds to a host that is still running —
   * `rebuild` relaunches After Effects through the ordinary launch path,
   * and only after every proof holds:
   *
   *   - the durable supervision document shows `blocked` with host
   *     `process-gone` (a quarantined or needs-human session refuses);
   *   - no live monitor still observes the dead pid;
   *   - launch provenance names a host an earlier session spawned or
   *     proved (`phase: "spawned"` or `"ready"`, #458) — attached and
   *     unknown sessions have none and are never restarted;
   *   - a fresh process census proves the recorded pid+start identity is
   *     gone and that no other instance of the install is running;
   *   - on macOS the target uid still has an Aqua login session.
   *
   * The launch itself re-proves pid identity, single instance, readiness
   * and provenance, and ownership is verified *again* afterwards: anything
   * short of `owned` fails closed — the instance is left running
   * untouched, never quit, because it may hold someone else's unsaved
   * work. Pending requests the crashed session left behind are reconciled
   * against their recorded results and otherwise stay `unknown`; nothing
   * is ever resent.
   *
   * The supervision document records the whole recovery
   * (`recovering` → `resumed`, or the phase a live monitor already moved
   * it to), and the returned session's `supervisionState()` is the same
   * durable report every other client reads.
   */
  static async rebuild(options: RebuildOptions): Promise<AfterEffects> {
    const rebuilt = await openRebuiltSession(options);
    return new AfterEffects(rebuilt.session, rebuilt.probe, rebuilt.extensionMethods);
  }

  /**
   * Terminates the owned After Effects `options.sessionRoot` names — the
   * *separate* authorized path for a live host that will not answer
   * (#340). Rebuild never signals a process; this path never launches one.
   *
   * Every gate must hold or nothing is signalled: explicit
   * `permit: "terminate-owned-host"` consent, launch provenance naming a
   * host an earlier session spawned or proved — `phase: "spawned"` covers
   * a host whose readiness probe never answered (#458), so a
   * modal-blocked launch is not unkillable (attached and unknown sessions
   * refuse), and a fresh census re-proving the recorded pid+start
   * identity with no sibling instance in scope. Graceful-first — the OS's polite request
   * (AE `quit` Apple Event on macOS, `taskkill` on Windows) — and the
   * force kill only under explicit `force: true`. Disappearance must be
   * *proven* by census; `survived`/`unproven` are honest outcomes.
   *
   * Once proven, the durable supervision record moves to
   * `blocked`/`process-gone` under the monitor lease — the state
   * `AfterEffects.rebuild` requires — so the sequence
   * `terminate → rebuild` continues a session on a new generation.
   * Pending requests stay `unknown` and are never resent; quarantined and
   * needs-human phases are never downgraded.
   */
  static async terminate(options: TerminateOptions): Promise<TerminateReport> {
    return terminateSessionHost(options);
  }

  /**
   * Host version and build, as reported by the launch readiness probe. Free:
   * no round trip, because launch already had to ask.
   */
  info(): ApplicationInfo {
    return this.#probe;
  }

  /**
   * Calls an extension method declared by the loaded host script
   * (`ae-a8n extension build`).
   *
   * The name is checked against what the script declares before anything is
   * sent, so an unknown name is refused here rather than becoming an After
   * Effects error. The call runs inside the session's ownership, timeout and
   * trace, exactly like a built-in method.
   */
  async call<T = unknown>(
    name: string,
    params: Record<string, unknown> = {},
    options: OperationOptions = {},
  ): Promise<T> {
    requireString(name, "name");
    // The params object crosses the bridge verbatim; anything but a plain
    // object would reach the host as a value the extension contract never
    // promised (or fail deep inside serialization).
    if (params === null || typeof params !== "object" || Array.isArray(params)) {
      throw new TypeError("params must be an object");
    }
    requireAuthorized(this.#session, "extension.call", "extensionMethods", name);
    if (!this.#extensionMethods.includes(name)) {
      throw new ExtensionMethodNotFoundError("extension.call", name, this.#extensionMethods);
    }
    return this.#session.call<T>("extension.call", name, params, options);
  }

  /** The extension method names the loaded host script declares. */
  extensionMethods(): readonly string[] {
    return this.#extensionMethods;
  }

  /** Re-reads the host version, for a caller that wants a live value. */
  async version(): Promise<string> {
    const info = await this.#session.call<ApplicationInfo>("app.info", "app.info");
    return info.version;
  }

  /**
   * What this session can attest about the After Effects it is connected
   * to, in the ae-devtools `ae-devtools.capability-handshake/v1` shape
   * (#102).
   *
   * Read-only discovery: it reports the launch probe's AE version/build,
   * the transport's ownership/platform/execution-mode evidence, and the
   * capabilities ae-a8n can back with evidence — built-in dispatch-table
   * methods as `ae.operation.*` references and declared extension methods
   * as `ae.tool.*`. It dispatches nothing.
   *
   * A compatible advertisement is not authorization to run anything: pair
   * it with `negotiateCapabilities` (version/capability preflight) and
   * `assertDispatchAllowed` (per-dispatch gate) before dispatching by
   * capability ID. The existing typed API and `ae.call` keep their own
   * contracts and are not gated by this handshake.
   */
  capabilities(): Promise<HandshakeResponse> {
    const driver = this.#session.driver;
    // "Monitoring" is proven, not assumed (#287): an in-process monitor on
    // this session, or durable state whose evaluated health is still `ok`
    // (a detached supervisor keeps writing after this process would have
    // stopped mattering). Anything less reports false — honest absence.
    const durable = supervisionReport(driver.sessionRoot);
    const monitoring =
      this.#session.supervision !== null ||
      (durable.status === "observed" && durable.health === "ok");
    return Promise.resolve(
      buildCapabilityHandshake({
        ae: this.#probe,
        transportKind: driver.transportKind,
        attestation: driver.hostAttestation(),
        ownership: driver.ownership(),
        extensionMethods: this.#extensionMethods,
        grantedOperations: grantedScopes(this.#session),
        supervisionMonitoring: monitoring,
        hostNonce: this.#hostNonce,
        generatedAt: new Date().toISOString(),
      }),
    );
  }

  /**
   * Registers an expected modal for this session (#342) and returns its
   * unregister function.
   *
   * Use this when the test itself raises a dialog it intends to resolve —
   * an unsaved-changes prompt, a script-error sheet — so the standard
   * recovery path classifies it as expected instead of quarantining it as
   * unknown. `resolve` may press one declared button through the same
   * audited GUI path a measured class uses, or `wait` (the default) to
   * leave the modal for its owner while the original request keeps its
   * bounded wait. Nothing is pressed for windows that match no
   * registration, and Adobe account/licence windows are never pressable
   * through an expectation.
   *
   * Throws when the session has no GUI recovery path (a non-script
   * transport, or `session.recover: false`).
   */
  expectModal(spec: ExpectedModalSpec): () => void {
    return this.#session.expectModal(spec);
  }

  /**
   * Shows a native modal dialog in After Effects and waits for it to be
   * closed.
   *
   * The dialog is the one thing an ExtendScript call cannot get out of on its
   * own: the script stays blocked until the dialog is closed, so the call
   * times out while the host is perfectly alive.
   *
   * With a session that has `recover` enabled, the timed-out call is
   * followed by the GUI fallback, which closes the dialog *inside that
   * session* and lets the original call finish. The request is never sent
   * again — it is still running inside After Effects.
   *
   * The dialog's text always begins `ae-a8n:` (the host adds it when
   * `message` does not), because that marker is how the fallback recognises
   * the one dialog class it may press. A dialog without it would be
   * classified unknown and left for a human.
   */
  async showModalDialog(message: string, options: OperationOptions = {}): Promise<void> {
    // Validated here like every other public method: a JavaScript caller
    // passing a non-string would otherwise be coerced by the host's
    // `String(...)`, or fail deep inside After Effects.
    const text = requireString(message, "message");
    await this.#session.call("ui.alert", "ui.alert", { message: text }, options);
  }

  /**
   * Opens a project, replacing the open one. Refuses with
   * UnsavedChangesError if that would discard unsaved changes, unless
   * `unsavedChanges` is "discard". `timeoutMs` overrides the session budget
   * for this call only.
   *
   * If this times out, After Effects usually still finishes the open; get a
   * handle with `project()` instead of opening again.
   */
  async openProject(path: string, options: OpenProjectOptions = {}): Promise<Project> {
    const projectPath = requireAbsoluteProjectPath(path);
    await this.#session.call(
      "project.open",
      "project.open",
      { path: projectPath, discardUnsavedChanges: options.unsavedChanges === "discard" },
      options,
    );
    return new Project(this.#session);
  }

  /**
   * A handle to the project open in After Effects now, without opening
   * anything. Asks the host first, so it waits for a script still running
   * from a timed-out call (an `openProject`, say) and fails if no project is
   * reachable. Check `info().file` to see which project it is.
   */
  async project(options: OperationOptions = {}): Promise<Project> {
    await this.#session.call<ProjectInfo>("project.info", "project.info", {}, options);
    return new Project(this.#session);
  }

  /**
   * Whether this session owns the After Effects process: "owned" when it
   * started it and it is still that process. Only an owned host is quit by
   * `close`.
   */
  ownership(): HostOwnership {
    return this.#session.driver.ownership();
  }

  /**
   * Collects host-side evidence for this session — OS crash reports for the
   * After Effects binaries, host logs touched while the session ran, and
   * the session trace — into `<artifactsDir>/diagnostics/` and returns the
   * report with the paths.
   *
   * This is how "AE stopped answering" becomes "AE crashed at 11:10 with
   * SIGTERM from bash" instead of a guess: the report says what was found,
   * and `notes` says what could not be collected. It never moves or deletes
   * the user's files, and nothing is sent anywhere. Callable after a failed
   * `close` too — the evidence is still there.
   *
   * `options` overrides where evidence is looked for: pass a fake `homeDir`
   * or `sources` and collection never touches the real user directories.
   */
  diagnostics(options?: DiagnosticsOptions): SessionDiagnostics {
    return this.#session.driver.diagnostics(options);
  }

  /**
   * The owned After Effects process this session controls, for recovery
   * authorization (ae-devtools #55). Returns the pid and the GUI session
   * the process was verified to belong to — the identity a run marker must
   * record before any GUI mutation is authorized.
   *
   * Returns null unless ownership is "owned" AND the transport can name
   * its target. Callers must treat null as "no attested target", never
   * substitute a pid found by other means: an unattested pid is exactly
   * what recovery authorization exists to refuse.
   */
  recoveryTarget(): { pid: number; session: MacSession } | null {
    if (this.#closed || this.ownership().kind !== "owned") {
      return null;
    }
    return this.#session.driver.recoveryTarget();
  }

  /**
   * The GUI-observation target for sessions without an owned recovery
   * target (#598): an attach session can re-prove which census-selected
   * process it talks to, which is enough for read-only window
   * observation (`guiState`) but never for recovery or mutation —
   * those stay on `recoveryTarget()`, which remains owned-only.
   */
  observationTarget(): { pid: number; session: MacSession } | null {
    if (this.#closed) {
      return null;
    }
    return this.#session.driver.observationTarget();
  }

  /**
   * Activates the in-AE dispatcher inside the After Effects this session
   * owns, so other sessions can `AfterEffects.attach` to it through the
   * dispatcher channel (issue #276).
   *
   * Windows only: the delivery mechanism is `AfterFX.exe -r`, which hands
   * the generated `activate.jsx` to the running instance. That launcher
   * cannot name a pid, so the call is gated twice before anything is
   * spawned — the session's ownership must be "owned" (the same live
   * re-check `close()` uses: same process, and the only in-scope
   * instance), and the file delivered must be the activation script this
   * package generated, never arbitrary JSX.
   *
   * This does not weaken the human-activation boundary for foreign After
   * Effects: an owned session already has full script control over that
   * instance, so activating its dispatcher grants it nothing new. An
   * attached or unknown session is refused outright — activation of an
   * AE this session does not own stays a human action (Run Script File,
   * or Startup install on a dedicated profile).
   *
   * Success is bound to *this* delivery, not to "a dispatcher answers the
   * channel": the staged script carries a per-call nonce that the
   * dispatcher records in its heartbeat, and the call only resolves once
   * a fresh heartbeat reports that exact nonce — observed *after* the
   * `-r` spawn. A dispatcher that was already answering (on this or any
   * other After Effects sharing the channel) cannot satisfy it, and
   * ownership is re-verified after the nonce appears, so a second
   * in-scope instance appearing mid-delivery fails closed rather than
   * attributing the activation to the owned AE. What remains unproven —
   * honestly — is which OS process the `-r` hand-off reached in the
   * instant between the pre-spawn census and AE reading the script; the
   * nonce proves the script ran on *an* AE answering this channel, and
   * the post-delivery census is what ties that to the owned instance.
   *
   * Resolves once that proof is observed. A timeout means the script may
   * not have run — After Effects can show a script-trust or consent
   * dialog that only a human can answer — and the error says so instead
   * of reporting success.
   */
  async activateDispatcher(
    options: ActivateDispatcherOptions = {},
  ): Promise<DispatcherActivation> {
    const op = "session.dispatcherActivate";
    if (this.#closed) {
      throw new AfterEffectsError("the session is closed", op);
    }
    // The delivery core is shared with the verified rebuild's transport
    // re-staging (#313): same ownership gate, same nonce proof, same
    // provenance record — never a second, weaker copy.
    return activateDispatcherForSession(this.#session, options, op);
  }

  /**
   * What the owned After Effects instance's screen currently shows
   * (ae-a8n #109): its windows, each classified against the measured
   * recovery policy, and the aggregate verdict — without pressing anything.
   *
   * Read-only: the observation is audited but never takes the GUI mutation
   * lease, and no button is ever pressed. It runs inside the session that
   * owns the AE instance; when that session cannot be entered the report is
   * `unavailable` with the reason, never an empty window list.
   *
   * `status: "unavailable"` is also the answer when no observation
   * target is attested. Owned sessions attest through `recoveryTarget()`;
   * attach sessions attest the census-selected process through
   * `observationTarget()` (#598) — read-only window census needs a
   * proven pid, not mutation authority. Transports that can name
   * neither still get `unavailable`, never an empty window list.
   *
   * `options.readings: true` additionally runs the dialog-perception
   * pipeline (#462): every AX∪census surface gets a `DialogReading`,
   * including honest `unreadable` answers for surfaces no channel can
   * read. Pixel capture + bounded OCR make this the slow variant — it is
   * opt-in and never part of the default observation.
   *
   * On macOS the first observation in a session may raise the standard
   * Accessibility consent prompt; that is the OS asking a human, not this
   * API bypassing it.
   */
  guiState(options?: GuiStateOptions): Promise<GuiStateReport> {
    // The observation itself is one Accessibility query inside the target
    // session; `readings: true` adds the bounded dialog-perception pass
    // (window capture + OCR, #462) — still one traced op, still read-only.
    return observeOp(this.#session.telemetry, "guiState", undefined, () =>
      // Owned sessions observe through the recovery target; attach
      // sessions fall back to the read-only observation target (#598) —
      // window census needs a proven pid, not mutation authority.
      guiStateReport(this.recoveryTarget() ?? this.observationTarget(), undefined, {}, options ?? {}),
    );
  }

  /**
   * What this build can do with After Effects panels on this platform
   * (#343, `specs/panel-interaction.md`): per-capability support,
   * verification level and gate status. Unsupported combinations are
   * explicit answers — macOS-only in this slice; `resize`/`restore`
   * report `implemented` + `verified on real host` on darwin under the
   * #358 A-SAFETY class decision and `unsupported` elsewhere.
   */
  panelCapabilities(): PanelCapabilities {
    return panelCapabilities(process.platform);
  }

  /**
   * A handle to one panel surface of the owned After Effects instance
   * (#343): `identify`/`measure`/`capture` are observe-class;
   * `resize`/`restore` are mutate-gui and gated — see
   * `panelCapabilities()` for what is currently allowed.
   *
   * `locator` names the surface by title/role/subrole or OS window
   * number; resolution re-proves pid attribution through the window
   * census on every operation, so a stale or foreign surface is refused,
   * never guessed. Throws `PanelError` when no owned target is attested
   * or the platform is unsupported.
   */
  panel(locator: PanelLocator): Panel {
    const target = this.recoveryTarget();
    return panelForTarget(
      target,
      locator,
      this.artifactsDir,
      {},
      target === null ? undefined : this.#stillEvidenceContext(target),
      this.#session.telemetry,
    );
  }

  /**
   * What this build can do with OS-level input on this platform and
   * session kind (#374, `specs/ime-input.md` §7): per-capability
   * support, verification level and gate status. Session-stream and
   * shared-state input additionally report `unavailable` until an
   * explicit `GlobalInputAuthorization` exists — see `input()`.
   */
  inputCapabilities(): InputCapabilities {
    const target = this.recoveryTarget();
    const sessionKind =
      target === null ? "unknown" : inputSessionKind(target.session);
    return inputCapabilities(process.platform, sessionKind);
  }

  /**
   * A handle to one input surface of the owned After Effects instance
   * (#374): `identify`/`imeModeQuery`/`clipboardRead` are observe-class;
   * every other operation is a mutation routed through `runInputPlan` —
   * PanelTarget re-resolution, owned-attribution check, GUI lease,
   * global-input authorization, `inputMutationGate()`, the three-step
   * focus proof for session-stream ops, and the §5.5 cleanup contract.
   *
   * Mutations return the `InputAuditRecord` (spec §5.6) whose `verdict`
   * is `performed`/`refused`/`indeterminate`/`failed` — a refusal is
   * evidence, not an exception. Today every mutation class is gated
   * closed, so the honest production answer is a `refused` (or
   * `unavailable` for session-stream/shared-state without an
   * authorization grant) audit record. Throws `InputError` when no
   * owned target is attested or the platform cannot resolve targets.
   *
   * `locator` names the surface exactly as `ae.panel(locator)` does.
   *
   * `options.authorization` is the caller-supplied `GlobalInputAuthorization`
   * grant (spec §5.4, #596): a `"session"` grant names a dedicated session
   * id, a `"target"` grant names pid + surface key + operation classes.
   * The grant is verified per operation by `inputAuthorizationVerdict` —
   * a mismatched or absent grant still refuses honestly. Supplying a
   * grant never bypasses `inputMutationGate()`: today every mutation
   * class stays refused until the A-SAFETY audit clears it.
   */
  input(
    locator: PanelLocator,
    options: { authorization?: GlobalInputAuthorization } = {},
  ): Input {
    const seams =
      options.authorization === undefined
        ? {}
        : { authorization: options.authorization };
    return inputForTarget(this.recoveryTarget(), locator, seams, this.#session.telemetry);
  }

  /**
   * The evidence-index context `panel().capture()` binds stills into
   * (#380, spec §5.5). Every field is proven or honestly null: the host
   * start identity comes from launch provenance when it exists, and the
   * session kind is derived from the console-owner check — a target in
   * the console user's session is `"console"`, a GUI session of another
   * user is `"isolated"` (the dedicated automation lane), and anything
   * unprovable stays `"unknown"` rather than being upgraded.
   */
  #stillEvidenceContext(target: {
    pid: number;
    session: MacSession;
  }): StillEvidenceContext {
    const driver = this.#session.driver;
    let processStartIdentity: string | null = null;
    try {
      const provenance = readLaunchProvenance(driver.sessionRoot);
      processStartIdentity =
        provenance?.host.identity ??
        ((provenance?.host.startedAt !== null && provenance?.host.startedAt !== undefined)
          ? `startedAt=${provenance.host.startedAt}`
          : null);
    } catch {
      processStartIdentity = null;
    }
    // `consoleSessionUid()` answers -1 when unreadable — never throws.
    const consoleUid = consoleSessionUid();
    let sessionKind: EvidenceSessionKind = "unknown";
    if (consoleUid >= 0 && target.session.uid === consoleUid) {
      sessionKind = "console";
    } else if (target.session.kind === "Aqua") {
      sessionKind = "isolated";
    }
    const session: EvidenceIndexSession = {
      sessionRoot: driver.sessionRoot,
      adapter: driver.transportKind,
      pid: target.pid,
      processStartIdentity,
      sessionId: driver.sessionId,
      sessionKind,
    };
    return {
      artifactsDir: driver.artifactsDir,
      session,
      trace: this.#session.trace,
    };
  }

  /**
   * What this build can do with the macOS menu-bar surface on this
   * platform (#360, `specs/workspace-editing.md`): per-capability
   * support, verification level and gate status. `enumerate` and
   * `checkState` are observe-class; `invoke` is mutate-gui and reports
   * `unavailable` while the A-SAFETY gate keeps it refused.
   */
  menuBarCapabilities(): MenuCapabilities {
    return menuCapabilities(process.platform);
  }

  /**
   * A handle to the owned After Effects instance's menu bar (#360):
   * `list`/`find`/`checkState` are observe-class; `invoke` is
   * mutate-gui and gated — see `menuBarCapabilities()` for what is
   * currently allowed.
   *
   * Items are addressed by `(menuPath, itemTitle)` — the localized
   * titles AE shows, resolved against a fresh Accessibility observation
   * on every call. An absent expected path refuses `unsupported-locale`;
   * there is no coordinate fallback. Throws `MenuError` when no owned
   * target is attested or the platform is unsupported.
   */
  menuBar(): MenuBar {
    return menuBarForTarget(this.recoveryTarget(), {}, this.#session.telemetry);
  }

  /**
   * A handle to one docked-region pane of the owned After Effects
   * instance (#361, `specs/workspace-editing.md` §6/§7): the Timeline,
   * Comp or Render Queue area inside the main window's AX tree — a surface
   * with no window of its own, resolved through a bounded, depth/node/
   * time-limited subtree walk.
   *
   * `identify`/`tree`/`rows` are observe-class: they re-run the AX listing,
   * the window census and the bounded walk on every call, and re-resolve
   * the pane each time. A recorded `axPath` that drifted is refused as
   * `stale-locator` — never remapped by guesswork, and there is no
   * coordinate fallback. Real-host AX fidelity of docked panes is
   * unverified; see `panelCapabilities().dockedRegion`.
   *
   * Throws `PanelError` when no owned target is attested, the platform is
   * unsupported, or the pane cannot be resolved.
   */
  dockedPane(locator: DockedPaneLocator): DockedPane {
    return dockedPaneForTarget(this.recoveryTarget(), locator, {}, this.#session.telemetry);
  }

  /**
   * What this build can do with the Render Queue surface on this
   * platform (#365, `specs/workspace-editing.md` §3 W3):
   * `observe` is observe-class AX rows (`oracle: "limited"` — no DOM
   * readback exists); `addViaMenu` is mutate-gui and reports
   * `unavailable` while the A-SAFETY gate keeps menu invoke refused.
   */
  renderQueueCapabilities(): RenderQueueCapabilities {
    return renderQueueCapabilities(process.platform);
  }

  /**
   * A handle to the owned After Effects instance's Render Queue pane
   * (#365): `items` re-walks the pane's bounded AX subtree on every
   * call — the only honest channel, since the DOM exposes no render
   * queue. `addViaMenu` drives the real Composition menu and waits,
   * bounded, for new rows; it never resends and never substitutes
   * `menu.execute` for the GUI path. Throws `RenderQueueError` when no
   * owned target is attested or the platform is unsupported.
   */
  renderQueue(locator: DockedPaneLocator): RenderQueue {
    return renderQueueForTarget(this.recoveryTarget(), locator, {}, this.#session.telemetry);
  }

  /**
   * What this build can do with native file dialogs on this platform
   * (#365): `awaitDialog` is observe-class; `confirm`/`cancel` are
   * mutate-gui and gated; `enterFilename` is additionally unsupported
   * until the B-IME OS text-input posters land (#372/#373).
   */
  fileDialogCapabilities(): FileDialogCapabilities {
    return fileDialogCapabilities(process.platform);
  }

  /**
   * A handle to the owned After Effects instance's native file
   * dialogs (#365): `awaitDialog` bounded-waits for the declared
   * picker class; `confirm`/`cancel`/`enterFilename` are mutate-gui
   * and gated — see `fileDialogCapabilities()` for what is currently
   * allowed. Throws `FileDialogError` when no owned target is attested
   * or the platform is unsupported.
   */
  fileDialog(): FileDialog {
    return fileDialogForTarget(this.recoveryTarget(), {}, this.#session.telemetry);
  }

  /**
   * What this build can do with context menus on this platform
   * (#368, `specs/workspace-editing.md` §3 W4+): `items` is
   * observe-class; `open`/`invokeItem` are mutate-gui and report
   * `unavailable` while the A-SAFETY gate keeps them refused — and the
   * CGEvent right-button post + context-menu AX surface are unverified
   * on a real host.
   */
  contextMenuCapabilities(): ContextMenuCapabilities {
    return contextMenuCapabilities(process.platform);
  }

  /**
   * A handle to the owned After Effects instance's context menus
   * (#368): `open` posts ONE gated right-click inside a re-verified
   * frame and bounded-waits for the new menu surface; `items`
   * enumerates the observed candidates; `invokeItem` presses a declared
   * title — mutate-gui, gated, never resent. Throws `ContextMenuError`
   * when no owned target is attested or the platform is unsupported.
   */
  contextMenu(): ContextMenu {
    return contextMenuForTarget(this.recoveryTarget(), {}, this.#session.telemetry);
  }

  /**
   * What this build can do with drag-drop on this platform (#422,
   * `specs/workspace-editing.md` §9 "File/element drag-drop"):
   * `drop-file` is implemented under the A-SAFETY decision in
   * `docs/gui-supervision-safety-gates.md` (#411 vehicle evidence);
   * `element-drag` is implemented for the declared proven targets
   * (`project-item`/`timeline-layer` reorder, `panel-tab` dock→float —
   * #427) while `other` stays gate-refused.
   */
  dragDropCapabilities(): DragDropCapabilities {
    return dragDropCapabilities(process.platform);
  }

  /**
   * A handle to the owned After Effects instance's drag-drop surface
   * (#422): `dropFile` vends a fixture file in an NSDraggingSession and
   * drops it on a re-verified, census-proven owned surface;
   * `dragElement` runs the segmented press→move→release with per-segment
   * census re-checks for the declared proven element classes. Both are
   * mutate-gui, lease-held for the whole sequence, oracle-verified via
   * `project.items` (or `comp.layers` order for `timeline-layer`),
   * never resent.
   * Throws `DragDropError` when no owned target is attested or the
   * platform is unsupported.
   */
  dragDrop(): DragDrop {
    return dragDropForTarget(this.recoveryTarget(), this.#session);
  }

  /**
   * What this build can do with project Open/Save dialogs on this
   * platform (#368): every leg is mutate-gui and reports `unavailable`
   * while the gates keep them refused — the composed menu invoke, the
   * dialog acts, and the shared-state filename entry each keep their
   * own gate.
   */
  projectDialogCapabilities(): ProjectDialogCapabilities {
    return projectDialogCapabilities(process.platform);
  }

  /**
   * A handle to the owned After Effects instance's project Open/Save
   * dialogs (#368): `openProject`/`saveProjectAs`/`cancelDialog`/
   * `roundTrip` drive the real menu → native picker → filename entry →
   * confirm path with bounded waits and recorded oracles
   * (`project.info` for open, read-only file stat for save). The GUI
   * path is the asserted path; scripting mutations are never used as
   * evidence. Throws `ProjectDialogError` when no owned target is
   * attested or the platform is unsupported.
   */
  projectDialog(): ProjectDialog {
    return projectDialogForTarget(this.recoveryTarget(), this.#session);
  }

  /**
   * Screen recording lifecycle (#381, `specs/gui-evidence.md` §5.4):
   * `record.start(scope, { maxDurationMs?, fps?, audio?, authorization? })`
   * opens a bounded segment (`seg-001`, …) and `record.stop(id)`
   * finalizes it — container probe, `coversOperations`, recorder
   * residue — into the session's `ae-a8n.gui-evidence/v1` index under
   * `artifacts/`.
   *
   * `window`/`region` scopes need the `PanelTarget` from
   * `panel(locator).identify()` (attribution must be `"owned"`) and
   * serialize on the GUI lease for the segment's duration.
   * `display`/`session` scopes — and every scope on a session whose kind
   * is not proven `"isolated"` — require an explicit
   * `RecordingAuthorization` grant (spec §5.7, #383) naming both the
   * scope kind and the session kind; without it the start refuses
   * `unauthorized` and the refusal is recorded in the index gaps, with
   * it the grant is recorded verbatim on the segment. On darwin the
   * #382 backend (ScreenCaptureKit helper + `screencapture -V`
   * fallback) can serve `window`/`region`/`display` scopes inside the
   * attested target session; other platforms have no backend and refuse
   * `unsupported`.
   * SCStream delivery is unverified on a real host — see
   * `guiEvidenceCapabilities().screenRecording`.
   *
   * `close()` finalizes every open segment before the host is stopped.
   */
  get record(): RecordingApi {
    this.#recordingController ??= createRecordingController(this.#session);
    return recordingApiForController(this.#recordingController, this.#session.telemetry);
  }

  /**
   * The session's GUI-evidence index surface (#385,
   * `specs/gui-evidence.md` §5.5; E4 of program #337): read the
   * `ae-a8n.gui-evidence/v1` document at
   * `<sessionRoot>/artifacts/evidence-index.json`, echo
   * `consumerRefs` (`testId`/`runId`/`suite` — caller-supplied, never
   * invented), project artifacts into the ae-test `Artifact` shape,
   * run the same-run join for one `requestId`, and discover render
   * outputs under `session.artifactsDir`.
   *
   * `comp.renderFrame` binds its PNG into the index automatically
   * (Channel R); `panel().capture()` binds stills (Channel S) and
   * `record.start/stop` binds screen segments. This surface is the
   * consumer handoff — ae-test#145 / ae-devtools#426 read the same
   * file; nothing here copies evidence into a new tree.
   */
  get evidence(): EvidenceApi {
    return evidenceApiFor(this.#session);
  }

  /**
   * What this build can do with the Timeline pane on this platform
   * (#364, `specs/workspace-editing.md` §3 W2): per-op support,
   * verification level and gate status. `rows` is observe-class;
   * `scrub` lacks a live axis observer. Other mutations remain gated.
   */
  timelineCapabilities(): TimelineCapabilities {
    return timelineCapabilities(process.platform);
  }

  /**
   * A handle to the Timeline docked pane of the owned After Effects
   * instance (#364): `rows` is observe-class; `scrub`, `selectRow` and
   * `navigateToKeyframe` are mutate-gui — GUI act + DOM readback oracle,
   * gated and bounded (no resend). Throws `TimelineError` when no owned
   * target is attested or the platform is unsupported.
   *
   * `locator` names the pane inside the main window's AX tree — the same
   * `DockedPaneLocator` `ae.dockedPane()` takes. Real-host fidelity of
   * timeline rows, the current-time indicator and keyframe diamonds is
   * unverified (spec §11); see `timelineCapabilities()`.
   */
  timeline(locator: DockedPaneLocator): Timeline {
    return timelineForTarget(this.recoveryTarget(), this.#session, locator);
  }

  /**
   * What this build can do with After Effects workspaces on this
   * platform (#363, W1 of `specs/workspace-editing.md`):
   * per-capability support, verification level and gate status.
   * `observe`/`verifyRestore` are observe-class; `switchWorkspace` is
   * mutate-gui and `arrange` additionally needs the unimplemented
   * drag vehicle — see `workspaceCapabilities()` for the current
   * answers.
   */
  workspaceCapabilities(): WorkspaceCapabilities {
    return workspaceCapabilities(process.platform);
  }

  /**
   * A handle to the owned After Effects instance's workspace (#363):
   * `observe`/`listWorkspaces`/`verifyRestore` are observe-class —
   * active-workspace identity re-read from the Window > Workspace menu
   * checkmark, panel frames, and the read-only workspace-XML store.
   * `switchTo`/`arrange` are mutate-gui and gated — see
   * `workspaceCapabilities()` for what is currently allowed.
   *
   * Every method re-observes: a workspace is a layout predicate
   * verified per observation, never a cached handle (spec §5). Throws
   * `WorkspaceError` when no owned target is attested or the platform
   * is unsupported.
   */
  workspace(): Workspace {
    return workspaceForTarget(this.recoveryTarget(), {}, this.#session.telemetry);
  }

  /**
   * What this build can do with OS windows on this platform (#366,
   * W4+ of `specs/workspace-editing.md` §9): per-op support,
   * verification level and gate status. `state` is observe-class;
   * `move`/`resize`/`minimize`/`restore`/`maximize`/`focus` are
   * mutate-gui and report `unavailable` while the A-SAFETY gate keeps
   * them refused — see `windowOpsCapabilities()`.
   */
  windowOpsCapabilities(): WindowOpsCapabilities {
    return windowOpsCapabilities(process.platform);
  }

  /**
   * A handle to one OS window of the owned After Effects instance
   * (#366): `state` is observe-class; `move`, `resize`, `minimize`,
   * `restore`, `maximize` and `focus` are mutate-gui — AX position/
   * size/miniaturized sets plus a focus-proofed activate, gated and
   * bounded (no resend, `indeterminate` on an unproven postcondition).
   * Throws `WindowOpsError` when no owned target is attested or the
   * platform is unsupported.
   *
   * `locator` names the window exactly as `ae.panel(locator)` does —
   * title/role/subrole or OS window number, re-resolved on every call.
   * Real-host fidelity of the AX sets (and of a miniaturized window's
   * frame) is unverified; see `windowOpsCapabilities()`.
   *
   * `options.focusedOnly` (#406) resolves through the app's
   * AXFocusedWindow instead of the window enumeration — the only
   * AX-reachable surface on hosts where AE vends no AX windows.
   * Observe-class only: `state()` works, every mutation refuses.
   */
  windowOps(locator: PanelLocator, options?: WindowOpsOptions): WindowOps {
    return windowOpsForTarget(this.recoveryTarget(), locator, {}, options, this.#session.telemetry);
  }

  /**
   * What this build can do with the comp viewer on this platform
   * (#367, `specs/workspace-editing.md` §12 W4+): per-op support,
   * verification level and gate status. `pan`/`zoom` are mutate-gui and
   * report `unavailable` while the A-SAFETY gate keeps them refused —
   * see `compViewCapabilities()`.
   */
  compViewCapabilities(): CompViewCapabilities {
    return compViewCapabilities(process.platform);
  }

  /**
   * A handle to the Comp viewer docked pane of the owned After Effects
   * instance (#367): `pan` and `zoom` are mutate-gui — GUI act +
   * capture-diff/geometry oracle, gated and bounded (no resend).
   * Throws `CompViewError` when no owned target is attested or the
   * platform is unsupported.
   *
   * `locator` names the pane inside the main window's AX tree — the
   * same `DockedPaneLocator` `ae.dockedPane()` takes. Real-host fidelity
   * of the comp viewer's AX surface and its pan/zoom semantics is
   * unverified (spec §11); see `compViewCapabilities()`.
   */
  compView(locator: DockedPaneLocator): CompView {
    return compViewForTarget(
      this.recoveryTarget(),
      locator,
      this.artifactsDir,
      {},
      this.#session.telemetry,
    );
  }

  /**
   * What this build can do with the Effect Controls pane on this
   * platform (#367, `specs/workspace-editing.md` §12 W4+): per-op
   * support, verification level and gate status. `setFolded`/
   * `setParameter` are mutate-gui and report `unavailable` while the
   * A-SAFETY gate keeps them refused — see `effectControlsCapabilities()`.
   */
  effectControlsCapabilities(): EffectControlsCapabilities {
    return effectControlsCapabilities(process.platform);
  }

  /**
   * A handle to the Effect Controls docked pane of the owned After
   * Effects instance (#367): `setFolded` is mutate-gui verified by the
   * pane's row delta; `setParameter` is mutate-gui verified by the DOM
   * `effect.getParameter` readback — both gated and bounded (no resend).
   * Throws `EffectControlsError` when no owned target is attested or
   * the platform is unsupported.
   *
   * `locator` names the pane inside the main window's AX tree — the
   * same `DockedPaneLocator` `ae.dockedPane()` takes. Real-host AX
   * fidelity of the Effect Controls panel is unverified (spec §11);
   * see `effectControlsCapabilities()`.
   */
  effectControls(locator: DockedPaneLocator): EffectControls {
    return effectControlsForTarget(
      this.recoveryTarget(),
      this.#session,
      locator,
    );
  }

  /**
   * The session's durable supervision report (#287,
   * `specs/gui-supervision.md`): the phase the monitor last proved
   * (`running`/`blocked`/`recovering`/`needs-human`/`quarantined`/`resumed`),
   * the blocking windows and host-level state behind it, the in-flight
   * request, and — separately — whether observation itself is healthy.
   *
   * This is a read of shared state, not a live probe: it answers even while
   * After Effects is not answering scripts, which is exactly when callers
   * need it. `status: "unavailable"` means no trustworthy state exists —
   * supervision never ran, the state is corrupt, or the monitor's heartbeat
   * is stale — and is never reported as a clean screen.
   *
   * CLI, MCP and VSCode consumers should read this rather than growing
   * their own GUI checks; ae-devtools maps it to user-facing state.
   */
  supervisionState(): SupervisionReport {
    return supervisionReport(this.#session.driver.sessionRoot);
  }

  /**
   * Requests whose outcome is not yet proven (#510): in-flight,
   * timed-out and UNKNOWN records from the execution store, joined to
   * the observation store by epoch + request id. Evidence only — a
   * listed request is never resent; `unknown` entries are what
   * `acknowledgeUnknown` disposes and what the UNKNOWN-hold gate waits
   * on before covered mutations may dispatch again.
   */
  pendingRequests(): readonly PendingRequest[] {
    return this.#session.driver.pendingRequests();
  }

  /**
   * Dispose one UNKNOWN request under the caller's authorization (#510):
   * `"reconciled"` when an authoritative readback or the recorded result
   * proved what happened, `"discarded"` when the affected work copy was
   * abandoned or regenerated from a known state. Returns whether the
   * record transitioned — only `unknown` requests may be acknowledged,
   * so proven history is never rewritten. The request's true outcome
   * stays unproven; the disposition is what releases the hold its
   * effect scope placed on covered mutations.
   */
  acknowledgeUnknown(
    requestId: string,
    resolution: "reconciled" | "discarded",
  ): boolean {
    return this.#session.driver.acknowledgeUnknown(requestId, resolution);
  }

  /**
   * A menu command, looked up by its menu text (as AE shows it, so
   * localised for built-in commands; a plugin's own name for one an AEGP
   * plugin registered) or taken by id. A name AE does not know rejects with
   * EntityNotFoundError (`kind: "menu-command"`). Only an id crosses to
   * After Effects: no script text is ever sent.
   */
  async menuCommand(nameOrId: string | number): Promise<MenuCommand> {
    if (typeof nameOrId === "number") {
      if (!Number.isInteger(nameOrId) || nameOrId <= 0) {
        throw new TypeError("menu command id must be a positive integer");
      }
      return new MenuCommand(this.#session, nameOrId);
    }
    const name = requireString(nameOrId, "menu command name");
    try {
      const found = await this.#session.call<{ id: number }>("menu.find", "menu.find", { name });
      return new MenuCommand(this.#session, found.id, name);
    } catch (error) {
      const cause = error instanceof AfterEffectsError ? error.cause : undefined;
      if (cause instanceof HostError && cause.name === "NotFoundError") {
        throw new EntityNotFoundError("menu-command", name, "menu.find");
      }
      throw error;
    }
  }

  /** Edit › Undo: one step of AE's undo history. Owned sessions only. */
  async undo(options: OperationOptions = {}): Promise<CommandExecution> {
    return new MenuCommand(this.#session, UNDO_COMMAND_ID, "Undo").execute(options);
  }

  /** Edit › Redo. Owned sessions only. */
  async redo(options: OperationOptions = {}): Promise<CommandExecution> {
    return new MenuCommand(this.#session, REDO_COMMAND_ID, "Redo").execute(options);
  }

  /** Compositions in the currently open project. */
  async comps(): Promise<CompInfo[]> {
    return this.#session.call<CompInfo[]>("project.comps", "project.comps");
  }

  /** Absolute path of the machine-readable operation history for this session. */
  get tracePath(): string {
    return this.#session.trace.file ?? join(this.#session.driver.sessionRoot, "trace.jsonl");
  }

  /** Live operation history, in order. */
  get traceEvents(): readonly TraceEvent[] {
    return this.#session.events;
  }

  /** Directory renders and other artifacts are written to. */
  get artifactsDir(): string {
    return this.#session.driver.artifactsDir;
  }

  /**
   * Closes the open project and quits After Effects. Safe to call twice.
   */
  /**
   * Ends the session.
   *
   * After Effects is quit only if this session started it and it is still
   * that process; a host that was already running, or whose identity cannot
   * be confirmed, is left running and the result says why. Quitting refuses
   * with UnsavedChangesError rather than discard unsaved changes, unless
   * `unsavedChanges` is "discard" — and the session stays open for the retry.
   * `timeoutMs` bounds the caller's wait, not the host's lifetime.
   */
  async close(options: CloseOptions = {}): Promise<CloseResult> {
    const began = performance.now();
    const timeoutMs = options.timeoutMs === undefined ? undefined : requirePositive(options.timeoutMs, "timeoutMs");
    if (this.#closing !== undefined) {
      return timeoutMs === undefined ? this.#closing.result : this.#awaitClose(this.#closing, began, timeoutMs);
    }
    if (this.#closed) {
      return { quit: false, ownership: this.ownership(), reason: "already closed" };
    }
    const stopOptions: StopOptions = options.unsavedChanges === undefined
      ? {} : { unsavedChanges: options.unsavedChanges };
    const attempt: CloseAttempt = {
      quitAttempted: false,
      result: Promise.resolve().then(() => timeoutMs === undefined
        ? this.#closeSession(stopOptions, attempt)
        : this.#closeWithin(stopOptions, attempt, began, timeoutMs)),
    };
    this.#closing = attempt;
    try {
      return await attempt.result;
    } finally {
      this.#closing = undefined;
    }
  }

  #closing: CloseAttempt | undefined;

  async #awaitClose(attempt: CloseAttempt, began: number, timeoutMs: number): Promise<CloseResult> {
    const deadline = waitCutoff(began, timeoutMs);
    const timeout = new TimeoutError("session.close", timeoutMs);
    let disarm: (() => void) | undefined;
    try {
      if (performance.now() >= deadline) throw timeout;
      return await Promise.race([attempt.result, new Promise<never>((_, reject) => {
        disarm = armInvocation(deadline, () => reject(timeout));
      })]);
    } catch (error) {
      if (error !== timeout) throw error;
      throw this.#closeTimeout(attempt, began, timeout);
    } finally {
      disarm?.();
    }
  }

  async #closeWithin(options: StopOptions, attempt: CloseAttempt, began: number, timeoutMs: number): Promise<CloseResult> {
    const abort = new AbortController();
    const deadline = waitCutoff(began, timeoutMs);
    const timeout = new TimeoutError("session.close", timeoutMs);
    const check = () => {
      if (abort.signal.aborted || performance.now() >= deadline) throw timeout;
    };
    const budget: StopDeadline = { deadline, signal: abort.signal, check };
    let disarm: (() => void) | undefined;
    try {
      check();
      const expired = new Promise<never>((_, reject) => {
        disarm = armInvocation(deadline, () => {
          reject(timeout);
          abort.abort();
        });
      });
      return await Promise.race([expired, this.#closeSession(options, attempt, budget)]);
    } catch (error) {
      if (!(error instanceof TimeoutError && error === timeout) && !(error instanceof AfterEffectsError &&
          (error.cause instanceof TimeoutError || error.cause instanceof HostQuitTimeoutError))) throw error;
      abort.abort();
      this.#closed = true;
      this.#session.driver.abandonClose();
      this.#session.supervision?.stop();
      throw this.#closeTimeout(attempt, began, error);
    } finally {
      disarm?.();
    }
  }

  #closeTimeout(attempt: CloseAttempt, began: number, error: TimeoutError | AfterEffectsError): AfterEffectsError {
    const recovery = {
      delivery: attempt.quitAttempted ? "unknown" : "not-sent",
      state: "unrecovered",
      reentry: "blocked",
    } as const;
    this.#session.trace.record("session.close.wait", "timeout", performance.now() - began, { result: recovery });
    return error instanceof AfterEffectsError
      ? new AfterEffectsError(error.message, error.op, { ...error, cause: error.cause, recovery })
      : new AfterEffectsError(error.message, "session.close", { cause: error, recovery });
  }

  async #closeSession(options: StopOptions, attempt: CloseAttempt, budget?: StopDeadline): Promise<CloseResult> {
    try {
      budget?.check();
      // The pid the GUI lease audit is scoped by, captured while the
      // target is still attestable — after stop() the host is gone and
      // `recoveryTarget()` answers null (#434 teardown verdict).
      this.#teardownPid = this.#session.driver.recoveryTarget()?.pid ?? null;
      // `finally` finalize (spec §5.4): every open recording segment gets
      // a stop attempt — and a residue sweep — before the host stops.
      // finalizeAll never throws; the catch is belt-and-braces so a
      // recording problem can never block the session close it belongs to.
      try {
        await this.#recordingController?.finalizeAll();
      } catch {
        // recorded on the index gaps by the controller itself
      }
      budget?.check();
      const result = await this.#session.driver.stop(options, budget, () => { attempt.quitAttempted = true; });
      budget?.check();
      this.#closed = true;
      // The monitor outlives the quit attempt on purpose: `app.quit` can
      // raise the unsaved-changes dialog supervision exists to see. It is
      // released only once the session is actually closed.
      this.#session.supervision?.stop();
      this.#teardownVerdict(result);
      await this.#session.trace.writes?.drainUntil(Math.min(performance.now() + 100, budget?.deadline ?? Infinity));
      return result;
    } catch (error) {
      budget?.check();
      if (!(error instanceof HostError && error.name === "UnsavedChangesError")) {
        this.#closed = true;
        this.#session.supervision?.stop();
        // The session is gone even though close failed: still leave the
        // teardown verdict, evaluated against what actually happened. A
        // quit that timed out is marked so the verdict can re-check the
        // recorded host instead of reporting an unproven failure (#443).
        this.#teardownVerdict({
          error: error instanceof Error ? error.message : String(error),
          quitTimedOut: error instanceof HostQuitTimeoutError,
        });
        if (budget === undefined && error instanceof HostQuitTimeoutError) {
          // The host is still running behind whatever held the quit
          // (#481): while it is, take the read-only GUI report — window
          // classifications plus bounded dialog readings — so the failure
          // carries what was on screen, not just the window titles the
          // census could name.
          await this.#recordQuitBlockerObservation(error);
        }
      }
      // The failed close already queued its trace rows; flush them before
      // the error returns so a caller that cleans the session root cannot
      // race an in-flight append (#680).
      await this.#session.trace.writes?.drainUntil(Math.min(performance.now() + 1_000, budget?.deadline ?? Infinity));
      contextualise("session.close", error);
    }
  }

  #teardownPid: number | null | undefined;

  /**
   * Persist the teardown verdict (#434, spec §10) for a session that is
   * actually ending. Best-effort: a verdict write failure must never
   * mask the close outcome it describes.
   */
  #teardownVerdict(
    close: CloseResult | { readonly error: string; readonly quitTimedOut?: boolean },
  ): void {
    try {
      this.#teardownPid ??= this.#session.driver.recoveryTarget()?.pid ?? null;
      writeTeardownVerdict(this.#session, close, {
        targetPid: this.#teardownPid,
      });
    } catch {
      // The verdict is evidence; losing it cannot fail the close.
    }
  }

  /**
   * Best-effort post-deadline observation for a quit that did not take
   * effect (#481). While the owned host is still running — possibly behind
   * the modal that held `app.quit` — take the same read-only GUI report
   * `ae.guiState({ readings: true })` produces, persist it under the
   * session's artifact directory, and attach it to the error so the
   * teardown verdict and any caller see what was on screen.
   *
   * It never presses anything and never changes the outcome: an
   * observation that fails or outruns its budget degrades to an
   * `unavailable` report, and a report that cannot be written is simply
   * lost — the close error is the answer either way.
   */
  async #recordQuitBlockerObservation(error: HostQuitTimeoutError): Promise<void> {
    const driver = this.#session.driver;
    let report: GuiStateReport;
    try {
      const observed = guiStateReport(
        driver.recoveryTarget(),
        undefined,
        // Capture PNGs land with the session's other artifacts, not the
        // shared tmpdir fallback `guiState()` uses.
        { evidenceDir: join(driver.artifactsDir, "quit-blocker-readings") },
        { readings: true },
      );
      report = await Promise.race([
        observed,
        new Promise<GuiStateReport>((resolve) =>
          setTimeout(
            () =>
              resolve({
                status: "unavailable",
                reason:
                  `the quit-blocker observation exceeded its ` +
                  `${QUIT_BLOCKER_OBSERVATION_BUDGET_MS} ms budget`,
                observedAt: new Date().toISOString(),
              }),
            QUIT_BLOCKER_OBSERVATION_BUDGET_MS,
          ),
        ),
      ]);
    } catch (observationError) {
      report = {
        status: "unavailable",
        reason:
          "the quit-blocker observation failed: " + errorMessage(observationError),
        observedAt: new Date().toISOString(),
      };
    }
    error.quitObservation = report;
    try {
      const reportPath = join(driver.artifactsDir, "quit-blocker-gui-state.json");
      mkdirSync(dirname(reportPath), { recursive: true });
      const contents = `${JSON.stringify(report, null, 2)}\n`;
      writeOrStorageError(
        reportPath,
        () => writeFileSync(reportPath, contents, { mode: 0o600 }),
        Buffer.byteLength(contents, "utf-8"),
      );
    } catch {
      // Evidence, not outcome: a write failure must not mask the close error.
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
