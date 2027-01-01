import { coreLog } from "@openconditions/core/server";
import {
  type Basis,
  type InstanceContext,
  type ReleaseView,
  readBasis,
  type VouchedRelease,
  viewOf,
} from "./basis.js";
import { commitPrepared, commitRestrictions } from "./commit.js";
import type { Change } from "./configuration.js";
import { readStandings } from "./consumers.js";
import { type Decision, recordDecision } from "./decisions.js";
import { type Prepared, prepare } from "./preview.js";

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

/**
 * The primary's start: installs the release of its image where that is due,
 * by the same preview and rules as an operator's update, and brings the
 * standing configuration in line with this version of the service. What is
 * taken away by either is committed first. An image whose release cannot be
 * installed leaves the instance on the one it has, and says why. Run again
 * under the same image it changes nothing. It approves no feed.
 */
export async function settleInstance(ctx: InstanceContext): Promise<Decision | undefined> {
  const image: VouchedRelease = { ...ctx.image, voucher: { origin: "image" } };
  const basis = await readDecisionBasis(ctx);
  const { sequence } = image.manifest;
  const first = basis.configuration.release === null;
  const who = { actor: `image:${sequence}`, reason: first ? "first installation" : "start" };
  if (imageIsDue(basis, image)) {
    const change: Change = { release: { digest: image.digest } };
    const target = await viewOf(image, basis.configuration);
    const prepared = prepare(ctx, basis, change, target);
    const { blockers } = prepared.preview;
    if (blockers.length === 0)
      return commitChange(ctx, basis, prepared, target, change, "update", who);
    const why = blockers.map(({ message, remedy }) => `${message}; ${remedy}`);
    coreLog.error(`[ingest] release ${sequence} of this image is not installed: ${why.join(". ")}`);
    await recordRefusal(ctx, basis, prepared, who);
  }
  const { installed } = basis;
  if (installed === undefined) {
    coreLog.error(`[ingest] the installed release cannot be read: ${basis.unreadable}`);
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

/** Notes once that an image's release stayed out, not at every start. */
async function recordRefusal(
  ctx: InstanceContext,
  basis: Basis,
  { preview }: Prepared,
  who: { actor: string; reason: string },
): Promise<void> {
  const [known] = await ctx.sql`
    SELECT 1 FROM conditions.instance_decision WHERE preview = ${preview.digest}`;
  if (known !== undefined) return;
  await recordDecision(ctx.sql, {
    ...who,
    action: "update",
    baseRevision: basis.revision.revision,
    preview: preview.digest,
    outcome: "refused",
    review: { change: preview.change, release: preview.release },
    result: { blockers: preview.blockers },
  });
}
