import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { consumerPackageManager, contract } from "./validate-product-manifests.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
function command(command, args, cwd, home) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 600000,
    env: {
      PATH: process.env.PATH,
      PNPM_HOME: process.env.PNPM_HOME,
      HOME: home,
      CI: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
}
// The pinned commit's ledger decides which packages exist; the contract only reviews their bytes.
export function ledgerPackages(ledger, pins) {
  const names = ledger.packages.map((item) => item.name);
  const packages = ledger.packages.filter((item) => item.name !== pins.portable.name);
  const listed = packages.map((item) => item.name).sort(),
    pinned = Object.keys(pins.packages).sort();
  if (
    !names.includes(pins.portable.name) ||
    new Set(names).size !== names.length ||
    JSON.stringify(listed) !== JSON.stringify(pinned)
  )
    throw Error(
      "OpenMapX ledger and contract package sets differ: " +
        JSON.stringify({ ledger: names, contract: [pins.portable.name, ...pinned] }),
    );
  return packages.map(({ name, directory }) => ({ name, directory, file: packageFile(name) }));
}
function packageFile(name) {
  return name.replace(/^@/, "").replace("/", "-") + ".tgz";
}
// A restored tools directory skips the acquisition and its pin check, so its files are compared
// with the reviewed pins again: the same file set, every file by its reviewed SHA-256.
export function cachedToolsMismatch(output, pins = contract) {
  const expected = {
    "portable.tgz": pins.portable.archiveSha256,
    "admission.mjs": pins.admission.entrySha256,
    ...Object.fromEntries(
      Object.entries(pins.packages).map(([name, pin]) => [
        `sdk/${packageFile(name)}`,
        pin.archiveSha256,
      ]),
    ),
  };
  const listed = (directory) => {
    try {
      return readdirSync(join(output, directory));
    } catch {
      return [];
    }
  };
  const present = [
    ...listed(".").filter((name) => name !== "sdk" && name !== "build.json"),
    ...listed("sdk").map((name) => `sdk/${name}`),
  ];
  const differs = [...new Set([...Object.keys(expected), ...present])].sort().filter((path) => {
    if (!present.includes(path) || !Object.hasOwn(expected, path)) return true;
    return sha(readFileSync(join(output, path))) !== expected[path];
  });
  if (differs.length === 0) return undefined;
  return `Restored OpenMapX tools differ from reviewed pins: ${JSON.stringify({ differs })}`;
}
// One message lists differing pins and every built value in the contract's shape, so a single run fills all pins.
export function pinMismatch(pins, built) {
  const same = (pin, value) =>
    Boolean(pin && value) &&
    pin.version === value.version &&
    pin.archiveSha256 === value.archiveSha256;
  const differs = [];
  if (!same(pins.portable, built.portable)) differs.push("portable");
  if (pins.admission?.entrySha256 !== built.admission?.entrySha256)
    differs.push("admission.entrySha256");
  const packageNames = new Set([
    ...Object.keys(pins.packages ?? {}),
    ...Object.keys(built.packages ?? {}),
  ]);
  for (const name of [...packageNames].sort()) {
    if (!same(pins.packages?.[name], built.packages?.[name])) differs.push(name);
  }
  if (differs.length === 0) return undefined;
  return (
    "Built OpenMapX bytes differ from reviewed pins: " +
    JSON.stringify({
      differs,
      portable: built.portable,
      admission: built.admission,
      packages: built.packages,
    })
  );
}
export function tarballVersion(archivePath) {
  const manifest = execFileSync("tar", ["-xzOf", archivePath, "package/package.json"], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  return JSON.parse(manifest).version;
}
export function writeRejectedArchives(rejected, tarball, bundle, packed, packages) {
  rmSync(rejected, { recursive: true, force: true });
  mkdirSync(join(rejected, "sdk"), { recursive: true });
  copyFileSync(tarball, join(rejected, "portable.tgz"));
  copyFileSync(bundle, join(rejected, "admission.mjs"));
  for (const item of packages)
    copyFileSync(join(packed, item.file), join(rejected, "sdk", item.file));
}
export function acquireProductTools(output, cachedRepository) {
  const scratch = mkdtempSync(join(tmpdir(), "oc-contract-build-"));
  try {
    const run = (commandName, args, cwd) => command(commandName, args, cwd, scratch);
    const repo = join(scratch, "git"),
      source = join(scratch, "source"),
      packed = join(scratch, "packed");
    mkdirSync(repo);
    mkdirSync(source);
    mkdirSync(packed);
    run("git", ["init", "--bare"], repo);
    // Optional local object cache is expert/test-only. The exact commit still owns every byte.
    run(
      "git",
      [
        "fetch",
        "--depth=1",
        cachedRepository ?? "https://github.com/OpenMapX/openmapx.git",
        contract.sourceSha,
      ],
      repo,
    );
    const archive = execFileSync("git", ["--no-replace-objects", "archive", contract.sourceSha], {
      cwd: repo,
      maxBuffer: 256 * 1024 * 1024,
    });
    execFileSync("tar", ["-xf", "-", "-C", source], { input: archive });
    const packages = ledgerPackages(
      JSON.parse(readFileSync(join(source, "scripts/public-packages.json"), "utf8")),
      contract,
    );
    const pkg = join(source, "packages/extension-cli"),
      admission = join(source, contract.admission.sourceFile);
    if (sha(readFileSync(admission)) !== contract.admission.sourceSha256)
      throw Error("Pinned admission source mismatch");
    const manager = consumerPackageManager(scratch, {
      PATH: process.env.PATH,
      HOME: scratch,
      PNPM_HOME: process.env.PNPM_HOME,
    });
    run(manager, ["install", "--frozen-lockfile", "--ignore-scripts"], source);
    const cliPacked = join(packed, "cli");
    mkdirSync(cliPacked);
    // prepack builds the CLI and stages the files it publishes.
    run(manager, ["pack", "--pack-destination", cliPacked], pkg);
    run(
      process.execPath,
      [
        "-e",
        'require("tsup").build({entry:["../core/src/services/community-manifest.ts"],config:false,format:["esm"],target:"node24",outDir:process.argv[1],sourcemap:true,metafile:true,noExternal:[/.*/]})',
        packed,
      ],
      pkg,
    );
    // The same pack procedure the pinned commit's packed-package check uses: prepack builds
    // and drops the private workspace dependencies from the packed manifest.
    for (const item of packages)
      run(manager, ["--filter", item.name, "pack", "--out", join(packed, item.file)], source);
    const cliArchives = readdirSync(cliPacked).filter((name) => name.endsWith(".tgz"));
    if (cliArchives.length !== 1)
      throw Error(`Expected one packed CLI archive, found ${cliArchives.length}`);
    const tarball = join(cliPacked, cliArchives[0]),
      bundle = join(packed, "community-manifest.js");
    const built = {
      portable: { version: tarballVersion(tarball), archiveSha256: sha(readFileSync(tarball)) },
      admission: { entrySha256: sha(readFileSync(bundle)) },
      packages: Object.fromEntries(
        packages.map((item) => {
          const archivePath = join(packed, item.file);
          return [
            item.name,
            {
              version: tarballVersion(archivePath),
              archiveSha256: sha(readFileSync(archivePath)),
            },
          ];
        }),
      ),
    };
    const mismatch = pinMismatch(contract, built);
    if (mismatch) {
      const rejected = output + ".rejected";
      writeRejectedArchives(rejected, tarball, bundle, packed, packages);
      throw Error(`${mismatch} Built archives: ${rejected}`);
    }
    mkdirSync(output);
    mkdirSync(join(output, "sdk"));
    copyFileSync(tarball, join(output, "portable.tgz"));
    copyFileSync(bundle, join(output, "admission.mjs"));
    for (const item of packages)
      copyFileSync(join(packed, item.file), join(output, "sdk", item.file));
    writeFileSync(
      join(output, "build.json"),
      JSON.stringify({
        source: contract.sourceSha,
        sourceArchiveSha256: sha(archive),
        archiveSha256: contract.portable.archiveSha256,
        admissionSha256: contract.admission.entrySha256,
        manager,
        releaseAuthority: false,
      }),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length === 4 && process.argv[2] === "--verify") {
    const mismatch = cachedToolsMismatch(process.argv[3]);
    if (mismatch) throw Error(mismatch);
  } else if (process.argv.length === 3) acquireProductTools(process.argv[2]);
  else throw Error("acquire-product-tools OUTPUT (new owned directory) | --verify OUTPUT");
}
