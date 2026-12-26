import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { setupRelease } from "./product-release-fixtures.js";

function invoke(file: string, name: string, args: unknown[]) {
  const code =
    'import {pathToFileURL} from "node:url"; const m=await import(pathToFileURL(process.argv[2]).href); console.log(JSON.stringify(m[process.argv[3]](...JSON.parse(process.argv[4]))));';
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      code,
      "owned-function-harness",
      fileURLToPath(new URL("../" + file, import.meta.url)),
      name,
      JSON.stringify(args),
    ],
    { encoding: "utf8" },
  );
}
function generateReleaseMetadata(...args: unknown[]) {
  const r = invoke("prepare-product-release.mjs", "generateReleaseMetadata", args);
  if (r.status !== 0) throw Error(r.stderr);
  return JSON.parse(r.stdout);
}
const owned: string[] = [];
afterEach(() => {
  for (const p of owned.splice(0)) rmSync(p, { recursive: true, force: true });
});
it("generates exactly seven data paths without touching index/worktree and keeps default/optional identity", () => {
  const f = setupRelease(),
    index = readFileSync(join(f.repo, ".git/index")),
    before = readFileSync(join(f.repo, "extension.json"));
  const files = generateReleaseMetadata(
    f.repo,
    { imageSource: f.a, version: f.version, producerInputs: f.candidate, history: ["v0.7.0"] },
    "Owned reviewed fixture notes.\n",
  );
  expect(Object.keys(files)).toHaveLength(7);
  const extension = JSON.parse(files["extension.json"]);
  expect(
    extension.services.map((s: { service: string; optional?: boolean; default?: string }) => [
      s.service,
      s.optional,
      s.default,
    ]),
  ).toEqual([
    ["openconditions-ingest", true, "on"],
    ["openconditions-contributions-api", true, "on"],
    ["openconditions-ingest-heavy", true, undefined],
    ["openconditions-federation", true, undefined],
  ]);
  const release = `https://github.com/OpenConditions/openconditions/releases/download/v${f.version}`;
  expect(extension.integrations).toEqual([
    {
      id: "openconditions",
      artifact: `${release}/openconditions.integration.tar.gz`,
      sha256: f.candidate.integrations.openconditions.sha256,
    },
    {
      id: "crowd-reports",
      artifact: `${release}/crowd-reports.integration.tar.gz`,
      sha256: f.candidate.integrations["crowd-reports"].sha256,
    },
  ]);
  expect(JSON.parse(files["services/ingest/service.json"]).container.digest).toBe(
    JSON.parse(files["services/ingest-heavy/service.json"]).container.digest,
  );
  expect(JSON.parse(files["services/federation/service.json"]).id).toBe(
    "openconditions-federation",
  );
  expect(readFileSync(join(f.repo, ".git/index"))).toEqual(index);
  expect(readFileSync(join(f.repo, "extension.json"))).toEqual(before);
  const a = JSON.parse(readFileSync(join(f.repo, "services/ingest/service.json"), "utf8")),
    b = JSON.parse(files["services/ingest/service.json"]);
  expect(b.configSchema).toEqual(a.configSchema);
  expect(b.container.environment).toEqual(a.container.environment);
});
it("binds the preparation receipt to the integration archives of the image source", () => {
  const f = setupRelease(),
    tree = "b".repeat(40);
  const contract = JSON.parse(
    readFileSync(new URL("../openmapx-product-contracts.json", import.meta.url), "utf8"),
  );
  const manifests = [
    "extension.json",
    ...["ingest", "ingest-heavy", "contributions-api", "federation"].map(
      (x) => `services/${x}/service.json`,
    ),
  ];
  const receipt = {
    schemaVersion: 1,
    kind: "Owned product preparation only",
    imageSourceSha: f.a,
    version: f.version,
    preparedTreeOid: tree,
    metadataSha256: Object.fromEntries(
      [
        ...manifests,
        `docs/release-notes/${f.version}.json`,
        `docs/release-notes/${f.version}.md`,
      ].map((p) => [p, "0".repeat(64)]),
    ),
    producerInputsSha256: "1".repeat(64),
    historySha256: "2".repeat(64),
    contextProof: {
      schemaVersion: 1,
      imageSource: f.a,
      preparedTreeOid: tree,
      equal: true,
      images: [1, 2, 3, 4],
    },
    portable: {
      schemaVersion: 1,
      contract,
      portable: manifests.map((path) => ({ path, exit: 0, stdout: "", stderr: "" })),
      admission: manifests.slice(1).map((path) => ({ path, problems: [] })),
      runtime: { node: "v24", platform: "linux", arch: "x64" },
      scope: "fixture",
    },
    images: f.candidate.images,
    integrations: f.candidate.integrations,
    nativeAuthority: false,
    releaseAuthority: false,
    downstream: {
      nativeBQualification: "NOT_QUALIFIED",
      liveHost: "NOT_QUALIFIED",
      readiness: "NOT_QUALIFIED",
      approval: "NOT_QUALIFIED",
      publication: "NOT_IMPLEMENTED",
    },
  };
  const check = (value: unknown) =>
    invoke("prepare-product-release.mjs", "validatePreparationReceipt", [value]);
  const accepted = check(receipt);
  expect(accepted.status, accepted.stderr).toBe(0);
  const { integrations: _integrations, ...missing } = receipt;
  expect(check(missing).stderr).toContain("Invalid preparation receipt authority/schema");
  const { "crowd-reports": _crowd, ...partial } = receipt.integrations;
  const older = structuredClone(receipt.integrations);
  older.openconditions.buildSourceSha = "c".repeat(40);
  for (const integrations of [partial, older])
    expect(check({ ...receipt, integrations }).stderr).toContain(
      "Invalid prepared integration archive binding",
    );
});
it("rejects unsupported input/version/history without pretending metadata generation is qualification", () => {
  const f = setupRelease();
  for (const extra of [
    { version: "main" },
    { history: ["not-semver"] },
    { version: "0.7.0" },
    { extra: true },
  ])
    expect(() =>
      generateReleaseMetadata(
        f.repo,
        {
          imageSource: f.a,
          version: f.version,
          producerInputs: f.candidate,
          history: ["v0.7.0"],
          ...extra,
        },
        "notes",
      ),
    ).toThrow();
});
it("refuses substituted actual-tool bytes before any tool execution; no fallback tool is injected", () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-tool-pin-"));
  owned.push(dir);
  writeFileSync(join(dir, "portable.tgz"), "wrong bytes");
  writeFileSync(join(dir, "admission.mjs"), 'throw Error("must not execute")');
  const result = invoke("validate-product-manifests.mjs", "validateProductManifests", [dir, dir]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("artifact pin mismatch");
  const contract = JSON.parse(
    readFileSync(new URL("../openmapx-product-contracts.json", import.meta.url), "utf8"),
  );
  expect(contract.sourceSha).toMatch(/^[a-f0-9]{40}$/);
});
it("takes the integration archives as an optional third argument and checks tool pins first", () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-tool-pin-"));
  owned.push(dir);
  writeFileSync(join(dir, "portable.tgz"), "wrong bytes");
  writeFileSync(join(dir, "admission.mjs"), 'throw Error("must not execute")');
  const script = fileURLToPath(new URL("../validate-product-manifests.mjs", import.meta.url));
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  const archives = cli(dir, dir, join(dir, "archives"));
  expect(archives.status).toBe(1);
  expect(archives.stderr).toContain("artifact pin mismatch");
  const extra = cli(dir, dir, dir, dir);
  expect(extra.status).toBe(1);
  expect(extra.stderr).toContain("[ARCHIVES_DIRECTORY]");
});
it("checks every archive with the CLI's check-install and refuses one installed under another id", async () => {
  const { checkInstalls, installsRejected } = await import(
    new URL("../validate-product-manifests.mjs", import.meta.url).href
  );
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oc-check-install-")));
  owned.push(dir);
  // Stands in for the pinned CLI, which needs its linux-x64 install: the archive's text is the
  // id its manifest declares, and "broken" fails the installation.
  const cli = join(dir, "cli.mjs");
  writeFileSync(
    cli,
    `import {readFileSync} from "node:fs";
const [command, archive] = process.argv.slice(2);
if (command !== "check-install") process.exit(2);
const id = readFileSync(archive, "utf8");
if (id === "broken") { console.error("✗ Archive installation: broken"); process.exit(1); }
console.log("✓ Archive installation");
console.log("Install check passed: " + id);
`,
  );
  const archives = join(dir, "archives");
  mkdirSync(archives);
  const pack = (openconditions: string, crowd: string) => {
    writeFileSync(join(archives, "openconditions.tar.gz"), openconditions);
    writeFileSync(join(archives, "crowd-reports.tar.gz"), crowd);
    return checkInstalls(cli, archives, dir, { PATH: process.env.PATH });
  };
  const passed = pack("openconditions", "crowd-reports");
  expect(passed).toEqual([
    {
      id: "openconditions",
      exit: 0,
      stdout: "✓ Archive installation\nInstall check passed: openconditions\n",
      stderr: "",
    },
    {
      id: "crowd-reports",
      exit: 0,
      stdout: "✓ Archive installation\nInstall check passed: crowd-reports\n",
      stderr: "",
    },
  ]);
  expect(installsRejected(passed)).toBe(false);
  expect(installsRejected(pack("crowd-reports", "crowd-reports"))).toBe(true);
  const broken = pack("openconditions", "broken");
  expect(broken[1].exit).toBe(1);
  expect(installsRejected(broken)).toBe(true);
});
it("pins every portable dependency the reviewed contract lists", () => {
  const contract = JSON.parse(
    readFileSync(new URL("../openmapx-product-contracts.json", import.meta.url), "utf8"),
  );
  const pinned = Object.entries(contract.portable.dependencies) as [
    string,
    { version: string; treeSha256?: string },
  ][];
  expect(pinned.length).toBeGreaterThan(0);
  for (const [, pin] of pinned) {
    expect(pin.version).toMatch(/^\d+\.\d+\.\d+$/);
    if ("treeSha256" in pin) expect(pin.treeSha256).toMatch(/^[a-f0-9]{64}$/);
  }
  expect(pinned.filter(([, pin]) => pin.treeSha256).map(([name]) => name)).toEqual([
    "commander",
    "esbuild",
    "typescript",
  ]);
  expect(pinned.filter(([, pin]) => !pin.treeSha256).map(([name]) => name)).toEqual([
    "@esbuild/linux-x64",
  ]);
  const packages = Object.values(contract.packages) as { version: string; archiveSha256: string }[];
  expect(packages.length).toBeGreaterThan(0);
  for (const pin of packages) expect(pin.archiveSha256).toMatch(/^[a-f0-9]{64}$/);
});
it("derives the dependency pins from the installed CLI manifest and its platform packages", async () => {
  const { dependencyPinMismatch, installedDependencies } = await import(
    new URL("../validate-product-manifests.mjs", import.meta.url).href
  );
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oc-dependency-pins-")));
  owned.push(dir);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const store = "node_modules/.store";
  put(
    "node_modules/cli/package.json",
    JSON.stringify({
      name: "cli",
      version: "0.1.0",
      dependencies: { lib: "^1.0.0", tool: "^2.0.0" },
    }),
  );
  put("node_modules/cli/dist/cli.js", "");
  // A package that exports no ./package.json still has a package root.
  put(
    "node_modules/lib/package.json",
    JSON.stringify({ name: "lib", version: "1.2.0", exports: { ".": "./index.js" } }),
  );
  put("node_modules/lib/index.js", "export {};");
  put(
    `${store}/tool/node_modules/tool/package.json`,
    JSON.stringify({
      name: "tool",
      version: "2.0.0",
      optionalDependencies: { "@tool/this-host": "2.0.0", "@tool/other-host": "2.0.0" },
    }),
  );
  put(
    `${store}/tool/node_modules/@tool/this-host/package.json`,
    JSON.stringify({ name: "@tool/this-host", version: "2.0.0" }),
  );
  symlinkSync(join(dir, store, "tool/node_modules/tool"), join(dir, "node_modules/tool"));
  const installed = installedDependencies(join(dir, "node_modules/cli/dist/cli.js"), dir);
  expect(Object.keys(installed)).toEqual(["lib", "tool", "@tool/this-host"]);
  expect(installed.lib).toEqual({
    version: "1.2.0",
    treeSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(installed["@tool/this-host"]).toEqual({ version: "2.0.0" });
  expect(dependencyPinMismatch(structuredClone(installed), installed)).toBeUndefined();
  for (const [pins, expectedDiffers] of [
    [{ ...installed, lib: { ...installed.lib, treeSha256: "0".repeat(64) } }, ["lib"]],
    [{ ...installed, lib: { ...installed.lib, version: "1.1.0" } }, ["lib"]],
    [{ ...installed, "@tool/this-host": { version: "1.9.0" } }, ["@tool/this-host"]],
    [{ lib: installed.lib, tool: installed.tool }, ["@tool/this-host"]],
    [{ ...installed, extra: { version: "1.0.0", treeSha256: "0".repeat(64) } }, ["extra"]],
  ] as const) {
    const message = dependencyPinMismatch(pins, installed);
    expect(message).toMatch(/^Resolved portable dependencies differ from reviewed pins: /);
    expect(JSON.parse(message.slice(message.indexOf("{")))).toEqual({
      differs: expectedDiffers,
      dependencies: installed,
    });
  }
});
it("refuses portable dependencies that are missing or resolve outside the owned consumer", async () => {
  const { installedDependencies } = await import(
    new URL("../validate-product-manifests.mjs", import.meta.url).href
  );
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oc-dependency-boundary-")));
  owned.push(dir);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  put(
    "consumer/node_modules/cli/package.json",
    JSON.stringify({ name: "cli", version: "0.1.0", dependencies: { escaped: "^1.0.0" } }),
  );
  put("consumer/node_modules/cli/dist/cli.js", "");
  put("node_modules/escaped/package.json", JSON.stringify({ name: "escaped", version: "1.0.0" }));
  expect(() =>
    installedDependencies(
      join(dir, "consumer/node_modules/cli/dist/cli.js"),
      join(dir, "consumer"),
    ),
  ).toThrow("Portable dependency escaped resolves outside the owned consumer");

  put(
    "consumer/node_modules/cli/package.json",
    JSON.stringify({ name: "cli", version: "0.1.0", dependencies: { "missing-dep": "^1.0.0" } }),
  );
  expect(() =>
    installedDependencies(
      join(dir, "consumer/node_modules/cli/dist/cli.js"),
      join(dir, "consumer"),
    ),
  ).toThrow("Portable dependency missing-dep is not installed");
});
it("native preparation CLI rejects non-workflow contexts before token or provider access", () => {
  const r = spawnSync("python3", ["scripts/prepare-product-release.py"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("untrusted qualification context");
});
it("will not create output inside caller worktree even with a valid metadata input", () => {
  const f = setupRelease(),
    path = join(f.repo, "unsafe-output");
  const r = invoke("prepare-product-release.mjs", "prepareProductRelease", [
    f.repo,
    { imageSource: f.a, version: f.version, producerInputs: f.candidate, history: ["v0.7.0"] },
    "notes",
    path,
    "not-used",
  ]);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("outside caller worktree");
  expect(existsSync(path)).toBe(false);
});

it("binds the consumer to the resolved pinned manager rather than a cwd-sensitive bootstrap wrapper", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oc-consumer-manager-")));
  owned.push(dir);
  const manager = execFileSync("pnpm", ["exec", "node", "-p", "process.env.npm_execpath"], {
    encoding: "utf8",
  }).trim();
  const wrapper = join(dir, "pnpm");
  writeFileSync(join(dir, "manager.json"), JSON.stringify({ manager }));
  writeFileSync(
    wrapper,
    `#!/usr/bin/env node
const {readFileSync}=require("node:fs"),{dirname,join}=require("node:path");
const manager=JSON.parse(readFileSync(join(dirname(process.argv[1]),"manager.json"))).manager;
if(process.argv[2]==="exec") { console.log(manager); }
else if(process.argv[2]==="--version" && process.cwd()!==dirname(process.argv[1])) { console.log("12.30.1"); }
else { console.error("ERR_PNPM_NO_OFFLINE_META owned bootstrap control");process.exitCode=1; }
`,
  );
  chmodSync(wrapper, 0o755);
  const env = { PATH: [dir, process.env.PATH].join(delimiter), HOME: dir, CI: "1" };
  const code = `import {spawnSync} from "node:child_process";
const {consumerPackageManager}=await import(process.argv[2]);
const manager=consumerPackageManager(process.argv[3],process.env);
const r=spawnSync(manager,["--version"],{cwd:process.argv[3],env:process.env,encoding:"utf8"});
console.log(JSON.stringify({manager,status:r.status,stdout:r.stdout,stderr:r.stderr}));`;
  const invokeManager = () =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        code,
        "owned-manager-harness",
        fileURLToPath(new URL("../validate-product-manifests.mjs", import.meta.url)),
        dir,
      ],
      { env, encoding: "utf8" },
    );
  const control = spawnSync(wrapper, ["--version"], { cwd: dir, env, encoding: "utf8" });
  expect(control.status).toBe(1);
  expect(control.stderr).toContain("ERR_PNPM_NO_OFFLINE_META owned bootstrap control");
  const result = invokeManager();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ manager, status: 0, stdout: "12.30.1\n" });
  // A wrapper's root version report cannot qualify an unusable resolved command.
  writeFileSync(join(dir, "manager.json"), JSON.stringify({ manager: wrapper }));
  const bad = invokeManager();
  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain("Pinned pnpm must run directly in the isolated consumer");
});
