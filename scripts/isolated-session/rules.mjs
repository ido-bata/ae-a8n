/**
 * The rules that decide whether a job may run in another user's session.
 *
 * They are kept in one file, with no side effects, so they can be checked
 * without a second user and without a second session: every rule here is a
 * refusal, and the refusals are the point.
 *
 * The rule behind all of them: a test must never reach the desktop the human
 * is looking at. A result is only believed when it says which session it came
 * from, and a job is only run when the session it names is the agent's own.
 *
 * The session facts the two dispatch paths read — the console's owner and
 * asid, a launchd domain, offstage's report — live here too. They used to be
 * copied per script and had already drifted (one `consoleAsid` checked the uid
 * was an integer and the other did not), so a fact reported by one path could
 * disagree with the same fact reported by the other.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// System-wide macOS exchange directory, never the console user's home.
export const SHARED_SESSION_ROOT = join("/Users/Shared", "ae-a8n");

/**
 * The target session must exist, belong to the target user, be graphical,
 * and must not be the console session.
 */
export function assertTargetSession(session, targetUid, consoleUid) {
  if (!Number.isInteger(consoleUid) || consoleUid < 0) {
    // -1 is not "somebody else": it means the console's owner could not be
    // read, so it cannot be shown that the target session is not the screen
    // the human is looking at. The same refusal as MacGuiRecovery.
    throw new Error(
      "the console session's owner could not be read, so it cannot be shown that the target session is " +
        "not the screen the user is looking at. Nothing was run.",
    );
  }
  if (session === null || session === undefined) {
    throw new Error(
      `uid ${targetUid} has no login session on this Mac. Log that user in (a fast user switch is enough) ` +
        "and try again; nothing was run.",
    );
  }
  if (session.uid !== targetUid) {
    throw new Error(`the session belongs to uid ${session.uid}, not to ${targetUid}; nothing was run.`);
  }
  if (session.kind !== "Aqua") {
    throw new Error(`uid ${targetUid} has a ${session.kind} session, not a graphical one; nothing was run.`);
  }
  if (consoleUid === targetUid) {
    throw new Error(
      `uid ${targetUid} owns the console session; running there would touch the screen the user is looking at. ` +
        "Nothing was run.",
    );
  }
  return session;
}

/**
 * A result is only believed when it names the session it was asked to run in.
 */
/**
 * The result of a job that ran in the target session.
 *
 * The result file lives in a directory any local process may write to, so
 * the account it names is not proof on its own. What is checked here is what
 * the controller can establish from *outside* the job, against what the job
 * says about itself from inside:
 *
 *   - it ran as the target uid;
 *   - it did not run on the console (the human's desktop), and the console
 *     still belongs to somebody else;
 *   - it is not the console session (compared by session id, which the
 *     controller reads from the console's own launchd domain).
 *
 * The session id is deliberately compared with the *console's*, not with the
 * id offstage reports for the target: measured on 2026-11-03, offstage 0.4.1
 * reported session 258 for a session whose launchd asid and CGSession audit
 * id were both 109086. The number offstage prints is not in the same space,
 * so treating a disagreement as a failure refuses runs that were in fact
 * isolated. See docs/offstage-macos.md §10.12.
 */
export function assertOutcomeSession(outcome, target, console) {
  if (!Number.isInteger(console.uid) || console.uid < 0) {
    // Without knowing who owns the console, a job that ran as the target uid
    // might have run on the human's desktop and nothing here could tell.
    throw new Error(
      "the console session's owner could not be read, so the job cannot be shown to have run off the " +
        "human's desktop. The result is not trusted.",
    );
  }
  if (!Number.isInteger(console.asid)) {
    // Without the console's session id, a job in any other session looks
    // "different" only because one side is missing. Unknown is not isolated.
    throw new Error(
      "the console session's id could not be read, so the job cannot be shown to have run in a different " +
        "session. The result is not trusted.",
    );
  }
  if (outcome.uid !== target.uid) {
    throw new Error(
      `the job ran as uid ${outcome.uid}, not ${target.uid}: it did not run in the requested session. ` +
        "The result is not trusted.",
    );
  }
  if (outcome.onConsole === true) {
    throw new Error(
      `the job reports that it ran on the console: that is the screen the human is looking at. ` +
        "The result is not trusted.",
    );
  }
  if (console.uid === target.uid) {
    throw new Error(
      `the target session (uid ${target.uid}) owns the console now: the job ran on the human's own desktop. ` +
        "The result is not trusted.",
    );
  }
  if (!Number.isInteger(outcome.asid)) {
    // A missing id is not a session id that differs from the console's. The
    // job's own account of where it ran is incomplete, so isolation is unproven.
    throw new Error(
      "the job did not report a session id, so it cannot be shown to have run in a different session from " +
        "the console. The result is not trusted.",
    );
  }
  if (outcome.asid === console.asid) {
    throw new Error(
      `the job ran in session ${outcome.asid}, which is the console session: it ran on the human's own desktop. ` +
        "The result is not trusted.",
    );
  }
  return outcome;
}

export function assertResultSession(result, targetUid) {
  if (result?.session?.uid !== targetUid) {
    throw new Error(
      `the result came from uid ${result?.session?.uid}, not from ${targetUid}: the job did not run in the ` +
        "requested session. The result is not trusted.",
    );
  }
  return result;
}

/**
 * After Effects must not be running for anyone.
 *
 * Adobe's terms allow a separate OS account on the same computer, but only
 * one OS user may use the Adobe apps at a time. A run therefore starts from a
 * machine with no After Effects in it — including another user's instance,
 * which the user has to quit themselves. Nothing here kills a process.
 */
export function assertNoRunningAfterEffects(processes) {
  if (processes.length > 0) {
    throw new Error(
      "After Effects is already running (pid/uid: " +
        processes.map((process) => `${process.pid}/${process.uid}`).join(", ") +
        "). Quit it normally before testing: Adobe apps may only be used by one OS user at a time. " +
        "No process was killed.",
    );
  }
  return processes;
}

/**
 * The After Effects processes in a `ps` listing.
 *
 * The exact binary is matched, whatever version is installed, and the owner
 * is read from the listing so a process of another user is recognised.
 */
export function parseAeProcesses(psOutput) {
  const processes = [];
  for (const line of psOutput.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) {
      throw new Error("cannot parse the process list; refusing to start After Effects");
    }
    const executable = match[3];
    if (/(?:^|\/)(?:After Effects|AfterFX)$/.test(executable)) {
      processes.push({ pid: Number(match[1]), uid: Number(match[2]), executable });
    }
  }
  return processes;
}

/**
 * The agent side of the same rule: a job that names another session is not
 * run at all. The agent knows which session it is in; a job that claims a
 * different one is either misrouted or forged.
 */
export function assertJobSession(job, session) {
  const wanted = job?.session?.uid;
  if (wanted !== undefined && wanted !== null && wanted !== session.uid) {
    throw new Error(
      `the job asks for uid ${wanted}, but this agent runs in uid ${session.uid}'s session; the job was not run.`,
    );
  }
  return job;
}

/**
 * Whether the agent may still run a job it has just picked up.
 *
 * The job directory outlives the controller's wait. A controller that timed
 * out writes a cancellation next to the job, and the deadline travels in the
 * job itself. An agent pass that finds either is looking at work the caller
 * was already told did not finish, so running it would execute an operation
 * out of band. A job without a deadline is unknown state and is refused for
 * the same reason: there is no way to tell whether it is still wanted.
 *
 * This is checked immediately before the command is started, not only when
 * the file is first seen.
 */
export function assertJobRunnable(job, now, cancelled) {
  const id = job?.id ?? "unknown";
  if (cancelled === true) {
    throw new Error(`the controller cancelled job ${id} before it ran; it was not run.`);
  }
  const deadline = job?.deadline;
  if (!Number.isFinite(deadline)) {
    throw new Error(`job ${id} has no deadline, so it cannot be shown to be still wanted; it was not run.`);
  }
  if (!Number.isFinite(now) || now >= deadline) {
    throw new Error(
      `job ${id} arrived after its deadline (${deadline}); the caller was already told it did not finish, ` +
        "so it was not run.",
    );
  }
  return job;
}

/**
 * Whether this session is demonstrably off the console.
 *
 * `consoleUid !== uid` is not enough on its own: when `/dev/console` cannot
 * be read the owner is -1, which is different from every real uid. That is an
 * unknown owner, not a second user, and unknown is not isolated. A claim of
 * isolation therefore needs both a readable console owner and a proven
 * difference from this session's uid.
 */
export function sessionIsolation({ uid, consoleUid }) {
  if (!Number.isInteger(uid) || uid < 0) {
    return {
      isolated: false,
      reason: `this process's uid (${uid}) could not be read, so its session cannot be shown to be off the console.`,
    };
  }
  if (!Number.isInteger(consoleUid) || consoleUid < 0) {
    return {
      isolated: false,
      reason:
        "the owner of /dev/console could not be read, so this session cannot be shown to be off the " +
        "console the user is looking at.",
    };
  }
  if (consoleUid === uid) {
    return {
      isolated: false,
      reason: `uid ${uid} owns the console session, which is the screen the user is looking at.`,
    };
  }
  return { isolated: true };
}

/**
 * A report may only be believed when isolation is both claimed and provable.
 *
 * The report is written by the job, so its `isolated: true` is the job's own
 * account. The console owner it recorded is checked again here: a report
 * written on a machine where `/dev/console` was unreadable cannot be read as
 * an isolated run, whatever it says about itself.
 */
export function assertReportIsolation(report) {
  const isolation = sessionIsolation({
    uid: report?.session?.uid,
    consoleUid: report?.session?.consoleUid,
  });
  if (report?.session?.isolated !== true || !isolation.isolated) {
    const reason =
      isolation.isolated === true ? "the report does not say that it was isolated." : isolation.reason;
    throw new Error(
      `the run is not proven isolated (uid ${report?.session?.uid}, console uid ` +
        `${report?.session?.consoleUid}): ${reason} The result is not trusted.`,
    );
  }
  return report;
}

/**
 * The refusal for a session that could not be read, with the true reason.
 *
 * "Operation not permitted" is the observer's limit: `launchctl print
 * gui/<other uid>` is unreadable from outside that session. Reporting it as
 * "not logged in" sends the caller to do the wrong thing. Only a missing
 * domain is evidence that there is no login session to enter.
 */
export function describeMissingSession(uid, failure) {
  const detail = typeof failure === "string" ? failure.trim() : "";
  if (/operation not permitted|not permitted|EPERM/i.test(detail)) {
    return new Error(
      `the session of uid ${uid} could not be verified from this session: macOS refused this process ` +
        `(launchctl: ${detail}). The user may still be logged in; only a process running in that session ` +
        "(or root) can ask about it. Start the session agent inside that session, or run this from inside it. " +
        "Nothing was run.",
    );
  }
  if (/could not find domain|no such process|not found|invalid|does not exist/i.test(detail)) {
    return new Error(
      `uid ${uid} has no login session on this Mac (launchctl: ${detail}). Log that user in — a fast user ` +
        "switch is enough — and try again. Nothing was run.",
    );
  }
  return new Error(
    `the session of uid ${uid} could not be confirmed from this session` +
      (detail.length === 0 ? "" : ` (launchctl: ${detail})`) +
      ". Check `offstage session status`, or run this inside the target session. Nothing was run.",
  );
}

/**
 * Makes a shared directory usable by both accounts, or refuses.
 *
 * The directory is created 1777 (and the umask is applied to that mode, so
 * the chmod is still needed). If it already exists and belongs to the other
 * account, `chmod` fails with EPERM — which is not an error when that account
 * already made it writable-and-sticky for everyone, and is a refusal when it
 * did not. The order the two accounts start in is not fixed, so both have to
 * accept a directory the other one created.
 */
export function ensureSharedDir(dir, what) {
  mkdirSync(dir, { recursive: true, mode: 0o1777 });
  // lstat, not stat: a symlink where a shared directory should be is a
  // refusal, not something to chmod through.
  const lst = lstatSync(dir);
  if (!lst.isDirectory()) {
    throw new Error(
      `the shared directory ${dir} is not a real directory (a symlink or other non-directory was found), ` +
        `so the ${what} could not be written there safely. Nothing was run.`,
    );
  }
  if (sharedDirIsUsable(lst.mode)) {
    return;
  }
  try {
    chmodSync(dir, 0o1777);
  } catch (error) {
    if (error?.code !== "EPERM") {
      throw error;
    }
    if (!sharedDirIsUsableForOthers(lstatSync(dir).mode)) {
      throw new Error(
        `the shared directory ${dir} belongs to another account and is not writable-and-sticky for others, ` +
          `so the ${what} could not be written there safely. Nothing was run.`,
      );
    }
  }
}

/**
 * The uid of the account that owns the console, or -1 when it cannot be read.
 *
 * -1 is the "unknown" answer, never "somebody else": the checks treat it as a
 * refusal, not as permission.
 */
export function consoleUid() {
  try {
    return Number(
      execFileSync("stat", ["-f", "%u", "/dev/console"], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    );
  } catch {
    return -1;
  }
}

/**
 * Why `launchctl print gui/<uid>` failed, or null when it did not.
 *
 * The controller's error message carries launchctl's own words, because "the
 * account has no session" and "this controller may not read that domain" are
 * very different facts and the operator needs to know which one applies.
 */
export function guiDomainError(uid) {
  try {
    execFileSync("launchctl", ["print", `gui/${uid}`], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return null;
  } catch (error) {
    const text = error?.stderr;
    return (typeof text === "string" && text.trim().length > 0 ? text : String(error?.message ?? error)).trim();
  }
}

/**
 * The session of a uid, read from its launchd domain.
 *
 * This only answers for a controller inside that domain (or root): from the
 * console, another user's domain is refused. Null means the document could
 * not be read at all.
 */
export function readGuiSession(uid) {
  try {
    const text = execFileSync("launchctl", ["print", `gui/${uid}`], {
      encoding: "utf-8",
      // Captured, not inherited: from the console this call is refused, and
      // launchctl's complaint belongs in our error message, not on the
      // user's terminal.
      stdio: ["ignore", "pipe", "pipe"],
    });
    const asid = /\b(?:gui )?asid = (\d+)/.exec(text);
    const kind = /^\s*session = (\w+)\s*$/m.exec(text);
    return {
      uid,
      username: execFileSync("id", ["-un", String(uid)], { encoding: "utf-8" }).trim(),
      asid: asid === null ? null : Number(asid[1]),
      kind: kind === null ? "none" : kind[1],
    };
  } catch {
    return null;
  }
}

/**
 * The session id of a launchd domain, or null.
 *
 * Every caller gets the same guard: a uid that is not a non-negative integer
 * (`NaN` from a failed parse included) is not looked up at all.
 */
export function consoleAsid(uid) {
  if (!Number.isInteger(uid) || uid < 0) {
    return null;
  }
  try {
    const text = execFileSync("launchctl", ["print", `gui/${uid}`], {
      encoding: "utf-8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const asid = /asid = (\d+)/.exec(text);
    return asid === null ? null : Number(asid[1]);
  } catch {
    return null;
  }
}

/**
 * offstage's report on a user's session, parsed, or null.
 *
 * offstage is the only channel that can answer from outside the target
 * session; null means "no answer", not "no session".
 */
export function readOffstageStatus(username) {
  try {
    const text = execFileSync("offstage", ["session", "status", "--user", username, "--json"], {
      encoding: "utf-8",
      timeout: 30_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end < 0) {
      return null;
    }
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * The target session, as offstage reports it.
 *
 * The controller usually runs in the console session, and from there
 * `launchctl print gui/<uid>` for another user is refused ("Operation not
 * permitted"): the console user cannot read another user's launchd domain.
 * offstage can, because it talks to the daemon running inside that session.
 * So the facts about the target session come from offstage, and the launchd
 * document is only the fallback for a controller already inside the target
 * session.
 */
export function sessionFromOffstageStatus(status) {
  if (status === null || status === undefined) {
    return null;
  }
  if (status.available !== true) {
    throw new Error(
      `the session lane is not available: ${status.reason ?? "unknown reason"}. ` +
        `Fix: ${status.fix ?? "see `offstage session status`"}. Nothing was run.`,
    );
  }
  if (status.accountExists !== true) {
    throw new Error(
      `there is no account on this Mac, so there is no second session to run in. ` +
        `Fix: ${status.fix ?? "create the account"}. Nothing was run.`,
    );
  }
  const gui = status.guiSession;
  return {
    uid: status.uid,
    username: status.user,
    // offstage's session number is not launchd's asid (docs/offstage-macos.md
    // §10.12: measured 258 against 109086), so it is not carried as one — by
    // any caller, not only targetSessionFrom. A number in the wrong id space
    // would either refuse an isolated run or pass an equality nobody measured.
    asid: null,
    kind: gui?.exists === true && gui?.loginDone === true ? "Aqua" : "none",
  };
}

/**
 * Which account of the target session to believe.
 *
 * offstage is asked first because from the console session another user's
 * launchd domain is unreadable. Its answer is used only when it says the
 * session is there: "offstage's helper is not available" is a fact about
 * offstage, not about whether the account has a GUI session.
 *
 * offstage's session number is not launchd's asid (see §10.12 of
 * docs/offstage-macos.md), so it is not carried as one: `sessionFromOffstageStatus`
 * already reports `asid: null` for every caller, and nothing is patched here.
 */
export function targetSessionFrom(offstageStatus, localSession) {
  let fromOffstage = null;
  try {
    fromOffstage = sessionFromOffstageStatus(offstageStatus);
  } catch {
    fromOffstage = null;
  }
  if (fromOffstage !== null) {
    return fromOffstage;
  }
  return localSession;
}

/**
 * Whether a shared directory already has the mode both accounts expect.
 *
 * The sticky bit is part of the requirement, not decoration: in a directory
 * any local process can write to, it is what stops one account deleting or
 * replacing a file another account wrote. A `0o777` mask would hide it, so
 * the comparison is made against `0o1777`.
 */
export function sharedDirIsUsable(mode) {
  return (mode & 0o1777) === 0o1777;
}

/**
 * The same question for a directory owned by the other account, which cannot
 * be `chmod`ed from here: writable by others is not enough without sticky.
 */
export function sharedDirIsUsableForOthers(mode) {
  return (mode & 0o1002) === 0o1002;
}

/**
 * Whether a shared directory still satisfies the contract at poll time.
 *
 * `ensureSharedDir` may repair a directory it owns once at setup; a mode
 * that decays afterwards is a refusal, not something to silently fix while
 * jobs are in flight. A directory another account made usable-for-others
 * stays acceptable — it cannot be chmod'ed from here anyway. A symlink
 * or non-directory is never a shared directory.
 */
export function sharedDirStillUsable(info, selfUid) {
  if (typeof info?.isDirectory !== "function" || !info.isDirectory()) {
    return false;
  }
  if (typeof info.isSymbolicLink === "function" && info.isSymbolicLink()) {
    return false;
  }
  if (sharedDirIsUsable(info.mode)) {
    return true;
  }
  return info.uid !== selfUid && sharedDirIsUsableForOthers(info.mode);
}

/**
 * Whether a `stat` of a job file may be run.
 *
 * The jobs directory is world-writable because the controller and the agent
 * are different users; that also lets any local process write there. Only a
 * regular file (not a symlink) owned by the controlling uid, with no
 * group/other write bit, is trusted.
 */
export function jobFileIsTrusted(info, trustedUid) {
  return info.isFile() && info.uid === trustedUid && (info.mode & 0o022) === 0;
}

/**
 * The same rule for a result file the controller reads back.
 *
 * It is the same predicate on purpose: jobs, results and reports all live in
 * directories more than one account can write to, and in every case the only
 * file worth reading is a regular one that the account that was supposed to
 * write it owns, and that nobody else could have changed afterwards.
 */
export const resultFileIsTrusted = jobFileIsTrusted;

/**
 * How old a temporary publish file must be before `prune` may remove it.
 *
 * The agent and the controller publish by writing `<name>.<pid>.<rand>.tmp`
 * and renaming it into place. The window between the write and the rename is
 * milliseconds; a file older than this is a leftover of an interrupted
 * publish, not one in flight.
 */
export const STALE_TMP_AGE_MS = 60_000;

/**
 * What one entry of the shared jobs directory is.
 *
 * The names are the ones the controller and the agent actually write:
 * `<id>.job.json`, its publish temporary `<id>.job.json.<pid>.<rand>.tmp`,
 * the cancellation `<id>.cancel` and its temporary. Anything else is not
 * this tool's artifact and is reported, never classified.
 */
export function jobEntryKind(name) {
  if (name.endsWith(".job.json")) {
    return "job";
  }
  if (/\.job\.json\.\d+\.[0-9a-f]{8}\.tmp$/.test(name)) {
    return "job-tmp";
  }
  if (name.endsWith(".cancel")) {
    return "cancel";
  }
  if (/\.cancel\.\d+\.[0-9a-f]{8}\.tmp$/.test(name)) {
    return "cancel-tmp";
  }
  // The terminal substrate's launcher and its command file. They stay behind
  // after the run; they are reported, never classified as jobs.
  if (name.endsWith(".command")) {
    return "command";
  }
  if (name.endsWith(".cmd")) {
    return "cmd";
  }
  return null;
}

/**
 * What one entry of the shared results directory is. Same naming rule as
 * `jobEntryKind`, plus the terminal substrate's `<id>.done`/`.out`/`.err`
 * triplet and the agent's startup banner `agent.json`.
 */
export function resultEntryKind(name) {
  if (name === "agent.json") {
    return "agent-banner";
  }
  if (name.endsWith(".result.json")) {
    return "result";
  }
  if (/\.result\.json\.\d+\.[0-9a-f]{8}\.tmp$/.test(name)) {
    return "result-tmp";
  }
  if (name.endsWith(".done")) {
    return "done";
  }
  if (name.endsWith(".out")) {
    return "stdout";
  }
  if (name.endsWith(".err")) {
    return "stderr";
  }
  return null;
}

/** What one entry of the shared logs directory is. */
export function logEntryKind(name) {
  return name.endsWith(".log") ? "log" : null;
}

/**
 * What state a job file is in, from the controller's side.
 *
 * `trusted` is the `jobFileIsTrusted` verdict; `job` is the parsed payload
 * or null when it could not be read as JSON; `hasResult`/`hasCancel` say
 * whether the matching result/cancellation exists. `now` is milliseconds.
 *
 * The states are chosen so that "can never run" is provable, never guessed:
 *
 *   - `unknown`: the account allowed to publish job files could not be
 *     determined, so trust cannot be evaluated at all.
 *   - `untrusted`: the file fails the ownership/mode/symlink rule. Reported,
 *     never acted on — it may not even be this tool's file.
 *   - `malformed`: trusted, but not a JSON object with the fields a job
 *     needs. The agent answers it with an error result, so it is work in
 *     flight until a result appears.
 *   - `finished`: a result exists; the controller has not collected the pair
 *     yet (dispatch removes both when it does).
 *   - `cancelled`: a cancellation token exists; `assertJobRunnable` refuses
 *     the job forever.
 *   - `stale`: the deadline in the job has passed (or is absent — a job
 *     without a deadline is refused by `assertJobRunnable` too), so no agent
 *     pass can ever run it.
 *   - `pending`: none of the above; an agent may still pick it up.
 */
export function classifyJobArtifact({ trusted, job, hasResult, hasCancel, now }) {
  if (trusted === null || trusted === undefined) {
    return { state: "unknown", reason: "the account allowed to publish jobs is not known" };
  }
  if (trusted !== true) {
    return { state: "untrusted", reason: "the file is not attributable to the controlling account" };
  }
  if (job === null || typeof job !== "object" || Array.isArray(job)) {
    return { state: "malformed", reason: "the job file is not a JSON object" };
  }
  if (hasResult === true) {
    return { state: "finished", reason: "a result exists and has not been collected" };
  }
  if (hasCancel === true) {
    return { state: "cancelled", reason: "the controller cancelled this job" };
  }
  const deadline = job.deadline;
  if (!Number.isFinite(deadline)) {
    return {
      state: "stale",
      reason: "the job carries no usable deadline, so no agent may ever run it",
      deadline: null,
    };
  }
  if (!Number.isFinite(now) || now >= deadline) {
    return {
      state: "stale",
      reason: `the job's deadline (${deadline}) has passed; it can never run`,
      deadline,
    };
  }
  return { state: "pending", reason: "waiting for the session agent", deadline };
}

/**
 * The agent's startup banner (`results/agent.json`), parsed, or null.
 *
 * It is written once when the agent starts — there is no heartbeat — so a
 * parseable banner proves the agent *started*, never that it is still alive.
 * Liveness is a separate question answered by the process list.
 */
export function parseAgentBanner(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const session = parsed.session;
  return {
    startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : null,
    session:
      session !== null && typeof session === "object"
        ? {
            uid: Number.isInteger(session.uid) ? session.uid : null,
            username: typeof session.username === "string" ? session.username : null,
            asid: Number.isInteger(session.asid) ? session.asid : null,
            kind: typeof session.kind === "string" ? session.kind : null,
          }
        : null,
    consoleUid: Number.isInteger(parsed.consoleUid) ? parsed.consoleUid : null,
    trustedUid: Number.isInteger(parsed.trustedUid) ? parsed.trustedUid : null,
    isolated: parsed.isolated === true,
  };
}

/**
 * The session-agent processes in a `ps -axo pid=,uid=,args=` listing.
 *
 * An agent is "orphaned" when its process exists but the shared state says
 * it should not (for example, running in the console session), or when jobs
 * wait with no agent alive to take them. The listing is matched on the
 * script name; the pid and uid are what the checks need.
 */
export function parseSessionAgentProcesses(psOutput) {
  const agents = [];
  for (const line of String(psOutput).split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (match === null) {
      continue;
    }
    if (!/runner-agent\.mjs/.test(match[3])) {
      continue;
    }
    agents.push({ pid: Number(match[1]), uid: Number(match[2]), args: match[3] });
  }
  return agents;
}

/**
 * Whether a shared-directory temporary file is old enough to be a leftover.
 * A fresh `.tmp` may be mid-publish; removing it would break the rename.
 */
export function isStaleTmp(mtimeMs, now, minAgeMs = STALE_TMP_AGE_MS) {
  return Number.isFinite(mtimeMs) && Number.isFinite(now) && now - mtimeMs >= minAgeMs;
}

/**
 * One shell argument, quoted for `sh`.
 *
 * The command that runs in the other session is written into a file that a
 * shell reads, so its words are data: a path with a space, a quote or a `;`
 * stays one argument and stays harmless.
 */
export function shellQuote(argument) {
  const text = String(argument);
  if (text.length > 0 && /^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) {
    return text;
  }
  return `'${text.split("'").join(`'\\''`)}'`;
}

/** A command as one shell line, with every word quoted as data. */
export function shellCommandLine(command) {
  return command.map((word) => shellQuote(word)).join(" ");
}

/**
 * What the job that ran in the other session wrote down about itself.
 *
 * The lines are written by the job, in the other session, so they are the
 * job's own account of where it ran — not the controller's guess. `onconsole`
 * is 1 when `/dev/console` belonged to the job's own user while it ran.
 */
export function parseTerminalResult(text) {
  const fields = new Map();
  for (const line of String(text).split("\n")) {
    const match = /^([a-z]+)=(.*)$/.exec(line.trim());
    if (match !== null) {
      fields.set(match[1], match[2]);
    }
  }
  const uidText = fields.get("uid") ?? "";
  const asidText = fields.get("asid") ?? "";
  const exitText = fields.get("exit") ?? "";
  const persistedText = fields.get("persisted") ?? "";
  // An absent field is not zero: `Number("")` is 0, which would read as a
  // real uid. Missing or empty stays out of range.
  const number = (text) => (text.trim().length === 0 ? Number.NaN : Number(text));
  const uid = number(uidText);
  const asid = number(asidText);
  const exitCode = number(exitText);
  const onConsole = fields.get("onconsole");
  const asidKnown = asidText.trim().length > 0 && Number.isInteger(asid);
  const persistedCount = number(persistedText);
  return {
    // A file the controller has just seen is not necessarily a whole file:
    // the job publishes it by rename, but a reader can still catch an older
    // direct write. `complete` is false until every field is there —
    // `onconsole` included, whose absence would otherwise be read as "not on
    // the console", and `asid`, without which isolation cannot be shown — so
    // a half-written or malformed result is waited for instead of being read
    // as uid -1, exit 1, or as proof that the job stayed off the human's
    // desktop.
    complete:
      uidText.trim().length > 0 && exitText.trim().length > 0 && onConsole !== undefined && asidKnown,
    uid: Number.isInteger(uid) ? uid : -1,
    username: fields.get("username") ?? "unknown",
    asid: asidKnown ? asid : null,
    onConsole: onConsole === "1",
    exitCode: Number.isInteger(exitCode) ? exitCode : 1,
    // Persistence findings the in-session runner's audit counted. Absent
    // (older DONE files, other substrates) or unparseable reads as null —
    // unknown, not zero; only an explicit `persisted=N` is a real count.
    persisted: Number.isInteger(persistedCount) && persistedCount >= 0 ? persistedCount : null,
  };
}


// ---------------------------------------------------------------------------
// Persistence audit — what the process-group watchdog cannot see.
//
// The deadline enforcer kills the owned process group at T and verifies
// residuals at D, but a payload that registered a launchd service
// (`launchctl bootstrap`, a dropped LaunchAgent, a crontab line) survives
// everything: launchd revives it after the kill, after logout, after
// reboot. That is the containment escape the T/D contract does not cover,
// so the in-session runners snapshot the persistence surfaces before the
// payload spawns and diff them after it settles. Findings are reported as
// "appeared during the window" — honest evidence for review, not a
// proven payload attribution and not a retroactive kill.
// ---------------------------------------------------------------------------

/** The account's home as the OS reports it — the LaunchAgents parent. */
function userHome() {
  try {
    return homedir();
  } catch {
    return null;
  }
}

function captureText(argv, exec) {
  try {
    return exec(argv[0], argv.slice(1), {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).trim();
  } catch {
    // Unreadable is data too: null, never an empty string that could be
    // mistaken for "the surface is clean".
    return null;
  }
}

/**
 * The persistence surfaces a same-uid payload could leave behind:
 * launchd service labels in this session's gui domain, LaunchAgents the
 * account owns, and the account's crontab. `exec` and `home` are
 * injectable so the rule is testable without a session.
 */
export function sessionPersistenceSnapshot({ exec = execFileSync, home } = {}) {
  const resolvedHome = home ?? userHome();
  const launchctlRaw = captureText(["launchctl", "list"], exec);
  const launchctl =
    launchctlRaw === null
      ? null
      : launchctlRaw
          .split("\n")
          .map((line) => line.trim().split(/\s+/).pop())
          .filter((label) => typeof label === "string" && label.length > 0)
          .sort();
  let launchAgents = null;
  try {
    launchAgents = readdirSync(join(resolvedHome, "Library", "LaunchAgents")).sort();
  } catch {
    // No LaunchAgents directory is itself a fact; null keeps "unreadable"
    // distinct from "empty".
  }
  return {
    launchctl,
    launchAgents,
    crontab: captureText(["crontab", "-l"], exec),
  };
}

/**
 * Entries present in `after` but not `before`. A surface unreadable on
 * either side yields no findings for that surface — absence of evidence
 * is reported by the null fields themselves, not converted into a pass.
 */
export function diffSessionPersistence(before, after) {
  const findings = [];
  const added = (kind, beforeNames, afterNames) => {
    if (!Array.isArray(beforeNames) || !Array.isArray(afterNames)) {
      return;
    }
    for (const name of afterNames) {
      if (!beforeNames.includes(name)) {
        findings.push({ kind, name });
      }
    }
  };
  added("launchctl", before.launchctl, after.launchctl);
  added("launchAgents", before.launchAgents, after.launchAgents);
  if (
    before.crontab !== null &&
    after.crontab !== null &&
    before.crontab !== after.crontab
  ) {
    findings.push({ kind: "crontab", name: "crontab content changed" });
  } else if (before.crontab === null && after.crontab !== null && after.crontab.length > 0) {
    findings.push({ kind: "crontab", name: "crontab installed" });
  }
  return findings;
}
