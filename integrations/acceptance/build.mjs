import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROGRAM = "@openconditions/openmapx-acceptance";
const LICENCE_FILE = /^(?:licen[cs]e|copying)(?:[.-].*)?$/i;
const NOTICE_FILE = /^notice(?:[.-].*)?$/i;
const OUTFILE = "dist/openmapx-acceptance.mjs";

const options = {
  absWorkingDir: workspace,
  entryPoints: ["acceptance/src/main.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  outfile: OUTFILE,
};

/** The nearest package with a name and version above a bundled file. */
function owningPackage(file) {
  let dir = dirname(file);
  for (;;) {
    const path = join(dir, "package.json");
    if (existsSync(path)) {
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      if (manifest.name && manifest.version) return { dir, manifest };
    }
    const parent = dirname(dir);
    if (parent === dir) throw Error(`No package owns ${file}`);
    dir = parent;
  }
}

/**
 * The name, version, licence id and full licence and notice texts of each
 * package the bundle's inputs (relative to `workingDir`) come from, the
 * program's own sources left out. A package without licence text fails, as
 * its licence could not travel with the bundle.
 */
export function collectNotices(inputs, workingDir) {
  const notices = new Map();
  for (const input of inputs) {
    const file = resolve(workingDir, input);
    if (!existsSync(file)) continue;
    const { dir, manifest } = owningPackage(realpathSync(file));
    const key = `${manifest.name}@${manifest.version}`;
    if (manifest.name === PROGRAM || notices.has(key)) continue;
    const label = `${manifest.name} ${manifest.version}`;
    if (typeof manifest.license !== "string" || !manifest.license)
      throw Error(`${label} declares no licence`);
    const files = readdirSync(dir).sort();
    const licences = files.filter((name) => LICENCE_FILE.test(name));
    if (licences.length === 0) throw Error(`${label} ships no licence text`);
    const texts = [...licences, ...files.filter((name) => NOTICE_FILE.test(name))].map((name) =>
      readFileSync(join(dir, name), "utf8").trim(),
    );
    notices.set(key, {
      name: manifest.name,
      version: manifest.version,
      license: manifest.license,
      texts,
    });
  }
  return [...notices.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** One legal comment that esbuild and minifiers keep, opening with the program's own licence. */
export function noticeBanner(notices) {
  const lines = [
    "SPDX-License-Identifier: AGPL-3.0-or-later",
    "",
    "The OpenConditions acceptance program for OpenMapX. It bundles the packages",
    "below, each under its own licence, whose texts follow.",
    "",
  ];
  for (const notice of notices) {
    lines.push(`${notice.name} ${notice.version} (${notice.license})`, "");
    for (const text of notice.texts) lines.push(...text.split(/\r?\n/), "");
  }
  const body = lines
    .map((line) => (line ? ` * ${line}` : " *"))
    .join("\n")
    .replaceAll("*/", "* /");
  return `/*!\n${body}\n */`;
}

async function bundledNotices() {
  const probe = await build({ ...options, write: false, metafile: true, logLevel: "silent" });
  return collectNotices(Object.keys(probe.metafile.inputs), workspace);
}

/** The notice banner of the bundle as the workspace builds it now. */
export async function acceptanceBanner() {
  return noticeBanner(await bundledNotices());
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const notices = await bundledNotices();
  await build({ ...options, banner: { js: noticeBanner(notices) } });
  const names = notices.map((notice) => `  ${notice.name} ${notice.version} (${notice.license})`);
  process.stdout.write(`${OUTFILE} carries the notices of:\n${names.join("\n")}\n`);
}
