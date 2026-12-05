import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  return packages.map(({ name, directory }) => ({
    name,
    directory,
    file: name.replace(/^@/, "").replace("/", "-") + ".tgz",
  }));
}
// One message lists every built value in the contract's shape, so a single run fills all pins.
export function pinMismatch(pins, built) {
  const same = (pin, value) =>
    pin?.version === value.version && pin?.archiveSha256 === value.archiveSha256;
  if (
    same(pins.portable, built.portable) &&
    pins.admission.entrySha256 === built.admission &&
    Object.entries(built.packages).every(([name, value]) => same(pins.packages[name], value))
  )
    return undefined;
  return (
    "Built OpenMapX bytes differ from reviewed pins: " +
    JSON.stringify({
      tarball: built.portable,
      admission: built.admission,
      packages: built.packages,
    })
  );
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
    run(manager, ["run", "build"], pkg);
    run(manager, ["pack", "--ignore-scripts", "--pack-destination", packed], pkg);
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
    const versionOf = (directory) =>
      JSON.parse(readFileSync(join(source, directory, "package.json"), "utf8")).version;
    const version = versionOf("packages/extension-cli");
    // pnpm names the archive after the version it packed; a version other than the pin is
    // reported with the other built values instead of failing on a missing file.
    const tarball = join(packed, `openmapx-extension-cli-${version}.tgz`),
      bundle = join(packed, "community-manifest.js");
    const built = {
      portable: { version, archiveSha256: sha(readFileSync(tarball)) },
      admission: sha(readFileSync(bundle)),
      packages: Object.fromEntries(
        packages.map((item) => [
          item.name,
          {
            version: versionOf(item.directory),
            archiveSha256: sha(readFileSync(join(packed, item.file))),
          },
        ]),
      ),
    };
    const mismatch = pinMismatch(contract, built);
    if (mismatch) {
      const rejected = output + ".rejected";
      mkdirSync(join(rejected, "sdk"), { recursive: true });
      copyFileSync(tarball, join(rejected, "portable.tgz"));
      copyFileSync(bundle, join(rejected, "admission.mjs"));
      for (const item of packages)
        copyFileSync(join(packed, item.file), join(rejected, "sdk", item.file));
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
  if (process.argv.length !== 3) throw Error("acquire-product-tools OUTPUT (new owned directory)");
  acquireProductTools(process.argv[2]);
}
