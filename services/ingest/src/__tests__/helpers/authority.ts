/**
 * The authority the ingest suites work under: a real lease on the suite's
 * database and a real approval of each feed as the suite reads it, so a poll is
 * admitted, sends and commits as it does in the service. Test-only: no runtime
 * module imports this helper.
 */
import type { IngestRole } from "@openconditions/core/server";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { executionDigest, type FeedSchedule, scheduleKey } from "../../acquisition/execution.js";
import type { WorkAuthority } from "../../authority/lease.js";
import { admitWorkIn, type WorkPermit, type WorkRequest } from "../../authority/permit.js";
import { admit, carryOut } from "../../authority/work.js";
import { readThrough as readThroughReal } from "../../on-demand/read-through.js";
import { answeredOnly, type Heard, type StatesHeard } from "../../pipeline/heard.js";
import type * as publish from "../../pipeline/publish.js";
import { type RunDeps, runSource as runSourceReal } from "../../pipeline/run.js";
import type { PollAttempt } from "../../pipeline/run-types.js";
import {
  type PublicationFacts,
  recordAttempt as recordAttemptReal,
  type SourceStatusUpdate,
} from "../../pipeline/source-status.js";
import { accountFor, heardAs, heardOf, type Said } from "./endpoint-account.js";

const HOLDER = "test-suite";

/** The role held for as long as any suite runs; a lease a test ended or truncated is taken anew. */
export async function testAuthority(
  sql: postgres.Sql,
  role: IngestRole = "primary",
): Promise<WorkAuthority> {
  const [row] = await sql<{ incarnation: string }[]>`
    INSERT INTO conditions.ingest_role_lease AS l
      (role, incarnation, holder, compatibility, acquired_at, expires_at)
    VALUES (${role}, 1, ${HOLDER}, 'test', now(), now() + interval '1 day')
    ON CONFLICT (role) DO UPDATE SET expires_at = excluded.expires_at, released_at = NULL
    RETURNING incarnation`;
  return {
    owner: { role, holder: HOLDER, incarnation: Number(row!.incarnation) },
    assured: true,
    signal: new AbortController().signal,
    store: sql,
  };
}

/** Admits one piece of a feed's work under `authority`. */
export const admitWork = (authority: WorkAuthority, request: WorkRequest) =>
  admit(authority, (tx, owner, options) => admitWorkIn(tx, owner, request, options));

/** Runs `poll` as the admitted work of `permit`, whose own failure it throws on unrecorded. */
export async function asPoll<T>(
  sql: postgres.Sql,
  permit: WorkPermit,
  at: string,
  poll: (attempt: PollAttempt) => Promise<T>,
): Promise<T> {
  const authority = await testAuthority(sql);
  let failure: unknown;
  const end = await carryOut({ sql, authority }, permit, {
    name: permit.sourceId,
    run: (work) =>
      poll(Object.assign(work, { id: permit.attemptId, at })).catch((err: unknown) => {
        failure = err;
        throw err;
      }),
  });
  if ("result" in end) return end.result;
  throw failure;
}

/** Approves `feed` for `role` as it is read here, as a start of the primary commits it. */
export async function approveFeed(
  sql: postgres.Sql,
  feed: CatalogFeed,
  role: IngestRole = "primary",
): Promise<void> {
  const [execution, schedule] = [executionDigest(feed), scheduleKey(feed)];
  await sql`
    INSERT INTO conditions.source_approval AS p
      (source_id, review, reviewed, delegated, execution, generation, schedule)
    VALUES (${feed.id}, 'r1.test', '{}', ${role === "heavy"}, ${execution}, 1, ${schedule})
    ON CONFLICT (source_id) DO UPDATE SET
      review = excluded.review, delegated = excluded.delegated, execution = excluded.execution,
      generation = p.generation + CASE WHEN p.execution = excluded.execution
                                        AND p.delegated = excluded.delegated THEN 0 ELSE 1 END,
      schedule = excluded.schedule`;
}

type Unowned<T> = Omit<T, "authority"> & Partial<Pick<RunDeps, "authority">>;

/** One poll of a feed that is approved as given, under the suite's role unless one is passed. */
export async function runSource(src: CatalogFeed, deps: Unowned<RunDeps>) {
  const authority = deps.authority ?? (await testAuthority(deps.sql));
  if (!deps.authority) await approveFeed(deps.sql, src);
  return runSourceReal(src, { ...deps, authority });
}

/** {@link readThroughReal} with every on-demand feed of the catalogue approved as given. */
export async function readThrough(
  sql: postgres.Sql,
  catalog: Parameters<typeof readThroughReal>[1],
  q: Parameters<typeof readThroughReal>[2],
  deps: Unowned<Parameters<typeof readThroughReal>[3]>,
) {
  for (const feed of catalog.feeds) await approveFeed(sql, feed);
  const authority = deps.authority ?? (await testAuthority(sql));
  return readThroughReal(sql, catalog, q, { ...deps, authority });
}

/** An on-demand authority for an API whose suite approves its feeds with {@link approveFeed}. */
export const lazyAuthority = (sql: postgres.Sql): WorkAuthority & { ready: Promise<void> } => {
  let held: WorkAuthority | undefined;
  const ready = testAuthority(sql).then((authority) => {
    held = authority;
  });
  return {
    ready,
    get owner() {
      if (!held) throw new Error("await ready first");
      return held.owner;
    },
    get assured() {
      return held !== undefined;
    },
    signal: new AbortController().signal,
    store: sql,
  };
};

const EVERY_MINUTE = { cadenceSec: 60, freshnessWindowSec: 900 };
/** The timing a suite admits an attempt with, its offers and records renewed in `slowestCadenceSec`. */
type Timing = Partial<FeedSchedule> & { slowestCadenceSec?: number };

/** What a suite says of a source it never resolves as a feed. */
export type TestSource = string | (Pick<CatalogFeed, "id"> & Partial<CatalogFeed>);

/**
 * An open attempt of a source, as admitted: of a whole feed by its own timing,
 * of an id alone by one that is polled every minute.
 */
export async function openAttempt(
  sql: postgres.Sql,
  source: TestSource,
  at: string = new Date().toISOString(),
  { slowestCadenceSec, ...timing }: Timing = {},
  role: IngestRole = "primary",
  said?: Said,
): Promise<WorkPermit> {
  await accountFor(sql, source, said);
  const { owner } = await testAuthority(sql, role);
  const feed = typeof source === "string" ? { id: source } : source;
  const schedule = {
    ...EVERY_MINUTE,
    ...(feed.freshnessWindowSec ? { freshnessWindowSec: feed.freshnessWindowSec } : {}),
    ...timing,
  };
  const rest = slowestCadenceSec ?? schedule.cadenceSec;
  await sql`
    INSERT INTO conditions.source_approval
      (source_id, review, reviewed, delegated, execution, generation, schedule)
    VALUES (${feed.id}, 'r1.test', '{}', ${role === "heavy"}, 'x1.test', 1, 'main=60;fresh=900')
    ON CONFLICT (source_id) DO UPDATE SET review = COALESCE(source_approval.review, 'r1.test'),
      delegated = excluded.delegated,
      execution = COALESCE(source_approval.execution, 'x1.test'),
      schedule = COALESCE(source_approval.schedule, 'main=60;fresh=900')`;
  const [row] = await sql<{ id: string; epoch: number; generation: number }[]>`
    INSERT INTO conditions.source_poll_attempt
      (source, attempted_at, outcome, network_validated, role, incarnation, approval_epoch,
       generation, cadence_sec, freshness_window_sec)
    SELECT p.source_id, ${at}, 'running', false, ${owner.role}, ${owner.incarnation}, p.epoch,
           p.generation, ${schedule.cadenceSec}, ${schedule.freshnessWindowSec}
      FROM conditions.source_approval p WHERE p.source_id = ${feed.id}
    RETURNING id, approval_epoch AS epoch, generation`;
  return {
    attemptId: Number(row!.id),
    sourceId: feed.id,
    scope: "source",
    purpose: "poll",
    role: owner.role,
    incarnation: owner.incarnation,
    approvalEpoch: row!.epoch,
    generation: row!.generation,
    publisher: { accounts: [] },
    schedule: {
      renewal: { readings: schedule.cadenceSec, offers: rest, records: rest },
      ...schedule,
    },
  };
}

/** The identity of a poll of `source` that has just begun, for a publication of its own. */
export async function pollOf(
  sql: postgres.Sql,
  source: TestSource,
  at: string,
): Promise<publish.PollIdentity> {
  const permit = await openAttempt(sql, source, at);
  return {
    id: permit.attemptId,
    at,
    permit,
    heard: heardAs(source),
  };
}

/** Ends what `source` has open, as a poll does whose publication failed. */
export const endAttempts = (sql: postgres.Sql, source: string) =>
  sql`UPDATE conditions.source_poll_attempt SET outcome = 'failed', finished_at = now()
       WHERE source = ${source} AND outcome = 'running'`;

/**
 * Ends `source`'s approval as the next write to `table` happens, as a denial
 * does that commits just then: past every check but the last. Undone by what it returns.
 */
export async function withdrawAtWrite(sql: postgres.Sql, source: string, table: string) {
  await sql.unsafe(`
    CREATE FUNCTION conditions.withdraw_now() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE conditions.source_approval SET epoch = epoch + 1, review = NULL
         WHERE source_id = TG_ARGV[0];
        RETURN NULL;
      END $$;
    CREATE TRIGGER withdraw_now AFTER INSERT OR UPDATE ON conditions.${table}
      FOR EACH STATEMENT EXECUTE FUNCTION conditions.withdraw_now('${source}')`);
  return () => sql`DROP FUNCTION conditions.withdraw_now CASCADE`;
}

/**
 * One whole attempt of a source and what it came to, as a poll records it. Of a poll its
 * publisher answered, `heard` says which endpoints did, all where it names none. One that
 * came to a partial answer accepts none of them.
 */
export async function recordPoll(
  sql: postgres.Sql,
  source: TestSource,
  {
    heard,
    publication,
    ...update
  }: Omit<SourceStatusUpdate, "heard" | "publication"> & {
    heard?: Heard | { states?: StatesHeard; parts?: Said };
    publication?: Omit<PublicationFacts, "wrote"> & Partial<PublicationFacts>;
  },
  timing: Timing = {},
): Promise<number> {
  const given = heard && "answered" in heard ? heard : undefined;
  const said = given ? undefined : (heard?.parts as Said | undefined);
  const permit = await openAttempt(
    sql,
    source,
    update.attemptAt,
    { freshnessWindowSec: update.freshnessWindowSec, ...timing },
    "primary",
    said,
  );
  const answered = ["changed", "validated_unchanged", "complete_empty", "partial"];
  const all = given ?? heardOf(source, said, heard?.states);
  await asPoll(sql, permit, update.attemptAt ?? "", (attempt) =>
    recordAttemptReal(attempt, {
      ...update,
      ...(publication ? { publication: { wrote: [], ...publication } } : {}),
      ...(answered.includes(update.outcome)
        ? { heard: update.outcome === "partial" ? answeredOnly(all) : all }
        : {}),
    }),
  );
  return permit.attemptId;
}
