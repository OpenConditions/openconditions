/** Check the documented code licenses without changing manifests, legal text or publication status. */
import { hash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const AGPL = "AGPL-3.0-or-later";
const APACHE = "Apache-2.0";
const ignoredDirectories = new Set(["build", "coverage", "dist", "node_modules"]);
type License = typeof AGPL | typeof APACHE;

// Pin the complete texts. Integration bundles include a project copyright notice before the AGPL.
const licenseHashes = {
  [AGPL]: "0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0",
  [APACHE]: "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30",
  integration: "cace20dfbd6eb9cc0182c2c1a254dff36920b0ca15052d7f1f1486cc465dc45a",
};

export function checkLicenseMetadata(root: string): string[] {
  const issues: string[] = [];
  const inventory: string[] = [];
  function read(file: string): string {
    if (!existsSync(join(root, file))) {
      issues.push(`${file} is missing`);
      return "";
    }
    return readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n");
  }

  function checkText(file: string, kind: keyof typeof licenseHashes): void {
    const text = read(file);
    if (hash("sha256", text) !== licenseHashes[kind]) {
      issues.push(
        `${file} must contain the complete ${kind === "integration" ? "AGPL with integration notice" : kind} text`,
      );
    }
  }

  function checkManifest(file: string, expected: License, inherits = false): void {
    const { license } = JSON.parse(read(file) || "{}");
    if (license !== expected && !(inherits && license === undefined)) {
      issues.push(`${file} must declare ${expected}`);
    }
  }

  checkText("LICENSE", AGPL);
  checkManifest("package.json", AGPL, true);
  checkManifest("integrations/package.json", AGPL, true);
  checkManifest("extension.json", AGPL);
  // Every crate of the workspace inherits its declaration.
  checkText("importers/LICENSE", APACHE);
  if (!read("importers/Cargo.toml").includes(`\nlicense = "${APACHE}"\n`)) {
    issues.push(`importers/Cargo.toml must declare ${APACHE}`);
  }

  for (const group of ["packages", "services", "integrations"]) {
    if (existsSync(join(root, group, "LICENSE"))) checkText(`${group}/LICENSE`, AGPL);
    const names: Record<License, string[]> = { [APACHE]: [], [AGPL]: [] };
    const entries = readdirSync(join(root, group), { withFileTypes: true });
    for (const entry of entries) {
      const name = entry.name;
      if (!entry.isDirectory() || name.startsWith(".") || ignoredDirectories.has(name)) continue;
      const dir = `${group}/${name}`;
      const pkg = `${dir}/package.json`;
      const file = `${dir}/LICENSE`;
      const resolver = dir === "services/openlr-resolver";
      const integration = group === "integrations" && name !== "acceptance";
      let license: License = AGPL;

      if (group === "packages") {
        const manifest = JSON.parse(read(pkg) || "{}");
        if (manifest.name !== `@openconditions/${name}`)
          issues.push(`${pkg} name must match its directory`);
        if (manifest.license !== APACHE && manifest.license !== AGPL) {
          issues.push(`${pkg} must declare ${APACHE} or ${AGPL}`);
          continue;
        }
        license = manifest.license;
      } else if (resolver) {
        license = APACHE;
        const path = `${dir}/pyproject.toml`;
        // Match the resolver's inline declaration in [project], never an SPDX comment or another table.
        const project = read(path)
          .split(/^[ \t]*\[project\][ \t]*(?:#.*)?$/m)[1]
          ?.split(/^[ \t]*\[/m)[0];
        if (!project?.match(/^[ \t]*license\s*=\s*\{\s*text\s*=\s*"Apache-2\.0"\s*\}\s*$/m)) {
          issues.push(`${path} must declare ${APACHE} in [project]`);
        }
      } else {
        // Heavy ingest runs the ingest package with its own service descriptor.
        if (dir !== "services/ingest-heavy" || existsSync(join(root, pkg)))
          checkManifest(pkg, AGPL);
        if (group === "services") checkManifest(`${dir}/service.json`, AGPL);
        if (integration) checkManifest(`${dir}/manifest.json`, AGPL);
      }

      if (integration) checkText(file, "integration");
      else if (license === APACHE || dir === "packages/storage" || existsSync(join(root, file))) {
        checkText(file, license);
      }
      names[license].push(name);
    }

    for (const license of [APACHE, AGPL] as const) {
      if (names[license].length === 0) continue;
      inventory.push(
        `- **${license}** under \`${group}/\` covers ${names[license]
          .sort()
          .map((name) => `\`${name}\``)
          .join(", ")}`,
      );
    }
  }

  const expected = [
    "<!-- license-inventory -->",
    "",
    ...inventory,
    "",
    "<!-- /license-inventory -->",
  ].join("\n");
  if (!read("LICENSING.md").includes(expected)) {
    issues.push(`LICENSING.md must match the workspace licenses. Expected inventory:\n${expected}`);
  }
  return issues;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const issues = checkLicenseMetadata(resolve(import.meta.dirname, ".."));
  if (issues.length) {
    console.error(issues.join("\n"));
    process.exitCode = 1;
  } else console.log("License files, manifests and LICENSING.md agree.");
}
