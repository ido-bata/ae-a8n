export declare function runJob(options: {
  id: string;
  job: {
    id?: string;
    command?: string[];
    timeoutMs?: number;
    deadline?: number;
    cwd?: string;
    env?: Record<string, string>;
    [key: string]: unknown;
  };
  resultPath: string;
  logs: string;
  session: {
    uid: number;
    username?: string;
    asid?: number | null;
    kind?: string;
    [key: string]: unknown;
  };
  jobs: string;
  root: string;
  /** Fixture override for the /dev/console owner uid; production callers omit it so the live value is read. */
  consoleUid?: number;
}): Promise<{ ok: boolean; exitCode: number; quarantine: boolean } | undefined>;
