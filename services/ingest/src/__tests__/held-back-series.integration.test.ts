import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, expect, it } from "vitest";
import { catalogueSources } from "../sources.js";
import { testPlan } from "./helpers/catalog.js";
import { FLOW, flowFeed, flowPoller, type Site } from "./helpers/flow-poll.js";

let db: TestDatabase;
const START = Date.now() - 20 * 3_600_000;
const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();
const stations = (n: number, prefix = "s"): Site[] =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`,
    line: [[5 + i / 10_000, 52]],
    lanes: [{ key: "l1", speed: 60 + (i % 30), count: 2 }],
    speedOnly: true,
  }));

beforeEach(async () => {
  db = await createTestDatabase({ pool: { max: 3 } });
  const { sql } = db;
  const classes = retentionClasses(productionRegistry());
  await ensureObservationPartitions(sql, { classes, now: new Date() });
  await syncSources(sql, catalogueSources({ ...testPlan([]).catalog, feeds: [flowFeed()] }));
});
afterEach(() => db.close());

const status = async () =>
  (
    await db.sql`SELECT last_outcome AS outcome, last_error AS error FROM conditions.source_status WHERE source = ${FLOW}`
  )[0];
const count = async (prefix = "s") =>
  (
    await db.sql`SELECT count(*)::int AS n FROM conditions.observation_latest
                  WHERE source_id = ${FLOW} AND feature_id LIKE ${`oc:feature:${FLOW}:${prefix}%`}`
  )[0]!["n"];
const outputs = ["speeds"];

it("publishes a network that was mostly away at its first poll, and says meanwhile what it waits for", async () => {
  const poll = flowPoller(db.sql, outputs);
  expect((await poll(at(0), stations(10))).outcome).toBe("changed");
  expect((await poll(at(1), stations(300))).error).toContain("290 new series of traffic.speed");
  expect(await status()).toMatchObject({
    outcome: "failed",
    error: expect.stringContaining(`So far it came in 1, the first at ${at(1)}`),
  });
  expect(await count()).toBe(10);
  // Another process goes on from there.
  const restarted = flowPoller(db.sql, outputs);
  expect((await restarted(at(6), stations(300))).error).toContain("So far it came in 2");
  expect(await restarted(at(12), stations(300))).toMatchObject({ outcome: "changed" });
  expect(await count()).toBe(300);
  expect(await status()).toEqual({ outcome: "changed", error: null });
  // Its size is what counts from now on.
  expect((await restarted(at(13), stations(450))).error).toBeUndefined();
}, 60_000);

it("keeps out stations that have other names with every poll, and stores no name of them", async () => {
  const poll = flowPoller(db.sql, outputs);
  await poll(at(0), stations(120));
  for (let n = 1; n <= 12; n++)
    expect((await poll(at(5 * n), stations(130, `n${n}x`))).error).toMatch(/^held back: /);
  expect((await status())!["error"]).toContain("Each poll so far brought other ones");
  expect(await count()).toBe(120);
  expect(await count("n")).toBe(0);
  const [row] = await db.sql`SELECT state::text AS state FROM conditions.observation_turnover`;
  expect(row!["state"]).not.toMatch(/oc:feature|test-flow/);
  expect((await poll(at(65), stations(120))).outcome).toBe("changed");
}, 60_000);

it("publishes a rename of all its places with the poll that confirms it", async () => {
  const poll = flowPoller(db.sql, outputs, undefined, { whole: true });
  await poll(at(0), stations(120));
  expect((await poll(at(1), stations(130, "r"))).error).toContain(
    "states 0 of the 120 stored features",
  );
  expect((await poll(at(6), stations(130, "r"))).error).toContain("2 answer(s) in a row agree");
  expect((await poll(at(12), stations(130, "r"))).outcome).toBe("changed");
  expect(await count("r")).toBe(130);
}, 60_000);

it("takes stations back at once whose readings had expired", async () => {
  const poll = flowPoller(db.sql, outputs);
  await poll(at(0), stations(10));
  for (const n of [1, 6, 12]) await poll(at(n), stations(300));
  await db.sql`UPDATE conditions.observation_latest SET expires_at = ${at(60)}::timestamptz`;
  expect((await poll(at(600), stations(300))).outcome).toBe("changed");
  expect(
    await db.sql`SELECT 1 FROM conditions.observation_latest WHERE expires_at IS NULL`,
  ).toHaveLength(300);
}, 60_000);
