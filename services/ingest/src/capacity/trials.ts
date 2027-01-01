import { ATTEMPT_AUTHORIZED } from "@openconditions/storage";
import type postgres from "postgres";
import { knownCommit } from "../authority/known-commit.js";
import { holdPermit, type WorkPermit } from "../authority/permit.js";
import { NoRoom } from "./guard.js";
import type { OverLimit } from "./over-limit.js";
import type { TrialSample } from "./sizing.js";

type Sql = postgres.Sql | postgres.TransactionSql;
type Tx = postgres.TransactionSql;

/** How long after the first trial in a row without a measurement the next one waits, and the longest it does. */
const FIRST_RETRY_SEC = 600;
const LONGEST_RETRY_SEC = 86_400;
/** For closures, warnings and other events, which people rely on once their publisher is back. */
const LONGEST_EVENTS_RETRY_SEC = 3600;

/** Each wait is three times the one before, from ten minutes up to a day, or to an hour for `events`. */
export const trialDelaySec = (failures: number, events = false): number =>
  Math.min(
    events ? LONGEST_EVENTS_RETRY_SEC : LONGEST_RETRY_SEC,
    FIRST_RETRY_SEC * 3 ** Math.max(0, failures - 1),
  );

export const QUALIFICATION_STATES = [
  /** It was not measured as it is read now: its next poll is a trial. */
  "required",
  "running",
  /** Its last trial ended without a measurement: the next one begins by itself. */
  "failed",
  "qualified",
  /** It was measured, and does not fit a limit of the operator. */
  "over_limit",
] as const;
export type QualificationState = (typeof QUALIFICATION_STATES)[number];

/** What is known of a high-volume feed's trials and of its last measurement. */
export interface Qualification {
  /** How, by which role and under which approval it was tried or measured (`readingDigest`). */
  reading: string;
  role: string;
  generation: number;
  state: QualificationState;
  /** The trials in a row that ended without a measurement. */
  failures: number;
  /** When the next trial may begin, while that is still to come. */
  retryAt?: Date;
  /** Nobody saw the last one end: its process stopped, or what it wrote was rolled back. */
  unfinished: boolean;
  /** The last measurement there was. Another reader's says only what the same requests transferred. */
  sample?: TrialSample;
  overLimit?: OverLimit;
}

/** Whether a measurement is there for the reader and role a row names. */
export const isMeasured = ({ state }: Pick<Qualification, "state">) =>
  state === "qualified" || state === "over_limit";

export async function qualifications(
  sql: Sql,
  ids: readonly string[],
): Promise<Map<string, Qualification>> {
  const rows = await sql<
    {
      source_id: string;
      reading: string;
      role: string;
      generation: number;
      failures: number;
      retry_at: Date | null;
      unfinished: boolean;
      running: boolean;
      measured: boolean;
      sample: TrialSample | null;
      over_limit: OverLimit | null;
    }[]
  >`
    SELECT q.source_id, q.reading, q.role, q.generation, q.failures, q.sample, q.over_limit,
           CASE WHEN q.retry_at > clock_timestamp() THEN q.retry_at END AS retry_at,
           q.attempt_id IS NOT NULL AS unfinished, q.measured_at IS NOT NULL AS measured,
           COALESCE(a.outcome = 'running' AND ${sql.unsafe(ATTEMPT_AUTHORIZED)}, false) AS running
      FROM conditions.storage_qualification q
      LEFT JOIN conditions.source_poll_attempt a ON a.id = q.attempt_id
     WHERE q.source_id = ANY(${[...ids]}::text[])`;
  return new Map(
    rows.map((row): [string, Qualification] => [
      row.source_id,
      {
        reading: row.reading,
        role: row.role,
        generation: row.generation,
        state: row.over_limit
          ? "over_limit"
          : row.measured
            ? "qualified"
            : row.running
              ? "running"
              : row.failures > 0
                ? "failed"
                : "required",
        failures: row.failures,
        unfinished: row.unfinished,
        ...(row.retry_at ? { retryAt: row.retry_at } : {}),
        ...(row.sample ? { sample: row.sample } : {}),
        ...(row.over_limit ? { overLimit: row.over_limit } : {}),
      },
    ]),
  );
}

/** Whether `row` speaks of trials of this reading under this very approval. */
const isSame = (row: Qualification | undefined, reading: string, permit: WorkPermit) =>
  row?.reading === reading && row.role === permit.role && row.generation === permit.generation;

/**
 * The trial one poll of a feed without a measurement is. It is counted as one
 * without a measurement before anything is asked for, so that a process that
 * dies of it, or a publication that always fails, comes again later each time.
 */
export class Trial {
  private constructor(
    private readonly sql: postgres.Sql,
    private readonly permit: WorkPermit,
    /** What stood before it, which it goes back to if it was never meant to measure. */
    private readonly before: { failures: number; retryAt: Date | null },
    private readonly measures: boolean,
  ) {}

  /** `measures`: it asks for what says how things stand, and can come to a measurement. `events`: see {@link trialDelaySec}. */
  static async begin(
    sql: postgres.Sql,
    permit: WorkPermit,
    reading: string,
    row: Qualification | undefined,
    { measures, events }: { measures: boolean; events: boolean },
  ): Promise<Trial> {
    const same = isSame(row, reading, permit);
    const before = {
      failures: same && row ? row.failures : 0,
      retryAt: (same && row?.retryAt) || null,
    };
    const failures = before.failures + 1;
    await knownCommit(sql, async (tx) => {
      await holdPermit(tx, permit, "share");
      await tx`
        INSERT INTO conditions.storage_qualification AS q
          (source_id, reading, role, generation, attempt_id, failures, retry_at)
        VALUES (${permit.sourceId}, ${reading}, ${permit.role}, ${permit.generation}, ${permit.attemptId},
                ${failures}, clock_timestamp() + make_interval(secs => ${trialDelaySec(failures, events)}))
        ON CONFLICT (source_id) DO UPDATE SET reading = excluded.reading, role = excluded.role,
          generation = excluded.generation, attempt_id = excluded.attempt_id,
          failures = excluded.failures, retry_at = excluded.retry_at,
          measured_at = NULL, over_limit = NULL`;
    });
    return new Trial(sql, permit, before, measures);
  }

  /** It came to a measurement, in the transaction that publishes what it measured. */
  async measured(tx: Tx, sample: TrialSample): Promise<void> {
    if (!(await this.#store(tx, sample, null)))
      throw new NoRoom("interrupted", "held: another trial began during the publication");
  }

  /** It was measured and does not fit: what it would have published is rolled back, and this stays. */
  async stopped(sample: TrialSample, over: OverLimit): Promise<void> {
    await this.#store(this.sql, sample, over);
  }

  async #store(sql: Sql, sample: TrialSample, over: OverLimit | null): Promise<boolean> {
    const stored = await sql`
      UPDATE conditions.storage_qualification SET measured_at = clock_timestamp(),
             sample = ${sql.json(sample as never)}, over_limit = ${over && sql.json(over as never)},
             failures = 0, retry_at = NULL, attempt_id = NULL
       WHERE source_id = ${this.permit.sourceId} AND attempt_id = ${this.permit.attemptId}`;
    return stored.count === 1;
  }

  /**
   * It ended in order without a measurement. The next one still waits, and what
   * cannot measure the feed may be asked for meanwhile.
   */
  ended(sql: Sql = this.sql): Promise<void> {
    return this.#leave(sql, !this.measures);
  }

  /** Its process is stopped and says so: that counts neither for nor against the next one. */
  giveBack(): Promise<void> {
    return this.#leave(this.sql, true);
  }

  /** Does nothing once it was measured or has ended, since the row then names no attempt. */
  async #leave(sql: Sql, uncounted: boolean): Promise<void> {
    const { before, permit } = this;
    await sql`
      UPDATE conditions.storage_qualification SET attempt_id = NULL
             ${uncounted ? sql`, failures = ${before.failures}, retry_at = ${before.retryAt}` : sql``}
       WHERE source_id = ${permit.sourceId} AND attempt_id = ${permit.attemptId}`;
  }
}

/** Notes that an ordinary feed turned out to be a high-volume one: its next poll is a trial. */
export async function noteLarge(
  sql: postgres.Sql,
  permit: WorkPermit,
  reading: string,
): Promise<void> {
  await knownCommit(sql, async (tx) => {
    await holdPermit(tx, permit, "share");
    await tx`
      INSERT INTO conditions.storage_qualification (source_id, reading, role, generation)
      VALUES (${permit.sourceId}, ${reading}, ${permit.role}, ${permit.generation})
      ON CONFLICT (source_id) DO NOTHING`;
  });
}

/** Keeps what a measured feed's history will still come to, which grows with its stations. */
export const storeGrowth = (tx: Tx, sourceId: string, growthBytes: number) => tx`
  UPDATE conditions.storage_qualification
     SET sample = jsonb_set(sample, '{growthBytes}', to_jsonb(${growthBytes}::float8))
   WHERE source_id = ${sourceId} AND measured_at IS NOT NULL`;

/** A measurement that did not fit a limit fits now: the limit, the feed or what runs beside it changed. */
export const clearOverLimit = (sql: Sql, sourceId: string) => sql`
  UPDATE conditions.storage_qualification SET over_limit = NULL WHERE source_id = ${sourceId}`;
