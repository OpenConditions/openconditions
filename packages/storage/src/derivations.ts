import type postgres from "postgres";

type Tx = postgres.TransactionSql;

/**
 * What an operator has removed for good must not come back out of work that had
 * read it before: an hour being summarised, a speed being fused. Every job that
 * reads stored readings or records and stores what it made of them runs its
 * transaction as a derivation, and everything that removes them for good begins
 * with {@link stopDerivations}: it waits for the derivations under way, and the
 * next one reads what is left.
 *
 * The two meet in the lock of a table, not an advisory one: a repeatable read
 * transaction takes its snapshot with its first statement, and would wait for
 * an advisory lock with the removed rows already in sight. `LOCK TABLE` takes
 * none. Polls take neither side, so no publication waits for a derivation.
 *
 * Within a transaction it comes after the locks of the sources written and
 * before any row a derivation touches, so that none waits in a cycle.
 */
const GATE = "conditions.derivation_gate";

/** How long a removal waits for the derivations under way; a national match takes a minute. */
const WAIT = "3min";

/** Begins a derivation within `tx`: call it before the transaction's first query. */
export async function holdDerivation(tx: Tx): Promise<void> {
  await tx.unsafe(`LOCK TABLE ${GATE} IN ROW EXCLUSIVE MODE`);
}

/** Runs `work` as a derivation, in a transaction of its own with the given options. */
export async function deriving<T>(
  sql: postgres.Sql,
  work: (tx: Tx) => Promise<T>,
  options = "",
): Promise<T> {
  return sql.begin(options, async (tx) => {
    await holdDerivation(tx);
    return work(tx);
  }) as Promise<T>;
}

declare const stopped: unique symbol;
/** A transaction no derivation runs beside: what was removed in it stays removed. */
export type RemovalTx = Tx & { readonly [stopped]: true };

/**
 * Waits for the derivations under way and keeps new ones out until `tx` ends.
 * Removals do not keep each other out.
 */
export async function stopDerivations(tx: Tx, { nowait = false } = {}): Promise<RemovalTx> {
  if (nowait) {
    await tx.unsafe(`LOCK TABLE ${GATE} IN SHARE MODE NOWAIT`);
    return tx as RemovalTx;
  }
  await tx.unsafe(`SET LOCAL lock_timeout = '${WAIT}'`);
  await tx.unsafe(`LOCK TABLE ${GATE} IN SHARE MODE`);
  await tx`SET LOCAL lock_timeout TO DEFAULT`;
  return tx as RemovalTx;
}

/**
 * Removes what was worked out of series that go or lose their past: the derived
 * free-flow speeds and weekly profiles that past went into and, where the
 * `readings` themselves go, the speeds of now. These mix the readings of several
 * sites, so they go whole, and the next run of each job makes them anew from
 * what is left. Called while the series are still there.
 */
export async function removeDerived(
  tx: RemovalTx,
  seriesIds: readonly string[],
  { readings }: { readings: boolean },
): Promise<void> {
  if (seriesIds.length === 0) return;
  const ids = seriesIds as string[];
  const sites = await tx<{ subject_key: string; source_id: string }[]>`
    SELECT DISTINCT subject_key, source_id FROM conditions.observation_latest
     WHERE series_id = ANY(${ids}::bigint[]) AND component_key IS NULL
       AND property IN ('traffic.speed', 'traffic.los')`;
  if (sites.length > 0) {
    await tx`
      WITH sites AS (
        SELECT * FROM jsonb_to_recordset(${tx.json(sites as never)}) AS s(subject_key text, source_id text)
      ), bound AS (
        SELECT b.segment_id, b.from_fraction, b.to_fraction, s.source_id
          FROM sites s JOIN conditions.sensor_segment b USING (subject_key)
      ), baselines AS (
        DELETE FROM conditions.sensor_baseline b USING sites s
         WHERE b.subject_key = s.subject_key AND b.method = 'derived'
      ), profiles AS (
        DELETE FROM conditions.segment_profile p USING bound b
         WHERE (p.segment_id, p.from_fraction, p.to_fraction)
             = (b.segment_id, b.from_fraction, b.to_fraction)
      ), observations AS (
        DELETE FROM conditions.segment_observation o USING bound b
         WHERE ${readings} AND o.segment_id = b.segment_id AND o.source = b.source_id
      )
      -- An estimate beside them rests on the same readings and names their source.
      DELETE FROM conditions.segment_speed v
       WHERE ${readings} AND (v.segment_id IN (SELECT segment_id FROM bound)
          OR (v.is_estimated AND v.contributing && ARRAY(SELECT source_id FROM bound)))`;
  }
  if (readings) {
    await tx`DELETE FROM conditions.travel_time_speed WHERE series_id = ANY(${ids}::bigint[])`;
  }
}
