import { readFileSync } from "node:fs";
import { createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoleState } from "../pipeline/run.js";
import { readSourceOperationalStatus } from "../pipeline/source-status.js";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";

type Item = Record<string, unknown>;

const items = (path: string): Item[] =>
  JSON.parse(readFileSync(new URL(`../../../../packages/${path}`, import.meta.url), "utf8")).items;

const ocpdb = (name: string) => items(`ocpi/src/__tests__/fixtures/ocpdb-${name}.json`);
const parkapi = (name: string) => items(`parking/src/__tests__/fixtures/parkapi-v3-${name}.json`);

const registry = productionRegistry();
const START = Date.parse("2026-10-06T03:00:00Z");
const DAY = 86_400_000;

/** A collection with a list of its sources: its answers by the last part of their address. */
interface Collection {
  feed: string;
  answers: () => Record<string, Item[]>;
  /** The answer that lists its sites, the source the cases are about, and its sites. */
  main: string;
  source: string;
  sites: string[];
  others: string[];
}

const COLLECTIONS: Collection[] = [
  {
    feed: "de-bw-mobidata-charging",
    answers: () => ({
      locations: ocpdb("locations"),
      tariffs: ocpdb("tariffs"),
      "tariff-associations": ocpdb("associations"),
      sources: ocpdb("sources"),
      evses: [],
    }),
    main: "locations",
    source: "bnetza_api",
    sites: ["72555"],
    others: ["308744", "308745"],
  },
  {
    feed: "de-bw-mobidata-parking",
    answers: () => ({
      "parking-sites": parkapi("sites"),
      sources: parkapi("sources"),
      "parking-spots": [],
    }),
    main: "parking-sites",
    source: "vrs_kirchheim",
    sites: ["16590"],
    others: ["19776", "19780", "43273"],
  },
];

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await db?.close();
}, 30_000);

describe.each(COLLECTIONS)("the source list of $feed", (collection) => {
  const feed = repoFeed(collection.feed);

  async function harness() {
    await ensureObservationPartitions(db.sql, {
      now: new Date(START),
      classes: retentionClasses(registry),
    });
    await syncSources(db.sql, [feed]);
    const answers: Record<string, Item[] | undefined> = collection.answers();
    const roles = createRoleState();
    const fetchState = createFetchState();
    const poll = (day: number) =>
      runSource(feed, {
        sql: db.sql,
        roles,
        fetchState,
        fetch: async (input) => {
          const list = answers[new URL(String(input)).pathname.split("/").pop()!];
          return list === undefined
            ? new Response(null, { status: 503 })
            : Response.json({ items: list, total_count: list.length });
        },
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        now: () => new Date(START + day * DAY).toISOString(),
        model: { registry, instanceId: "test.local" },
      });
    /** The stored sites with their name and the day they lapse. */
    const stored = async () =>
      Object.fromEntries(
        (
          await db.sql<{ id: string; name: string; expires: Date | null }[]>`
            SELECT id, record #>> '{name,0,text}' AS name, expires_at AS expires
              FROM conditions.feature WHERE source_id = ${feed.id} AND tombstoned_at IS NULL`
        ).map(({ id, name, expires }) => [
          id.replace(`oc:feature:${feed.id}:`, ""),
          { name, until: expires === null ? null : (expires.getTime() - START) / DAY },
        ]),
      );
    const named = async () =>
      (await readSourceOperationalStatus(db.sql))
        .get(feed.id)
        ?.unlicensedSources?.map((s) => [s.source, s.license]) ?? [];
    /** How many series still have a reading in force. */
    const live = async () =>
      (
        await db.sql<{ live: number }[]>`
          SELECT count(*)::int AS live FROM conditions.observation_latest
           WHERE source_id = ${feed.id} AND NOT (reading ? 'validUntil')`
      )[0]!.live;
    return { answers, poll, stored, named, live };
  }
  /** Every site's name ends with the day it was answered on. */
  const on = (day: number, sites: Item[]) => sites.map((site) => ({ ...site, name: `day ${day}` }));
  const all = [...collection.sites, ...collection.others].sort();

  it("leaves a source out while the list lacks it, and publishes it once it is named", async () => {
    const { answers, poll, stored, named } = await harness();
    const sites = answers[collection.main]!;
    const list = answers["sources"]!;
    answers["sources"] = list.filter(({ uid }) => uid !== collection.source);
    expect((await poll(0)).error).toBeUndefined();
    expect(Object.keys(await stored()).sort()).toEqual([...collection.others].sort());
    expect(await named()).toContainEqual([
      expect.stringMatching(/^(bnetza_api|source 41)$/),
      "not in the source list",
    ]);

    answers["sources"] = list;
    answers[collection.main] = on(1, sites);
    expect((await poll(1)).error).toBeUndefined();
    expect(Object.keys(await stored()).sort()).toEqual(all);
    expect(JSON.stringify(await named())).not.toContain("not in the source list");

    // A list that lacks it again publishes nothing new of it and ends nothing yet.
    answers["sources"] = list.filter(({ uid }) => uid !== collection.source);
    answers[collection.main] = on(2, sites);
    expect((await poll(2)).error).toBeUndefined();
    const after = await stored();
    for (const id of collection.sites) expect(after[id]).toEqual({ name: "day 1", until: 16 });
    for (const id of collection.others) expect(after[id]).toEqual({ name: "day 2", until: null });
  }, 60_000);

  it("goes by the last accepted list when none can be read", async () => {
    const { answers, poll, stored } = await harness();
    const sites = answers[collection.main]!;
    expect((await poll(0)).error).toBeUndefined();
    answers["sources"] = undefined;
    answers[collection.main] = on(1, sites);
    expect((await poll(1)).error).toBeUndefined();
    expect(await stored()).toEqual(
      Object.fromEntries(all.map((id) => [id, { name: "day 1", until: null }])),
    );
    const upstream = await db.sql<{ license: string | null }[]>`
      SELECT record #>> '{provenance,upstream,0,license}' AS license FROM conditions.feature
       WHERE id = ${`oc:feature:${feed.id}:${collection.sites[0]!}`}`;
    expect(upstream[0]?.license).toMatch(/^(CC-BY-4\.0|DL-DE-BY-2\.0)$/);
  }, 60_000);

  it.each([
    ["ends all of it at the next poll under a licence that bars reuse", "cc-by-nc/4.0", {}],
    ["keeps its sites a while under a licence nobody knows", "Lizenz 5.0", { until: 15 }],
  ])(
    "%s, when that is so of every source",
    async (_, license, left: { until?: number }) => {
      const { answers, poll, stored, live } = await harness();
      expect((await poll(0)).error).toBeUndefined();
      expect(await live()).toBeGreaterThan(0);
      answers["sources"] = answers["sources"]!.map((source) => ({
        ...source,
        attribution_license: license,
        attribution_url: null,
      }));
      // One record in a shape nobody can read says nothing of the others.
      answers[collection.main] = [...on(1, answers[collection.main]!), { id: 1 }];
      expect(await poll(1)).toMatchObject({
        outcome: "changed",
        skipped: { unlicensed: expect.any(Number) },
      });
      const sites = Object.entries(await stored());
      expect(sites.map(([id]) => id).sort()).toEqual(left.until === undefined ? [] : all);
      for (const [, { name, until }] of sites) {
        expect(name).not.toBe("day 1");
        expect(until).toBe(left.until);
      }
      expect(await live()).toBe(0);
    },
    60_000,
  );

  it("publishes nothing before the first list", async () => {
    const { answers, poll, stored } = await harness();
    const list = answers["sources"]!;
    answers["sources"] = undefined;
    expect((await poll(0)).error).toBeDefined();
    answers["sources"] = [];
    expect((await poll(1)).error).toBeDefined();
    expect(await stored()).toEqual({});
    answers["sources"] = list;
    expect((await poll(2)).error).toBeUndefined();
    expect(Object.keys(await stored()).sort()).toEqual(all);
  }, 60_000);
});
