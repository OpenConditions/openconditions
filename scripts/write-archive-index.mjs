import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The integrations `extension.json` ships, in its order. */
export const INTEGRATION_IDS = ["openconditions", "crowd-reports"];
export const ACCEPTANCE_PROGRAM = "openmapx-acceptance.mjs";
export const ARCHIVE_INDEX = "integration-archives.json";
const RELEASE_DOWNLOADS = "https://github.com/OpenConditions/openconditions/releases/download";

/** The file name `pnpm integrations:build` writes an integration's archive under. */
export function builtArchive(id) {
  return `${id}.tar.gz`;
}

export function releaseDownloadBase(version) {
  return `${RELEASE_DOWNLOADS}/v${version}`;
}

/** Where a release, or a rehearsal release, serves an integration's archive. */
export function integrationArtifactUrl(releaseBase, id) {
  return `${releaseBase}/${id}.integration.tar.gz`;
}

function measure(path) {
  if (!lstatSync(path).isFile()) throw Error(`Not a regular file: ${path}`);
  const bytes = readFileSync(path);
  return { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
}

/** The index the CI job retains beside the archives and the acceptance program it built. */
export function archiveIndex(directory, sourceSha) {
  if (!/^[a-f0-9]{40}$/.test(sourceSha)) throw Error(`Not a commit SHA: ${sourceSha}`);
  return {
    sourceSha,
    archives: Object.fromEntries(
      INTEGRATION_IDS.map((id) => [id, measure(join(directory, builtArchive(id)))]),
    ),
    acceptance: measure(join(directory, ACCEPTANCE_PROGRAM)),
  };
}

// Node resolves the module through symlinks (macOS's /var is one), the argument may not; an
// importing `node -e` process has an argument that names no file.
if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  fileURLToPath(import.meta.url) === realpathSync(process.argv[1])
) {
  try {
    const [directory, sourceSha, ...rest] = process.argv.slice(2);
    if (!directory || !sourceSha || rest.length)
      throw Error("Usage: write-archive-index.mjs DIRECTORY SOURCE_SHA");
    writeFileSync(
      join(directory, ARCHIVE_INDEX),
      `${JSON.stringify(archiveIndex(directory, sourceSha), null, 2)}\n`,
      { flag: "wx" },
    );
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
