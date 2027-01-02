import type { CatalogFeed } from "@openconditions/ingest-framework";
import { holdEndpoints } from "@openconditions/storage";
import type postgres from "postgres";
import { requestKeys } from "../acquisition/execution.js";
import { type EndpointFacts, endpointsOf, PARTS, type Part, standsSec } from "../pipeline/roles.js";
import type { AttemptTerminal, WorkPermit } from "./permit.js";

type Tx = postgres.TransactionSql;
/** What is settled of how an attempt ended. */
type Ended = Pick<AttemptTerminal, "heard" | "wrote" | "networkValidated">;

/** An endpoint as an account of it is kept: what it says of its source, and what it is asked. */
interface AccountedEndpoint extends Pick<EndpointFacts, "confirms" | "vouches"> {
  role: string;
  request: string;
}

const accountedOf = (feed: CatalogFeed): AccountedEndpoint[] => {
  const requests = requestKeys(feed);
  return Object.entries(endpointsOf(feed)).map(([role, { confirms, vouches }]) => ({
    role,
    request: requests[role] ?? "",
    confirms,
    vouches,
  }));
};

/**
 * Keeps the rows of a feed's data endpoints to what it is now, before any of its work
 * begins: see {@link alignRows}. Costs one read where nothing changed.
 */
export async function alignEndpoints(tx: Tx, feed: CatalogFeed): Promise<void> {
  const wanted = accountedOf(feed);
  const rows = await tx<
    ({ role: string; request: string; confirms: boolean } & Record<Part, boolean>)[]
  >`
    SELECT role, request, confirms, readings_until IS NOT NULL AS readings,
           offers_until IS NOT NULL AS offers, records_until IS NOT NULL AS records
      FROM conditions.source_endpoint WHERE source_id = ${feed.id}`;
  const held = new Map(rows.map((row) => [row.role, row]));
  const stands = ({ role, request, confirms, vouches }: AccountedEndpoint) => {
    const row = held.get(role);
    return (
      row?.request === request &&
      row.confirms === confirms &&
      PARTS.every((part) => row[part] === vouches.includes(part))
    );
  };
  if (rows.length === wanted.length && wanted.every(stands)) return;
  await alignRows(tx, feed.id, wanted);
}

/**
 * Makes the rows of a source those of `wanted`. Each part of it ends after this exactly
 * when it ended before, neither sooner nor later. An endpoint that is new to a part takes
 * over its present end, whether the sweep ended it, and the acceptance behind it, or the
 * epoch where nothing stands. Where one leaves a part that it may have been the first to
 * end, the others take its end, and its acceptance, until they are accepted again. So an
 * endpoint goes by the earliest of its own acceptance and those of what it took over, and by
 * none where one is missing: the source was accepted since an instant exactly if it was
 * before (`conditions.accepted_since`). Another request starts anew.
 */
export async function alignRows(
  tx: Tx,
  sourceId: string,
  wanted: readonly AccountedEndpoint[],
): Promise<void> {
  await holdEndpoints(tx, sourceId);
  const end = (part: Part, name = `${part}_until`) => {
    const until = tx(name);
    const own = tx(part);
    return tx`
      CASE WHEN w.${own} THEN COALESCE(
        CASE WHEN NOT p.${tx(`${part}_left`)} THEN h.${until} END, p.${until}, 'epoch') END`;
  };
  const present = (part: Part) => {
    const until = tx(`${part}_until`);
    return tx`
      min(h.${until}) AS ${until},
      COALESCE(bool_or(h.${until} IS NOT NULL AND w.${tx(part)} IS NOT TRUE), false)
        AS ${tx(`${part}_left`)}`;
  };
  /** Whether `b` stated a part until now that an endpoint takes over, from it or beside it. */
  const taken = (part: Part) => tx`
    (w.${tx(part)} AND (h.${tx(`${part}_until`)} IS NULL OR p.${tx(`${part}_left`)})
      AND b.${tx(`${part}_until`)} IS NOT NULL)`;
  /** Whether nothing was ever read for a part until now. */
  const unsaid = (part: Part) => tx`(w.${tx(part)} AND p.${tx(`${part}_until`)} IS NULL)`;
  await tx`
    WITH w AS (
      SELECT * FROM jsonb_to_recordset(${tx.json(
        wanted.map(({ role, request, confirms, vouches }) => ({
          role,
          request,
          confirms,
          ...Object.fromEntries(PARTS.map((part) => [part, vouches.includes(part)])),
        })) as never,
      )}) AS w(role text, request text, confirms boolean,
               readings boolean, offers boolean, records boolean)
    ), h AS (
      SELECT * FROM conditions.source_endpoint WHERE source_id = ${sourceId}
    ), p AS (
      SELECT ${present("readings")}, ${present("offers")}, ${present("records")},
             min(h.fresh_until) AS fresh_until,
             COALESCE(bool_or('offers' = ANY(h.ended)), false) AS offers_ended,
             COALESCE(bool_or('records' = ANY(h.ended)), false) AS records_ended
        FROM h LEFT JOIN w USING (role)
    ), gone AS (
      DELETE FROM conditions.source_endpoint e
       WHERE e.source_id = ${sourceId} AND NOT EXISTS (SELECT 1 FROM w WHERE w.role = e.role)
    )
    INSERT INTO conditions.source_endpoint AS e
      (source_id, role, request, requested_at, failures, answer_attempt, confirms,
       readings_until, offers_until, records_until, fresh_until, ended,
       accepted_at, accepted_attempt, cadence_sec)
    SELECT ${sourceId}, w.role, w.request,
           CASE WHEN h.request = w.request THEN h.requested_at END,
           CASE WHEN h.request = w.request THEN h.failures ELSE 0 END,
           CASE WHEN h.request = w.request THEN h.answer_attempt END,
           w.confirms, ${end("readings")}, ${end("offers")}, ${end("records")},
           ${end("readings", "fresh_until")},
           ARRAY(SELECT part FROM (VALUES ('offers', w.offers AND p.offers_ended),
                                          ('records', w.records AND p.records_ended)) m (part, ended)
                  WHERE m.ended),
           CASE WHEN a.whole THEN a.accepted_at END,
           CASE WHEN a.whole THEN a.accepted_attempt END, a.cadence_sec
      FROM w CROSS JOIN p LEFT JOIN h USING (role)
     CROSS JOIN LATERAL (
        SELECT COALESCE(bool_and(b.accepted_at IS NOT NULL), false)
                 AND NOT (${unsaid("readings")} OR ${unsaid("offers")} OR ${unsaid("records")}) AS whole,
               min(b.accepted_at) AS accepted_at,
               (array_agg(b.accepted_attempt ORDER BY b.accepted_at))[1] AS accepted_attempt,
               (array_agg(b.cadence_sec ORDER BY b.accepted_at) FILTER (WHERE b.cadence_sec IS NOT NULL))[1]
                 AS cadence_sec
          FROM h b
         WHERE (w.readings OR w.offers OR w.records)
           AND ((b.role = w.role AND num_nonnulls(b.readings_until, b.offers_until, b.records_until) > 0)
             OR ${taken("readings")} OR ${taken("offers")} OR ${taken("records")})) a
    ON CONFLICT (source_id, role) DO UPDATE SET
      request = excluded.request, requested_at = excluded.requested_at,
      failures = excluded.failures, answer_attempt = excluded.answer_attempt,
      confirms = excluded.confirms, readings_until = excluded.readings_until,
      offers_until = excluded.offers_until, records_until = excluded.records_until,
      fresh_until = excluded.fresh_until, ended = excluded.ended,
      accepted_at = excluded.accepted_at, accepted_attempt = excluded.accepted_attempt,
      cadence_sec = excluded.cadence_sec
      WHERE e.role IN (SELECT role FROM h)`;
}

/**
 * Counts a poll's first request of an endpoint with its reservation, even if the process
 * dies before it knows the outcome: until the endpoint is answered whole, it is one more
 * that nothing came of. Its retries, pages and redirects belong to the same poll.
 */
export async function noteRequested(
  tx: Tx,
  sourceId: string,
  roles: readonly string[],
  at: string,
): Promise<void> {
  await tx`
    UPDATE conditions.source_endpoint SET requested_at = ${at}, failures = failures + 1
     WHERE source_id = ${sourceId} AND role = ANY(${[...roles]}::text[])
       AND requested_at IS DISTINCT FROM ${at}::timestamptz`;
}

/** Counts the requests that a clock since set back dates after `at` from then on. */
export const startAgain = (tx: Tx, sourceId: string, at: string) => tx`
  UPDATE conditions.source_endpoint SET requested_at = ${at}
   WHERE source_id = ${sourceId} AND requested_at > ${at}::timestamptz`;

/**
 * Stores what an attempt came to for the endpoints of its source, as the last thing its
 * transaction takes (`lock-order.ts`). An endpoint vouches from now on, by this server's
 * clock, for each part it renews. Of a part the sweep ended, only a publication that wrote
 * the whole answer of the endpoint again renews anything: one that lacked it, or stored none
 * of it, leaves it ended, or "not modified" would renew what is gone. As long as nothing of
 * a source was ever accepted, each poll its publisher answered gives every part the least
 * time there is: what it published is shown, and neither a peer nor a restore takes that
 * for an acceptance.
 */
export async function settleEndpoints(
  tx: Tx,
  { sourceId, attemptId, schedule }: Pick<WorkPermit, "sourceId" | "attemptId" | "schedule">,
  { heard, wrote = [], networkValidated }: Ended,
): Promise<void> {
  if (!schedule) throw new Error(`${sourceId}: work of no feed has no endpoints`);
  const { renewal, cadenceSec, freshnessWindowSec } = schedule;
  const { answered = [], bodies = [], read = [], parts } = heard ?? {};
  const renews = (part: Part) => parts?.[part] ?? [];
  await holdEndpoints(tx, sourceId);
  const named = new Set([...answered, ...bodies, ...PARTS.flatMap(renews)]);
  const [before] = await tx<{ missing: string[] | null; ever: boolean | null; fresh: string }[]>`
    SELECT (SELECT array_agg(n) FROM unnest(${[...named]}::text[]) n
             WHERE NOT EXISTS (SELECT 1 FROM conditions.source_endpoint
                                WHERE source_id = ${sourceId} AND role = n)) AS missing,
           bool_or(cadence_sec IS NOT NULL) AS ever, min(fresh_until)::text AS fresh
      FROM conditions.source_endpoint WHERE source_id = ${sourceId}`;
  if (before?.missing || before?.ever == null) {
    throw new Error(
      `${sourceId}: no account of its endpoints ${before?.missing?.join(", ") ?? ""}`,
    );
  }
  /** Whether what the sweep ended of an endpoint is stored again. */
  const back = tx`e.role = ANY(${[...read]}::text[])`;
  /** Whether this poll renews a part for an endpoint. */
  const renewed = (part: Part) => {
    const stands = tx`(NOT (${part} = ANY(e.ended)) OR (${wrote.includes(part)} AND ${back}))`;
    // An attempt that began before the one that was accepted says nothing newer, whenever it ends.
    return tx`(e.${tx(`${part}_until`)} IS NOT NULL AND ${stands}
               AND COALESCE(e.accepted_attempt <= ${attemptId}, true)
               AND e.role = ANY(${[...renews(part)]}::text[]))`;
  };
  const any = PARTS.some((part) => renews(part).length > 0);
  const after = (sec: number) => tx`t.now + make_interval(secs => ${sec})`;
  const end = (part: Part) => {
    const until = tx(`${part}_until`);
    // What was shown before the first acceptance ends with it, unless that renews it.
    const provisional = any ? tx`'epoch'::timestamptz` : after(standsSec(part, 0));
    const otherwise =
      before.ever || !(any || networkValidated)
        ? tx`e.${until}`
        : tx`CASE WHEN e.${until} IS NOT NULL THEN ${provisional} END`;
    return tx`${until} = CASE WHEN ${renewed(part)}
      THEN ${after(standsSec(part, renewal[part]))} ELSE ${otherwise} END`;
  };
  const some = tx`(${renewed("readings")} OR ${renewed("offers")} OR ${renewed("records")})`;
  // An endpoint is accepted once all it vouches for is renewed.
  const whole = tx`(${some}
    AND (e.readings_until IS NULL OR ${renewed("readings")})
    AND (e.offers_until IS NULL OR ${renewed("offers")})
    AND (e.records_until IS NULL OR ${renewed("records")}))`;
  const [lapsed] = await tx<{ back: Date | null }[]>`
    WITH settled AS (
      UPDATE conditions.source_endpoint e SET
        failures = CASE WHEN e.role = ANY(${[...answered]}::text[]) THEN 0 ELSE e.failures END,
        answer_attempt = CASE WHEN e.role = ANY(${[...bodies]}::text[])
          THEN ${attemptId} ELSE e.answer_attempt END,
        ${end("readings")}, ${end("offers")}, ${end("records")},
        fresh_until = CASE WHEN ${renewed("readings")} THEN ${after(freshnessWindowSec)} ELSE e.fresh_until END,
        ended = CASE WHEN ${back}
          THEN ARRAY(SELECT x FROM unnest(e.ended) x WHERE x <> ALL(${[...wrote]}::text[]))
          ELSE e.ended END,
        cadence_sec = CASE WHEN ${some} THEN ${cadenceSec} ELSE e.cadence_sec END,
        accepted_at = CASE WHEN ${whole} THEN t.now ELSE e.accepted_at END,
        accepted_attempt = CASE WHEN ${whole} THEN ${attemptId} ELSE e.accepted_attempt END
        FROM (SELECT clock_timestamp() AS now) t
       WHERE e.source_id = ${sourceId}
      RETURNING t.now, e.fresh_until
    )
    SELECT CASE WHEN min(fresh_until) >= max(now) AND ${before.fresh}::timestamptz > 'epoch'
                 AND ${before.fresh}::timestamptz < max(now) THEN max(now) END AS back
      FROM settled`;
  if (!any) return;
  // Its readings had lapsed for fusion and count again: a look in between may have missed that.
  if (lapsed?.back) {
    await tx`UPDATE conditions.source_status SET fresh_since = ${lapsed.back}
              WHERE source = ${sourceId}`;
  }
  // Only a handback needs the group locks. The last accepted poll of any
  // local alias can finish it for every name, including those only a peer uses.
  await tx`
    SELECT conditions.settle_authority(a.source_id, clock_timestamp())
      FROM conditions.source_authority a
     WHERE a.source_id = ${sourceId} AND a.origin IS NULL AND EXISTS (
       SELECT FROM conditions.source_authority s
        WHERE s.logical_id = a.logical_id AND s.shown_generation < s.generation)`;
}
