import { productionRegistry } from "@openconditions/model-registry";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  dropExpiredObservationPartitions,
  ensureObservationPartitions,
  retentionClasses,
} from "../observation-partitions.js";
import { rollupObservations } from "../observation-rollup.js";
import { writeSnapshot } from "../write-records.js";
import { observationDraft } from "./drafts.js";

const registry = productionRegistry();
const MIN = 60_000;
const HOUR = 60 * MIN;
const BEGIN = Date.parse("2026-10-01T22:00:00Z");
const STEPS = 90;
const SOURCES = ["nl-ndw-flow", "de-test-flow"];

let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 4 } });
  sql = db.sql;
});
afterAll(async () => {
  await db?.close();
});

/** The same numbers in [0, 1) on every run. */
function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return state / 0x80000000;
  };
}

interface Reading {
  site: string;
  start: number;
  value: number;
}

const draftOf = (source: string, { site, start, value }: Reading) =>
  observationDraft(
    "traffic.speed",
    { type: "quantity", value, unit: "km/h" },
    {
      at: new Date(start).toISOString(),
      aggregation: "mean",
      sourceId: source,
      subject: { kind: "feature", featureId: site },
    },
  );

/** Before which instants a poll may have been told to keep nothing. */
async function announced(): Promise<number> {
  const [row] = await sql<{ until: Date | null }[]>`
    SELECT greatest(finalized_before, closing_before) AS until
      FROM conditions.observation_rollup_progress WHERE period = 'hourly'`;
  return row?.until?.getTime() ?? -Infinity;
}

it("keeps what a plain model keeps while two sources, closings and drops run side by side", async () => {
  const random = numbers(7);
  const below = (n: number) => Math.floor(random() * n);
  const history = new Map<string, Map<number, number>>();
  const latest = new Map<string, Reading>();
  const closed = new Map<string, unknown>();
  let refused = 0;
  let frontier = -Infinity;

  for (let step = 0; step < STEPS; step++) {
    const now = BEGIN + step * 20 * MIN;
    const clock = new Date(now);
    if (step % 3 === 0) {
      await ensureObservationPartitions(sql, { classes: retentionClasses(registry), now: clock });
      await dropExpiredObservationPartitions(sql, { now: clock, registry });
    }
    const polls = SOURCES.map((source) => ({
      source,
      readings: Array.from({ length: 6 }, (): Reading => {
        const late = random() < 0.3 ? below(9 * 60) : below(15);
        return {
          site: `oc:feature:${source}:s${below(3)}`,
          start: Math.floor((now - late * MIN) / (5 * MIN)) * 5 * MIN,
          value: below(1300) / 10,
        };
      }),
    }));
    const before = await announced();
    const closing = random() < 0.5;
    const pause = below(20);
    const [written] = await Promise.all([
      Promise.all(
        polls.map(({ source, readings }) =>
          writeSnapshot(
            sql,
            source,
            { observations: readings.map((reading) => draftOf(source, reading)) },
            { registry, instanceId: "test.local", now: clock.toISOString(), complete: false },
          ),
        ),
      ),
      closing &&
        new Promise((resolve) => setTimeout(resolve, pause)).then(() =>
          rollupObservations(sql, { registry, period: "hourly", now: clock }),
        ),
    ]);
    const after = await announced();
    for (const [i, { source, readings }] of polls.entries()) {
      const { rejected, observations } = written[i]!;
      expect(rejected).toEqual([]);
      const past = (until: number) => readings.filter(({ start }) => start < until).length;
      // A poll keeps to what was announced when it began, in full.
      const until = observations.pastRollup === past(before) ? before : after;
      expect(observations.pastRollup, `${source} at step ${step}`).toBe(past(until));
      refused += observations.pastRollup;
      for (const reading of readings) {
        const { site, start, value } = reading;
        if (start >= until) {
          const kept = history.get(site) ?? new Map<number, number>();
          history.set(site, kept.set(start, value));
        }
        const shown = latest.get(site);
        if (shown === undefined || start >= shown.start) latest.set(site, reading);
      }
    }
    if (step < STEPS - 1 && !closing) continue;
    if (step === STEPS - 1) {
      // Nothing writes any more, so what was announced can be closed.
      await rollupObservations(sql, { registry, period: "hourly", now: clock });
    }
    const [progress] = await sql<{ through: Date | null }[]>`
      SELECT finalized_before AS through FROM conditions.observation_rollup_progress
       WHERE period = 'hourly'`;
    frontier = progress?.through?.getTime() ?? -Infinity;
    const summaries = new Map(
      (
        await sql<
          { site: string; hour: Date; n: number; min: number; max: number; mean: number }[]
        >`
          SELECT l.feature_id AS site, r.hour_utc AS hour, r.sample_count AS n, r.min, r.max, r.mean
            FROM conditions.observation_rollup_hourly r
            JOIN conditions.observation_latest l USING (series_id)`
      ).map(({ site, hour, ...summary }) => [`${site} ${hour.getTime()}`, summary]),
    );
    for (const [site, kept] of history) {
      for (const hour of new Set([...kept.keys()].map((t) => Math.floor(t / HOUR) * HOUR))) {
        const key = `${site} ${hour}`;
        if (hour + HOUR > frontier) {
          expect(summaries.has(key), key).toBe(false);
          continue;
        }
        const values = [...kept].flatMap(([t, v]) => (t >= hour && t < hour + HOUR ? [v] : []));
        expect(summaries.get(key), key).toEqual({
          n: values.length,
          min: Math.min(...values),
          max: Math.max(...values),
          mean: expect.closeTo(values.reduce((sum, v) => sum + v, 0) / values.length, 9),
        });
        // Closed once and for all.
        expect(summaries.get(key)).toEqual(closed.get(key) ?? summaries.get(key));
        closed.set(key, summaries.get(key));
      }
    }
  }

  const end = BEGIN + (STEPS - 1) * 20 * MIN;
  const stored = await sql<{ site: string; start: Date; value: number }[]>`
    SELECT l.feature_id AS site, o.phenomenon_start AS start, o.value_num AS value
      FROM conditions.observation o JOIN conditions.observation_latest l USING (series_id)
     WHERE o.phenomenon_start >= ${new Date(end - 24 * HOUR).toISOString()}`;
  const list = (rows: Reading[]) => rows.map((r) => `${r.site} ${r.start} ${r.value}`).sort();
  expect(list(stored.map((row) => ({ ...row, start: row.start.getTime() })))).toEqual(
    list(
      [...history].flatMap(([site, kept]) =>
        [...kept].flatMap(([start, value]) =>
          start >= end - 24 * HOUR ? [{ site, start, value }] : [],
        ),
      ),
    ),
  );
  const shown = await sql<{ site: string; start: Date; value: number }[]>`
    SELECT feature_id AS site, effective_from AS start, value_num AS value
      FROM conditions.observation_latest`;
  expect(list(shown.map((row) => ({ ...row, start: row.start.getTime() })))).toEqual(
    list([...latest.values()]),
  );
  // The run was worth it: hours closed, and some readings came too late for theirs.
  expect(closed.size).toBeGreaterThan(50);
  expect(refused).toBeGreaterThan(20);
}, 120_000);
