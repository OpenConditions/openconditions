import {
  type IngestRole,
  type InstanceRecovery,
  readRecovery,
  type SecretsKey,
} from "@openconditions/core/server";
import { releaseContents } from "@openconditions/importer-contract";
import type { Catalog, CatalogFeed } from "@openconditions/ingest-framework";
import { type InstanceRevision, readInstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import { familyImporters, type RequestedFeed, selectionOf } from "../acquisition/selection.js";
import { readState, type StoredState } from "../acquisition/stored.js";
import { type ProcessHolder, readProcessHolders } from "../authority/lease.js";
import { type HeldCredentials, readHeld } from "../credentials/source.js";
import { slotOf } from "../domains.js";
import type { ImporterRunner } from "../importers/runner.js";
import { releaseCatalog } from "../releases/catalog.js";
import type { Release, ReleaseVoucher } from "../releases/release.js";
import {
  type ExecutionCache,
  type HeldRelease,
  heldReleases,
  readWithdrawals,
  storedRelease,
  storedTrust,
} from "../releases/store.js";
import type { VerifiedMetadata } from "../releases/trust.js";
import { type Configuration, readConfiguration } from "./configuration.js";
import type { FeedStanding } from "./consumers.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/** What every operation on the instance works with. */
export interface InstanceContext {
  sql: postgres.Sql;
  instanceId: string;
  secretsKey: SecretsKey;
  /** The release the image this runs from carries. */
  image: Release;
  cache: ExecutionCache;
  /** Tries readers out before anything depends on them. */
  importers: ImporterRunner;
  env: NodeJS.ProcessEnv;
  /** The transport beneath the egress guard for a login's requests; default undici's. */
  fetch?: typeof fetch;
  /** How long a process at work may take to try a release; overridden by tests. */
  preflightMs?: number;
}

/** A release that could be installed, with who vouches for it. */
export type VouchedRelease = Release & { voucher: ReleaseVoucher };

/** A release with its catalogue under the feeds the instance defines itself. */
export interface ReleaseView {
  release: VouchedRelease;
  catalog: Catalog;
}

/** A state some reader keeps of a source, which whoever reads it next has to understand. */
export interface KeptState {
  sourceId: string;
  version: number;
  asOf: Date;
}

/** Everything a decision rests on, read at one revision. */
export interface Basis {
  revision: InstanceRevision;
  configuration: Configuration;
  stored: StoredState;
  /** The installed release; undefined before the first, and where this service cannot run it. */
  installed: ReleaseView | undefined;
  /** Why the installed release cannot be read here. */
  unreadable?: string;
  held: readonly HeldRelease[];
  /** Digests taken back, with why. */
  withdrawals: ReadonlyMap<string, string>;
  trust: readonly VerifiedMetadata[];
  kept: readonly KeptState[];
  /**
   * What is stored and granted of the feeds a change decides the use of; read
   * for the decision, and absent where none is made.
   */
  standings?: ReadonlyMap<string, FeedStanding>;
  /** What is held for provider accounts, each value still sealed. */
  credentials: HeldCredentials;
  roles: ReadonlyMap<IngestRole, ProcessHolder>;
  /** Set where the installation was restored from a setup export. */
  recovery?: InstanceRecovery;
}

const IMAGE: ReleaseVoucher = { origin: "image" };

/** The image's own release, or one the instance holds; throws when it is neither. */
export async function resolveRelease(
  ctx: InstanceContext,
  digest: string,
  sql: Sql = ctx.sql,
): Promise<VouchedRelease> {
  if (digest === ctx.image.digest) return { ...ctx.image, voucher: IMAGE };
  const { held, ...release } = await storedRelease(
    sql,
    ctx.secretsKey,
    digest,
    ctx.cache,
    ctx.image,
  );
  return { ...release, voucher: held.voucher };
}

export const viewOf = async (
  release: VouchedRelease,
  configuration: Pick<Configuration, "local">,
): Promise<ReleaseView> => ({
  release,
  catalog: await releaseCatalog(release, [...configuration.local.values()]),
});

/**
 * Reads the basis of a decision in one snapshot. Who commits on it checks that
 * the revision is still the same, which everything here moves with but the
 * states and the roles.
 */
export async function readBasis(ctx: InstanceContext): Promise<Basis> {
  const facts = await ctx.sql.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async (tx) => ({
    recovery: await readRecovery(tx),
    revision: await readInstanceRevision(tx),
    configuration: await readConfiguration(tx),
    stored: await readState(tx),
    held: await heldReleases(tx, ctx.secretsKey),
    withdrawals: await readWithdrawals(tx),
    trust: await storedTrust(tx),
    kept: await readKeptStates(tx),
    credentials: await readHeld(tx),
    roles: await readProcessHolders(tx),
  }));
  const { release } = facts.configuration;
  if (release === null) return { ...facts, installed: undefined };
  try {
    const installed = await viewOf(await resolveRelease(ctx, release), facts.configuration);
    return { ...facts, installed };
  } catch (err) {
    return { ...facts, installed: undefined, unreadable: (err as Error).message };
  }
}

export async function readKeptStates(sql: Sql): Promise<KeptState[]> {
  const rows = await sql<{ source_id: string; version: number; as_of: Date }[]>`
    SELECT source_id, version, as_of FROM conditions.importer_checkpoint ORDER BY source_id`;
  return rows.map(({ source_id, version, as_of }) => ({
    sourceId: source_id,
    version,
    asOf: as_of,
  }));
}

/**
 * Whether a feed rests on something its publisher took back: the release
 * itself, an importer of its family, or the file that defines it.
 */
export function withdrawnFrom(
  { manifest, digest }: Pick<Release, "manifest" | "digest">,
  withdrawals: ReadonlyMap<string, string>,
): (feed: CatalogFeed) => boolean {
  if (withdrawals.size === 0) return () => false;
  if (withdrawals.has(digest)) return () => true;
  const families = new Set(
    manifest.artifacts.filter((a) => withdrawals.has(a.digest)).map(({ family }) => family),
  );
  const files = new Set(
    releaseContents(manifest)
      .filter((content) => withdrawals.has(content.digest))
      .map(({ path }) => path),
  );
  return (feed) =>
    families.has(`${feed.domain}/${slotOf(feed).family}`) ||
    files.has(`feeds/${feed.domain}/${feed.region}.jsonc`) ||
    (feed.catalog !== undefined && files.has(`snapshots/${feed.catalog.resolver}.json`));
}

/** The selection one release comes to under a configuration. */
export function selectUnder(
  ctx: Pick<InstanceContext, "instanceId" | "env" | "secretsKey">,
  role: IngestRole,
  view: ReleaseView,
  configuration: Configuration,
  basis: Pick<Basis, "stored" | "withdrawals" | "credentials" | "recovery">,
  options: {
    accepted?: ReadonlyMap<string, RequestedFeed>;
    /** Decides anew which feeds serve nothing; absent, what was committed of it stands. */
    unused?: (feed: CatalogFeed) => boolean;
  } = {},
) {
  const { accepted, unused } = options;
  return selectionOf({
    role,
    instanceId: ctx.instanceId,
    env: ctx.env,
    configuration,
    catalog: view.catalog,
    importers: familyImporters(view.release.manifest),
    stored: basis.stored,
    withdrawn: withdrawnFrom(view.release, basis.withdrawals),
    unused: unused ?? (({ id }) => basis.stored.approvals.get(id)?.blocked === "unused"),
    recovering: basis.recovery?.resumedAt === null,
    keeper: ctx,
    held: basis.credentials,
    ...(accepted ? { accepted } : {}),
  });
}
