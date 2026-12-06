import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "./docker-context-fixtures.js";
import { setupRelease } from "./product-release-fixtures.js";

const { cachedToolsMismatch, ledgerPackages, pinMismatch, tarballVersion, writeRejectedArchives } =
  await import(new URL("../acquire-product-tools.mjs", import.meta.url).href);

it("accepts metadata-only preparation with all four actual BuildKit exports and preserves Git/index/source", () => {
  const f = setupRelease(true),
    source = readFileSync(join(f.repo, "package.json"));
  const r = f.check(true);
  expect(r.status, r.stderr).toBe(0);
  const d = JSON.parse(r.stdout);
  expect(d.contexts.equal).toBe(true);
  expect(d.contexts.images).toHaveLength(4);
  for (const image of d.contexts.images) {
    expect(image.a.inventorySha256).toBe(image.b.inventorySha256);
    expect(image.a.inventory.length).toBeGreaterThan(5);
    expect(
      image.a.inventory.some(
        (x: { path: string }) =>
          x.path === "extension.json" || /^services\/[^/]+\/service.json$/.test(x.path),
      ),
    ).toBe(false);
  }
  expect(readFileSync(join(f.repo, "package.json"))).toEqual(source);
  // check() commits the owned preparation; comparison itself leaves a clean index/worktree.
  expect(run(f.repo, "git", ["status", "--porcelain"])).toBe("");
  expect(r.indexAfter).toEqual(r.indexBefore);
}, 180000);

describe("OpenMapX public packages", () => {
  const cli = "@openmapx/extension-cli";
  const sdkNames = [
    "@openmapx/extension-contracts",
    "@openmapx/integration-sdk",
    "@openmapx/web-sdk",
  ];
  const ledger = {
    schemaVersion: 1,
    packages: [...sdkNames, cli].map((name) => ({
      name,
      directory: `packages/${name.split("/")[1]}`,
    })),
  };
  const hex = (digit: string) => digit.repeat(64);
  const built = {
    portable: { version: "0.1.0", archiveSha256: hex("a") },
    admission: { entrySha256: hex("b") },
    packages: Object.fromEntries(
      sdkNames.map((name, i) => [name, { version: "1.0.0", archiveSha256: hex(String(i)) }]),
    ),
  };
  const pins = {
    portable: { name: cli, ...built.portable },
    admission: { ...built.admission },
    packages: built.packages,
  };
  const withAlteredPin = (name: string) => ({
    ...pins,
    packages: { ...pins.packages, [name]: { version: "1.0.0", archiveSha256: hex("f") } },
  });
  const owned: string[] = [];
  afterEach(() => {
    for (const p of owned.splice(0)) rmSync(p, { recursive: true, force: true });
  });

  it("packs every ledger package of the pinned commit beside the CLI", () => {
    const packages = ledgerPackages(ledger, pins);
    expect(packages).toEqual([
      {
        name: "@openmapx/extension-contracts",
        directory: "packages/extension-contracts",
        file: "openmapx-extension-contracts.tgz",
      },
      {
        name: "@openmapx/integration-sdk",
        directory: "packages/integration-sdk",
        file: "openmapx-integration-sdk.tgz",
      },
      { name: "@openmapx/web-sdk", directory: "packages/web-sdk", file: "openmapx-web-sdk.tgz" },
    ]);
  });

  it("names every built hash and differing pin when a pin differs", () => {
    expect(pinMismatch(pins, built)).toBeUndefined();
    const message = pinMismatch(withAlteredPin("@openmapx/web-sdk"), built);
    expect(message).toMatch(
      /^Built OpenMapX bytes differ from reviewed pins: .*"@openmapx\/web-sdk":\{"version":"1\.0\.0","archiveSha256":"2{64}"\}/,
    );
    expect(JSON.parse(message.slice(message.indexOf("{")))).toEqual({
      differs: ["@openmapx/web-sdk"],
      portable: built.portable,
      admission: built.admission,
      packages: built.packages,
    });
  });

  it("refuses built bytes whose CLI version, archive hash, admission entry, package version or package set differs", () => {
    const { "@openmapx/integration-sdk": _, ...withoutIntegrationSdk } = pins.packages;
    for (const [reviewed, expectedDiffers] of [
      [{ ...pins, portable: { ...pins.portable, version: "0.2.0" } }, ["portable"]],
      [{ ...pins, portable: { ...pins.portable, archiveSha256: hex("d") } }, ["portable"]],
      [{ ...pins, admission: { entrySha256: hex("e") } }, ["admission.entrySha256"]],
      [
        {
          ...pins,
          packages: {
            ...pins.packages,
            "@openmapx/web-sdk": { ...built.packages["@openmapx/web-sdk"], version: "1.0.1" },
          },
        },
        ["@openmapx/web-sdk"],
      ],
      [{ ...pins, packages: withoutIntegrationSdk }, ["@openmapx/integration-sdk"]],
      [
        {
          ...pins,
          packages: {
            ...pins.packages,
            "@openmapx/never-built": { version: "1.0.0", archiveSha256: hex("9") },
          },
        },
        ["@openmapx/never-built"],
      ],
    ] as const) {
      const message = pinMismatch(reviewed, built);
      expect(message).toMatch(/^Built OpenMapX bytes differ from reviewed pins: /);
      expect(JSON.parse(message.slice(message.indexOf("{"))).differs).toEqual(expectedDiffers);
    }
  });

  it("refuses a ledger that lists a package the contract does not pin or duplicates a name", () => {
    const extra = {
      ...ledger,
      packages: [...ledger.packages, { name: "@openmapx/extra", directory: "packages/extra" }],
    };
    expect(() => ledgerPackages(extra, pins)).toThrow("ledger and contract package sets differ");
    const missing = { ...ledger, packages: ledger.packages.slice(1) };
    expect(() => ledgerPackages(missing, pins)).toThrow("ledger and contract package sets differ");
    const withoutCli = { ...ledger, packages: ledger.packages.slice(0, -1) };
    expect(() => ledgerPackages(withoutCli, pins)).toThrow(
      "ledger and contract package sets differ",
    );
    const duplicate = { ...ledger, packages: [...ledger.packages, ledger.packages[0]] };
    expect(() => ledgerPackages(duplicate, pins)).toThrow(
      "ledger and contract package sets differ",
    );
  });

  it("reads the reported package version from the packed tarball manifest", () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-tarball-version-"));
    owned.push(dir);
    mkdirSync(join(dir, "package"));
    writeFileSync(
      join(dir, "package/package.json"),
      JSON.stringify({ name: "@openmapx/example", version: "2.3.4" }),
    );
    const archive = join(dir, "example.tgz");
    execFileSync("tar", ["-czf", archive, "-C", dir, "package"]);
    expect(tarballVersion(archive)).toBe("2.3.4");
  });

  it("removes a stale rejected directory before writing new rejected archives", () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-rejected-clean-"));
    owned.push(dir);
    const rejected = join(dir, "tools.rejected");
    const packed = join(dir, "packed");
    mkdirSync(join(rejected, "sdk"), { recursive: true });
    mkdirSync(packed, { recursive: true });
    writeFileSync(join(rejected, "stale.txt"), "old");
    writeFileSync(join(rejected, "sdk/stale.tgz"), "old-sdk");
    const tarball = join(packed, "portable.tgz");
    const bundle = join(packed, "community-manifest.js");
    writeFileSync(tarball, "new-cli");
    writeFileSync(bundle, "new-admission");
    writeFileSync(join(packed, "openmapx-web-sdk.tgz"), "new-sdk");

    writeRejectedArchives(rejected, tarball, bundle, packed, [
      { name: "@openmapx/web-sdk", directory: "packages/web-sdk", file: "openmapx-web-sdk.tgz" },
    ]);

    expect(existsSync(join(rejected, "stale.txt"))).toBe(false);
    expect(readdirSync(join(rejected, "sdk"))).toEqual(["openmapx-web-sdk.tgz"]);
    expect(readFileSync(join(rejected, "portable.tgz"), "utf8")).toBe("new-cli");
    expect(readFileSync(join(rejected, "admission.mjs"), "utf8")).toBe("new-admission");
    expect(readFileSync(join(rejected, "sdk/openmapx-web-sdk.tgz"), "utf8")).toBe("new-sdk");
  });

  it("accepts restored tools only when every archive still has its reviewed hash", () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-cached-tools-"));
    owned.push(dir);
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    const pins = {
      portable: { name: "@openmapx/extension-cli", archiveSha256: hash("cli") },
      admission: { entrySha256: hash("admission") },
      packages: {
        "@openmapx/web-sdk": { version: "1.0.0", archiveSha256: hash("web") },
        "@openmapx/integration-sdk": { version: "1.0.0", archiveSha256: hash("integration") },
      },
    };
    mkdirSync(join(dir, "sdk"));
    writeFileSync(join(dir, "portable.tgz"), "cli");
    writeFileSync(join(dir, "admission.mjs"), "admission");
    writeFileSync(join(dir, "sdk/openmapx-web-sdk.tgz"), "web");
    writeFileSync(join(dir, "sdk/openmapx-integration-sdk.tgz"), "integration");
    expect(cachedToolsMismatch(dir, pins)).toBeUndefined();
    writeFileSync(join(dir, "sdk/openmapx-web-sdk.tgz"), "changed");
    expect(cachedToolsMismatch(dir, pins)).toMatch(
      /^Restored OpenMapX tools differ from reviewed pins: .*"sdk\/openmapx-web-sdk\.tgz"/,
    );
    writeFileSync(join(dir, "sdk/openmapx-web-sdk.tgz"), "web");
    writeFileSync(join(dir, "sdk/extra.tgz"), "extra");
    expect(cachedToolsMismatch(dir, pins)).toContain('"sdk/extra.tgz"');
    rmSync(join(dir, "sdk/extra.tgz"));
    rmSync(join(dir, "portable.tgz"));
    expect(cachedToolsMismatch(dir, pins)).toContain('"portable.tgz"');
  });

  it("fails closed from the command line on restored tools that differ from the contract", () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-cached-tools-cli-"));
    owned.push(dir);
    mkdirSync(join(dir, "sdk"));
    writeFileSync(join(dir, "portable.tgz"), "not the pinned CLI");
    const script = new URL("../acquire-product-tools.mjs", import.meta.url).pathname;
    const r = spawnSync(process.execPath, [script, "--verify", dir], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Restored OpenMapX tools differ from reviewed pins");
  });
});
