import { accessSync, constants, existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TrustMetadata } from "@openconditions/core/server";
import {
  RELEASE_LIMITS,
  sha256Schema,
  type Withdrawal,
  withdrawalsSchema,
} from "@openconditions/importer-contract";
import { BaseFetcher, Updater } from "tuf-js";
import { DownloadHTTPError } from "tuf-js/dist/error.js";
import { z } from "zod";
import type { Bundle } from "./bundle.js";
import { assertContent, type ReleaseVoucher, readPlainFile } from "./content.js";

/**
 * Who may publish importers. The checks a client of signed metadata has to make
 * (signature thresholds, key rotation, older versions, expiry, mixed sets) are all
 * tuf-js'. The root they go back to is a file of the deployment, apart from
 * the one federation trusts, and nothing stored or downloaded replaces it: what a
 * bundle says of newer roots is followed from that file every time.
 */

/** Names a file that holds another root than the image's: a fixed setting of the deployment. */
export const TRUST_ROOT = "OPENCONDITIONS_IMPORTER_TRUST_ROOT";

/** Marks a root made for tests, which no production build trusts. */
export const TEST_ROOT_MARKER = "x-openconditions-test-root";
/** What a root calls its publisher: the name an operator approves code by. */
export const PUBLISHER_FIELD = "x-openconditions-publisher";

const MAX_ROOT_BYTES = 512_000;

/** A bundle or a root this instance does not trust. */
export class UntrustedRelease extends Error {}

const signedRoot = z.looseObject({
  signed: z.looseObject({
    version: z.int().positive(),
    [PUBLISHER_FIELD]: z.string().min(1).max(100),
    [TEST_ROOT_MARKER]: z.boolean().optional(),
  }),
});

const signedAny = z.looseObject({
  signed: z.looseObject({
    version: z.int().positive(),
    expires: z.iso.datetime({ offset: true }),
  }),
});

const signedTargets = z.looseObject({
  signed: z.looseObject({
    targets: z.record(
      z.string(),
      z.looseObject({
        length: z.int().positive().max(RELEASE_LIMITS.manifestBytes),
        hashes: z.looseObject({ sha256: sha256Schema }),
      }),
    ),
  }),
});

const json = (bytes: Buffer): unknown => JSON.parse(bytes.toString("utf8"));

/** Refuses a root made for tests unless the process says it is one: unset is production. */
function checkRoot(bytes: Buffer, env: NodeJS.ProcessEnv): { publisher: string } {
  const root = signedRoot.safeParse(json(bytes));
  if (!root.success) throw new UntrustedRelease("the trust root is malformed");
  const { signed } = root.data;
  const mode = env["NODE_ENV"];
  if (signed[TEST_ROOT_MARKER] === true && mode !== "test" && mode !== "development") {
    throw new UntrustedRelease("the trust root is a test root, which a production build refuses");
  }
  return { publisher: signed[PUBLISHER_FIELD] as string };
}

/**
 * The root of the deployment: the file {@link TRUST_ROOT} names, else the one
 * the image carries; undefined where there is neither, and no publisher is
 * trusted. In production it must be out of this process's own reach.
 */
export async function readTrustRoot(
  env: NodeJS.ProcessEnv = process.env,
): Promise<Buffer | undefined> {
  const configured = env[TRUST_ROOT]?.trim();
  const shipped = fileURLToPath(new URL("./trust/root.json", import.meta.url));
  const path = configured || (existsSync(shipped) ? shipped : undefined);
  if (path === undefined) return undefined;
  const bytes = await readPlainFile(path, MAX_ROOT_BYTES);
  checkRoot(bytes, env);
  if (env["NODE_ENV"] !== "test" && env["NODE_ENV"] !== "development" && writable(path)) {
    throw new UntrustedRelease(`${path} can be written by this service: mount it read-only`);
  }
  return bytes;
}

function writable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** One piece of verified metadata, as it is kept. */
export interface VerifiedMetadata {
  name: TrustMetadata;
  version: number;
  data: Buffer;
  expiresAt: Date;
  /** Intermediate signed roots needed to replay rotations from the deployment root offline. */
  rotations?: readonly Buffer[];
}

/** What the publisher says now: which releases stand and what was taken back. */
export interface TrustDecision {
  publisher: string;
  metadata: VerifiedMetadata[];
  /** The manifest of each release on offer, by its sequence. */
  releases: ReadonlyMap<number, { digest: string; bytes: number }>;
  withdrawn: readonly Withdrawal[];
}

/** Until when a decision counts as current: as long as all of its metadata does. */
export const decisionExpiry = (metadata: readonly Pick<VerifiedMetadata, "expiresAt">[]): Date =>
  new Date(Math.min(...metadata.map(({ expiresAt }) => expiresAt.getTime())));

const BUNDLE_URL = "https://bundle.invalid";

/** Serves tuf-js what the bundle holds; what it lacks is not found, and nothing is downloaded. */
class BundleFetcher extends BaseFetcher {
  constructor(private readonly metadata: ReadonlyMap<string, Buffer>) {
    super();
  }

  async fetch(url: string): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
    const bytes = this.metadata.get(url.slice(url.lastIndexOf("/") + 1));
    if (bytes === undefined) throw new DownloadHTTPError(`the bundle has no ${url}`, 404);
    return new Blob([new Uint8Array(bytes)]).stream() as ReadableStream<Uint8Array<ArrayBuffer>>;
  }
}

const STORED: readonly TrustMetadata[] = ["timestamp", "snapshot", "targets"];

/**
 * Verifies a bundle's metadata from the deployment's root on, against what was
 * verified before: metadata older than that, of another key, expired or
 * inconsistent throws {@link UntrustedRelease}, and so does one that knows an
 * older root than this instance does. What another publisher's root vouched
 * for, before the deployment was given this one, counts for nothing here.
 */
export async function verifyTrust(
  root: Buffer,
  known: readonly VerifiedMetadata[],
  bundle: Pick<Bundle, "metadata" | "targets">,
  env: NodeJS.ProcessEnv = process.env,
  options: { withdrawals?: "known" } = {},
): Promise<TrustDecision> {
  const configured = checkRoot(root, env);
  const before = known.find(({ name }) => name === "root")?.data;
  const same = before !== undefined && checkRoot(before, env).publisher === configured.publisher;
  const stored = same ? known : [];
  const directory = await mkdtemp(join(tmpdir(), "oc-importer-trust-"));
  try {
    await writeFile(join(directory, "root.json"), root);
    for (const { name, data } of stored) {
      if (STORED.includes(name)) await writeFile(join(directory, `${name}.json`), data);
    }
    const updater = new Updater({
      metadataDir: directory,
      metadataBaseUrl: BUNDLE_URL,
      fetcher: new BundleFetcher(bundle.metadata),
    });
    try {
      await updater.refresh();
    } catch (err) {
      throw new UntrustedRelease(`its trust metadata is refused: ${(err as Error).message}`);
    }
    const metadata = await Promise.all(
      (["root", ...STORED] as const).map(async (name): Promise<VerifiedMetadata> => {
        const data = await readFile(join(directory, `${name}.json`));
        const { version, expires } = signedAny.parse(json(data)).signed;
        return { name, version, data, expiresAt: new Date(expires) };
      }),
    );
    const versionOf = (all: readonly VerifiedMetadata[], name: TrustMetadata) =>
      all.find((entry) => entry.name === name)?.version ?? 0;
    if (versionOf(metadata, "root") < versionOf(stored, "root")) {
      throw new UntrustedRelease(
        `it knows root ${versionOf(metadata, "root")}, and root ${versionOf(stored, "root")} replaced that`,
      );
    }
    const trusted = metadata[0];
    if (!trusted) throw new UntrustedRelease("missing verified root");
    const { publisher } = checkRoot(trusted.data, env);
    const start = signedRoot.parse(json(root)).signed.version;
    if (trusted.version > start + 1) {
      trusted.rotations = [...bundle.metadata].flatMap(([name, data]) => {
        const version = Number(/^(\d+)\.root\.json$/.exec(name)?.[1]);
        return version > start && version < trusted.version ? [data] : [];
      });
    }
    const { releases, withdrawals } = releaseTargets(metadata);
    const withdrawn =
      options.withdrawals === "known" ? [] : withdrawalsOf(withdrawals, bundle.targets);
    return { publisher, metadata, releases, withdrawn };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * What was verified before, verified once more from the deployment's root, as
 * the decision an older bundle's content is judged by. It throws once that
 * has expired: nobody can then tell whether the publisher still stands by it.
 */
export async function verifyStoredTrust(
  root: Buffer,
  stored: readonly VerifiedMetadata[],
  older: Pick<Bundle, "metadata">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TrustDecision> {
  const metadata = new Map(older.metadata);
  for (const { name, version, data, rotations } of stored) {
    for (const previous of rotations ?? []) {
      metadata.set(`${signedRoot.parse(json(previous)).signed.version}.root.json`, previous);
    }
    metadata.set(name === "root" ? `${version}.root.json` : `${name}.json`, data);
  }
  return verifyTrust(root, stored, { metadata, targets: new Map() }, env, { withdrawals: "known" });
}

/** What the stored metadata still proves from the deployment's root; undefined where it proves nothing. */
export async function signedDecision(
  env: NodeJS.ProcessEnv,
  stored: readonly VerifiedMetadata[],
): Promise<Pick<TrustDecision, "publisher" | "releases"> | undefined> {
  try {
    const root = await readTrustRoot(env);
    return root && (await verifyStoredTrust(root, stored, { metadata: new Map() }, env));
  } catch {
    return undefined;
  }
}

/** A new installation needs the actual deployment root, also for a data-only update. */
export async function verifiedOffers(
  env: NodeJS.ProcessEnv,
  stored: readonly VerifiedMetadata[],
  voucher: ReleaseVoucher,
  anchor?: Buffer,
): Promise<TrustDecision["releases"] | undefined> {
  if (voucher.origin !== "publisher") return undefined;
  try {
    const root = anchor ?? (await readTrustRoot(env));
    if (!root || checkRoot(root, env).publisher !== voucher.publisher) return undefined;
    const verified = await verifyStoredTrust(root, stored, { metadata: new Map() }, env);
    if (verified.publisher === voucher.publisher) return verified.releases;
  } catch {
    // An absent or unreadable root or an unverifiable history authorizes no change.
  }
  return undefined;
}

/** The releases verified metadata lists, the newest first. */
export const listedReleases = (
  metadata: readonly VerifiedMetadata[],
): { sequence: number; digest: string }[] =>
  [...releaseTargets(metadata).releases]
    .map(([sequence, { digest }]) => ({ sequence, digest }))
    .sort((a, b) => b.sequence - a.sequence);

const RELEASE_TARGET = /^releases\/([1-9]\d{0,8})\.json$/;
const WITHDRAWALS = "withdrawals.json";

interface Target {
  digest: string;
  bytes: number;
}

function releaseTargets(metadata: readonly VerifiedMetadata[]): {
  releases: Map<number, Target>;
  withdrawals: Target | undefined;
} {
  const data = metadata.find(({ name }) => name === "targets")?.data;
  const releases = new Map<number, Target>();
  let withdrawals: Target | undefined;
  if (data === undefined) return { releases, withdrawals };
  const listed = signedTargets.safeParse(json(data));
  if (!listed.success) throw new UntrustedRelease("its targets are malformed");
  for (const [path, { length, hashes }] of Object.entries(listed.data.signed.targets)) {
    const target = { digest: hashes.sha256, bytes: length };
    const sequence = RELEASE_TARGET.exec(path)?.[1];
    if (sequence !== undefined) releases.set(Number(sequence), target);
    else if (path === WITHDRAWALS) withdrawals = target;
    else throw new UntrustedRelease(`it lists the unknown target ${path}`);
  }
  return { releases, withdrawals };
}

/** What was taken back is part of every decision: a bundle cannot leave it out. */
function withdrawalsOf(
  target: Target | undefined,
  files: ReadonlyMap<string, Buffer>,
): readonly Withdrawal[] {
  const file = files.get(WITHDRAWALS);
  if (target === undefined || file === undefined) {
    throw new UntrustedRelease("it does not say what was withdrawn");
  }
  try {
    assertContent(WITHDRAWALS, file, target);
    return withdrawalsSchema.parse(json(file)).withdrawn;
  } catch (err) {
    throw new UntrustedRelease(`its withdrawals are refused: ${(err as Error).message}`);
  }
}
