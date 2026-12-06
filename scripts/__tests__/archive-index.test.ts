import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import {
  archiveIndex,
  builtArchive,
  integrationArtifactUrl,
  releaseDownloadBase,
} from "../write-archive-index.mjs";

const script = fileURLToPath(new URL("../write-archive-index.mjs", import.meta.url));
const source = "a".repeat(40);
const files = {
  "openconditions.tar.gz": "openconditions archive",
  "crowd-reports.tar.gz": "crowd-reports archive bytes",
  "openmapx-acceptance.mjs": "// acceptance program",
};
const owned: string[] = [];
afterEach(() => {
  for (const p of owned.splice(0)) rmSync(p, { recursive: true, force: true });
});
function built() {
  const dir = mkdtempSync(join(tmpdir(), "oc-archive-index-"));
  owned.push(dir);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}
const measured = (text: string) => ({
  sha256: createHash("sha256").update(text).digest("hex"),
  size: Buffer.byteLength(text),
});
const write = (...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

it("indexes both archives and the acceptance program under the commit that built them", () => {
  const dir = built(),
    r = write(dir, source);
  expect(r.status, r.stderr).toBe(0);
  const expected = {
    sourceSha: source,
    archives: {
      openconditions: measured(files["openconditions.tar.gz"]),
      "crowd-reports": measured(files["crowd-reports.tar.gz"]),
    },
    acceptance: measured(files["openmapx-acceptance.mjs"]),
  };
  expect(JSON.parse(readFileSync(join(dir, "integration-archives.json"), "utf8"))).toEqual(
    expected,
  );
  expect(archiveIndex(dir, source)).toEqual(expected);
  expect(write(dir, source).status).toBe(1);
});
it("refuses a missing or linked file and a source that is not a commit", () => {
  const missing = built();
  rmSync(join(missing, "crowd-reports.tar.gz"));
  expect(write(missing, source).status).toBe(1);
  const linked = built();
  rmSync(join(linked, "openmapx-acceptance.mjs"));
  symlinkSync(join(linked, "openconditions.tar.gz"), join(linked, "openmapx-acceptance.mjs"));
  expect(write(linked, source).stderr).toContain("Not a regular file");
  expect(write(built(), "main").stderr).toContain("Not a commit SHA");
  expect(write(built()).status).toBe(1);
});
it("names a release's integration archives in one place", () => {
  expect(builtArchive("openconditions")).toBe("openconditions.tar.gz");
  expect(integrationArtifactUrl(releaseDownloadBase("0.9.0"), "crowd-reports")).toBe(
    "https://github.com/OpenConditions/openconditions/releases/download/v0.9.0/crowd-reports.integration.tar.gz",
  );
});
