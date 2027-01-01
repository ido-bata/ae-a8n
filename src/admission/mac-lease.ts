import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";

const ROOT_NAME = ".ae-a8n-mac-leases";
const CLAIM_NAME = /^\d+-\d+\.pending$/;
const DRAFT_NAME = /^\.draft-[0-9a-f-]{36}$/;
const ID = /^[a-zA-Z0-9_.:-]+$/;
const HASH = /^[0-9a-f]{64}$/;
const READ_DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

type Target = Readonly<{ path: string; dev: string; ino: string }>;
type MacTargetJob = Readonly<{
  candidate: string;
  generation: string;
  session: string;
  operations: readonly string[];
  protectedTargets: readonly string[];
  terminateAt: number;
  clearAt: number;
}>;
type PendingClaim = Readonly<Omit<MacTargetJob, "protectedTargets"> & {
  state: "pending";
  uid: number;
  target: Target;
  protectedTargets: readonly Target[];
}>;

function refuse(reason: string, cause?: unknown): Error {
  return new Error(`macOS target reservation refused: ${reason}`, { cause });
}

function validId(value: unknown, pattern = ID): value is string {
  return typeof value === "string" && pattern.test(value);
}

function validOperations(operations: unknown): operations is readonly string[] {
  return Array.isArray(operations) && operations.length > 0 &&
    Array.from(operations).every((operation) => validId(operation)) &&
    new Set(operations).size === operations.length;
}

function validTimes(terminateAt: unknown, clearAt: unknown): boolean {
  return typeof terminateAt === "number" && Number.isFinite(terminateAt) && terminateAt > 0 &&
    typeof clearAt === "number" && Number.isFinite(clearAt) && terminateAt <= clearAt;
}

function requireTime(job: Pick<MacTargetJob, "terminateAt" | "clearAt">): void {
  if (!validTimes(job.terminateAt, job.clearAt) || job.terminateAt <= Number(process.hrtime.bigint()) / 1e6) {
    throw refuse("invalid or expired monotonic T/D");
  }
}

function targetAt(path: unknown): Target {
  if (typeof path !== "string" || !isAbsolute(path)) throw refuse("target path must be absolute");
  const real = realpathSync(path);
  const file = lstatSync(real, { bigint: true });
  if (!file.isFile() || file.ino <= 0n) throw refuse("target is not an identifiable regular file");
  return Object.freeze({ path: real, dev: String(file.dev), ino: String(file.ino) });
}

function overlaps(a: Target, b: Target): boolean {
  return a.path === b.path || (a.dev === b.dev && a.ino === b.ino);
}

function stillAt(path: unknown, expected: Target): boolean {
  const target = targetAt(path);
  return target.path === expected.path && target.dev === expected.dev && target.ino === expected.ino;
}

function claimName(target: Target): string {
  return `${target.dev}-${target.ino}.pending`;
}

function isTarget(value: unknown): value is Target {
  if (typeof value !== "object" || value === null) return false;
  const target = value as Partial<Target>;
  return typeof target.path === "string" && isAbsolute(target.path) &&
    validId(target.dev, /^\d+$/) && validId(target.ino, /^[1-9]\d*$/);
}

function readClaim(root: string, name: string, uid: number): PendingClaim {
  const fd = openSync(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== uid || (file.mode & 0o7777) !== 0o400) {
      throw refuse("pending claim is not a private read-only file");
    }
    const claim = JSON.parse(readFileSync(fd, "utf8")) as Partial<PendingClaim> | null;
    if (claim?.state !== "pending" || claim.uid !== uid ||
        !isTarget(claim.target) || claimName(claim.target) !== name ||
        !validId(claim.candidate, HASH) || !validId(claim.generation) || !validId(claim.session) ||
        !validOperations(claim.operations) || !validTimes(claim.terminateAt, claim.clearAt) ||
        !Array.isArray(claim.protectedTargets) || !claim.protectedTargets.every(isTarget)) {
      throw refuse("damaged pending claim");
    }
    return claim as PendingClaim;
  } finally {
    closeSync(fd);
  }
}

function checkConflicts(root: string, claim: PendingClaim, published = false): void {
  const ownName = claimName(claim.target);
  for (const name of readdirSync(root)) {
    if (DRAFT_NAME.test(name) || (published && name === ownName)) continue;
    if (!CLAIM_NAME.test(name)) throw refuse("unrecognized reservation state");
    if (name === ownName) throw refuse("unresolved pending claim for target");
    const other = readClaim(root, name, claim.uid);
    if (overlaps(claim.target, other.target) ||
        other.protectedTargets.some((target) => overlaps(claim.target, target)) ||
        claim.protectedTargets.some((target) => overlaps(other.target, target))) {
      throw refuse("target conflicts with an unresolved pending claim");
    }
  }
}

function openDirectory(path: string, uid: number, privateRoot: boolean): number {
  const fd = openSync(path, READ_DIRECTORY);
  try {
    const dir = fstatSync(fd);
    if (!dir.isDirectory() || dir.uid !== uid ||
        (dir.mode & (privateRoot ? 0o7077 : 0o022)) !== 0) {
      throw refuse("reservation directory is not owned and private");
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function checkDirectory(path: string, fd: number): void {
  const current = lstatSync(path, { bigint: true });
  const opened = fstatSync(fd, { bigint: true });
  if (!current.isDirectory() || current.dev !== opened.dev || current.ino !== opened.ino) {
    throw refuse("reservation directory changed");
  }
}

/** An interlock for cooperating callers. A pending claim confers no host authority. */
export function reserveMacTarget(executable: string, job: MacTargetJob): PendingClaim {
  if (!validId(job.candidate, HASH) || !validId(job.generation) ||
      !validId(job.session) || !validOperations(job.operations) ||
      !Array.isArray(job.protectedTargets)) {
    throw refuse("invalid candidate, generation, session, operations, or protected target set");
  }
  requireTime(job);
  const { homedir, uid } = userInfo();
  if (!Number.isSafeInteger(uid) || uid < 0 || uid !== process.geteuid?.() || !isAbsolute(homedir)) {
    throw refuse("no trusted home for the effective user");
  }
  const target = targetAt(executable);
  const protectedPaths = Array.from<unknown>(job.protectedTargets);
  const protectedTargets = Object.freeze(protectedPaths.map(targetAt));
  if (protectedTargets.some((item) => overlaps(target, item))) throw refuse("target is protected");
  const claim: PendingClaim = Object.freeze({
    state: "pending", uid, target, protectedTargets,
    candidate: job.candidate, generation: job.generation, session: job.session,
    operations: Object.freeze([...job.operations]), terminateAt: job.terminateAt, clearAt: job.clearAt,
  });
  requireTime(claim);
  const home = realpathSync(homedir);
  const root = join(home, ROOT_NAME);
  const homeFd = openDirectory(home, uid, false);
  try {
    try {
      mkdirSync(root, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const rootFd = openDirectory(root, uid, true);
    try {
      fsyncSync(homeFd);
      checkConflicts(root, claim);
      const draft = join(root, `.draft-${randomUUID()}`);
      const draftFd = openSync(draft, "wx", 0o400);
      try {
        writeFileSync(draftFd, JSON.stringify(claim));
        fsyncSync(draftFd);
        checkDirectory(home, homeFd);
        checkDirectory(root, rootFd);
        requireTime(claim);
        linkSync(draft, join(root, claimName(target)));
        fsyncSync(rootFd);
      } finally {
        closeSync(draftFd);
        unlinkSync(draft);
      }
      checkDirectory(root, rootFd);
      if (!stillAt(executable, target) ||
          !protectedTargets.every((item, index) => stillAt(protectedPaths[index], item))) {
        throw refuse("target identity changed after publication");
      }
      // The second scan also catches a cooperating caller that published
      // a conflicting protected set after our first scan.
      checkConflicts(root, claim, true);
      requireTime(claim);
      return claim;
    } finally {
      closeSync(rootFd);
    }
  } catch (cause) {
    throw refuse("claim unavailable or unresolved; existing pending claims are retained", cause);
  } finally {
    closeSync(homeFd);
  }
}
