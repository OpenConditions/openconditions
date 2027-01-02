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
 * An answer that would end most of what is stored is held back until further answers
 * agree with it. What a reader sees meanwhile, what makes them agree, and what never does.
 */
const registry = productionRegistry();
const START = Date.parse("2026-06-25T17:00:00Z");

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

const iso = (minute: number) => new Date(START + minute * 60_000).toISOString();

/** A feed of the catalogue under an id of the test's own, and what its publisher answers. */
async function harness(
  id: string,
  name: string,
  cls: "situation" | "feature",
  answer: (listed: readonly string[], url: string) => Response,
) {
  const { endpoints, disabled: _, ...rest } = repoFeed(id);
  const feed = {
    ...rest,
    id: name,
    cadenceSec: 300,
    endpoints: { main: { ...endpoints["main"]!, cadenceSec: 300 } },
  };
  await syncSources(db.sql, [feed]);
  const roles = createRoleState();
  const fetchState = createFetchState();
  const ids = async () =>
    (
      await db.sql<{ id: string }[]>`
        SELECT source_record_id AS id FROM ${db.sql(`conditions.${cls}`)}
         WHERE source_id = ${name} AND tombstoned_at IS NULL`
    )
      .map((row) => row.id)
      .sort();
  const poll = (minute: number, listed: readonly string[]) =>
    runSource(feed, {
      sql: db.sql,
      roles,
      fetchState,
      fetch: async (url) => answer(listed, String(url)),
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => iso(minute),
      model: { registry, instanceId: "test.local" },
    });
  const status = async () =>
    (
      await db.sql<{ last_error: string | null; last_outcome: string }[]>`
        SELECT last_error, last_outcome FROM conditions.source_status WHERE source = ${name}`
    )[0]!;
  return { feed, poll, ids, status };
}

const nzta = JSON.parse(
  readFileSync(
    new URL(
      "../../../../packages/roads/src/__tests__/fixtures/nzta-nz/road-events.geojson",
      import.meta.url,
    ),
    "utf8",
  ),
) as { features: { properties: Record<string, unknown> }[] };

/** Road events of a JSON list, which shows when it is cut. */
const events = (name: string) =>
  harness("nz-nzta-events", name, "situation", (listed, url) =>
    Response.json({
      ...nzta,
      // Its second layer lists nothing here.
      features: url.includes("/FeatureServer/1/")
        ? []
        : listed.map((id) => ({
            ...nzta.features[0]!,
            // Two events of the same kind close to each other would be one.
            geometry: {
              type: "Point",
              coordinates: [170 + (Number(id) % 100) / 20, -45 + Number(id) / 1000],
            },
            properties: { ...nzta.features[0]!.properties, eventId: id },
          })),
    }),
  );

/** Car parks of a table, which cut at the end of a row reads as a shorter one. */
const carParks = (name: string) =>
  harness(
    "es-md-madrid-parking",
    name,
    "feature",
    (listed) =>
      new Response(
        ["PK;NOMBRE;DESCRIPCION;LONGITUD;LATITUD"]
          .concat(
            listed.map((id) => `${id};Aparcamiento ${id};Plazas: 100;-3.7${id.slice(-2)};40.4`),
          )
          .join("\r\n")
          .concat("\r\n"),
      ),
  );

const named = (prefix: string, from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `${prefix}${100 + from + i}`);

describe("a large change in a list that goes on living", () => {
  it("shows within ten minutes, whatever opens and closes meanwhile", async () => {
    const { poll, ids, status } = await events("living-events");
    const before = named("1", 0, 40);
    expect((await poll(0, before)).error).toBeUndefined();
    // A storm: 25 of the 40 are over and 25 others began. One more ends and one begins at every poll.
    const at = (n: number) => [...named("1", n, 15), ...named("2", 0, 25 + n)];
    for (const [minute, n] of [
      [5, 0],
      [10, 1],
    ] as const) {
      expect((await poll(minute, at(n))).error).toMatch(/25 others \(turnover of ids|26 others/);
      expect(await ids()).toEqual(before.sort());
      // What is held back, since when, and until when at the earliest.
      expect((await status()).last_error).toContain(
        `held back since ${iso(5)}, until ${iso(15)} at the earliest`,
      );
    }
    expect((await poll(15, at(2))).error).toBeUndefined();
    expect(await ids()).toEqual(at(2).sort());
    expect((await status()).last_error).toBeNull();
  });

  it("shows for a table that shrank to less than half and goes on changing", async () => {
    const { poll, ids } = await carParks("living-table");
    await poll(0, named("1", 0, 40));
    const at = (n: number) => [...named("1", n, 18), ...named("2", 0, n)];
    expect((await poll(5, at(0))).error).toMatch(/shrank from 40 to 18/);
    expect((await poll(10, at(1))).error).toMatch(/shrank from 40 to 18/);
    expect((await poll(15, at(2))).error).toBeUndefined();
    expect(await ids()).toEqual(at(2).sort());
  });

  it("waits for a third answer, however long the first two are apart", async () => {
    const { poll, status } = await events("slow-events");
    await poll(0, named("1", 0, 40));
    await poll(5, named("2", 0, 40));
    await poll(25, named("2", 0, 40));
    // Ten minutes are long over, and the next poll comes five minutes later.
    expect((await status()).last_error).toContain(
      `2 answer(s) in a row agree, held back since ${iso(5)}, until ${iso(30)} at the earliest`,
    );
    expect((await poll(30, named("2", 0, 40))).error).toBeUndefined();
  });

  it("is not lost with a publication that fails after it was believed", async () => {
    const { poll, ids } = await events("failed-write");
    await poll(0, named("1", 0, 40));
    for (const minute of [5, 10]) await poll(minute, named("2", 0, 40));
    await db.sql`ALTER TABLE conditions.situation ADD CONSTRAINT refused
                   CHECK (source_record_id <> '2100') NOT VALID`;
    try {
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect((await poll(15, named("2", 0, 40))).error).toMatch(/refused/);
    } finally {
      await db.sql`ALTER TABLE conditions.situation DROP CONSTRAINT refused`;
    }
    expect(await ids()).toEqual(named("1", 0, 40));
    expect((await poll(20, named("2", 0, 40))).error).toBeUndefined();
    expect(await ids()).toEqual(named("2", 0, 40));
  });
});

/** Car parks of a table that says as well how many spaces some of them have left. */
const liveCarParks = (name: string, live: () => number) =>
  harness(
    "de-bb-potsdam-parking",
    name,
    "feature",
    (listed) =>
      new Response(
        ["Parkplatz;Kapazitaet;Belegung;Dynamische Daten;Geo Point"]
          .concat(
            listed.map(
              (id, i) =>
                `${id};100;${10 + i};${i < live() ? "True" : "False"};` +
                `52.4${id.slice(-2)},13.0${id.slice(-2)}`,
            ),
          )
          .join("\r\n")
          .concat("\r\n"),
      ),
  );

describe("a list that is not to be believed", () => {
  it("is forgotten once the whole one is back, whatever becomes of its states", async () => {
    let live = 40;
    const { poll, ids, status } = await liveCarParks("whole-without-states", () => live);
    const whole = named("P", 0, 40);
    await poll(0, whole);
    const cut = whole.slice(0, 12);
    for (const minute of [5, 10]) await poll(minute, cut);
    // The list is back. Most of its states are not, and are held back themselves.
    live = 12;
    expect(await poll(15, whole)).toMatchObject({ outcome: "partial" });
    expect((await status()).last_error).not.toMatch(/shrank/);
    live = 40;
    // So the next one that is cut is the first again.
    for (const minute of [20, 25]) {
      expect((await poll(minute, cut)).error).toMatch(/shrank from 40 to 12/);
      expect(await ids()).toEqual([...whole].sort());
    }
  });

  it("is forgotten once the whole one is back, as often as it is cut", async () => {
    const { poll, ids } = await carParks("flickering-table");
    const whole = named("1", 0, 40);
    await poll(0, whole);
    for (let minute = 5; minute <= 90; minute += 10) {
      expect((await poll(minute, whole.slice(0, 12))).error).toMatch(/shrank.*1 answer/);
      expect((await poll(minute + 5, whole)).error).toBeUndefined();
      expect(await ids()).toEqual([...whole].sort());
    }
  });

  it("is not confirmed while it changes places with another one", async () => {
    const { poll, ids } = await events("alternating-events");
    const stored = named("1", 0, 40);
    await poll(0, stored);
    for (let minute = 5; minute <= 50; minute += 5) {
      const other = minute % 10 === 0 ? named("2", 0, 40) : named("3", 0, 40);
      expect((await poll(minute, other)).error).toMatch(/turnover of ids, 1 answer/);
    }
    expect(await ids()).toEqual(stored);
  });

  it("is not confirmed cut, though the list it is cut from is new as well", async () => {
    const { poll, ids } = await carParks("new-and-cut-table");
    const stored = named("1", 0, 40);
    const whole = named("2", 0, 40);
    await poll(0, stored);
    for (const [minute, listed] of [
      [5, whole],
      [10, whole.slice(0, 10)],
      [15, whole],
      [20, whole.slice(0, 10)],
      [25, whole],
      [30, whole],
    ] as const) {
      expect((await poll(minute, listed)).error).toBeDefined();
      expect(await ids()).toEqual(stored);
    }
    expect((await poll(35, whole)).error).toBeUndefined();
    expect(await ids()).toEqual(whole);
  });

  it("is not confirmed empty by lists that are not", async () => {
    const { poll, ids } = await events("emptied-events");
    const stored = named("1", 0, 40);
    await poll(0, stored);
    for (const minute of [5, 10]) expect((await poll(minute, [])).error).toMatch(/shrank.*to 0/);
    expect((await poll(15, named("2", 0, 40))).error).toMatch(/turnover of ids, 1 answer/);
    expect((await poll(20, [])).error).toMatch(/shrank.*1 answer/);
    expect((await poll(25, [])).error).toMatch(/shrank.*2 answer/);
    expect(await ids()).toEqual(stored);
    expect((await poll(30, [])).error).toBeUndefined();
    expect(await ids()).toEqual([]);
  });
});
