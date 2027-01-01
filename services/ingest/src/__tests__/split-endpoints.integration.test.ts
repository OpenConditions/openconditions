import { readFileSync } from "node:fs";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { permitAcquisition } from "../acquisition/permit.js";
import { registerApiRoutes } from "../api/routes.js";
import { DEFAULT_SETTINGS, withSettings } from "../instance/configuration.js";
import type { SourceStatusUpdate } from "../pipeline/source-status.js";
import { archiveReadiness } from "../setup/recovery.js";
import { approveFeed, recordPoll } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { age, exported, scheduledWorker, standing, sweepNow } from "./helpers/scheduled-worker.js";
import { testStorage } from "./helpers/storage.js";

/**
 * A source's endpoints fall due apart. What each of its parts is read from keeps
 * the part current though no poll ever brings all of it, and only that part.
 */
const registry = productionRegistry();
const DAY = 1440;
/** What a daily endpoint may be asked late: two ticks of five minutes, and ten minutes for a longer poll. */
const LATE = 20;
const START = Date.now() - 5 * 86_400_000;

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  for (const now of [START, Date.now()])
    await ensureObservationPartitions(db.sql, {
      now: new Date(now),
      classes: retentionClasses(registry),
    });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await db?.close();
}, 30_000);

/** The ids the public reads of a source now. */
async function shown(source: string, path: "features" | "offers" | "observations/latest") {
  const api = Fastify();
  onTestFinished(() => api.close());
  registerApiRoutes(api, db.sql, { registry });
  const response = await api.inject(`/${path}?source=${source}`);
  expect(response.statusCode, response.body).toBe(200);
  return (response.json().records as { id: string }[]).map(({ id }) => id).sort();
}

describe("prices read from two daily endpoints that answer five minutes apart", () => {
  const feed = repoFeed("de-bw-mobidata-charging");
  const items = (name: string) =>
    JSON.parse(
      readFileSync(
        new URL(
          `../../../../packages/ocpi/src/__tests__/fixtures/ocpdb-${name}.json`,
          import.meta.url,
        ),
        "utf8",
      ),
    ).items as Record<string, unknown>[];

  /** Its sites without states of their own: the live list has them. */
  const sites = () =>
    items("locations").map((location) => ({
      ...location,
      evses: (location["evses"] as object[]).map((evse) => ({ ...evse, status: "STATIC" })),
    }));

  /** The publisher, whose tariffs take half a minute at the first poll: the associations are late ever after. */
  async function worker() {
    await syncSources(db.sql, [feed]);
    await approveFeed(db.sql, feed);
    const states = ["262347503", "262347502", "262347501", "262347500", "259994189", "259994190"];
    const says = { shrunk: false, repeated: false };
    let first = true;
    const polls = await scheduledWorker(db.sql, feed, {
      start: START,
      answer(role, { wait }) {
        const list: object[] =
          role === "main"
            ? sites()
            : role === "status"
              ? states.slice(0, says.shrunk ? 2 : undefined).map((uid) => ({
                  uid,
                  status: "AVAILABLE",
                  status_last_updated: new Date(START - 300_000).toISOString(),
                }))
              : role === "changes"
                ? []
                : items(role);
        if (role === "associations" && says.repeated) list.splice(1, 1, list[0]!);
        if (role === "tariffs" && first) {
          first = false;
          wait(30_000);
        }
        return Response.json({ items: list, total_count: list.length });
      },
    });
    /** Polls after the time since the last poll has passed on PostgreSQL's clock too. */
    let last = 0;
    const later = async (minute: number) => {
      await age(db.sql, feed.id, minute - last);
      last = minute;
      return polls.tick(minute);
    };
    return { ...polls, says, later };
  }

  it("keeps them for as long as both go on answering", async () => {
    const w = await worker();
    expect((await w.tick(0)).error).toBeUndefined();
    const offers = await shown(feed.id, "offers");
    expect(offers.length).toBeGreaterThan(0);
    for (const day of [1, 2, 3, 4]) {
      // Each endpoint answers once a day, and never with the other.
      expect((await w.later(day * DAY)).error).toBeUndefined();
      expect(w.asked).toEqual(expect.arrayContaining(["main", "status", "tariffs"]));
      expect(w.asked).not.toContain("associations");
      expect(await shown(feed.id, "offers")).toEqual(offers);
      expect((await w.later(day * DAY + 5)).error).toBeUndefined();
      expect(w.asked).toContain("associations");
      expect(w.asked).not.toContain("tariffs");
      // Two days and a little from the older of the two, which answered five minutes ago.
      expect((await standing(db.sql, feed.id)).offers).toBe(2 * DAY + LATE - 5);
      expect(await sweepNow(db.sql)).toMatchObject({ orphaned: 0 });
      expect(await shown(feed.id, "offers")).toEqual(offers);
    }
    const { offersUntil } = await exported(db.sql, feed.id);
    expect(offersUntil).toBeGreaterThan(Date.now() + 86_400_000);
  }, 120_000);

  it("lets them lapse when one of the two stops", async () => {
    const w = await worker();
    await w.tick(0);
    w.says.repeated = true;
    expect((await w.later(DAY)).error).toBeUndefined();
    expect(w.asked).not.toContain("associations");
    expect(await w.later(DAY + 5)).toMatchObject({ outcome: "partial" });
    // It is still due when the others are, and their answers are not accepted beside it.
    expect(await w.later(2 * DAY)).toMatchObject({ outcome: "partial" });
    expect(w.asked).toEqual(expect.arrayContaining(["main", "tariffs", "associations"]));
    // They are asked again at once, and it waits longer after its second failure.
    expect(await w.later(2 * DAY + 5)).toMatchObject({ outcome: "changed" });
    expect(w.asked).toEqual(expect.arrayContaining(["main", "tariffs"]));
    expect(w.asked).not.toContain("associations");
    expect((await standing(db.sql, feed.id)).offers).toBe(LATE - 5);
    await age(db.sql, feed.id, LATE);
    const { offers, records } = await standing(db.sql, feed.id);
    expect(offers).toBe(-5);
    expect(records).toBe(2 * DAY);
    expect(await shown(feed.id, "offers")).toEqual([]);
    expect(await shown(feed.id, "features")).not.toEqual([]);
  }, 120_000);

  it.each(["a rejected association", "a withheld live list", "a rolled back publication"])(
    "counts nothing of a poll that ended in %s",
    async (failure) => {
      const w = await worker();
      await w.tick(0);
      /** How long after the others the associations answer from here on. */
      let late = 5;
      if (failure === "a withheld live list") {
        // The tariffs came with it, and go with it: also when they are asked again at once.
        w.says.shrunk = true;
        for (const minute of [DAY, DAY + 5]) {
          expect(await w.later(minute)).toMatchObject({ outcome: "partial", withheld: 4 });
          expect(w.asked).toContain("tariffs");
        }
        w.says.shrunk = false;
        late = 10;
        expect((await w.later(DAY + late)).error).toBeUndefined();
        expect(w.asked).toContain("associations");
        expect(w.asked).not.toContain("tariffs");
      } else {
        expect((await w.later(DAY)).error).toBeUndefined();
        if (failure === "a rejected association") {
          w.says.repeated = true;
          expect(await w.later(DAY + 5)).toMatchObject({ outcome: "partial" });
          w.says.repeated = false;
        } else {
          // The last statement of the publication fails, and all of it with that.
          await db.sql.unsafe(`
            CREATE FUNCTION conditions.refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$
              BEGIN RAISE EXCEPTION 'not now'; END $$;
            CREATE TRIGGER refuse_write BEFORE UPDATE ON conditions.source_poll_attempt
              FOR EACH ROW WHEN (NEW.outcome = 'changed')
              EXECUTE FUNCTION conditions.refuse_write()`);
          expect((await w.later(DAY + 5)).error).toMatch(/not now/);
          await db.sql`DROP FUNCTION conditions.refuse_write CASCADE`;
        }
      }
      // One of the two is a day old and the other was never accepted since.
      expect((await standing(db.sql, feed.id)).offers).toBe(DAY + LATE - late);
      for (const minute of [2 * DAY, 2 * DAY + late])
        expect((await w.later(minute)).error).toBeUndefined();
      expect((await standing(db.sql, feed.id)).offers).toBe(2 * DAY + LATE - late);
    },
    120_000,
  );

  it("hands the source back and reopens its archive once both answered since", async () => {
    const { sql } = db;
    const w = await worker();
    await w.tick(0);
    await sql`INSERT INTO conditions.instance_recovery
      (origin, exported_at, exported_revision, restored_at, resumed_at)
      VALUES ('database', now() - interval '1 day', 1, now(), now())`;
    await sql`INSERT INTO conditions.source_authority
      (source_id, logical_id, origin, generation, shown_origin, shown_generation, chosen_at, chosen_by)
      VALUES (${feed.id}, ${feed.id}, NULL, 2, 'peer', 1, now(), 'test')`;
    const received = async () =>
      (
        await sql<{ peer: boolean }[]>`
          SELECT conditions.source_is_received(${feed.id}) AS peer`
      )[0]!.peer;
    expect((await w.tick(DAY)).error).toBeUndefined();
    expect([await archiveReadiness(sql), await received()]).toEqual(["waiting", true]);
    expect((await w.tick(DAY + 5)).error).toBeUndefined();
    expect([await archiveReadiness(sql), await received()]).toEqual(["ready", false]);
  }, 120_000);
});

describe("a daily register whose live states are asked for every three days", () => {
  const feed = repoFeed("fr-irve-charging");
  const fixture = (part: string) =>
    readFileSync(
      new URL(
        `../../../../packages/charging/src/__tests__/fixtures/irve-${part}.csv`,
        import.meta.url,
      ),
      "utf8",
    );

  it.each([304, 200])(
    "stands by its own daily answers of %i, its states by theirs",
    async (code) => {
      const { sql } = db;
      await sql`INSERT INTO conditions.instance_state (revision, capacity)
      VALUES (1, '{"databaseBytes":100000000000}')
      ON CONFLICT (id) DO UPDATE SET capacity = excluded.capacity`;
      await syncSources(sql, [feed]);
      await approveFeed(sql, feed);
      let version = 0;
      const w = await scheduledWorker(sql, feed, {
        start: START,
        storage: await testStorage(sql),
        answer(role, { etag, now }) {
          if (etag === `"${role}-${version}"`) return new Response(null, { status: 304 });
          const observed = new Date(now - 60_000).toISOString();
          const body =
            role === "status"
              ? fixture("dynamic").replace(/2026-10-0[^,]+/g, observed)
              : fixture(role === "main" ? "static" : "tariffs");
          return new Response(body, { headers: { etag: `"${role}-${version}"` } });
        },
      });
      expect(await w.tick(0)).toMatchObject({ outcome: "changed" });
      const features = await shown(feed.id, "features");
      const offers = await shown(feed.id, "offers");
      expect(features).toHaveLength(5);
      expect(offers.length).toBeGreaterThan(0);
      expect(await shown(feed.id, "observations/latest")).not.toEqual([]);
      const measured = async () =>
        (
          await sql<{ at: Date }[]>`
          SELECT measured_at AS at FROM conditions.storage_qualification WHERE source_id = ${feed.id}`
        )[0]!.at;
      const qualified = await measured();

      // Only the states are slowed down, just after the first success.
      const slower = permitAcquisition(
        withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { status: 3 * 86_400 } }),
      );
      await approveFeed(sql, slower);
      w.job.adopt(slower);
      const before = await standing(sql, feed.id);
      for (const day of [1, 2]) {
        await age(sql, feed.id, DAY);
        if (code === 200) version++;
        const polled = await w.tick(day * DAY);
        expect(w.asked).toEqual(["main?", "tariffs?"]);
        expect(polled.error).toBeUndefined();
        expect(polled.outcome).toBe(code === 200 ? "changed" : "validated_unchanged");
        const now = await standing(sql, feed.id);
        expect(now.records).toBeGreaterThan(DAY);
        expect(now.offers).toBeGreaterThan(DAY);
        // The states are as old as they are.
        expect(now.readings).toBe(before.readings - day * DAY);
        expect(await shown(feed.id, "observations/latest")).toEqual([]);
        expect(await shown(feed.id, "features")).toEqual(features);
        expect(await shown(feed.id, "offers")).toEqual(offers);
      }
      // Nor does a register alone measure what the feed takes.
      expect(await measured()).toEqual(qualified);

      await age(sql, feed.id, DAY - 60);
      expect(await sweepNow(sql)).toMatchObject({ orphaned: 0 });
      expect(await shown(feed.id, "features")).toEqual(features);
      expect(await shown(feed.id, "offers")).toEqual(offers);
      await age(sql, feed.id, 60);
      expect((await w.tick(3 * DAY)).error).toBeUndefined();
      expect(w.asked).toContain("status?");
      expect((await standing(sql, feed.id)).readings).toBeGreaterThan(0);
    },
    120_000,
  );
});

describe("what one poll makes of a source's parts", () => {
  const SOURCE = "parts";
  const register = { outcome: "validated_unchanged", publicationFresh: false, basesOnly: true };
  const poll = (update: object, hours = 24) =>
    recordPoll(
      db.sql,
      SOURCE,
      {
        outcome: "validated_unchanged",
        networkValidated: true,
        freshnessWindowSec: 900,
        ...update,
      } as SourceStatusUpdate,
      { cadenceSec: 300, slowestCadenceSec: hours * 3600, freshnessWindowSec: 900 },
    );
  const accepted = async () =>
    (
      await db.sql`
        SELECT accepted_attempt_id, accepted_finished_at, last_success_at, freshness_deadline
          FROM conditions.source_status WHERE source = ${SOURCE}`
    )[0];

  it("counts each endpoint by the interval that accepted it", async () => {
    await poll({ answered: { offers: { tariffs: true, associations: true } } });
    await age(db.sql, SOURCE, 600);
    // Both are asked for hourly from now on, and one of them has answered since.
    await poll({ answered: { offers: { tariffs: true, associations: false } } }, 1);
    expect((await standing(db.sql, SOURCE)).offers).toBe(120);
    await age(db.sql, SOURCE, 30);
    await poll({ answered: { offers: { tariffs: false, associations: true } } }, 1);
    expect((await standing(db.sql, SOURCE)).offers).toBe(90);
  });

  it("moves nothing but the register's own part with a register alone", async () => {
    await poll({ answered: { readings: { status: true }, records: { main: true } } });
    await age(db.sql, SOURCE, 600);
    const before = await accepted();
    const held = await standing(db.sql, SOURCE);
    await poll({ ...register, answered: { readings: { status: false }, records: { main: true } } });
    expect(await accepted()).toEqual(before);
    expect(await standing(db.sql, SOURCE)).toEqual({ ...held, records: 2880 });
    // A record it had to leave out changes nothing about the others. A partial answer does.
    for (const [outcome, minutes] of [
      ["changed", 2880],
      ["partial", 2820],
    ] as const) {
      await age(db.sql, SOURCE, 60);
      await poll({
        ...register,
        outcome,
        answered: { records: { main: true } },
        publication: {
          activeEvents: 1,
          rowCount: 1,
          inserted: 0,
          updated: 0,
          deleted: 0,
          rejected: 1,
        },
      });
      expect((await standing(db.sql, SOURCE)).records).toBe(minutes);
    }
  });

  it("remembers a register that answered before the states ever did", async () => {
    const answered = (main: boolean) => ({
      readings: { status: !main },
      offers: { main },
      records: { main },
    });
    await poll({ ...register, answered: answered(true) });
    // It stands by its own acceptance. How things are nobody has said yet.
    const alone = await standing(db.sql, SOURCE);
    expect(alone).toMatchObject({ offers: 2880, records: 2880 });
    expect(alone.readings).toBeLessThan(0);
    await poll({ answered: answered(false) });
    expect(await standing(db.sql, SOURCE)).toEqual({ readings: 30, offers: 2880, records: 2880 });
  });

  it("renews no part the sweep ended until it is published again", async () => {
    const answered = { offers: { tariffs: true }, records: { main: true } };
    await poll({ answered });
    await age(db.sql, SOURCE, 3000);
    await db.sql`UPDATE conditions.source_status
      SET records_swept_at = now(), offers_swept_at = now() WHERE source = ${SOURCE}`;
    await db.sql`UPDATE conditions.source_endpoint e
      SET ended = ARRAY(SELECT x FROM (VALUES ('offers', offers_until), ('records', records_until)) p (x, until)
                         WHERE until IS NOT NULL) WHERE source_id = ${SOURCE}`;
    await poll({ answered });
    expect(await standing(db.sql, SOURCE)).toMatchObject({
      readings: 30,
      offers: -120,
      records: -120,
    });
    await poll({ answered, restated: { records: true } });
    expect(await standing(db.sql, SOURCE)).toMatchObject({ offers: -120, records: 2880 });
    await poll({ answered, restated: { offers: true } });
    expect(await standing(db.sql, SOURCE)).toMatchObject({ offers: 2880, records: 2880 });
  });
});
