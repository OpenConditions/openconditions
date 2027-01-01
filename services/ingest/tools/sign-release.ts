import { createHash, createPublicKey, type KeyObject, sign as signBytes } from "node:crypto";
import {
  type ReleaseManifest,
  releaseContents,
  type Withdrawal,
  withdrawalsSchema,
} from "@openconditions/importer-contract";
import { canonicalize } from "@tufjs/canonical-json";
import {
  Key,
  Metadata,
  MetadataKind,
  MetaFile,
  Root,
  Signature,
  Snapshot,
  TargetFile,
  Targets,
  Timestamp,
} from "@tufjs/models";
import { Role } from "@tufjs/models/dist/role.js";
import type { Bundle } from "../src/releases/bundle.js";
import { PUBLISHER_FIELD, TEST_ROOT_MARKER } from "../src/releases/trust.js";
import { checkRetirements, IDENTITIES, previousIdentities } from "./retirements.js";

/**
 * Makes the signed metadata of importer releases. The layout, the signing input
 * and the thresholds are @tufjs/models'. Root keys sign the root alone, in a
 * ceremony away from any build machine; the release key signs which releases stand
 * and what was withdrawn; the timestamp key says that this is still so.
 */

const SPEC = "1.0.31";
const DAY_MS = 86_400_000;

/** How long each kind of metadata counts as current, in days. */
const EXPIRY_DAYS = { root: 730, targets: 400, snapshot: 60, timestamp: 60 } as const;

const utc = (date: Date, days: number) =>
  new Date(date.getTime() + days * DAY_MS).toISOString().replace(/\.\d{3}Z$/, "Z");

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The public half of an Ed25519 key as metadata names it. */
function tufKey(key: KeyObject): Key {
  const publicKey = key.type === "public" ? key : createPublicKey(key);
  if (publicKey.asymmetricKeyType !== "ed25519") throw new Error("the key is no Ed25519 key");
  const { x } = publicKey.export({ format: "jwk" });
  const keyVal = { public: Buffer.from(x ?? "", "base64url").toString("hex") };
  const named = { keytype: "ed25519", scheme: "ed25519", keyval: keyVal };
  return new Key({
    keyID: createHash("sha256").update(canonicalize(named)).digest("hex"),
    keyType: "ed25519",
    scheme: "ed25519",
    keyVal,
  });
}

const signer = (key: KeyObject) => (data: Buffer) =>
  new Signature({ keyID: tufKey(key).keyID, sig: signBytes(null, data, key).toString("hex") });

const bytesOf = (metadata: Metadata<Root | Targets | Snapshot | Timestamp>) =>
  Buffer.from(canonicalize(metadata.toJSON()));

const fileOf = (version: number, bytes: Buffer) =>
  new MetaFile({ version, length: bytes.length, hashes: { sha256: sha256(bytes) } });

/** Who may sign what, as one version of the root says. */
export interface RootRequest {
  publisher: string;
  version: number;
  /** The public keys of the ceremony, and how many of them a root takes. */
  root: { keys: readonly KeyObject[]; threshold: number };
  release: KeyObject;
  timestamp: KeyObject;
  now: Date;
  /** Marks a root only a test may trust. */
  test?: true;
}

/** An unsigned root. Each holder adds a signature with {@link signRoot}. */
export function createRoot(request: RootRequest): Buffer {
  const { publisher, version, root: ceremony, now } = request;
  const role = (threshold: number) => new Role({ keyIDs: [], threshold });
  const root = new Root({
    version,
    specVersion: SPEC,
    expires: utc(now, EXPIRY_DAYS.root),
    consistentSnapshot: false,
    roles: {
      root: role(ceremony.threshold),
      targets: role(1),
      snapshot: role(1),
      timestamp: role(1),
    },
    unrecognizedFields: {
      [PUBLISHER_FIELD]: publisher,
      ...(request.test ? { [TEST_ROOT_MARKER]: true } : {}),
    },
  });
  for (const key of ceremony.keys) root.addKey(tufKey(key), "root");
  root.addKey(tufKey(request.release), "targets");
  root.addKey(tufKey(request.timestamp), "snapshot");
  root.addKey(tufKey(request.timestamp), "timestamp");
  return bytesOf(new Metadata(root));
}

/** Adds one holder's signature to a root, beside those it has. */
export function signRoot(root: Buffer, key: KeyObject): Buffer {
  const metadata = Metadata.fromJSON(MetadataKind.Root, JSON.parse(root.toString("utf8")));
  metadata.sign(signer(key), true);
  return bytesOf(metadata);
}

/**
 * Throws unless a bundle is one this publisher signed, and whole: what is made
 * from it is signed again, so nothing may have been slipped in. That it has
 * expired is no objection, since publishing again is how that ends. `rotated`
 * also takes what the root before the newest allowed to be signed.
 */
export function assertPublished(
  bundle: Bundle,
  roots: readonly Buffer[],
  options: { rotated?: boolean } = {},
): void {
  const parse = <T extends Root | Targets | Snapshot | Timestamp>(
    kind: MetadataKind,
    bytes: Buffer | undefined,
    name: string,
  ) => {
    if (bytes === undefined) throw new Error(`the published bundle has no ${name}`);
    return Metadata.fromJSON(kind as never, JSON.parse(bytes.toString("utf8"))) as Metadata<T>;
  };
  const trusted = roots
    .slice(options.rotated ? -2 : -1)
    .map((bytes) => parse<Root>(MetadataKind.Root, bytes, "root"));
  for (const kind of [MetadataKind.Timestamp, MetadataKind.Snapshot, MetadataKind.Targets]) {
    const metadata = parse(kind, bundle.metadata.get(`${kind}.json`), kind);
    const stands = trusted.some((root) => {
      try {
        root.verifyDelegate(kind, metadata as Metadata<Targets>);
        return true;
      } catch {
        return false;
      }
    });
    if (!stands) throw new Error(`the published ${kind} is not signed by a key that stands`);
  }
  const { signed } = parse<Targets>(
    MetadataKind.Targets,
    bundle.metadata.get("targets.json"),
    "targets",
  );
  for (const [path, bytes] of bundle.targets) {
    if (signed.targets[path]?.hashes["sha256"] !== sha256(bytes)) {
      throw new Error(`the published ${path} is not what was signed`);
    }
  }
  if (!bundle.targets.has("withdrawals.json")) {
    throw new Error("the published bundle does not say what was withdrawn");
  }
  for (const [digest, bytes] of bundle.content) {
    if (sha256(bytes) !== digest) throw new Error(`the published content ${digest} was altered`);
  }
}

const versionOf = (bytes: Buffer): number =>
  (JSON.parse(bytes.toString("utf8")) as { signed: { version: number } }).signed.version;

/** A change to what is published. */
export interface Publication {
  /** Every signed root, from the first a deployment may hold to the newest. */
  roots: readonly Buffer[];
  /** What is published now; absent for the first publication. */
  previous?: Bundle;
  /** Every withdrawal on record, which the next bundle says again whatever the one before does. */
  recorded?: readonly Withdrawal[];
  release?: {
    /** The exact bytes that were reviewed. */
    manifest: Buffer;
    parsed: ReleaseManifest;
    read: (path: string) => Promise<Buffer>;
  };
  withdraw?: readonly Withdrawal[];
  releaseKey: KeyObject;
  timestampKey: KeyObject;
  now: Date;
}

/**
 * The next bundle: every release that stood before and was not withdrawn, the
 * new one, and the withdrawals so far with the new ones. Without a new release
 * the bundle carries on with the content of the one before, unless that was
 * withdrawn, so its file stays the one a new server starts from.
 */
export async function publish(publication: Publication): Promise<Bundle> {
  const { previous, release, now, releaseKey, timestampKey } = publication;
  const metadata = new Map<string, Buffer>(
    publication.roots.map((bytes) => [`${versionOf(bytes)}.root.json`, bytes]),
  );
  let identities = previousIdentities(previous);
  const prior = previous?.metadata.get("targets.json");
  const version = (prior === undefined ? 0 : versionOf(prior)) + 1;
  const listed = new Map<string, TargetFile>();
  if (prior !== undefined) {
    const { signed } = Metadata.fromJSON(
      MetadataKind.Targets,
      JSON.parse(prior.toString("utf8")),
    ) as Metadata<Targets>;
    for (const [path, target] of Object.entries(signed.targets)) listed.set(path, target);
  }
  const earlier = previous?.targets.get("withdrawals.json");
  const withdrawals = new Map(
    [
      ...(publication.withdraw ?? []),
      ...(publication.recorded ?? []),
      ...(earlier ? withdrawalsSchema.parse(JSON.parse(earlier.toString("utf8"))).withdrawn : []),
    ]
      // The first entry of a digest is the last one set: what was said at first stands.
      .map((entry) => [entry.digest, entry]),
  );
  const targets = new Map(previous?.targets);
  let content = new Map(previous?.content);
  if (release !== undefined) {
    const path = `releases/${release.parsed.sequence}.json`;
    const highest = Math.max(
      identities.sequence,
      ...[...listed.keys()].map((known) => sequenceOf(known)),
    );
    if (release.parsed.sequence <= highest) {
      throw new Error(`release ${highest} is published: the next one counts on from there`);
    }
    if (release.parsed.provenance.commit === null) {
      throw new Error("the release names no commit, so nobody could build it again");
    }
    identities = checkRetirements(identities, release.parsed);
    for (const known of targets.keys()) if (sequenceOf(known) > 0) targets.delete(known);
    targets.set(path, release.manifest);
    content = new Map();
    for (const part of releaseContents(release.parsed)) {
      if (!content.has(part.digest)) content.set(part.digest, await release.read(part.path));
    }
    listed.set(path, targetFile(path, release.manifest));
  }
  for (const [path, target] of listed) {
    // A release taken back is offered no more; that it was, the withdrawals say.
    if (withdrawals.has(target.hashes["sha256"] ?? "")) {
      listed.delete(path);
      targets.delete(path);
    }
  }
  // Content nobody is offered a release of would only be carried around.
  if (![...targets.keys()].some((path) => sequenceOf(path) > 0)) content = new Map();
  const withdrawn = [...withdrawals.values()].sort((a, b) => (a.digest < b.digest ? -1 : 1));
  const withdrawalsFile = Buffer.from(
    `${JSON.stringify(withdrawalsSchema.parse({ withdrawn }), null, 1)}\n`,
  );
  targets.set("withdrawals.json", withdrawalsFile);
  listed.set("withdrawals.json", targetFile("withdrawals.json", withdrawalsFile));

  const common = { version, specVersion: SPEC };
  const signedTargets = new Metadata(
    new Targets({
      ...common,
      expires: utc(now, EXPIRY_DAYS.targets),
      unrecognizedFields: { [IDENTITIES]: identities },
    }),
  );
  for (const target of listed.values()) signedTargets.signed.addTarget(target);
  signedTargets.sign(signer(releaseKey));
  const targetsBytes = bytesOf(signedTargets);
  metadata.set("targets.json", targetsBytes);
  signRest(metadata, nextTimestamp(previous), timestampKey, now);
  return { metadata, targets, content };
}

/** The timestamp is also signed between releases, so it counts apart from the targets. */
const nextTimestamp = (previous: Bundle | undefined): number => {
  const prior = previous?.metadata.get("timestamp.json");
  return prior === undefined ? 1 : versionOf(prior) + 1;
};

const sequenceOf = (path: string): number => Number(/^releases\/(\d+)\.json$/.exec(path)?.[1] ?? 0);

const targetFile = (path: string, bytes: Buffer) =>
  new TargetFile({ path, length: bytes.length, hashes: { sha256: sha256(bytes) } });

function signRest(metadata: Map<string, Buffer>, version: number, key: KeyObject, now: Date): void {
  const targets = metadata.get("targets.json") as Buffer;
  const snapshot = new Metadata(
    new Snapshot({
      version,
      specVersion: SPEC,
      expires: utc(now, EXPIRY_DAYS.snapshot),
      meta: { "targets.json": fileOf(versionOf(targets), targets) },
    }),
  );
  snapshot.sign(signer(key));
  const snapshotBytes = bytesOf(snapshot);
  const timestamp = new Metadata(
    new Timestamp({
      version,
      specVersion: SPEC,
      expires: utc(now, EXPIRY_DAYS.timestamp),
      snapshotMeta: fileOf(version, snapshotBytes),
    }),
  );
  timestamp.sign(signer(key));
  metadata.set("snapshot.json", snapshotBytes);
  metadata.set("timestamp.json", bytesOf(timestamp));
}

/** Says again that what is published stands, with the timestamp key alone. */
export function refresh(previous: Bundle, key: KeyObject, now: Date): Bundle {
  const metadata = new Map(previous.metadata);
  signRest(metadata, nextTimestamp(previous), key, now);
  return { ...previous, metadata };
}
