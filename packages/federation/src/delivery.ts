import type postgres from "postgres";

type Delivery =
  | { ok: true }
  | { ok: false; reason: "delivery-day-spent"; retryAfterSec: number }
  | { ok: false; reason: "delivery-too-large" };

export async function reserveDelivery(
  sql: postgres.Sql,
  bytes: number,
  kind: "data" | "control" = "data",
): Promise<boolean> {
  return (await reserveDeliveryWithStatus(sql, bytes, kind)).ok;
}

/**
 * Charge before writing a body, including a retry or a page resumed on a
 * different process. A disconnect cannot prove that the bytes stayed here.
 * The one row orders concurrent sends. Nothing is written per reading.
 * After a restore we cannot know how much was already sent that UTC day.
 * Checks, refusals and erasure controls still have to reach the receiver.
 */
export async function reserveDeliveryWithStatus(
  sql: postgres.Sql,
  bytes: number,
  kind: "data" | "control" = "data",
): Promise<Delivery> {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("invalid delivery size");
  if (bytes === 0) return { ok: true };
  // Classify a refusal against the configured ceiling in the same statement.
  // A restore can consume today's allowance without changing tomorrow's.
  const [result] = await sql<
    { booked: boolean; ceiling: number | null; retry_after_sec: number }[]
  >`
    WITH budget AS (
      SELECT date_trunc('day', statement_timestamp(), 'UTC') AS today,
        (SELECT (capacity->>'peerEgressPerDay')::bigint FROM conditions.instance_state) AS ceiling
    ), allowance AS (
      SELECT today, CASE
        WHEN ${kind === "control"} OR ceiling IS NULL THEN NULL
        WHEN EXISTS (SELECT 1 FROM conditions.instance_recovery WHERE restored_at >= today) THEN 0
        ELSE ceiling END AS remaining
      FROM budget
    ), booked AS (
      INSERT INTO conditions.federation_egress AS e (day, bytes)
      SELECT today, ${bytes}::bigint FROM allowance
       WHERE remaining IS NULL OR ${bytes}::bigint <= remaining
      ON CONFLICT (id) DO UPDATE SET
        day = greatest(e.day, excluded.day),
        bytes = CASE WHEN e.day < excluded.day THEN 0 ELSE e.bytes END + excluded.bytes
      WHERE e.day < excluded.day OR (SELECT remaining FROM allowance) IS NULL
         OR e.bytes + excluded.bytes <= (SELECT remaining FROM allowance)
      RETURNING 1
    )
    SELECT EXISTS (SELECT FROM booked) AS booked, ceiling::float8 AS ceiling,
           ceil(extract(epoch FROM today + interval '24 hours' - statement_timestamp()))::int AS retry_after_sec
      FROM budget`;
  if (!result) throw new Error("missing peer delivery reservation result");
  if (result.booked) return { ok: true };
  if (result.ceiling !== null && bytes > result.ceiling)
    return { ok: false, reason: "delivery-too-large" };
  return { ok: false, reason: "delivery-day-spent", retryAfterSec: result.retry_after_sec };
}
