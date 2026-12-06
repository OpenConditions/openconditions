import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { rehearsalExtensionManifest, rehearsalServiceManifest } from "../rehearsal-manifest.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
const ingest = read("services/ingest/service.json");
const extension = read("extension.json");
const REPO = "https://github.com/rehearsal/openconditions";
const BASE = "https://github.com/rehearsal/openconditions/releases/download/rehearsal-1";
const archives = {
  openconditions: { sha256: "c".repeat(64) },
  "crowd-reports": { sha256: "d".repeat(64) },
};
const temporary: string[] = [];

afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("points a service at the rehearsal image and changes nothing else", () => {
  const before = structuredClone(ingest);
  const digest = `sha256:${"a".repeat(64)}`;
  const out = rehearsalServiceManifest(ingest, {
    repository: "ghcr.io/x/ingest",
    tag: "a-1234567",
    digest,
  });
  expect(out).toEqual({
    ...before,
    container: { ...before.container, image: "ghcr.io/x/ingest", tag: "a-1234567", digest },
  });
  expect(ingest).toEqual(before);
});

test("refuses an image digest that is not a SHA-256", () => {
  expect(() =>
    rehearsalServiceManifest(ingest, {
      repository: "ghcr.io/x/ingest",
      tag: "a-1234567",
      digest: "sha256:abc",
    }),
  ).toThrow(/digest/);
});

test("pins every service to the rehearsal commit and every integration to its archive", () => {
  const out = rehearsalExtensionManifest(extension, {
    repo: REPO,
    ref: "b".repeat(40),
    releaseBase: BASE,
    archives,
  });
  expect(
    out.services.every(
      (s: { repo: string; ref: string }) => s.repo === REPO && s.ref === "b".repeat(40),
    ),
  ).toBe(true);
  expect(
    out.integrations.map((i: { artifact: string; sha256: string }) => [i.artifact, i.sha256]),
  ).toEqual([
    [`${BASE}/openconditions.integration.tar.gz`, archives.openconditions.sha256],
    [`${BASE}/crowd-reports.integration.tar.gz`, archives["crowd-reports"].sha256],
  ]);
  expect(out.config).toEqual(extension.config);
  expect(out).toEqual({
    ...extension,
    services: extension.services.map((service: Record<string, unknown>) => ({
      ...service,
      repo: REPO,
      ref: "b".repeat(40),
    })),
    integrations: [
      {
        id: "openconditions",
        artifact: `${BASE}/openconditions.integration.tar.gz`,
        sha256: archives.openconditions.sha256,
      },
      {
        id: "crowd-reports",
        artifact: `${BASE}/crowd-reports.integration.tar.gz`,
        sha256: archives["crowd-reports"].sha256,
      },
    ],
  });
});

test("writes no service manifest when one image lacks a digest", () => {
  const dir = mkdtempSync(join(tmpdir(), "rehearsal-services-"));
  temporary.push(dir);
  mkdirSync(join(dir, "scripts"));
  for (const script of ["rehearsal-manifest.mjs", "write-archive-index.mjs"])
    copyFileSync(join(root, "scripts", script), join(dir, "scripts", script));
  for (const service of ["ingest", "ingest-heavy", "contributions-api"]) {
    mkdirSync(join(dir, "services", service), { recursive: true });
    copyFileSync(
      join(root, "services", service, "service.json"),
      join(dir, "services", service, "service.json"),
    );
  }
  const digests = join(dir, "digests.json");
  writeFileSync(digests, JSON.stringify({ ingest: `sha256:${"a".repeat(64)}` }));
  const run = spawnSync(
    process.execPath,
    [
      join(dir, "scripts/rehearsal-manifest.mjs"),
      "services",
      "--image-prefix",
      "ghcr.io/x",
      "--tag",
      "a-1234567",
      "--digests",
      digests,
    ],
    { encoding: "utf8" },
  );
  expect(run.status).toBe(1);
  expect(run.stderr).toMatch(/digest/);
  for (const service of ["ingest", "ingest-heavy", "contributions-api"]) {
    expect(readFileSync(join(dir, "services", service, "service.json"), "utf8")).toBe(
      readFileSync(join(root, "services", service, "service.json"), "utf8"),
    );
  }
});

test("refuses a ref that is not a full commit", () => {
  expect(() =>
    rehearsalExtensionManifest(extension, { repo: REPO, ref: "main", releaseBase: BASE, archives }),
  ).toThrow(/ref/);
});

test("refuses an integration the archive index does not name", () => {
  expect(() =>
    rehearsalExtensionManifest(extension, {
      repo: REPO,
      ref: "b".repeat(40),
      releaseBase: BASE,
      archives: { openconditions: archives.openconditions },
    }),
  ).toThrow(/crowd-reports/);
});

test("reads the archives of the integration archive index", () => {
  const dir = mkdtempSync(join(tmpdir(), "rehearsal-manifest-"));
  temporary.push(dir);
  const index = join(dir, "integration-archives.json");
  const out = join(dir, "extension.json");
  writeFileSync(
    index,
    JSON.stringify({
      sourceSha: "e".repeat(40),
      archives: {
        openconditions: { sha256: archives.openconditions.sha256, size: 10 },
        "crowd-reports": { sha256: archives["crowd-reports"].sha256, size: 20 },
      },
      acceptance: { sha256: "f".repeat(64), size: 30 },
    }),
  );
  const run = spawnSync(
    process.execPath,
    [
      join(root, "scripts/rehearsal-manifest.mjs"),
      "extension",
      "--repo",
      REPO,
      "--ref",
      "b".repeat(40),
      "--release-base",
      BASE,
      "--archives",
      index,
      "--out",
      out,
    ],
    { encoding: "utf8" },
  );
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
  const written = readFileSync(out, "utf8");
  expect(written.endsWith("}\n")).toBe(true);
  expect(JSON.parse(written)).toEqual(
    rehearsalExtensionManifest(extension, {
      repo: REPO,
      ref: "b".repeat(40),
      releaseBase: BASE,
      archives,
    }),
  );
});
