import {
  type HostSupport,
  parseRelease,
  releaseContents,
  UnsupportedRelease,
} from "@openconditions/importer-contract";
import { advanceInstanceRevision, lockInstanceRevision } from "@openconditions/storage";
import { knownCommit } from "../authority/known-commit.js";
import type { Bundle } from "../releases/bundle.js";
import { assertContent, HOST_SUPPORT, type Release, sha256 } from "../releases/release.js";
import {
  heldReleases,
  storedTrust,
  storeRelease,
  storeTrust,
  storeWithdrawals,
} from "../releases/store.js";
import {
  decisionExpiry,
  listedReleases,
  readTrustRoot,
  type TrustDecision,
  UntrustedRelease,
  type VerifiedMetadata,
  verifyStoredTrust,
  verifyTrust,
} from "../releases/trust.js";
import { type InstanceContext, readBasis, withdrawnFrom } from "./basis.js";
import { type Actor, recordDecision } from "./decisions.js";

/** What a bundle brought. */
export interface Intake {
  publisher: string;
  /** Until when the publisher's decision counts as current. */
  currentUntil: string;
  /** Every release on offer, by sequence. */
  offered: { sequence: number; digest: string }[];
  /** The release of the bundle, held here now and not installed; absent for metadata alone. */
  release?: { sequence: number; digest: string };
  /** Why its release cannot be used by this version of the service. */
  unsupported?: string;
  /** What was taken back that this instance did not know of. */
  withdrawn: string[];
  /** The feeds that stand still from now on, since what reads them was taken back. */
  blocked: string[];
}

/** The newest release a bundle holds the manifest of. */
function carriedRelease(bundle: Bundle): { sequence: number; manifest: Buffer } | undefined {
  const [newest] = [...bundle.targets]
    .flatMap(([path, manifest]) => {
      const sequence = Number(/^releases\/(\d+)\.json$/.exec(path)?.[1] ?? 0);
      return sequence > 0 ? [{ sequence, manifest }] : [];
    })
    .sort((a, b) => b.sequence - a.sequence);
  return newest;
}

/**
 * The release of a bundle as its publisher's decision lists it, with every part
 * there and as named. Parts the image or this instance has need not be in it.
 */
async function openCarried(
  ctx: Pick<InstanceContext, "sql" | "image">,
  bundle: Bundle,
  offered: TrustDecision["releases"],
  host: HostSupport,
): Promise<Release | undefined> {
  const carried = carriedRelease(bundle);
  if (carried === undefined) return undefined;
  const { sequence, manifest: bytes } = carried;
  const listed = offered.get(sequence);
  if (listed === undefined) {
    throw new UntrustedRelease(`its publisher does not offer release ${sequence}`);
  }
  assertContent(`the manifest of release ${sequence}`, bytes, listed);
  const manifest = parseRelease(bytes, host);
  if (manifest.sequence !== sequence) {
    throw new Error(`release ${sequence} calls itself ${manifest.sequence}`);
  }
  const contents = releaseContents(manifest);
  const shipped = new Map(
    releaseContents(ctx.image.manifest).map(({ digest, path }) => [digest, path]),
  );
  const known = await ctx.sql<{ digest: string }[]>`
    SELECT digest FROM conditions.release_content
     WHERE digest = ANY(${contents.map(({ digest }) => digest)}::text[])`;
  const stored = new Set(known.map(({ digest }) => digest));
  for (const content of contents) {
    const part = bundle.content.get(content.digest);
    if (part !== undefined) assertContent(content.path, part, content);
    else if (!shipped.has(content.digest) && !stored.has(content.digest)) {
      throw new Error(`the bundle lacks ${content.path}`);
    }
  }
  return {
    digest: sha256(bytes),
    manifest,
    bytes,
    read: async (path) => {
      const content = contents.find((entry) => entry.path === path);
      const part = content && bundle.content.get(content.digest);
      if (part !== undefined) return part;
      const own = content && shipped.get(content.digest);
      if (own === undefined) throw new Error(`the bundle lacks ${path}`);
      return ctx.image.read(own);
    },
    locate: async () => {
      throw new Error("a release is run once it is stored");
    },
  };
}

/** The root the deployment trusts; throws where it has none, so nothing need be asked or read. */
export async function requireTrustRoot({ env }: Pick<InstanceContext, "env">): Promise<Buffer> {
  const root = await readTrustRoot(env);
  if (root === undefined) {
    throw new UntrustedRelease(
      "this deployment trusts no publisher of importers: the image carries no trust root, and none is configured",
    );
  }
  return root;
}

/**
 * Takes a publisher's bundle in, whichever way it came. Its metadata is
 * verified first, and what it takes back is in force at once, whatever becomes
 * of the rest; then its release is checked whole and staged. Nothing is
 * installed by it and no feed approved.
 *
 * A bundle older than what is known here is no update. Its release is
 * still taken in where the publisher offers it by what is known here, and that is
 * current: that is how an older release comes back to a server that dropped it.
 */
export async function takeBundle(
  ctx: InstanceContext,
  bundle: Bundle,
  who: Actor,
): Promise<Intake> {
  const root = await requireTrustRoot(ctx);
  const known = await storedTrust(ctx.sql);
  let decision: TrustDecision | undefined;
  let fresh = true;
  try {
    decision = await verifyTrust(root, known, bundle, ctx.env);
  } catch (err) {
    decision = await verifyStoredTrust(root, known, bundle, ctx.env).catch(() => undefined);
    fresh = false;
    const offered = decision && carriedRelease(bundle);
    if (decision === undefined || !offered || !decision.releases.has(offered.sequence)) throw err;
  }
  const taken = fresh
    ? await takeDecision(ctx, decision, known, who)
    : { withdrawn: [] as string[], blocked: [] as string[] };
  if (taken === undefined) return takeBundle(ctx, bundle, who);
  const summary: Intake = {
    publisher: decision.publisher,
    currentUntil: decisionExpiry(decision.metadata).toISOString(),
    offered: listedReleases(decision.metadata),
    ...taken,
  };
  let release: Release | undefined;
  try {
    release = await openCarried(ctx, bundle, decision.releases, HOST_SUPPORT);
  } catch (err) {
    if (err instanceof UnsupportedRelease) return { ...summary, unsupported: err.message };
    throw err;
  }
  if (release === undefined) return summary;
  const voucher = { origin: "publisher" as const, publisher: decision.publisher };
  const opened = release;
  await knownCommit(ctx.sql, async (tx) => {
    await lockInstanceRevision(tx);
    const held = await heldReleases(tx, ctx.secretsKey);
    const installed = await tx<{ release: string | null }[]>`
      SELECT release FROM conditions.instance_state`;
    const same = held.find(({ digest }) => digest === opened.digest);
    // What is installed or staged already stays as it is.
    if (same !== undefined && (same.staged || installed[0]?.release === opened.digest)) return;
    await storeRelease(tx, ctx.secretsKey, opened, voucher, true);
  });
  return { ...summary, release: { sequence: release.manifest.sequence, digest: release.digest } };
}

/**
 * Keeps a verified decision, and stops what it takes back. Once any release that
 * was on offer is none by it, or a part of one is taken back, the instance is at
 * another revision: nothing decided on the word before is committed after it.
 * Returns undefined, with nothing done, where the instance or what is known of
 * its publisher (`known`) moved on meanwhile: the bundle is to be verified anew.
 */
async function takeDecision(
  ctx: InstanceContext,
  decision: TrustDecision,
  known: readonly VerifiedMetadata[],
  who: Actor,
): Promise<Pick<Intake, "withdrawn" | "blocked"> | undefined> {
  // Read before the lock: which feeds rest on what follows from the installed release alone.
  const basis = await readBasis(ctx);
  return knownCommit(ctx.sql, async (tx) => {
    const { revision } = await lockInstanceRevision(tx);
    const stored = await storedTrust(tx);
    if (revision !== basis.revision.revision || !isSameTrust(stored, known)) return undefined;
    const gone = listedReleases(stored).filter(
      ({ sequence, digest }) => decision.releases.get(sequence)?.digest !== digest,
    );
    await storeTrust(tx, decision.metadata);
    const withdrawn = await storeWithdrawals(tx, decision.withdrawn);
    if (withdrawn.length + gone.length === 0) return { withdrawn, blocked: [] };
    const rests = basis.installed
      ? withdrawnFrom(basis.installed, new Map(withdrawn.map((digest) => [digest, ""]))).feed
      : () => false;
    const ids = (basis.installed?.catalog.feeds ?? []).filter(rests).map(({ id }) => id);
    const rows = await tx<{ source_id: string }[]>`
      SELECT source_id FROM conditions.source_approval
       WHERE review IS NOT NULL AND blocked IS DISTINCT FROM 'withdrawn'
         AND source_id = ANY(${ids}::text[]) ORDER BY source_id FOR UPDATE`;
    const blocked = rows.map(({ source_id }) => source_id);
    await tx`
      UPDATE conditions.source_approval SET blocked = 'withdrawn', generation = generation + 1,
        updated_at = now()
       WHERE source_id = ANY(${blocked}::text[])`;
    const advanced = await advanceInstanceRevision(tx);
    await recordDecision(tx, {
      actor: `publisher:${decision.publisher}`,
      reason: who.reason,
      request: who.request,
      action: "withdraw",
      baseRevision: revision,
      revision: advanced,
      outcome: "restricted",
      review: {
        withdrawn: decision.withdrawn.filter(({ digest }) => withdrawn.includes(digest)),
        noLongerOffered: gone.map(({ sequence }) => sequence),
      },
      result: { blocked },
    });
    return { withdrawn, blocked };
  });
}

const isSameTrust = (a: readonly VerifiedMetadata[], b: readonly VerifiedMetadata[]): boolean =>
  a.length === b.length &&
  a.every(({ name, data }) => b.find((other) => other.name === name)?.data.equals(data));
