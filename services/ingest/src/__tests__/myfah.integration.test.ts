import { readFileSync } from "node:fs";
import { crc32, deflateRawSync } from "node:zlib";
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
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";

interface Answer {
  Locations: {
    id: string;
    evses: {
      uid: string;
      status: string;
      last_updated: string;
      connectors: {
        _openapiTariffs?: {
          elements: { price_components: { type: string; price: string }[] }[];
        }[];
      }[];
    }[];
  }[];
}

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../../../../packages/charging/src/__tests__/fixtures/${name}`, import.meta.url),
      "utf8",
    ),
  ) as Answer;

/** A zip archive of one deflated entry, as the register serves its files. */
function zipped(name: string, body: string): Buffer {
  const data = Buffer.from(body);
  const packed = deflateRawSync(data);
  const file = Buffer.from(name);
  const sizes = Buffer.alloc(16);
  sizes.writeUInt32LE(crc32(data), 0);
  sizes.writeUInt32LE(packed.length, 4);
  sizes.writeUInt32LE(data.length, 8);
  sizes.writeUInt16LE(file.length, 12);
  const local = Buffer.alloc(14);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  const entry = Buffer.alloc(16);
  entry.writeUInt32LE(0x02014b50, 0);
  entry.writeUInt16LE(20, 4);
  entry.writeUInt16LE(20, 6);
  entry.writeUInt16LE(8, 10);
  const directory = Buffer.concat([entry, sizes, Buffer.alloc(14), file]);
  const start = Buffer.concat([local, sizes, file, packed]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(start.length, 16);
  return Buffer.concat([start, directory, end]);
}

const feed = repoFeed("gr-myfah-charging");
const registry = productionRegistry();
const START = Date.parse("2026-12-30T13:21:43Z");
const HERAKLION = "GR*PPC*GR-PPC-Scs42946-L";
const POINT = "GR-PPC-EDEIBLUE-JNYY-65-1";

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  await ensureObservationPartitions(db.sql, {
    now: new Date(START),
    classes: retentionClasses(registry),
  });
  await syncSources(db.sql, [feed]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await db?.close();
}, 30_000);

/** A poll of the feed as the service runs it, its roles kept from one to the next. */
function harness() {
  const answers = {
    static: fixture("gr-myfah-static.json"),
    dynamic: fixture("gr-myfah-dynamic.json"),
  };
  const down = new Set<string>();
  /** The files answered as unchanged, over all polls. */
  const unchanged: string[] = [];
  let roles = createRoleState();
  let fetchState = createFetchState();
  /** As a process started again: nothing held from the polls before. */
  const restart = () => {
    roles = createRoleState();
    fetchState = createFetchState();
  };
  /** `error`: what the poll fails with. */
  const poll = async (minutes: number, error?: string) => {
    const asked: string[] = [];
    const result = await runSource(feed, {
      sql: db.sql,
      env: {},
      roles,
      fetchState,
      fetch: async (input, init) => {
        const role = String(input).includes(".static.") ? "static" : "dynamic";
        asked.push(role);
        if (down.has(role)) return new Response("unavailable", { status: 500 });
        const body = `\uFEFF${JSON.stringify(answers[role])}`;
        const etag = `"${crc32(body)}"`;
        if (new Headers(init?.headers).get("if-none-match") === etag) {
          unchanged.push(role);
          return new Response(null, { status: 304 });
        }
        return new Response(new Uint8Array(zipped(`GR.IDRO.${role}.json`, body)), {
          headers: { etag },
        });
      },
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => new Date(START + minutes * 60_000).toISOString(),
      model: { registry, instanceId: "test.local" },
    });
    if (error === undefined) expect(result.error).toBeUndefined();
    else expect(result.error).toContain(error);
    return asked.sort();
  };
  return { answers, down, poll, restart, unchanged };
}

const live = async (table: "feature" | "offer") =>
  (
    await db.sql<{ id: string }[]>`
      SELECT id FROM ${db.sql(`conditions.${table}`)}
       WHERE source_id = ${feed.id} AND tombstoned_at IS NULL ORDER BY id`
  ).map((r) => r.id);

/** The energy price of the one offer the connectors of Makraion name, which must be stored. */
const priceOf = async () =>
  (
    await db.sql<{ amount: string }[]>`
      SELECT o.record #>> '{elements,0,components,1,price,amount}' AS amount
        FROM conditions.feature f,
             jsonb_array_elements(f.record->'components') c,
             jsonb_array_elements_text(c->'details'->'tariffRefs') ref,
             conditions.offer o
       WHERE f.id = ${`oc:feature:${feed.id}:GR*NRG*GR-NRG-S129964`}
         AND o.id = ref AND o.tombstoned_at IS NULL`
  ).map((r) => r.amount);

/** The state in effect of each charge point in Heraklion. */
const latest = async () =>
  Object.fromEntries(
    (
      await db.sql<{ component: string; value: string }[]>`
        SELECT template #>> '{subject,componentKey}' AS component, value_text AS value
          FROM conditions.observation_latest
         WHERE source_id = ${feed.id} AND feature_id = ${`oc:feature:${feed.id}:${HERAKLION}`}
           AND NOT (reading ? 'validUntil')`
    ).map((r) => [r.component, r.value]),
  );

describe("Greece's national feed in storage", () => {
  it("reads the zipped files, and between two reads of the locations the states alone", async () => {
    const { answers, poll } = harness();
    expect(await poll(0)).toEqual(["dynamic", "static"]);
    const sites = await live("feature");
    const offers = await live("offer");
    expect(sites).toHaveLength(7);
    expect(offers.length).toBeGreaterThan(0);
    expect((await latest())[POINT]).toBe("available");

    const evse = answers.dynamic.Locations.find((l) => l.id === "GR-PPC-Scs42946-L")!.evses.find(
      (e) => e.uid === POINT,
    )!;
    evse.status = "CHARGING";
    evse.last_updated = "2026-12-30T13:30:00";
    expect(await poll(10)).toEqual(["dynamic"]);
    expect((await latest())[POINT]).toBe("charging");
    expect(await live("feature")).toEqual(sites);
    expect(await live("offer")).toEqual(offers);
  });

  it("replaces a changed price when the locations are due, though they did not change", async () => {
    const { answers, poll, restart, unchanged } = harness();
    await poll(0);
    const offers = await live("offer");
    expect(await priceOf()).toEqual(["0.42"]);

    const [evse] = answers.dynamic.Locations.find((l) => l.id === "GR-NRG-S129964")!.evses;
    const [element] = evse!.connectors[0]!._openapiTariffs![0]!.elements;
    element!.price_components.find((c) => c.type === "ENERGY")!.price = "0.4300";
    await poll(10);
    expect(await priceOf()).toEqual(["0.42"]);
    // The register makes the status file anew every ten minutes.
    evse!.last_updated = "2026-12-30T19:20:00";
    await poll(360);
    expect(unchanged).toEqual(["static"]);
    expect(await priceOf()).toEqual(["0.43"]);
    const after = await live("offer");
    expect(after).toHaveLength(offers.length);
    expect(after.filter((id) => !offers.includes(id))).toHaveLength(1);
    restart();
    await poll(370);
    expect(await priceOf()).toEqual(["0.43"]);
    expect(await live("offer")).toEqual(after);
  });

  it("keeps what is stored when the status file comes damaged", async () => {
    const { answers, poll } = harness();
    await poll(0);
    const stored = async () => [await live("feature"), await live("offer"), await latest()];
    const before = await stored();
    answers.dynamic = { Locations: [{}] } as Answer;
    await poll(10, "gives no states");
    await poll(360, "gives no states");
    answers.dynamic = answers.static;
    await poll(720, "gives no prices");
    expect(await stored()).toEqual(before);
  });

  it.each([200, 304])(
    "keeps the sites, states and prices through a status outage and restart (locations HTTP %i)",
    async (status) => {
      const { answers, down, poll, restart, unchanged } = harness();
      await poll(0);
      const stored = async () => [await live("feature"), await live("offer"), await latest()];
      const deadline = async () => {
        const [row] = await db.sql<{ freshness_deadline: Date }[]>`
          SELECT freshness_deadline FROM conditions.source_status WHERE source = ${feed.id}`;
        return row!.freshness_deadline;
      };
      const before = await stored();
      const freshUntil = await deadline();
      expect(freshUntil).toEqual(new Date(START + 60 * 60_000));
      down.add("dynamic");
      // Reordered locations can be published with held states. A 304 alone
      // has nothing to publish. Neither answer confirms the old states.
      if (status === 200) answers.static.Locations.reverse();
      expect(await poll(360, status === 304 ? "status: HTTP 500" : undefined)).toEqual([
        "dynamic",
        "static",
      ]);
      expect(unchanged).toEqual(status === 304 ? ["static"] : []);
      expect(await stored()).toEqual(before);
      expect(await deadline()).toEqual(freshUntil);
      restart();
      await poll(370, "HTTP 500");
      expect(await stored()).toEqual(before);
      expect(await deadline()).toEqual(freshUntil);
      down.clear();
      await poll(380);
      expect(await stored()).toEqual(before);
      expect(await deadline()).toEqual(new Date(START + (380 + 60) * 60_000));
    },
  );
});
