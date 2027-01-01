import type postgres from "postgres";

type Tx = postgres.TransactionSql;

/**
 * How a closing of a rollup period and the polls keep out of each other's way.
 *
 * A closing may only summarise what no poll can still add to, and a poll only
 * keeps history no closing has passed. Neither may wait for the other: a
 * national poll writes for a minute, and another source must not stand behind
 * the summary that stands behind it. So a closing first says up to where it
 * goes, and commits that with a new epoch. A poll that begins after keeps to it.
 * One that began before holds the lock of its own epoch until it ends, and the
 * closing looks again until nobody holds that one.
 */

/** The periods that are closed, each by itself. */
const PERIODS = ["hourly", "daily"] as const;
export type RollupPeriod = (typeof PERIODS)[number];

/** How far a period is. Instants in ms since the epoch of time. */
export interface Progress {
  /** Everything that began before is summarised; undefined before the first closing. */
  finalized: number | undefined;
  /** Up to where the closing under way goes; undefined between closings. */
  closing: number | undefined;
  /** Moves on with every closing that is announced. */
  epoch: number;
}

const BEFORE_ANY: Progress = { finalized: undefined, closing: undefined, epoch: 0 };

/** The lock of everyone who keeps to what was announced with `epoch`. */
const lockOf = (sql: postgres.ISql, period: RollupPeriod, epoch: number) =>
  sql`hashtext(${`conditions.observation_rollup ${period}`}), ${epoch}::int`;

/** How far each period is; one never closed has no entry. */
export async function readProgress(
  sql: postgres.ISql,
  { lock }: { lock?: RollupPeriod } = {},
): Promise<Map<string, Progress>> {
  const rows = await sql<
    { period: string; finalized: Date | null; closing: Date | null; epoch: number }[]
  >`
    SELECT period, finalized_before AS finalized, closing_before AS closing, epoch
      FROM conditions.observation_rollup_progress
     ${lock === undefined ? sql`` : sql`WHERE period = ${lock} FOR NO KEY UPDATE`}`;
  return new Map(
    rows.map((r) => [
      r.period,
      { finalized: r.finalized?.getTime(), closing: r.closing?.getTime(), epoch: r.epoch },
    ]),
  );
}

/** How far each period has been closed, in ms since the epoch; none for one that never was. */
export async function rollupFrontiers(sql: postgres.ISql): Promise<Map<string, number>> {
  return new Map(
    [...(await readProgress(sql))].flatMap(([period, { finalized }]) =>
      finalized === undefined ? [] : [[period, finalized] as const],
    ),
  );
}

/** What a transaction that writes history keeps to, until it ends. */
export interface Admission {
  /** History that begins before this is refused: it is closed, or about to be. */
  from: number;
  /** See {@link Progress.finalized}. */
  finalized: number | undefined;
}

/** Closings are announced an hour apart: only a transaction that never sees a newer one tries so often. */
const MOST_TRIES = 100;

/**
 * Has the transaction keep to what is announced now, and every closing after it
 * wait for its end. Waits for nobody: where a closing looks after the epoch just
 * read, another has been announced by then, and that one is joined.
 */
export async function joinHistory(tx: Tx): Promise<ReadonlyMap<string, Admission>> {
  for (let tries = 0; tries < MOST_TRIES; tries++) {
    const joined = await tx.savepoint(async (sp) => {
      const before = await readProgress(sp);
      const epochOf = (period: RollupPeriod) => (before.get(period) ?? BEFORE_ANY).epoch;
      for (const period of PERIODS) {
        const [lock] = await sp<{ held: boolean }[]>`
          SELECT pg_try_advisory_xact_lock_shared(${lockOf(sp, period, epochOf(period))}) AS held`;
        if (lock?.held !== true) {
          await sp.rollback();
          return undefined;
        }
      }
      // A new statement, and with it all that was announced before the locks were held.
      const now = await readProgress(sp);
      if (PERIODS.some((period) => (now.get(period) ?? BEFORE_ANY).epoch !== epochOf(period))) {
        // The locks go with the savepoint: nobody has to wait for one that did not join.
        await sp.rollback();
        return undefined;
      }
      return now;
    });
    if (joined === undefined) continue;
    return new Map(
      [...joined].map(([period, { finalized, closing }]) => [
        period,
        { finalized, from: Math.max(finalized ?? -Infinity, closing ?? -Infinity) },
      ]),
    );
  }
  throw new Error("cannot see what closes the history: write it at isolation level read committed");
}

const iso = (t: number | undefined) => (t === undefined ? null : new Date(t).toISOString());

/** Stores how far a period is, in the transaction that locked its row. */
export async function storeProgress(
  tx: Tx,
  period: RollupPeriod,
  { finalized, closing, epoch }: Progress,
): Promise<void> {
  await tx`
    UPDATE conditions.observation_rollup_progress
       SET finalized_before = ${iso(finalized)}, closing_before = ${iso(closing)}, epoch = ${epoch}
     WHERE period = ${period}`;
}

/** A period's progress with its row held, so that one closing at a time moves it. */
export async function holdProgress(tx: Tx, period: RollupPeriod): Promise<Progress> {
  await tx`
    INSERT INTO conditions.observation_rollup_progress (period) VALUES (${period})
    ON CONFLICT DO NOTHING`;
  return (await readProgress(tx, { lock: period })).get(period) ?? BEFORE_ANY;
}

/**
 * Whether every transaction that joined before the closing of `epoch` was
 * announced has ended. None joins an epoch that is over ({@link joinHistory}).
 */
export async function historyIsStill(
  tx: Tx,
  period: RollupPeriod,
  epoch: number,
): Promise<boolean> {
  const [lock] = await tx<{ held: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(${lockOf(tx, period, epoch - 1)}) AS held`;
  return lock?.held === true;
}
