import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  artifactPath,
  decodeJson,
  hostKey,
  releaseContents,
  releaseManifestSchema,
  sha256Schema,
  type Withdrawal,
} from "@openconditions/importer-contract";
import { type Bundle, encodeBundle, readBundleFile } from "../src/releases/bundle.js";
import {
  assertContent,
  RELEASE_SUPPORT,
  type Release,
  readDirectory,
} from "../src/releases/content.js";
import { assertMatrix, HOST_PAIR } from "../src/releases/host.js";
import { decisionExpiry, verifyTrust } from "../src/releases/trust.js";
import { assertStands, readRecord, recordOf } from "./published-record.js";
import { checkRetirements, previousIdentities } from "./retirements.js";
import { assertPublished, createRoot, publish, refresh, signRoot } from "./sign-release.js";

/**
 * What the publication of importer releases runs, in the protected workflow and
 * in the key ceremony. Building needs no key and signing builds nothing: what is
 * signed is the exact directory that was reviewed, and the process that holds a
 * key loads none of the importers.
 */

const USAGE = `usage: publish-release build <directory>
       publish-release describe <directory> [--previous <bundle>] [--rotated]
       publish-release sign <directory> --out <bundle> [--previous <bundle>] [--rotated]
       publish-release withdraw <digest> --reason <text> --previous <bundle> --out <bundle>
       publish-release refresh --previous <bundle> --out <bundle>
       publish-release verify <bundle> [--release <directory>]
       publish-release record <bundle>
       publish-release offline <current> --archive <numbered-bundle> --out <new-file>
       publish-release create-root --publisher <name> --version <n> --threshold <n>
                                   --root-key <public.pem>... --release-key <public.pem>
                                   --timestamp-key <public.pem> --out <root.json>
       publish-release sign-root <root.json> --key <private.pem>

sign and withdraw take the private keys, as Ed25519 PEM, from IMPORTER_RELEASE_KEY
and IMPORTER_TIMESTAMP_KEY; refresh takes the second alone. --roots names another
directory than services/ingest/trust. --rotated accepts a previous bundle signed by
what the root before the newest allowed. Each holds the previous bundle to the
published.json beside the roots, refresh to exactly that; record prints the one a
published bundle needs.`;

const ROOTS = fileURLToPath(new URL("../trust", import.meta.url));

const one = { type: "string" } as const;
const parse = () =>
  parseArgs({
    allowPositionals: true,
    options: {
      out: one,
      previous: one,
      archive: one,
      release: one,
      reason: one,
      roots: one,
      publisher: one,
      version: one,
      threshold: one,
      "root-key": { type: "string", multiple: true },
      "release-key": one,
      "timestamp-key": one,
      key: one,
      rotated: { type: "boolean", default: false },
    },
  });

class UsageError extends Error {}

const need = <T>(value: T | undefined, name: string): T => {
  if (value === undefined) throw new UsageError(`${name} is missing`);
  return value;
};

/** Every root the repository holds, the first version first. */
async function readRoots(directory: string): Promise<Buffer[]> {
  const versions = (await readdir(directory))
    .flatMap((name) => Number(/^(\d+)\.root\.json$/.exec(name)?.[1] ?? 0) || [])
    .sort((a, b) => a - b);
  if (versions.length === 0) {
    throw new Error(`${directory} holds no root: the key ceremony comes first`);
  }
  return Promise.all(versions.map((version) => readFile(join(directory, `${version}.root.json`))));
}

function signingKey(variable: string): KeyObject {
  const pem = process.env[variable]?.trim();
  if (!pem) throw new Error(`${variable} holds no key`);
  return createPrivateKey(pem);
}

const publicKey = async (path: string) => createPublicKey(await readFile(path));

/** Throws unless a release's every part is in the directory as its manifest names it. */
async function whole(directory: string): Promise<Release> {
  const release = await readDirectory(directory, { ...RELEASE_SUPPORT, pair: HOST_PAIR });
  assertMatrix(release.manifest);
  for (const { path } of releaseContents(release.manifest)) await release.read(path);
  return release;
}

/** What a reviewer compares before approving: what the release is, and what it changes. */
function describe(release: Release, previous: Release["manifest"] | undefined): string[] {
  const { manifest, digest } = release;
  const before = new Map(
    (previous ? releaseContents(previous) : []).map((part) => [part.path, part.digest]),
  );
  const parts = releaseContents(manifest);
  const now = new Set(parts.map(({ path }) => path));
  const changed = parts.filter(({ path, digest: own }) => before.get(path) !== own);
  const gone = [...before.keys()].filter((path) => !now.has(path));
  return [
    `release ${manifest.sequence}`,
    `manifest ${digest}`,
    ...manifest.testedHosts.map((pair) => `host ${hostKey(pair)}`),
    `commit ${manifest.provenance.commit ?? "none"}`,
    `importers ${manifest.artifacts.length}, files ${manifest.files.length}`,
    `changes since ${previous ? `release ${previous.sequence}` : "nothing published"}:`,
    ...changed.map(
      ({ path, digest: own }) => `  ${before.has(path) ? "changed" : "new"} ${path} ${own}`,
    ),
    ...gone.map((path) => `  gone ${path}`),
    ...manifest.retirements.map(({ id, reason }) => `  retires ${id}: ${reason}`),
  ];
}

/** The manifest the newest release of a bundle has. */
function manifestOf(bundle: Bundle): Release["manifest"] | undefined {
  const [newest] = [...bundle.targets.keys()]
    .filter((path) => path.startsWith("releases/"))
    .sort((a, b) => Number(/\d+/.exec(b)) - Number(/\d+/.exec(a)));
  const bytes = newest === undefined ? undefined : bundle.targets.get(newest);
  return bytes && (JSON.parse(bytes.toString("utf8")) as Release["manifest"]);
}

/**
 * Reads a bundle back as a deployment that holds the first root would, and
 * holds it to the reviewed directory. Independent of what wrote it.
 */
async function verify(path: string, roots: string, directory: string | undefined) {
  const bundle = await readBundleFile(path);
  const [first] = await readRoots(roots);
  const decision = await verifyTrust(first as Buffer, [], bundle);
  const lines = [
    `published by ${decision.publisher}`,
    `current until ${decisionExpiry(decision.metadata).toISOString()}`,
    `offers ${[...decision.releases.keys()].join(", ") || "no release"}`,
    `withdraws ${decision.withdrawn.length} digest(s)`,
  ];
  if (directory === undefined) return lines;
  const release = await whole(directory);
  const { sequence } = release.manifest;
  const listed = decision.releases.get(sequence);
  if (listed?.digest !== release.digest) {
    throw new Error(`the bundle does not offer the reviewed release ${sequence}`);
  }
  for (const artifact of releaseContents(release.manifest)) {
    const part = bundle.content.get(artifact.digest);
    if (part === undefined) throw new Error(`the bundle lacks ${artifact.path}`);
    assertContent(artifact.path, part, artifact);
  }
  return [...lines, `holds release ${sequence} as it was reviewed`];
}

/**
 * A restore may take just one file. Keep the current decision and all its roots,
 * taking only the exact manifest and named content from a numbered archive.
 * No signing key or importer code is involved.
 */
async function offline(current: Bundle, archive: Bundle, roots: string): Promise<Bundle> {
  const trusted = await readRoots(roots);
  assertPublished(current, trusted);
  assertStands(current, await readRecord(roots));
  const decision = await verifyTrust(trusted[0] as Buffer, [], current);
  const releases = [...archive.targets].filter(([name]) => name.startsWith("releases/"));
  const [entry] = releases;
  if (!entry || releases.length !== 1) throw new Error("an archive must carry exactly one release");
  const [name, bytes] = entry;
  const sequence = Number(/^releases\/(\d+)\.json$/.exec(name)?.[1]);
  const offered = decision.releases.get(sequence);
  if (!offered) throw new Error(`the publisher no longer offers release ${sequence}`);
  assertContent(name, bytes, offered);
  const manifest = releaseManifestSchema.parse(decodeJson(bytes));
  if (manifest.sequence !== sequence) throw new Error("archive sequence mismatch");
  const withdrawn = new Set(decision.withdrawn.map(({ digest }) => digest));
  if (withdrawn.has(offered.digest)) throw new Error(`release ${sequence} was withdrawn`);
  const content = new Map<string, Buffer>();
  for (const part of releaseContents(manifest)) {
    if (withdrawn.has(part.digest)) throw new Error(`${part.path} was withdrawn`);
    const data = archive.content.get(part.digest);
    if (!data) throw new Error(`the archive lacks ${part.path}`);
    assertContent(part.path, data, part);
    content.set(part.digest, data);
  }
  const withdrawals = current.targets.get("withdrawals.json");
  if (!withdrawals) throw new Error("the current bundle has no withdrawals");
  const targets = new Map([
    [name, bytes],
    ["withdrawals.json", withdrawals],
  ]);
  return { metadata: current.metadata, targets, content };
}

async function run(): Promise<string[]> {
  const { values, positionals } = parse();
  const [command, subject] = positionals;
  const roots = values.roots ?? ROOTS;
  /** The bundle to go on from, which has to be signed and to stand still. */
  const standing = async (options: { exactly?: boolean } = {}) => {
    const path = values.previous;
    const bundle = path === undefined ? undefined : await readBundleFile(path);
    if (bundle) assertPublished(bundle, await readRoots(roots), { rotated: values.rotated });
    const record = await readRecord(roots);
    assertStands(bundle, record, options);
    return { previous: bundle, recorded: record.withdrawn };
  };
  const write = async (bundle: Bundle) => {
    await writeFile(need(values.out, "--out"), await encodeBundle(bundle));
    return [`wrote ${values.out}`];
  };
  const signers = async () => ({
    roots: await readRoots(roots),
    releaseKey: signingKey("IMPORTER_RELEASE_KEY"),
    timestampKey: signingKey("IMPORTER_TIMESTAMP_KEY"),
    now: new Date(),
  });
  switch (command) {
    case "build": {
      const { buildRelease } = await import("./build-release.js");
      const { digest, manifest } = await buildRelease(need(subject, "the directory"));
      const native = manifest.artifacts.filter(({ target }) => target === "native");
      return [
        `release ${manifest.sequence}`,
        `manifest ${digest}`,
        ...manifest.testedHosts.map((pair) => `host ${hostKey(pair)}`),
        ...native.map((artifact) => `native ${artifactPath(artifact)} ${artifact.digest}`),
      ];
    }
    case "describe": {
      const release = await whole(need(subject, "the directory"));
      const { previous } = await standing();
      checkRetirements(previousIdentities(previous), release.manifest);
      return describe(release, previous && manifestOf(previous));
    }
    case "sign": {
      const release = await whole(need(subject, "the directory"));
      const { previous, recorded } = await standing();
      return write(
        await publish({
          ...(await signers()),
          recorded,
          ...(previous ? { previous } : {}),
          release: { manifest: release.bytes, parsed: release.manifest, read: release.read },
        }),
      );
    }
    case "withdraw": {
      const withdrawal: Withdrawal = {
        digest: sha256Schema.parse(need(subject, "the digest")),
        reason: need(values.reason, "--reason"),
        at: new Date().toISOString(),
      };
      need(values.previous, "--previous");
      const { previous, recorded } = await standing();
      return write(
        await publish({
          ...(await signers()),
          recorded,
          previous: previous as Bundle,
          withdraw: [withdrawal],
        }),
      );
    }
    case "refresh": {
      need(values.previous, "--previous");
      // Nobody looks at what this signs, so it signs again what is on record and nothing else.
      const { previous } = await standing({ exactly: true });
      return write(refresh(previous as Bundle, signingKey("IMPORTER_TIMESTAMP_KEY"), new Date()));
    }
    case "verify":
      return verify(need(subject, "the bundle"), roots, values.release);
    case "offline": {
      const current = await readBundleFile(need(subject, "the current bundle"));
      const archive = await readBundleFile(need(values.archive, "--archive"));
      const transfer = await offline(current, archive, roots);
      await writeFile(need(values.out, "--out"), await encodeBundle(transfer), { flag: "wx" });
      return [`wrote ${values.out} with release ${manifestOf(transfer)?.sequence}`];
    }
    case "record": {
      const path = need(subject, "the bundle");
      await verify(path, roots, undefined);
      return [JSON.stringify(recordOf(await readBundleFile(path)), null, 2)];
    }
    case "create-root": {
      const keys = await Promise.all(need(values["root-key"], "--root-key").map(publicKey));
      const threshold = Number(need(values.threshold, "--threshold"));
      if (!(threshold >= 2 && threshold <= keys.length)) {
        throw new UsageError(
          "--threshold needs at least two of the root keys, and no more than all",
        );
      }
      const root = createRoot({
        publisher: need(values.publisher, "--publisher"),
        version: Number(need(values.version, "--version")),
        root: { keys, threshold },
        release: await publicKey(need(values["release-key"], "--release-key")),
        timestamp: await publicKey(need(values["timestamp-key"], "--timestamp-key")),
        now: new Date(),
      });
      await writeFile(need(values.out, "--out"), root);
      return [`wrote ${values.out}, which ${threshold} of ${keys.length} holders have to sign`];
    }
    case "sign-root": {
      const path = need(subject, "the root");
      const key = createPrivateKey(await readFile(need(values.key, "--key")));
      await writeFile(path, signRoot(await readFile(path), key));
      return [`signed ${path}`];
    }
    default:
      throw new UsageError(command === undefined ? "name a command" : `no command "${command}"`);
  }
}

run().then(
  (lines) => {
    process.stdout.write(`${lines.join("\n")}\n`);
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n${error instanceof UsageError ? `${USAGE}\n` : ""}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  },
);
