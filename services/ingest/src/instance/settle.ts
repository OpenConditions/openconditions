import { coreLog } from "@openconditions/core/server";
import { StaleRevisionError } from "@openconditions/storage";
import {
  type Basis,
  type InstanceContext,
  type ReleaseView,
  readBasis,
  UnusableCatalog,
  type VouchedRelease,
  viewOf,
  wayOut,
} from "./basis.js";
import { type CommitRecord, commitPrepared, commitRestrictions } from "./commit.js";
import type { Change } from "./configuration.js";
import { readStandings } from "./consumers.js";
import { type Decision, recordDecision } from "./decisions.js";
import { type Blocker, type Prepared, prepare } from "./preview.js";

/**
 * Whether the image's release is the one to install: always the first time,
 * then only where the operator did not pin what is installed and the image
 * brings something newer. An older image leaves a newer release in place.
 */
function imageIsDue({ configuration, installed, held }: Basis, image: VouchedRelease): boolean {
  const { release, pinned } = configuration;
  if (release === null) return true;
  if (release === image.digest || pinned) return false;
  const known = held.find(({ digest }) => digest === release);
  const sequence = installed?.release.manifest.sequence ?? known?.sequence ?? 0;
  // Two builds of one sequence differ while it is worked on: the image that runs decides.
  return (
    image.manifest.sequence > sequence ||
    (image.manifest.sequence === sequence && known?.voucher.origin !== "publisher")
  );
}

/** The basis with what tells which feeds serve nothing, under the configuration as it stands. */
async function readDecisionBasis(ctx: InstanceContext): Promise<Basis> {
  const basis = await readBasis(ctx);
  return { ...basis, standings: await readStandings(ctx.sql, basis.configuration) };
}

/** Why an image's release cannot be put together under the feeds the instance defines itself. */
const conflictsOf = ({ why, feeds }: UnusableCatalog, sequence: number): Blocker[] => {
  const message = `release ${sequence} does not go with what this instance has: ${why}`;
  return feeds.length === 0
    ? [{ code: "catalogue", message, remedy: "start an image whose release can be read" }]
    : feeds.map((feed) => ({ code: "catalogue", feed, message, remedy: wayOut([feed]) }));
};

/**
 * An image's release under the instance's configuration. Where a definition of the
 * instance's own is in its way, it is read without that, for what its terms say
 * of the other feeds, and is not to be installed.
 */
async function imageView(
  image: VouchedRelease,
  { local }: Basis["configuration"],
): Promise<{ target?: ReleaseView; conflicts: Blocker[] }> {
  try {
    return { target: await viewOf(image, { local }), conflicts: [] };
  } catch (err) {
    if (!(err instanceof UnusableCatalog)) throw err;
    const conflicts = conflictsOf(err, image.manifest.sequence);
    if (err.feeds.length === 0) return { conflicts };
    const others = new Map([...local].filter(([id]) => !err.feeds.includes(id)));
    return { target: await viewOf(image, { local: others }), conflicts };
  }
}

/**
 * The primary's start: installs the release of its image where that is due,
 * by the same preview and rules as an operator's update, and brings the
 * standing configuration in line with this version of the service. What is
 * taken away by either is committed first. An image whose release cannot be
 * installed, whatever is in its way, leaves the instance on the one it has, and
 * says why; what its terms take away is in force all the same. Run again
 * under the same image it changes nothing. It approves no feed.
 */
export async function settleInstance(ctx: InstanceContext): Promise<Decision | undefined> {
  try {
    return await settle(ctx);
  } catch (err) {
    // An operator's command came in between: what it decided is part of what is settled.
    if (err instanceof StaleRevisionError) return settleInstance(ctx);
    throw err;
  }
}

async function settle(ctx: InstanceContext): Promise<Decision | undefined> {
  const image: VouchedRelease = { ...ctx.image, voucher: { origin: "image" } };
  let basis = await readDecisionBasis(ctx);
  const { digest } = image;
  const { sequence } = image.manifest;
  const first = basis.configuration.release === null;
  const who = { actor: `image:${sequence}`, reason: first ? "first installation" : "start" };
  if (imageIsDue(basis, image)) {
    const change: Change = { release: { digest } };
    const { target, conflicts } = await imageView(image, basis.configuration);
    const prepared = target && prepare(ctx, basis, change, target);
    const blockers = [...conflicts, ...(prepared?.preview.blockers ?? [])];
    if (target && prepared && blockers.length === 0) {
      return commitChange(ctx, basis, prepared, target, change, "update", who);
    }
    const why = blockers.map(({ message, remedy }) => `${message}; ${remedy}`);
    coreLog.error(`[ingest] release ${sequence} of this image is not installed: ${why.join(". ")}`);
    const release = prepared?.preview.release;
    const record = {
      ...who,
      action: "update",
      baseRevision: basis.revision.revision,
      review: { change, ...(release ? { release } : {}) },
      result: { blockers, restricted: prepared?.preview.restricts ?? [] },
    };
    const restricted = prepared && (await commitRestrictions(ctx.sql, basis, prepared, record));
    if (restricted !== undefined) basis = await readDecisionBasis(ctx);
    else await recordRefusal(ctx, digest, record);
  }
  const { installed } = basis;
  if (installed === undefined) {
    if (basis.unreadable !== undefined) {
      coreLog.error(`[ingest] the installed release cannot be read: ${basis.unreadable}`);
    }
    return undefined;
  }
  const standing = prepare(ctx, basis, {}, installed);
  return commitChange(ctx, basis, standing, installed, {}, "start", who);
}

/** Commits what a change takes away, then the rest of it, without a process being asked. */
export async function commitChange(
  ctx: InstanceContext,
  basis: Basis,
  prepared: Prepared,
  target: ReleaseView,
  change: Change,
  action: string,
  who: { actor: string; reason: string },
): Promise<Decision | undefined> {
  const { restricts, release } = prepared.preview;
  const record = {
    ...who,
    action,
    baseRevision: basis.revision.revision,
    review: { change, ...(release ? { release } : {}) },
    result: { restricted: restricts },
  };
  const restricted = await commitRestrictions(ctx.sql, basis, prepared, record);
  const after = restricted === undefined ? basis : await readDecisionBasis(ctx);
  const last =
    restricted === undefined
      ? prepared
      : prepare(ctx, after, change, target, { accepted: prepared.accepted });
  return commitPrepared(ctx, after, last, record, restricted);
}

/** Notes once that an image's release stayed out for a reason, not at every start. */
async function recordRefusal(
  { sql }: InstanceContext,
  image: string,
  record: CommitRecord,
): Promise<void> {
  const [known] = await sql`
    SELECT 1 FROM conditions.instance_decision
     WHERE action = ${record.action} AND actor = ${record.actor} AND outcome <> 'committed'
       AND review #>> '{change,release,digest}' = ${image}
       AND result -> 'blockers' = ${sql.json(record.result["blockers"] as never)}::jsonb`;
  if (known === undefined) await recordDecision(sql, { ...record, outcome: "refused" });
}
