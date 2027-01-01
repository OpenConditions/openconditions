import { coreLog, type IngestRole } from "@openconditions/core/server";
import type { InstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import type { Adoption, RoleOwner } from "../authority/lease.js";
import { type InstanceContext, resolveRelease } from "./basis.js";
import { answerPreflight, openPreflights, tryRelease } from "./preflight.js";
import { type RoleView, readRoleView } from "./view.js";

/** Which of the feeds a process works for it may not work for any more, whatever replaces them. */
async function endedFeeds(
  sql: postgres.Sql,
  role: IngestRole,
  feeds: readonly string[],
): Promise<string[]> {
  if (feeds.length === 0) return [];
  const rows = await sql<{ source_id: string }[]>`
    SELECT source_id FROM conditions.source_approval
     WHERE review IS NOT NULL AND blocked IS NULL AND delegated = (${role} = 'heavy')
       AND source_id = ANY(${[...feeds]}::text[])`;
  const standing = new Set(rows.map(({ source_id }) => source_id));
  return feeds.filter((id) => !standing.has(id));
}

export interface AdoptionDeps {
  ctx: InstanceContext;
  role: IngestRole;
  /** The view the process starts from. */
  initial: RoleView;
  /** The feeds it polls now. */
  polled: () => readonly string[];
  /** Ends the work of feeds that ended, before anything else of a revision is looked at. */
  retire: (ids: readonly string[], why: string) => void;
  /** Moves the process over to another view. */
  take: (view: RoleView) => void;
  /** What a withdrawn use leaves to clean up; run again while a later withdrawal comes in. */
  onRestricted: () => void;
  /** Says what this process acts on from now on. */
  adopted: (adoption: Adoption) => void;
}

const adoptionOf = ({ revision, release, report }: RoleView): Adoption => ({
  revision: revision.revision,
  release: release.digest,
  report,
});

/**
 * Follows the instance's revision, which every lease renewal reads back: a
 * change made while the process runs, by an operator's command or another
 * process, takes effect here without a restart or a signal. The database
 * refuses outdated work either way. Work that was taken away ends first, so a
 * release that cannot be read holds no withdrawal up; then the process moves over
 * to what is committed, and only then says that it has. A revision that
 * could not be followed is followed when it is told again, which each renewal does.
 */
export function createAdoption(deps: AdoptionDeps): (to: InstanceRevision) => Promise<void> {
  const { ctx, role } = deps;
  let restricted = deps.initial.revision.restrictedRevision;
  let last: number | undefined;
  let following: Promise<void> = Promise.resolve();
  const follow = async (to: InstanceRevision) => {
    const ended = await endedFeeds(ctx.sql, role, deps.polled());
    if (ended.length > 0) {
      coreLog.warn(`[ingest] revision ${to.revision}: no longer polling ${ended.join(", ")}`);
      deps.retire(ended, "was withdrawn, paused or reassigned");
    }
    if (to.restrictedRevision > restricted) {
      restricted = to.restrictedRevision;
      deps.onRestricted();
    }
    const view = await readRoleView(ctx, role);
    deps.take(view);
    const { problems = {}, halted } = view.report;
    if (halted !== undefined) coreLog.error(`[ingest] working for no feed: ${halted}`);
    for (const [id, problem] of Object.entries(problems)) {
      coreLog.error(`[ingest] ${id}: not polled here: ${problem}`);
    }
    const { sequence } = view.release.manifest;
    coreLog.info(`[ingest] took up revision ${view.revision.revision}, release ${sequence}`);
    deps.adopted(adoptionOf(view));
  };
  return (to) => {
    // One at a time and in order, so what is said to be adopted is what was acted on last.
    if (to.revision === last) return following;
    last = to.revision;
    following = following.then(() =>
      follow(to).catch((err: unknown) => {
        if (last === to.revision) last = undefined;
        coreLog.error(`[ingest] could not follow revision ${to.revision}:`, err);
      }),
    );
    return following;
  };
}

/**
 * Tries what an operator is about to install, whenever a renewal finds
 * that it is asked for, and answers for this owner. One at a time; a
 * failure to answer leaves the question open for the next renewal.
 */
export function createPreflightResponder(ctx: InstanceContext): (owner: RoleOwner) => void {
  let busy = false;
  const respond = async (owner: RoleOwner) => {
    for (const { id, release, families } of await openPreflights(ctx.sql, owner)) {
      const problem = await resolveRelease(ctx, release)
        .then((found) => tryRelease(ctx.importers, found, families))
        .catch((err: Error) => err.message);
      coreLog.info(
        `[ingest] tried release ${release.slice(0, 12)}: ${problem ?? "its importers run here"}`,
      );
      await answerPreflight(ctx.sql, owner, id, problem);
    }
  };
  return (owner) => {
    if (busy) return;
    busy = true;
    void respond(owner)
      .catch((err: unknown) => coreLog.warn("[ingest] could not answer a preflight:", err))
      .finally(() => {
        busy = false;
      });
  };
}
