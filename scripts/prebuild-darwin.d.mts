export declare const MANIFEST_RELPATH: string;
export declare const MANIFEST_SCHEMA_VERSION: number;

export interface VendoredHelper {
  vendorPath: string;
  sourcePath: string;
}

export interface HelperManifestEntry {
  source: string;
  sourceSha256: string;
  binarySha256: string;
}

export declare function vendoredHelpers(): VendoredHelper[];
export declare function manifestFor(root: string): {
  schemaVersion: number;
  helpers: Record<string, HelperManifestEntry>;
};
export declare function checkHelpers(root?: string): { ok: boolean; problems: string[] };
export declare function buildHelpers(root?: string): void;
