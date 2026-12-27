import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { DOC, SCHEMA_DIR, staleModelArtifacts } from "../gen-model-artifacts.ts";

function scratch() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oc-generator-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it("preserves existing schemas on render failure and removes obsolete files on successful write", async () => {
  const dir = scratch();
  const script = "scripts/gen-model-artifacts.ts";
  for (const path of ["scripts", "docs", SCHEMA_DIR])
    mkdirSync(join(dir, path), { recursive: true });
  symlinkSync(resolve("node_modules"), join(dir, "node_modules"), "dir");
  copyFileSync(script, join(dir, script));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  const doc = join(dir, DOC),
    old = join(dir, SCHEMA_DIR, "obsolete.json");
  writeFileSync(old, "preserved");
  writeFileSync(doc, "missing registry markers");
  const generate = () =>
    spawnSync(process.execPath, ["--import", "tsx", join(dir, script), "--write"], {
      encoding: "utf8",
    });
  const bad = generate();
  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain("lacks the <!-- generated:registry:start -->");
  expect(readFileSync(old, "utf8")).toBe("preserved");
  copyFileSync(DOC, doc);
  const good = generate();
  expect(good.status, good.stderr).toBe(0);
  expect(existsSync(old)).toBe(false);
  expect(await staleModelArtifacts(dir)).toEqual([]);
});

it.each([
  ["gen-hr-county-shapes", "hr-au-", "the GML states no timeStamp"],
  ["gen-tmc-table", "lcl-", "no POINTS.DAT"],
])(
  "removes %s download scratch on failure and preserves caller input",
  (script, prefix, diagnostic) => {
    const dir = scratch();
    const stub = join(dir, "offline.mjs");
    writeFileSync(stub, "globalThis.fetch = async () => new Response(null, {status:503});");
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        ["--import", "tsx", "--import", stub, `scripts/${script}.ts`, ...args],
        { env: { PATH: process.env.PATH, TMPDIR: dir }, encoding: "utf8" },
      );
    const bad = run();
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("download failed: HTTP 503");
    expect(readdirSync(dir).filter((name) => name.startsWith(prefix))).toEqual([]);
    const owned = join(dir, "input.gml");
    writeFileSync(owned, "untouched");
    const local = run("--from", prefix === "hr-au-" ? owned : dir);
    expect(local.status).toBe(1);
    expect(local.stderr).toContain(diagnostic);
    expect(readFileSync(owned, "utf8")).toBe("untouched");
  },
);

it("scores full TMC geometries and editions independent of observation order", () => {
  const csv = join(scratch(), "observations.csv");
  // For LCL 22.0 point 14, these longitude pairs straddle each threshold by 1 mm.
  const longitudes = [
    6.846708373154711, 6.846708402322466, 6.848895954762914, 6.848895983930668, 6.852541924111992,
    6.852541953279746, 6.85983386282616, 6.859833891993915, 6.874417740382591, 6.874417769550346,
  ];
  const rows = longitudes.map((lon) => {
    const geometry = JSON.stringify({
      type: "Point",
      padding: "x".repeat(120),
      coordinates: [lon, 51.92775],
    });
    return `de-test,22.0,14,,"${geometry.replaceAll('"', '""')}"`;
  });
  rows.push(rows[0]!, rows[0]!.replace(",22.0,", ",9.0,"));
  const run = () => {
    writeFileSync(csv, ["source,ver,prim,sec,gj", ...rows].join("\n"));
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "scripts/validate-tmc-table.ts", csv],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  const output = run();
  expect(output).toMatch(/ground-truth records\s+: 11/);
  expect(output).toMatch(/unresolved version-mismatch\s+1/);
  expect([...output.matchAll(/within\s+(\d+m: [\d.]+%)/g)].map((m) => m[1])).toEqual([
    "100m: 10.0%",
    "250m: 30.0%",
    "500m: 50.0%",
    "1000m: 70.0%",
    "2000m: 90.0%",
  ]);
  rows.reverse();
  expect(run()).toBe(output);
});
