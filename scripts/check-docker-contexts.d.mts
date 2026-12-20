export interface DockerImageSpec {
  readonly image: string;
  readonly context: string;
  readonly recipe: string;
}

export interface RegularFileData {
  bytes: Buffer;
  mode: number;
}

export interface ContextInventoryEntry {
  path: string;
  mode: number;
  sha256: string;
}

export interface ContextExportSummary {
  files: number;
  inventory: ContextInventoryEntry[];
  inventorySha256: string;
  ignore: string | null;
  ignoreSha256: string | null;
  buildRef: string;
}

export interface DockerContextComparisonOutcome {
  image: string;
  context: string;
  recipe: string;
  a: ContextExportSummary;
  b: ContextExportSummary;
  differences: string[];
}

export interface DockerContextComparisonResult {
  schemaVersion: 1;
  imageSource: string;
  releaseSource: string;
  equal: boolean;
  images: DockerContextComparisonOutcome[];
}

export const images: readonly DockerImageSpec[];
export function regular(path: string): RegularFileData;
export function producerManifestSha256(root: string): string;
export function producer(root: string): void;
export function controls(a: string, b: string): void;
export function compareDockerContexts(options: {
  repo: string;
  imageSource: string;
  releaseSource: string;
}): DockerContextComparisonResult;
