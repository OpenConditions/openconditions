import { setTimeout as sleep } from "node:timers/promises";
import { INGEST_ROLES, type IngestRole, type WorkRole } from "@openconditions/core/server";
import type postgres from "postgres";
import type { RoleOwner } from "../authority/lease.js";
import { type ProcessHolder, readProcessHolders } from "../authority/lease.js";
import { releaseArtifacts } from "../importers/artifacts.js";
import type { ImporterRunner } from "../importers/runner.js";
import type { Release } from "../releases/release.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/** How long processes at work have to try a release: several renewals and the starts of its readers. */
const ANSWER_MS = 60_000;
const POLL_MS = 500;

/**
 * Starts each family's reader of a release once, and holds what it serves to
 * what the manifest says. Returns the first thing that is wrong, or undefined.
 */
export async function tryRelease(
  importers: ImporterRunner,
  release: Release,
  families: readonly string[],
): Promise<string | undefined> {
  const runner = importers.with(releaseArtifacts(release));
  for (const family of families) {
    try {
      const artifact = await runner.artifact(family);
      const { served, auxiliary } = await runner.probe(artifact);
      const says = JSON.stringify([served, auxiliary]);
      if (says !== JSON.stringify([artifact.slots, artifact.auxiliary ?? []])) {
        return `${family} serves something else than its release says`;
      }
    } catch (err) {
      return `${family}: ${(err as Error).message}`;
    }
  }
  return undefined;
}

/** A release another process was asked to try. */
export interface PreflightRequest {
  id: string;
  release: string;
  families: readonly string[];
}

/** What an owner was asked to try and has not answered yet. */
export async function openPreflights(sql: Sql, owner: RoleOwner): Promise<PreflightRequest[]> {
  const rows = await sql<
    { id: string; release: string; families: Partial<Record<WorkRole, string[]>> }[]
  >`
    SELECT id, release, families FROM conditions.release_preflight p
     WHERE expires_at > clock_timestamp()
       AND NOT EXISTS (SELECT 1 FROM conditions.release_preflight_answer a
                        WHERE a.preflight = p.id AND a.role = ${owner.role}
                          AND a.incarnation = ${owner.incarnation})`;
  return rows.map(({ id, release, families }) => ({
    id,
    release,
    families: families[owner.role] ?? [],
  }));
}

export async function answerPreflight(
  sql: Sql,
  owner: RoleOwner,
  id: string,
  problem: string | undefined,
): Promise<void> {
  // Whoever asked may have given up and removed the question meanwhile.
  await sql`
    INSERT INTO conditions.release_preflight_answer (preflight, role, incarnation, problem)
    SELECT id, ${owner.role}, ${owner.incarnation}, ${problem?.slice(0, 1_000) ?? null}
      FROM conditions.release_preflight WHERE id = ${id}
    ON CONFLICT DO NOTHING`;
}

/** What the processes at work made of a release. */
export interface PreflightOutcome {
  /** Why it cannot be installed, for each role whose process cannot run it or did not say. */
  problems: { role: IngestRole; problem: string }[];
  /** The roles no process holds now: whoever takes one up tries the release itself first. */
  waiting: IngestRole[];
}

/**
 * Has every process at work try the readers it would run anew, and waits for
 * their answers. A process that does not answer counts as one that cannot; a
 * role nobody holds has no say, so it never stands in the way of a repair.
 */
export async function preflightRoles(
  sql: postgres.Sql,
  request: {
    id: string;
    release: string;
    families: Record<IngestRole, string[]>;
    /** The role of whoever asks, who tried them already. */
    except?: IngestRole;
  },
  waitMs = ANSWER_MS,
): Promise<PreflightOutcome> {
  const asked = INGEST_ROLES.filter(
    (role) => role !== request.except && request.families[role].length > 0,
  );
  if (asked.length === 0) return { problems: [], waiting: [] };
  const live = async () => {
    const holders = await readProcessHolders(sql);
    return asked.flatMap((role) => {
      const holder = holders.get(role);
      return holder?.live ? [holder] : [];
    });
  };
  const waitingOf = (holders: readonly ProcessHolder[]) =>
    asked.filter((role) => !holders.some((holder) => holder.role === role));
  const first = await live();
  if (first.length === 0) return { problems: [], waiting: waitingOf(first) };
  await sql`
    INSERT INTO conditions.release_preflight (id, release, families, expires_at)
    VALUES (${request.id}, ${request.release}, ${sql.json(request.families)},
            clock_timestamp() + make_interval(secs => ${waitMs / 1000}))
    ON CONFLICT (id) DO UPDATE SET expires_at = excluded.expires_at`;
  try {
    const deadline = performance.now() + waitMs;
    for (;;) {
      // Asked anew each time: a process may stop, or another take its role, while this waits.
      const holders = await live();
      const answers = await sql<
        { role: IngestRole; incarnation: string; problem: string | null }[]
      >`SELECT role, incarnation, problem FROM conditions.release_preflight_answer
         WHERE preflight = ${request.id}`;
      const answerOf = (holder: RoleOwner) =>
        answers.find((a) => a.role === holder.role && Number(a.incarnation) === holder.incarnation);
      const silent = holders.filter((holder) => answerOf(holder) === undefined);
      if (silent.length === 0 || performance.now() >= deadline) {
        return {
          problems: holders.flatMap((holder) => {
            const answer = answerOf(holder);
            const problem =
              answer === undefined
                ? `its process did not answer within ${Math.round(waitMs / 1000)} s`
                : answer.problem;
            return problem === null ? [] : [{ role: holder.role, problem }];
          }),
          waiting: waitingOf(holders),
        };
      }
      await sleep(Math.min(POLL_MS, waitMs));
    }
  } finally {
    await sql`DELETE FROM conditions.release_preflight WHERE id = ${request.id}`;
  }
}
