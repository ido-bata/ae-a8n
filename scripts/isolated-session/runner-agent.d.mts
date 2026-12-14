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
}): Promise<void>;
