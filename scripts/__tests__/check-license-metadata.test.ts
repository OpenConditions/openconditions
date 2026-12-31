import {
  copyFileSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { checkLicenseMetadata } from "../check-license-metadata.ts";

const repo = resolve(import.meta.dirname, "../..");

describe("license metadata", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "openconditions-licenses-"));
    const files = globSync(
      [
        "LICENSE",
        "LICENSING.md",
        "package.json",
        "integrations/package.json",
        "extension.json",
        "importers/{Cargo.toml,LICENSE}",
        "{packages,services,integrations}/*/{package.json,pyproject.toml,service.json,manifest.json,LICENSE}",
      ],
      { cwd: repo },
    );
    for (const file of files) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      copyFileSync(join(repo, file), join(root, file));
    }
    return () => rmSync(root, { recursive: true, force: true });
  });

  it("accepts the current inventory, including root inheritance and the heavy ingest descriptor", () => {
    expect(checkLicenseMetadata(root)).toEqual([]);
  });

  it("ignores built integration artifacts and SDK staging directories", () => {
    mkdirSync(join(root, "integrations/dist"));
    mkdirSync(join(root, "integrations/.sdk"));
    expect(checkLicenseMetadata(root)).toEqual([]);
  });

  it("rejects a conflicting license inherited by all services", () => {
    copyFileSync(join(root, "packages/roads/LICENSE"), join(root, "services/LICENSE"));
    expect(checkLicenseMetadata(root).join("\n")).toContain("services/LICENSE");
  });

  it("requires the documented license even when a replacement license and manifest agree", () => {
    const path = join(root, "packages/core/package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.license = "AGPL-3.0-or-later";
    writeFileSync(path, JSON.stringify(manifest));
    copyFileSync(join(root, "LICENSE"), join(root, "packages/core/LICENSE"));
    expect(checkLicenseMetadata(root).join("\n")).toContain("LICENSING.md");
  });

  it.each([
    "package.json",
    "packages/core/package.json",
    "packages/conformance/package.json",
    "services/ingest/package.json",
    "services/ingest-heavy/service.json",
    "integrations/acceptance/package.json",
    "integrations/crowd-reports/manifest.json",
    "extension.json",
  ])("rejects a conflicting license in %s", (file) => {
    const path = join(root, file);
    const data = JSON.parse(readFileSync(path, "utf8"));
    data.license = "MIT";
    writeFileSync(path, JSON.stringify(data));
    expect(checkLicenseMetadata(root).join("\n")).toContain(file);
  });

  it.each([
    "LICENSE",
    "packages/border/LICENSE",
    "packages/storage/LICENSE",
    "integrations/openconditions/LICENSE",
    "services/openlr-resolver/LICENSE",
  ])("requires the full license at %s", (file) => {
    const path = join(root, file);
    writeFileSync(path, readFileSync(path, "utf8").slice(0, 500));
    expect(checkLicenseMetadata(root).join("\n")).toContain(file);
    rmSync(path);
    expect(checkLicenseMetadata(root).join("\n")).toContain(file);
  });

  it("rejects an Apache license overriding a service's inherited AGPL", () => {
    copyFileSync(join(root, "packages/roads/LICENSE"), join(root, "services/ingest/LICENSE"));
    expect(checkLicenseMetadata(root).join("\n")).toContain("services/ingest/LICENSE");
  });

  it("checks the resolver's project license independently of its SPDX comment and other tables", () => {
    const file = "services/openlr-resolver/pyproject.toml";
    const path = join(root, file);
    const toml = readFileSync(path, "utf8").replace("license =", "  [tool.other]\nlicense =");
    writeFileSync(path, toml);
    expect(checkLicenseMetadata(root).join("\n")).toContain(file);
  });

  it("reports retired or omitted packages in the documented inventory", () => {
    const path = join(root, "LICENSING.md");
    writeFileSync(path, readFileSync(path, "utf8").replace("`cameras`", "`normalize`"));
    expect(checkLicenseMetadata(root).join("\n")).toContain("LICENSING.md");
  });

  it("requires a new library to be documented even when its manifest and license match", () => {
    const dir = join(root, "packages/new-library");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "@openconditions/new-library", license: "Apache-2.0" }),
    );
    copyFileSync(join(root, "packages/roads/LICENSE"), join(dir, "LICENSE"));
    expect(checkLicenseMetadata(root).join("\n")).toMatch(/LICENSING.md[\s\S]*new-library/);
  });
});

describe("federation reuse", () => {
  it("links the specification to the library license and scopes the RFC notices to the examples", () => {
    const read = (file: string) => readFileSync(join(repo, file), "utf8");
    const spec = read("docs/federation-protocol.md");
    const terms = read("LICENSING.md")
      .split("## Reusing the federation protocol")[1]
      ?.split("\n## ")[0];
    const main = "https://github.com/OpenConditions/openconditions/blob/main";
    expect(spec).toContain(`[Apache-2.0](${main}/packages/federation/LICENSE)`);
    expect(spec).toContain(`${main}/LICENSING.md#reusing-the-federation-protocol`);
    expect(terms).toContain("[Apache-2.0](packages/federation/LICENSE)");
    expect(terms).toContain("[federation service](services/federation) remains AGPL-3.0-or-later");
    for (const [file, section] of [
      ["actor.json", "RFC 9421 Appendix B.1.4"],
      ["multibase.json", "RFC 9421 Appendix B.1.4"],
      ["signing.json", "RFC 9421 Appendix B.1.4"],
      ["content-digest.json", "RFC 9530 Appendix D"],
    ] as const) {
      expect(terms).toContain(file);
      const { ietfNotice } = JSON.parse(read(`packages/federation/src/__tests__/vectors/${file}`));
      expect(ietfNotice).toContain(
        "OpenConditions material in this file is licensed under Apache-2.0",
      );
      expect(ietfNotice).toContain(section);
      expect(ietfNotice).toContain("2024 IETF Trust");
      expect(ietfNotice).toContain("Revised BSD License");
    }
    for (const rfc of [9421, 9530]) {
      const suite = read(`packages/federation/src/__tests__/rfc${rfc}-vectors.test.ts`);
      expect(suite).toContain(`examples from RFC ${rfc}`);
      expect(suite).toContain("2024 IETF Trust");
      expect(suite).toContain("Revised BSD License");
    }
  });
});
