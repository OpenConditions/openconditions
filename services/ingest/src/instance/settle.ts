import { coreLog } from "@openconditions/core/server";
import { StaleRevisionError } from "@openconditions/storage";
import { activate } from "./activate.js";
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
import { readStandings, weighedFeeds } from "./consumers.js";
import { type Decision, recordDecision } from "./decisions.js";
import { type Blocker, type Prepared, prepare } from "./preview.js";

/**
 * Whether the image's release is the one to install: always the first time,
 * then only where the operator did not pin what is installed and the image
 * brings something newer. An older image leaves a newer release in place.
 */
function imageIsDue({ configuration, installed, held }: Basis, image: VouchedRelease): boolean {
  const { release, pinned } = configuration;
  // A restore can commit the pin before its bundle is available. Starting
  // the primary again must not pin the image in place of that release.
  if (pinned || release === image.digest) return false;
  if (release === null) return true;
  const known = held.find(({ digest }) => digest === release);
  const sequence = installed?.release.manifest.sequence ?? known?.sequence;
  if (sequence === undefined) return false;
  // Two builds of one sequence differ while it is worked on: the image that runs decides.
  return (
    image.manifest.sequence > sequence ||
    (image.manifest.sequence === sequence && known?.voucher.origin !== "publisher")
  );
}

/** The basis with what tells which feeds serve nothing, under the configuration as it stands. */
async function readDecisionBasis(ctx: InstanceContext): Promise<Basis> {
  const basis = await readBasis(ctx);
  return { ...basis, standings: await readStandings(ctx.sql, weighedFeeds(basis.configuration)) };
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
 * The primary's start: installs the release of its image where that is due, the
 * way an operator's update goes ({@link activate}): what it takes away first, then
 * only what fits the instance and runs here and in the other process. Then it
 * brings the standing configuration in line with this version of the service. An
 * image whose release cannot be installed, whatever is in its way, leaves the
 * instance on the one it has, and says why; what its terms take away is in force all
 * the same. Run again under the same image it changes nothing. It approves no feed.
 * Where somebody decides something meanwhile, that stands, and all of this starts over
 * from there.
 */
export async function settleInstance(ctx: InstanceContext): Promise<Decision | undefined> {
  for (;;) {
    try {
      return await settle(ctx);
    } catch (err) {
      if (!(err instanceof StaleRevisionError)) throw err;
    }
  }
}

async function settle(ctx: InstanceContext): Promise<Decision | undefined> {
  const image: VouchedRelease | undefined = ctx.image && {
    ...ctx.image,
    voucher: { origin: "image" },
  };
  let basis = await readDecisionBasis(ctx);
  const first = basis.configuration.release === null;
  const who = {
    actor: image ? `image:${image.manifest.sequence}` : "core:start",
    reason: first ? "first installation" : "start",
  };
  if (image && imageIsDue(basis, image)) {
    const settled = await installImage(ctx, basis, image, who);
    if (settled.installed) return settled.decision;
    if (settled.restricted !== undefined) {
      basis = await readDecisionBasis(ctx);
      assertNext(basis, settled.restricted);
    }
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

/** Puts the image's release in force, or says and records why it stays out. */
async function installImage(
  ctx: InstanceContext,
  basis: Basis,
  image: VouchedRelease,
  who: { actor: string; reason: string },
): Promise<
  | { installed: true; decision: Decision | undefined }
  | { installed: false; restricted: Decision | undefined }
> {
  const change: Change = { release: { digest: image.digest } };
  const { target, conflicts } = await imageView(image, basis.configuration);
  const prepared = target && prepare(ctx, basis, change, target);
  const release = prepared?.preview.release;
  const record = {
    ...who,
    action: "update",
    baseRevision: basis.revision.revision,
    review: { change, ...(release ? { release } : {}) },
  };
  const activated =
    target && prepared
      ? await activate(ctx, {
          basis,
          prepared,
          record,
          blockers: conflicts,
          self: "primary",
          again: async (accepted) => {
            const now = await readDecisionBasis(ctx);
            return { basis: now, prepared: prepare(ctx, now, change, target, { accepted }) };
          },
        })
      : { blockers: conflicts, restricted: undefined, stale: false };
  if ("decision" in activated) return { installed: true, decision: activated.decision };
  const { blockers, restricted, stale } = activated;
  const why = blockers.map(({ message, remedy }) => `${message}; ${remedy}`).join(". ");
  if (stale) throw new StaleRevisionError(why);
  const { sequence } = image.manifest;
  coreLog.error(`[ingest] release ${sequence} of this image is not installed: ${why}`);
  if (restricted === undefined) {
    await recordRefusal(ctx, image.digest, {
      ...record,
      result: { blockers, restricted: prepared?.preview.restricts ?? [] },
    });
  }
  return { installed: false, restricted };
}

/** Throws unless `basis` is the instance as `restricted` left it: whoever decided since goes first. */
function assertNext(basis: Basis, restricted: Decision): void {
  const { revision } = basis.revision;
  if (revision !== restricted.revision) {
    throw new StaleRevisionError(
      `the instance is at revision ${revision}, not ${restricted.revision}: it was decided on meanwhile`,
    );
  }
}

/**
 * Commits what a change takes away, then the rest of it, where the instance's release
 * and readers stay as they are. Throws {@link StaleRevisionError} where somebody
 * decided something in between, before the rest.
 */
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
  const restricted = await commitRestrictions(ctx.sql, basis, prepared, record, ctx.env);
  if (restricted === undefined) return commitPrepared(ctx, basis, prepared, record);
  const after = await readDecisionBasis(ctx);
  assertNext(after, restricted);
  const last = prepare(ctx, after, change, target, { accepted: prepared.accepted });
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
