import {
  type IngestRole,
  type InstanceRecovery,
  readRecovery,
  type SecretsKey,
} from "@openconditions/core/server";
import { UnsupportedRelease } from "@openconditions/importer-contract";
import {
  type Catalog,
  type CatalogFeed,
  InvalidCatalog,
  type LocalFeed,
} from "@openconditions/ingest-framework";
import { type InstanceRevision, readInstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import { familyImporters, type RequestedFeed, selectionOf } from "../acquisition/selection.js";
import { readState, type StoredState } from "../acquisition/stored.js";
import { type ProcessHolder, readProcessHolders } from "../authority/lease.js";
import { type HeldCredentials, readHeld } from "../credentials/source.js";
import type { ImporterRunner } from "../importers/runner.js";
import { SOURCE_SCOPE } from "../pipeline/checkpoint.js";
import { releaseCatalog } from "../releases/catalog.js";
import { dependenciesOf } from "../releases/dependencies.js";
import type { Release, ReleaseVoucher } from "../releases/release.js";
import {
  type ExecutionCache,
  type HeldRelease,
  heldReleases,
  readWithdrawals,
  storedLocator,
  storedRelease,
  storedTrust,
  UnknownRelease,
} from "../releases/store.js";
import type { VerifiedMetadata } from "../releases/trust.js";
import { type Configuration, InvalidChange, readConfiguration } from "./configuration.js";
import type { FeedStanding } from "./consumers.js";
import { type Inventory, retainedInventory } from "./material.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/** What every operation on the instance works with. */
export interface InstanceContext {
  sql: postgres.Sql;
  instanceId: string;
  secretsKey: SecretsKey;
  /** The release the image this runs from carries. */
  image?: Release;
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
  slot: string;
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
  /** Read with the revision only for a single explicit retained-use review. */
  inventory?: Inventory;
  /** What is held for provider accounts, each value still sealed. */
  credentials: HeldCredentials;
  roles: ReadonlyMap<IngestRole, ProcessHolder>;
  /** Set where the installation was restored from a setup export. */
  recovery?: InstanceRecovery;
  recoverySequence?: number;
}

/** Before installation, a process can only use a release its own image carries. */
export function requireImage(
  { image }: Pick<InstanceContext, "image">,
  why?: string,
): VouchedRelease {
  if (!image)
    throw new Error(
      why ?? "no importer release is installed or bundled: import and apply a release",
    );
  return { ...image, voucher: { origin: "image" } };
}

/** The image's own release, or one the instance holds; throws {@link InvalidChange} when it is neither. */
export async function resolveRelease(
  ctx: Pick<InstanceContext, "image" | "sql" | "secretsKey" | "cache">,
  digest: string,
  source: "candidate" | "stored" = "candidate",
): Promise<VouchedRelease> {
  if (digest === ctx.image?.digest) {
    // The local manifest vouches for this digest even if its database seal needs repair.
    const image = requireImage(ctx);
    return source === "candidate" ? image : { ...image, locate: storedLocator(ctx.sql, ctx.cache) };
  }
  try {
    const { held, ...release } = await storedRelease(ctx.sql, ctx.secretsKey, digest, ctx.cache);
    return { ...release, voucher: held.voucher };
  } catch (err) {
    const asked = err instanceof UnknownRelease || err instanceof UnsupportedRelease;
    throw asked ? new InvalidChange(err.message) : err;
  }
}

/** A release's catalogue cannot be put together under the feeds the instance defines itself. */
export class UnusableCatalog extends InvalidChange {
  constructor(
    readonly why: string,
    /** The definitions of one's own that are in its way; none where the release itself is unusable. */
    readonly feeds: readonly string[],
  ) {
    super(feeds.length > 0 ? `${why}; ${wayOut(feeds)}` : why);
  }
}

/** How an operator gets a definition of their own out of a release's way. */
export const wayOut = (feeds: readonly string[]): string =>
  `define ${feeds.join(", ")} within that, or take the definition back with ${feeds
    .map((id) => `--undefine ${id}`)
    .join(" ")}`;

/** A release with its catalogue; throws {@link UnusableCatalog} where the two do not go together. */
export async function viewOf(
  release: VouchedRelease,
  { local }: Pick<Configuration, "local">,
): Promise<ReleaseView> {
  const catalogWith = (own: readonly LocalFeed[]) => releaseCatalog(release, own);
  try {
    return { release, catalog: await catalogWith([...local.values()]) };
  } catch (err) {
    if (!(err instanceof InvalidCatalog)) throw err;
    const fits = (own: readonly LocalFeed[]) =>
      catalogWith(own).then(
        () => true,
        () => false,
      );
    const alone: string[] = [];
    if (await fits([])) {
      for (const [id, feed] of local) if (!(await fits([feed]))) alone.push(id);
      // Each goes with the release, and not with the others.
      if (alone.length === 0) alone.push(...local.keys());
    }
    throw new UnusableCatalog(err.message.replace(/\s*\n\s*/g, " "), alone);
  }
}

/**
 * Reads the basis of a decision in one snapshot. Who commits on it checks that
 * the revision is still the same, which everything here moves with but the
 * states and the roles.
 */
export async function readBasis(ctx: InstanceContext, retained?: string): Promise<Basis> {
  const { pin, ...facts } = await ctx.sql.begin(
    "ISOLATION LEVEL REPEATABLE READ READ ONLY",
    async (tx) => {
      const configuration = await readConfiguration(tx);
      const [restore] =
        configuration.release === null && configuration.pinned
          ? await tx<{ pin: { digest: string; sequence: number } | null }[]>`
          SELECT report -> 'pin' AS pin FROM conditions.instance_recovery WHERE resumed_at IS NULL`
          : [];
      return {
        configuration,
        pin: restore?.pin,
        ...(restore?.pin ? { recoverySequence: restore.pin.sequence } : {}),
        recovery: await readRecovery(tx),
        revision: await readInstanceRevision(tx),
        stored: await readState(tx),
        ...(retained ? { inventory: await retainedInventory(tx, retained) } : {}),
        held: await heldReleases(tx, ctx.secretsKey),
        withdrawals: await readWithdrawals(tx),
        trust: await storedTrust(tx),
        kept: await readKeptStates(tx),
        credentials: await readHeld(tx),
        roles: await readProcessHolders(tx),
      };
    },
  );
  const { release } = facts.configuration;
  // Whoever works by the instance from here on runs nothing of what was taken back.
  ctx.importers.refuse(facts.withdrawals.keys());
  if (release === null) {
    if (!facts.configuration.pinned) return { ...facts, installed: undefined };
    const target = pin ? ` ${pin.sequence} (${pin.digest})` : "";
    return {
      ...facts,
      installed: undefined,
      unreadable: `pinned release${target} was not installed: import and apply it or choose a replacement`,
    };
  }
  try {
    const installed = await viewOf(
      await resolveRelease(ctx, release, "stored"),
      facts.configuration,
    );
    if (withdrawnFrom(installed, facts.withdrawals).whole) ctx.importers.refuse([release]);
    return { ...facts, installed };
  } catch (err) {
    return { ...facts, installed: undefined, unreadable: (err as Error).message };
  }
}

export async function readKeptStates(sql: Sql): Promise<KeptState[]> {
  const rows = await sql<{ source_id: string; slot: string; version: number; as_of: Date }[]>`
    SELECT source_id, slot, version, as_of FROM conditions.importer_checkpoint
    WHERE scope = ${SOURCE_SCOPE} ORDER BY source_id`;
  return rows.map(({ source_id, slot, version, as_of }) => ({
    slot,
    sourceId: source_id,
    version,
    asOf: as_of,
  }));
}

/** What a withdrawal leaves of a release. */
export interface Withdrawn {
  /** Whether nothing of it is to be used any more, its importers included. */
  whole: boolean;
  /** Whether a feed rests on something that was taken back. */
  feed: (feed: CatalogFeed) => boolean;
}

/** The same dependencies decide adoption and withdrawal, including when a CLI cannot open the catalogue. */
export function withdrawnFrom(
  view: ReleaseView,
  withdrawals: ReadonlyMap<string, string>,
): Withdrawn {
  if (!withdrawals.size) return { whole: false, feed: () => false };
  const dependencies = dependenciesOf(view);
  const whole = dependencies.shared.some((digest) => withdrawals.has(digest));
  return {
    whole,
    feed: ({ id }) =>
      whole || !!dependencies.consumers[id]?.some((digest) => withdrawals.has(digest)),
  };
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
    withdrawn: withdrawnFrom(view, basis.withdrawals).feed,
    unused: unused ?? (({ id }) => basis.stored.approvals.get(id)?.blocked === "unused"),
    recovering: basis.recovery?.resumedAt === null,
    keeper: ctx,
    held: basis.credentials,
    ...(accepted ? { accepted } : {}),
  });
}
