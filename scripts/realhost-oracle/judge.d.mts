export interface OracleItem {
  i: number;
  n: string;
  t: string;
  k?: string;
  w?: number;
  h?: number;
  d?: number;
  fps?: number;
}

export interface OracleSnapshot {
  capturedAtMs: number;
  receivedAtMs?: number;
  numItems: number;
  file: string;
  items: OracleItem[];
}

export interface OracleExpectation {
  name: string;
  typeName?: string;
  kind?: string;
  width?: number;
  height?: number;
  duration?: number;
  frameRate?: number;
}

export interface OracleVerdict {
  verdict: "ok" | "refused";
  reasons: string[];
  added: OracleItem[];
}

export declare function diffSnapshots(
  before: OracleSnapshot,
  after: OracleSnapshot,
): { added: OracleItem[]; removed: OracleItem[] };

export declare function nameAmbiguity(snapshot: OracleSnapshot, name: string): number;

export declare function judgeExpectedAddition(options: {
  before: OracleSnapshot;
  after: OracleSnapshot;
  priorSnapshots?: OracleSnapshot[];
  expected: OracleExpectation;
}): OracleVerdict;
