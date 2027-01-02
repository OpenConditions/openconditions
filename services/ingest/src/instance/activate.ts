import { randomUUID } from "node:crypto";
import type { IngestRole } from "@openconditions/core/server";
import { lockInstanceRevision, StaleRevisionError } from "@openconditions/storage";
import type postgres from "postgres";
import { CommitUnknown } from "../authority/known-commit.js";
import { lockStorage } from "../capacity/reservations.js";
import { storeRelease } from "../releases/store.js";
import { withCapacity } from "./admission.js";
import type { Basis, InstanceContext, ReleaseView } from "./basis.js";
import { type CommitRecord, commitPrepared, commitRestrictions } from "./commit.js";
import { type CredentialHosts, unacceptedHosts } from "./credential-hosts.js";
import { type Decision, recordDecision } from "./decisions.js";
import {
  type CheckedOwners,
  checkRole,
  checksFor,
  preflightRoles,
  tryRelease,
} from "./preflight.js";
import type { Blocker, Prepared, Preview } from "./preview.js";

/** What an operator accepts of a change besides the change itself. */
export interface Acceptance {
  /**
   * Accepts readers that come from outside the image: whose, and each by its digest.
   * A release that brings any is refused without all of them.
   */
  code?: { publisher: string; digests: readonly string[] } | undefined;
  /**
   * Accepts that nobody can tell whether there is room for what the change adds.
   * The record of the decision says what was accepted by it.
   */
  uncertainCost?: true | undefined;
  /** Accepts that a definition of the instance's own sends the credentials of an account to these hosts. */
  credentialHosts?: CredentialHosts | undefined;
}

/** A change about to be put in force, whoever asked for it. */
export interface Activation {
  basis: Basis;
  prepared: Prepared;
  record: Omit<CommitRecord, "result">;
  accepts?: Acceptance;
  /** What stands in its way besides what its preview names. */
  blockers?: readonly Blocker[];
  /** Works it out again over the instance as it is once what it takes away is in force. */
  again: (accepted: ReadonlySet<string>) => Promise<{ basis: Basis; prepared: Prepared }>;
  /** The role of the process that asks, where it is one: it tries the readers itself and answers nobody. */
  self?: IngestRole;
}

/** What came of it: a decision in force, absent where there was nothing to change, or why it is not. */
export type Activated =
  | { decision: Decision | undefined }
  | {
      blockers: readonly Blocker[];
      /** What of it is in force all the same: what it takes away. */
      restricted: Decision | undefined;
      /** Somebody else decided in between, and nothing is wrong with the change itself. */
      stale: boolean;
    };

/** Stands in the record of what was taken away while the rest of its change is being tried. */
const UNDECIDED: Blocker = {
  code: "undecided",
  message: "the rest of it was not decided: it was being tried, or whoever asked for it stopped",
  remedy:
    "check the decision again. If the owner stopped, use instance interrupt with the preview token",
};

/**
 * The one way a change comes into force, an operator's as well as the release of
 * a newer image. What it takes away is committed first and stays. Then it has to
 * fit what the operator declared, and the readers it brings are tried here and by
 * every process at work; only then the rest is committed at once, and only
 * on the instance as it was decided on. Whatever stands in the way leaves the
 * instance working as it did, without what was taken away. Throws only where nothing
 * was done, or nobody can say whether it was ({@link CommitUnknown}).
 */
export async function activate(ctx: InstanceContext, change: Activation): Promise<Activated> {
  const { basis, prepared, accepts = {} } = change;
  const { preview } = prepared;
  const refusal = (blockers: readonly Blocker[]) => ({ blockers, restricted: preview.restricts });
  const restricted = await commitRestrictions(
    ctx.sql,
    basis,
    prepared,
    {
      ...change.record,
      result: refusal([...(change.blockers ?? []), ...preview.blockers, UNDECIDED]),
    },
    ctx.env,
  );
  const refuse = async (blockers: readonly Blocker[], stale = false): Promise<Activated> => ({
    blockers,
    restricted:
      restricted &&
      (await recordDecision(ctx.sql, { ...restricted, result: refusal(blockers) }, restricted)),
    stale,
  });
  try {
    const { blockers, capacity, digest } = await withCapacity(ctx, prepared);
    const uncertain = capacity?.uncertain ?? [];
    const open = [
      ...(change.blockers ?? []),
      ...blockers,
      ...unapprovedCode(preview, accepts.code),
      ...unacceptedHosts(preview, accepts.credentialHosts),
      // Even a new warning between validation and admission needs its own consent.
      ...(accepts.uncertainCost && change.record.preview === digest
        ? []
        : uncertain.map(unacceptedCost)),
    ];
    if (open.length > 0) return await refuse(open);
    const trial = await tryOut(ctx, prepared, change.self);
    if (trial.owners && change.self) {
      const holder = basis.roles.get(change.self);
      trial.owners = new Map([
        ...trial.owners,
        [change.self, holder?.live ? holder.incarnation : undefined],
      ]);
    }
    if (trial.blockers.length > 0) return await refuse(trial.blockers);
    const last =
      restricted === undefined ? { basis, prepared } : await change.again(prepared.accepted);
    // What was taken away moved the instance on by itself, and by nothing else.
    if (last.basis.revision.revision !== (restricted ?? basis.revision).revision) {
      throw new StaleRevisionError(
        "the instance changed while the change was being tried: preview the change again",
      );
    }
    // Applying restrictions can change which review is required. Never substitute
    // it for the one the operator saw, or enlarge the scope after preflight.
    if (last.prepared.next.restoring?.review !== prepared.next.restoring?.review) {
      throw new StaleRevisionError("the retained review changed: preview the change again");
    }
    if (last.prepared.preview.blockers.length) return await refuse(last.prepared.preview.blockers);
    const unapproved = [
      ...unapprovedCode(last.prepared.preview, accepts.code),
      ...unacceptedHosts(last.prepared.preview, accepts.credentialHosts),
    ];
    if (unapproved.length) return await refuse(unapproved);
    const result = {
      waiting: trial.waiting,
      restricted: preview.restricts,
      ...(accepts.code ? { code: accepts.code } : {}),
      ...(accepts.credentialHosts ? { credentialHosts: accepts.credentialHosts } : {}),
      ...(uncertain.length > 0 ? { uncertainCost: uncertain } : {}),
    };
    const record = { ...change.record, result };
    const decided = basis.inventory ? { ...last.basis, inventory: basis.inventory } : last.basis;
    return {
      decision: await commitPrepared(
        ctx,
        decided,
        last.prepared,
        record,
        restricted,
        trial.owners,
        capacityGuard(ctx, prepared, { capacity, digest }),
      ),
    };
  } catch (err) {
    // It may be in force: nobody is told that it is not.
    if (err instanceof CommitUnknown) throw err;
    // Whoever decided in between goes first. What was taken away above stays taken away.
    return refuse([failure(err)], err instanceof StaleRevisionError);
  }
}

/** Preflight can take minutes. Include claims and publications since the preview. */
export function capacityGuard(
  ctx: InstanceContext,
  prepared: Prepared,
  { capacity, digest }: { capacity: Preview["capacity"]; digest: string },
) {
  return async (tx: postgres.TransactionSql) => {
    if (!capacity?.feeds.length) return;
    await lockStorage(tx);
    const current = await withCapacity({ sql: tx, env: ctx.env }, prepared);
    const over = current.blockers.find(({ code }) => code === "over_capacity");
    if (over || current.digest !== digest)
      throw new StaleRevisionError(over?.message ?? "storage costs changed during preflight");
  };
}

/** What a change may cost, while nobody took it upon themselves. */
const unacceptedCost = (message: string): Blocker => ({
  code: "uncertain_cost",
  message,
  remedy:
    "start with fewer feeds or outputs and look at the costs after a day, or accept that nobody can tell",
});

/** What kept a change out that nobody foresaw. */
const failure = (err: unknown): Blocker => ({
  code: "preflight",
  message: err instanceof Error ? err.message : String(err),
  remedy: "preview the change again",
});

interface Trial {
  owners?: CheckedOwners;
  blockers: Blocker[];
  /** The roles no process holds now, which try the readers themselves once one does. */
  waiting: readonly string[];
}

/** Tries the readers a change brings: here first, then in every process that would run them. */
export async function tryOut(
  ctx: InstanceContext,
  prepared: Prepared,
  self: IngestRole | undefined,
): Promise<Trial> {
  const { preview, target } = prepared;
  const families = preview.preflight;
  const replacement = preview.release !== undefined;
  const every = [...new Set([...families.primary, ...families.heavy])].sort();
  if (!replacement && every.length === 0) return { blockers: [], waiting: [] };
  const checks = checksFor(prepared);
  const own =
    (await checkRole(ctx.sql, target.release, checks.primary)) ??
    (await checkRole(ctx.sql, target.release, checks.heavy)) ??
    (await tryRelease(ctx.importers, target.release, every));
  if (own !== undefined) {
    return {
      blockers: [
        {
          code: "preflight",
          message: own,
          remedy: "install another release, or pause the feeds that need this importer",
        },
      ],
      waiting: [],
    };
  }
  const release = await holdRelease(ctx, target);
  const { problems, waiting, owners } = await preflightRoles(
    ctx.sql,
    { id: randomUUID(), release, checks, replacement, ...(self ? { except: self } : {}) },
    ctx.preflightMs,
  );
  return {
    blockers: problems.map(({ role, problem }) => ({
      code: "preflight",
      message: `the ${role} process cannot take it up: ${problem}`,
      remedy: `pause the feeds the ${role} process polls with these importers, or stop that process`,
    })),
    waiting,
    owners,
  };
}

/** Stores a release other processes are to try, where only the image of this one has it. */
async function holdRelease(ctx: InstanceContext, { release }: ReleaseView): Promise<string> {
  await ctx.sql.begin(async (tx) => {
    await lockInstanceRevision(tx);
    const [held] = await tx`
      SELECT 1 FROM conditions.importer_release WHERE digest = ${release.digest}`;
    if (held === undefined) {
      await storeRelease(tx, ctx.secretsKey, release, release.voucher, false);
    }
  });
  return release.digest;
}

/** The readers from outside the image that a request does not accept by publisher and digest. */
function unapprovedCode({ release }: Preview, accepted: Acceptance["code"]): Blocker[] {
  if (release === undefined || release.code.length === 0) return [];
  const { publisher = "" } = release.to;
  const digests = new Set(accepted?.publisher === publisher ? accepted.digests : []);
  const open = release.code.filter(({ digest }) => !digests.has(digest));
  return open.length === 0
    ? []
    : [
        {
          code: "code_approval",
          message: `it brings importers of ${publisher} from outside the image: ${open
            .map(({ family, digest }) => `${family} ${digest.slice(0, 12)}`)
            .join(", ")}`,
          remedy: "approve the publisher and each digest the preview names",
        },
      ];
}
