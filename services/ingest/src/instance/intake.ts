import {
  type HostSupport,
  parseRelease,
  releaseContents,
  UnsupportedRelease,
} from "@openconditions/importer-contract";
import { advanceInstanceRevision, lockInstanceRevision } from "@openconditions/storage";
import { CommitUnknown, knownCommit } from "../authority/known-commit.js";
import type { Bundle } from "../releases/bundle.js";
import { stopWithdrawn } from "../releases/dependencies.js";
import { assertContent, HOST_SUPPORT, type Release, sha256 } from "../releases/release.js";
import {
  heldReleases,
  readWithdrawals,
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
import type { InstanceContext } from "./basis.js";
import {
  type Actor,
  type Decision,
  findRequest,
  RequestConflict,
  recordDecision,
} from "./decisions.js";

/** What a bundle brought. */
export interface Intake {
  request?: string;
  /** A withdrawal already in force, even if staging failed. */
  decision?: { id: number; revision: number };
  /** Unknown while staging or if the outcome could not be established. */
  stagingFailure?: "invalid_content" | "storage" | "unknown";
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
  const { image } = ctx;
  const shipped = new Map(
    (image ? releaseContents(image.manifest) : []).map(({ digest, path }) => [digest, path]),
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
      if (!image || own === undefined) throw new Error(`the bundle lacks ${path}`);
      return image.read(own);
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
  const summary: Intake = {
    publisher: decision.publisher,
    currentUntil: decisionExpiry(decision.metadata).toISOString(),
    offered: listedReleases(decision.metadata),
    ...(who.request ? { request: who.request } : {}),
    withdrawn: [],
    blocked: [],
  };
  const taken = fresh
    ? await takeDecision(ctx, decision, known, who, summary, carriedRelease(bundle) !== undefined)
    : { intake: summary };
  if (taken === undefined) return takeBundle(ctx, bundle, who);
  const { intake, opened } = taken;
  let staging = false;
  try {
    const release = await openCarried(ctx, bundle, decision.releases, HOST_SUPPORT);
    if (release === undefined) return intake;
    staging = true;
    const staged = {
      ...intake,
      release: { sequence: release.manifest.sequence, digest: release.digest },
    };
    const voucher = { origin: "publisher" as const, publisher: decision.publisher };
    return await knownCommit(ctx.sql, async (tx) => {
      const { revision } = await lockInstanceRevision(tx);
      const held = await heldReleases(tx, ctx.secretsKey);
      const [installed] = await tx<{ release: string | null }[]>`
        SELECT release FROM conditions.instance_state`;
      const same = held.find(({ digest }) => digest === release.digest);
      // What is installed or staged already stays as it is.
      if (!same || (!same.staged && installed?.release !== release.digest)) {
        await storeRelease(tx, ctx.secretsKey, release, voucher, true);
      }
      if (opened) await writeIntakeReceipt(tx, opened, staged);
      else await recordIntake(tx, who, revision, staged);
      return staged;
    });
  } catch (err) {
    if (err instanceof CommitUnknown) {
      if (!opened) throw err;
      return { ...intake, stagingFailure: "unknown" };
    }
    const result: Intake = { ...intake };
    if (err instanceof UnsupportedRelease) result.unsupported = err.message;
    else if (!opened) throw err;
    else result.stagingFailure = staging ? "storage" : "invalid_content";
    // A failure to update the receipt cannot turn the withdrawal into a refusal.
    if (opened) await writeIntakeReceipt(ctx.sql, opened, result).catch(() => undefined);
    else if (who.request) {
      await knownCommit(ctx.sql, async (tx) => {
        const { revision } = await lockInstanceRevision(tx);
        await recordIntake(tx, who, revision, result);
      });
    }
    return result;
  }
}

function writeIntakeReceipt(
  sql: Parameters<typeof recordDecision>[0],
  opened: Decision,
  intake: Intake,
) {
  return recordDecision(sql, { ...opened, result: { blocked: intake.blocked, intake } }, opened);
}

/** A named check or upload also needs a receipt when nothing was withdrawn. */
async function recordIntake(
  sql: Parameters<typeof recordDecision>[0],
  who: Actor,
  baseRevision: number,
  intake: Intake,
) {
  if (who.request) {
    await recordDecision(sql, {
      ...who,
      action: "intake",
      baseRevision,
      outcome: "committed",
      review: {},
      result: { intake },
    });
  }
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
  summary: Intake,
  staging: boolean,
): Promise<{ intake: Intake; opened?: Decision } | undefined> {
  return knownCommit(ctx.sql, async (tx) => {
    const { revision } = await lockInstanceRevision(tx);
    if (who.request && (await findRequest(tx, who.request))) throw new RequestConflict();
    const stored = await storedTrust(tx);
    if (!isSameTrust(stored, known)) return undefined;
    const gone = listedReleases(stored).filter(
      ({ sequence, digest }) => decision.releases.get(sequence)?.digest !== digest,
    );
    await storeTrust(tx, decision.metadata);
    const withdrawn = await storeWithdrawals(tx, decision.withdrawn);
    const { blocked, ended } = await stopWithdrawn(tx, await readWithdrawals(tx));
    if (withdrawn.length + gone.length + blocked.length + ended === 0) {
      if (!staging) await recordIntake(tx, who, revision, summary);
      return { intake: summary };
    }
    const advanced = await advanceInstanceRevision(tx);
    const withdrawal = await recordDecision(tx, {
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
    const intake = {
      ...summary,
      withdrawn,
      blocked,
      decision: { id: withdrawal.id, revision: advanced },
    };
    // Staging may replace only the exact receipt committed with the withdrawal.
    const opened = await writeIntakeReceipt(
      tx,
      withdrawal,
      staging ? { ...intake, stagingFailure: "unknown" } : intake,
    );
    return { intake, opened };
  });
}

const isSameTrust = (a: readonly VerifiedMetadata[], b: readonly VerifiedMetadata[]): boolean =>
  a.length === b.length &&
  a.every(({ name, data }) => b.find((other) => other.name === name)?.data.equals(data));
