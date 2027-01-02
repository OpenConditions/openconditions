/** The account of a source's endpoints, for the suites that open attempts by hand. Test-only. */
import type { CatalogFeed } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { expect } from "vitest";
import { alignEndpoints, alignRows } from "../../authority/endpoint-account.js";
import { PARTS, type Part, type PartsAnswered } from "../../pipeline/part-evidence.js";
import type { TestSource } from "./authority.js";

/** Makes the rows of a whole feed, or those of a source by what its poll answered, `main` for the rest. */
export const accountFor = (sql: postgres.Sql, source: TestSource, answered: PartsAnswered = {}) =>
  sql.begin(async (tx) => {
    if (typeof source !== "string" && source.endpoints && source.domain)
      return alignEndpoints(tx, source as CatalogFeed);
    const by = new Map<string, Part[]>();
    for (const part of PARTS) {
      const roles = Object.keys(answered[part] ?? { main: true });
      for (const role of roles) by.set(role, [...(by.get(role) ?? []), part]);
    }
    const wanted = [...by].map(([role, vouches]) => ({
      role,
      request: role,
      confirms: vouches.includes("readings"),
      vouches,
    }));
    await alignRows(tx, typeof source === "string" ? source : source.id, wanted);
  });

/** Notes that endpoints of a feed were last asked then, `answer` the attempt that brought their bodies. */
export async function askedAt(
  sql: postgres.Sql,
  feed: CatalogFeed,
  at: Readonly<Record<string, Date | string>>,
  answer: number | null = null,
): Promise<void> {
  await sql.begin((tx) => alignEndpoints(tx, feed));
  for (const [role, when] of Object.entries(at))
    await sql`
      UPDATE conditions.source_endpoint SET requested_at = ${when}, answer_attempt = ${answer}
       WHERE source_id = ${feed.id} AND role = ${role}`;
}

/** Dates what an attempt was accepted with by a suite's own clock, and ends it as much sooner or later. */
export const acceptedAt = (sql: postgres.Sql, source: string, attempt: number, at: string) => {
  const moved = (part: Part) =>
    sql`${sql(`${part}_until`)} = ${sql(`${part}_until`)} + (${at}::timestamptz - accepted_at)`;
  return sql`
    UPDATE conditions.source_endpoint SET accepted_at = ${at},
           ${moved("readings")}, ${moved("offers")}, ${moved("records")}
     WHERE source_id = ${source} AND accepted_attempt = ${attempt}`;
};

/** Has what the endpoints of a source were accepted with date from then, and end as much sooner or later. */
export async function acceptedAgo(
  sql: postgres.Sql,
  source: string,
  seconds: number,
): Promise<void> {
  const rows = await sql<{ attempt: number; at: Date }[]>`
    SELECT DISTINCT accepted_attempt::int AS attempt, clock_timestamp() - make_interval(secs => ${seconds}) AS at
      FROM conditions.source_endpoint WHERE source_id = ${source} AND accepted_at IS NOT NULL`;
  for (const { attempt, at } of rows) await acceptedAt(sql, source, attempt, at.toISOString());
}

/** Accepts some endpoints of a feed by hand, without a poll: each vouches for that many seconds. */
export async function standsFor(
  sql: postgres.Sql,
  feed: CatalogFeed,
  at: Date,
  seconds: Readonly<Partial<Record<Part, number>>>,
): Promise<void> {
  await sql.begin((tx) => alignEndpoints(tx, feed));
  for (const [part, sec] of Object.entries(seconds)) {
    const until = sql(`${part}_until`);
    await sql`
      UPDATE conditions.source_endpoint SET accepted_at = ${at}, accepted_attempt = 0, cadence_sec = 300,
             ${until} = ${at}::timestamptz + make_interval(secs => ${sec})
       WHERE source_id = ${feed.id} AND ${until} IS NOT NULL`;
  }
}

/** How the status row ends each part, as the deadline view counted it before the account. */
const COUNTED = `
  SELECT s.source,
         COALESCE(s.accepted_readings_at, s.accepted_finished_at, 'epoch') + make_interval(secs =>
           GREATEST(1800, 2 * COALESCE(s.accepted_readings_cadence_sec, s.accepted_cadence_sec, 0))) AS readings_until,
         COALESCE(s.accepted_offers_at, s.accepted_finished_at, 'epoch') + make_interval(secs =>
           GREATEST(3600, 2 * COALESCE(s.accepted_offers_cadence_sec, s.accepted_slowest_cadence_sec, 0))) AS offers_until,
         COALESCE(s.accepted_records_at, s.accepted_finished_at, 'epoch') + make_interval(secs =>
           GREATEST(3600, 2 * COALESCE(s.accepted_records_cadence_sec, s.accepted_slowest_cadence_sec, 0))) AS records_until
    FROM conditions.source_status s
   WHERE num_nonnulls(s.accepted_finished_at, s.accepted_records_at, s.accepted_offers_at) > 0`;

/**
 * Holds the deadlines readers go by against those the status row still counts. That
 * refuses a poll whose process clock lies before an earlier poll's, which the account takes
 * by its number: a suite that turns its clock back compares nothing from then on.
 */
export async function sameEnds(sql: postgres.Sql): Promise<void> {
  const rows = await sql`
    SELECT e.source, ${PARTS.map(
      (part) =>
        sql`e.${sql(`${part}_until`)} AS ${sql(part)}, o.${sql(`${part}_until`)} AS ${sql(`own_${part}`)},`,
    )} 1 AS one
      FROM (${sql.unsafe(COUNTED)}) e
      JOIN conditions.source_evidence o ON o.source = e.source
     WHERE NOT EXISTS (
       SELECT 1 FROM conditions.source_poll_attempt a
         JOIN conditions.source_poll_attempt b ON b.source = a.source AND b.id > a.id
        WHERE a.source = e.source AND b.attempted_at < a.attempted_at)`;
  const shown = (at: Date | null) =>
    at === null ? "nothing" : at.getTime() < Date.parse("1971-01-01") ? "never" : at.getTime();
  for (const row of rows) {
    for (const part of PARTS) {
      const [theirs, own] = [shown(row[part]), shown(row[`own_${part}`])];
      const said = `${row["source"]}: until when its ${part} stand`;
      if (typeof theirs === "number" && typeof own === "number")
        expect(Math.abs(own - theirs), said).toBeLessThan(2000);
      else expect(own, said).toBe(theirs);
    }
  }
}
