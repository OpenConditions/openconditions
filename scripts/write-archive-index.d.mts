export const INTEGRATION_IDS: string[];
export const ACCEPTANCE_PROGRAM: string;
export const ARCHIVE_INDEX: string;
export function builtArchive(id: string): string;
export function releaseDownloadBase(version: string): string;
export function integrationArtifactUrl(releaseBase: string, id: string): string;
type Measured = { sha256: string; size: number };
export function archiveIndex(
  directory: string,
  sourceSha: string,
): { sourceSha: string; archives: Record<string, Measured>; acceptance: Measured };
