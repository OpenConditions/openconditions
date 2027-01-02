/** The account of a source's endpoints, for the suites that open attempts by hand. Test-only. */
import type { CatalogFeed } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { alignEndpoints, alignRows } from "../../authority/endpoint-account.js";
import { type Heard, heardWhole, type StatesHeard } from "../../pipeline/heard.js";
import type { PollIdentity } from "../../pipeline/publish.js";
import { PARTS, type Part } from "../../pipeline/roles.js";
import type { TestSource } from "./authority.js";

/** Of the endpoints a part is read from, which ones answered; null for a part nobody answered for. */
export type Said = Partial<Record<Part, Readonly<Record<string, boolean>> | null>>;

const isFeed = (source: TestSource): source is CatalogFeed =>
  typeof source !== "string" && source.endpoints !== undefined && source.domain !== undefined;

/** Makes the rows of a whole feed, or those of a source by what its poll answered, `main` for the rest. */
export const accountFor = (sql: postgres.Sql, source: TestSource, said: Said = {}) =>
  sql.begin(async (tx) => {
    if (isFeed(source)) return alignEndpoints(tx, source);
    const by = new Map<string, Part[]>();
    for (const part of PARTS) {
      const roles = Object.keys(said[part] ?? { main: true });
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

/** What a poll by hand heard: all there is of the source if it `heard` of it, but for the parts a suite says more of. */
export function heardOf(source: TestSource, said: Said = {}, states: StatesHeard = "heard"): Heard {
  const whole = isFeed(source) ? heardWhole(source, states) : undefined;
  const says = (part: Part) => {
    const roles = said[part];
    if (roles) return Object.keys(roles).filter((role) => roles[role]);
    if (roles === null) return [];
    return whole ? whole.parts[part] : states === "heard" ? ["main"] : [];
  };
  const parts = { readings: says("readings"), offers: says("offers"), records: says("records") };
  return {
    states,
    answered: [],
    bodies: [],
    read: [...new Set(Object.values(parts).flat())],
    parts,
    refused: [],
    waiting: [],
  };
}

/** What a publication by hand accepts of its source, as `PollIdentity.heard` has it. */
export const heardAs =
  (source: TestSource): PollIdentity["heard"] =>
  (believed, refused = []) => {
    const states = believed ? "heard" : "withheld";
    if (isFeed(source)) return heardWhole(source, states, refused);
    const said = PARTS.map((part) => [
      part,
      believed && !refused.includes(part) ? { main: true } : null,
    ]);
    return heardOf(
      source,
      Object.fromEntries(said),
      believed && refused.includes("readings") ? "missing" : states,
    );
  };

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
  const moved = (until: string) =>
    sql`${sql(until)} = ${sql(until)} + (${at}::timestamptz - accepted_at)`;
  return sql`
    UPDATE conditions.source_endpoint SET accepted_at = ${at}, ${moved("readings_until")},
           ${moved("offers_until")}, ${moved("records_until")}, ${moved("fresh_until")}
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
