import { readFileSync } from "node:fs";
import { createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createRoleState } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";

/**
 * Whoever changes the form of one field still lists the entries nobody can read then. What is
 * stored of them stands, what can be read takes effect, and what is gone ends.
 */
const registry = productionRegistry();
const START = Date.parse("2026-06-25T17:00:00Z");
const HOUR = 60;
const DAY = 24 * HOUR;

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
  await ensureObservationPartitions(db.sql, {
    now: new Date(START),
    classes: retentionClasses(registry),
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
}, 120_000);
afterAll(async () => {
  vi.restoreAllMocks();
  await db?.close();
}, 30_000);

const fixture = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../../../packages/${path}`, import.meta.url), "utf8"));
const iso = (minute: number) => new Date(START + minute * 60_000).toISOString();

/** A feed of the catalogue under an id of the test's own, polled by the clock the test gives. */
async function harness(id: string, name: string, cls: "situation" | "feature") {
  const { endpoints, ...rest } = repoFeed(id);
  const feed = { ...rest, id: name, endpoints: { main: endpoints["main"]! } };
  await syncSources(db.sql, [feed]);
  const roles = createRoleState();
  const fetchState = createFetchState();
  const live = () =>
    db.sql<{ id: string; until: Date | null }[]>`
      SELECT source_record_id AS id, expires_at AS until FROM ${db.sql(`conditions.${cls}`)}
       WHERE source_id = ${name} AND tombstoned_at IS NULL ORDER BY id`;
  return {
    poll: (minute: number, body: unknown) =>
      runSource(feed, {
        sql: db.sql,
        roles,
        fetchState,
        credentials: { "au-nsw-tfnsw.api_key": "key" },
        // New Zealand's second layer lists nothing here.
        fetch: async (url) =>
          Response.json(
            String(url).includes("/FeatureServer/1/")
              ? { type: "FeatureCollection", features: [] }
              : body,
          ),
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        now: () => iso(minute),
        model: { registry, instanceId: "test.local" },
      }),
    live,
    ids: async () => (await live()).map((row) => row.id),
    status: async () =>
      (
        await db.sql`
          SELECT last_error, last_outcome, consecutive_failures, freshness_deadline
            FROM conditions.source_status WHERE source = ${name}`
      )[0]!,
  };
}

const nzta = fixture("roads/src/__tests__/fixtures/nzta-nz/road-events.geojson") as {
  features: { properties: Record<string, unknown> }[];
};
interface Entry {
  id: string;
  /** Its place has a form nobody reads. */
  unread?: boolean;
  text?: string;
}
/** New Zealand's road events as a list of `entries`. */
const closures = (entries: readonly Entry[]) => ({
  ...nzta,
  features: entries.map(({ id, unread, text }) => {
    const at = [170 + (Number(id) % 100) / 20, -45 + Number(id) / 1000];
    return {
      ...nzta.features[0]!,
      geometry: unread ? { type: "Place", at } : { type: "Point", coordinates: at },
      properties: {
        ...nzta.features[0]!.properties,
        eventId: id,
        ...(text === undefined ? {} : { locationArea: text }),
      },
    };
  }),
});
const named = (from: number, to: number): Entry[] =>
  Array.from({ length: to - from }, (_, i) => ({ id: String(100 + from + i) }));
const unread = (entries: readonly Entry[]) => entries.map((entry) => ({ ...entry, unread: true }));
const idsOf = (...entries: readonly (readonly Entry[])[]) =>
  entries
    .flat()
    .map(({ id }) => id)
    .sort();

describe("events that name themselves", () => {
  it("stand for as long as they are listed, though most of them cannot be read", async () => {
    const { poll, ids, status } = await harness("nz-nzta-events", "changed-form", "situation");
    await poll(0, closures(named(0, 40)));
    expect((await status())["last_error"]).toBeNull();
    const changed = unread(named(0, 26));
    // Long after as many answers agreed as confirm any other change, and after every bound.
    for (const minute of [5, 10, 15, 20, 25, 6 * HOUR, 4 * DAY, 30 * DAY]) {
      expect(await poll(minute, closures([...changed, ...named(26, 40)]))).toMatchObject({
        outcome: "changed",
        deleted: 0,
        rejected: 26,
      });
      expect(await ids()).toEqual(idsOf(named(0, 40)));
      expect((await status())["last_error"]).toBe(
        "26 entries of the answer cannot be read; 26 stored situation(s) they name stand as they " +
          `were last read (since ${iso(5)})`,
      );
    }
  });

  it("let everything beside them open, change and end at once", async () => {
    const { poll, ids, status } = await harness("nz-nzta-events", "living-beside", "situation");
    await poll(0, closures(named(0, 40)));
    const changed = unread(named(0, 26));
    await poll(5, closures([...changed, ...named(26, 40)]));
    // Three open, one ends that could be read, and one that could not.
    const next = [...changed.slice(1), ...named(27, 43)];
    expect(await poll(10, closures(next))).toMatchObject({ inserted: 3, deleted: 2 });
    expect(await ids()).toEqual(idsOf(named(1, 26), named(27, 43)));
    // Once they can be read again, nothing is left of it.
    const text = "Another area";
    const all = named(1, 43).map((entry) => ({ ...entry, text }));
    expect(await poll(15, closures(all))).toMatchObject({ inserted: 1, deleted: 0 });
    expect(await ids()).toEqual(idsOf(named(1, 43)));
    expect((await status())["last_error"]).toBeNull();
    expect(
      await db.sql`SELECT 1 FROM conditions.source_unread WHERE source_id = 'living-beside'`,
    ).toHaveLength(0);
  });

  it("stand as well where fewer than half of the list cannot be read", async () => {
    const { poll, ids } = await harness("nz-nzta-events", "few-changed", "situation");
    await poll(0, closures(named(0, 40)));
    for (const minute of [5, 10, 15, 20]) {
      await poll(minute, closures([...unread(named(0, 10)), ...named(10, 40)]));
      expect(await ids()).toEqual(idsOf(named(0, 40)));
    }
  });

  it("stand where nobody can read any of them, and the poll says that it failed", async () => {
    const { poll, ids, status } = await harness("nz-nzta-events", "all-changed", "situation");
    await poll(0, closures(named(0, 40)));
    const fresh = (await status())["freshness_deadline"];
    const until = async () =>
      (
        await db.sql<{ at: Date }[]>`
          SELECT records_until AS at FROM conditions.source_evidence WHERE source = 'all-changed'`
      )[0]!.at.getTime();
    let before = await until();
    for (const [failures, minute] of [5, 10, 15, 20].entries()) {
      const polled = await poll(minute, closures(unread(named(0, 40))));
      expect(polled).toMatchObject({ outcome: "failed", deleted: 0 });
      expect(polled.error).toMatch(/every usable record of the snapshot was rejected \(40\)/);
      expect(await ids()).toEqual(idsOf(named(0, 40)));
      expect(await status()).toMatchObject({
        last_outcome: "failed",
        consecutive_failures: failures + 1,
        last_error: expect.stringMatching(/rejected \(40\).*40 stored situation\(s\) they name/),
        // It heard nothing of how things are now.
        freshness_deadline: fresh,
      });
      // The source's polls carry them on, or the sweep would end them within the hour.
      const now = await until();
      expect(now).toBeGreaterThan(before);
      before = now;
    }
    // One that is no longer listed is gone, whatever the others are like.
    await poll(25, closures(unread(named(1, 40))));
    expect(await ids()).toEqual(idsOf(named(1, 40)));
  });

  it("do not stand for entries the publisher never writes readably", async () => {
    const { poll, ids, status } = await harness("nz-nzta-events", "noise", "situation");
    const noise = unread(named(50, 80));
    await poll(0, closures([...named(0, 6), ...noise]));
    expect(await poll(5, closures([...named(0, 1), ...noise]))).toMatchObject({
      outcome: "changed",
      deleted: 5,
    });
    expect(await ids()).toEqual(["100"]);
    expect((await status())["last_error"]).toBeNull();
  });
});

describe("records whose entries do not say which they are", () => {
  const sites = (
    fixture("parking/src/__tests__/fixtures/tfnsw-full-list.json") as Record<string, unknown>[]
  ).slice(0, 3);
  const nameless = (site: Record<string, unknown>) => ({ ...site, facility_id: null });

  it("stay for a week where they are places, and no longer", async () => {
    const { poll, ids, status } = await harness(
      "au-nsw-tfnsw-parking",
      "nameless-sites",
      "feature",
    );
    await poll(0, sites);
    const all = await ids();
    expect(all).toHaveLength(3);
    const [first, ...others] = sites;
    const body = [first, ...others.map(nameless)];
    for (const minute of [5, 10, 15, 6 * DAY, 7 * DAY]) {
      expect(await poll(minute, body)).toMatchObject({ deleted: 0 });
      expect(await ids()).toEqual(all);
      expect((await status())["last_error"]).toContain(
        "2 entries of the answer cannot be read; 2 stored feature(s) it does not name may be " +
          `among them and stand until ${iso(5 + 7 * DAY)} at the latest (since ${iso(5)})`,
      );
    }
    expect(await poll(5 + 7 * DAY, body)).toMatchObject({ deleted: 2 });
    expect(await ids()).toEqual([String(first!["facility_id"])]);
    // What nobody can read now is of nothing that is stored.
    expect((await status())["last_error"]).toBeNull();
    expect(await poll(10 + 7 * DAY, body)).toMatchObject({ deleted: 0 });
  });

  it("stay for three days where they are events, each from when it went missing", async () => {
    const { poll, ids } = await harness("nz-nzta-events", "nameless-events", "situation");
    /** A list with `n` entries that are not even objects. */
    const list = (n: number, rest: Entry[]) => ({
      ...nzta,
      features: [...closures(rest).features, ...Array.from({ length: n }, () => null)],
    });
    await poll(0, list(0, named(0, 40)));
    await poll(5, list(2, named(2, 40)));
    expect(await ids()).toEqual(idsOf(named(0, 40)));
    // As many as before cannot be read, so the next one that is missing is none of them.
    expect(await poll(10, list(2, named(3, 40)))).toMatchObject({ deleted: 1 });
    expect(await ids()).toEqual(idsOf(named(0, 2), named(3, 40)));
    // One more cannot be read, just as another went missing.
    await poll(DAY, list(3, named(4, 40)));
    expect(await ids()).toEqual(idsOf(named(0, 2), named(3, 40)));
    expect(await poll(5 + 3 * DAY, list(3, named(4, 40)))).toMatchObject({ deleted: 2 });
    expect(await poll(4 * DAY - 5, list(3, named(4, 40)))).toMatchObject({ deleted: 0 });
    expect(await poll(4 * DAY, list(3, named(4, 40)))).toMatchObject({ deleted: 1 });
    expect(await ids()).toEqual(idsOf(named(4, 40)));
  });

  it("end as soon as nothing is left that could be them", async () => {
    const { poll, ids } = await harness("au-nsw-tfnsw-parking", "nameless-mended", "feature");
    await poll(0, sites);
    const all = await ids();
    await poll(5, [sites[0], ...sites.slice(1).map(nameless)]);
    expect(await ids()).toEqual(all);
    expect(await poll(10, sites.slice(0, 2))).toMatchObject({ deleted: 1 });
    expect(await ids()).toEqual(sites.slice(0, 2).map((site) => String(site["facility_id"])));
  });
});

it("carries a record whose format gives each answer's records a time of their own", async () => {
  const { poll, live } = await harness("au-wa-mainroads-closures-events", "timed", "situation");
  const list = fixture("roads/src/__tests__/fixtures/wa-webeoc/live.geojson") as {
    features: object[];
  };
  expect((await poll(0, list)).error).toBeUndefined();
  const before = await live();
  expect(before.length).toBeGreaterThan(0);
  const until = before[0]!.until!.getTime();
  const unplaced = {
    ...list,
    features: list.features.map((f) => ({ ...f, geometry: null })),
  };
  expect((await poll(10, unplaced)).error).toBeUndefined();
  const after = await live();
  expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id));
  expect(after[0]!.until!.getTime()).toBe(until + 10 * 60_000);
});
