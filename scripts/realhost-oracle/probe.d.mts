export declare function renderProbeJsx(outPath: string): string;

export interface ProbeSnapshot {
  capturedAtMs: number;
  receivedAtMs: number;
  numItems: number;
  file: string;
  items: Array<Record<string, unknown>>;
}

export declare function runProbe(options: {
  appPath: string;
  workDir: string;
  timeoutMs?: number;
  deadline?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<ProbeSnapshot>;
