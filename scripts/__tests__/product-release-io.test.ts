import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "./docker-context-fixtures.js";
import { setupRelease } from "./product-release-fixtures.js";

const { ledgerPackages, pinMismatch } = await import(
  new URL("../acquire-product-tools.mjs", import.meta.url).href
);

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
    admission: hex("b"),
    packages: Object.fromEntries(
      sdkNames.map((name, i) => [name, { version: "1.0.0", archiveSha256: hex(String(i)) }]),
    ),
  };
  const pins = {
    portable: { name: cli, ...built.portable },
    admission: { entrySha256: built.admission },
    packages: built.packages,
  };
  const withAlteredPin = (name: string) => ({
    ...pins,
    packages: { ...pins.packages, [name]: { version: "1.0.0", archiveSha256: hex("f") } },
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

  it("names every built hash when a pin differs", () => {
    expect(pinMismatch(pins, built)).toBeUndefined();
    const message = pinMismatch(withAlteredPin("@openmapx/web-sdk"), built);
    expect(message).toMatch(
      /^Built OpenMapX bytes differ from reviewed pins: .*"@openmapx\/web-sdk":\{"version":"1\.0\.0","archiveSha256":"2{64}"\}/,
    );
    expect(JSON.parse(message.slice(message.indexOf("{")))).toEqual({
      tarball: built.portable,
      admission: built.admission,
      packages: built.packages,
    });
  });

  it("refuses built bytes whose CLI version, admission entry or package version differs", () => {
    for (const reviewed of [
      { ...pins, portable: { ...pins.portable, version: "0.2.0" } },
      { ...pins, admission: { entrySha256: hex("e") } },
      {
        ...pins,
        packages: {
          ...pins.packages,
          "@openmapx/web-sdk": { ...built.packages["@openmapx/web-sdk"], version: "1.0.1" },
        },
      },
    ])
      expect(pinMismatch(reviewed, built)).toMatch(/^Built OpenMapX bytes differ/);
  });

  it("refuses a ledger that lists a package the contract does not pin", () => {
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
  });
});
