import { readFileSync } from "node:fs";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoleState, runSource } from "../pipeline/run.js";
import { repoFeed } from "./helpers/catalog.js";

interface Location {
  evses: { uid: string; status: string; last_updated: string }[];
}
interface Status {
  location_id: string;
  evse_uid: string;
  status: string;
  last_updated: string;
}

const file = (name: string) =>
  readFileSync(
    new URL(`../../../../packages/charging/src/__tests__/fixtures/${name}`, import.meta.url),
    "utf8",
  );
const records = <T>(name: string) => (JSON.parse(file(name)) as { data: T[] }).data;

const feed = repoFeed("ch-bfe-charging");
const registry = productionRegistry();
const START = Date.parse("2026-12-29T10:40:00Z");
const MINUTES = 60_000;
const IONITY = "CH*IOY*249";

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

/** A poll of `source` as the service runs it, its roles kept from one to the next. */
function harness(source = feed) {
  const answers = {
    locations: records<Location>("ch-bfe-locations.json"),
    tariffs: records<object>("ch-bfe-tariffs.json"),
    /** What the walk from the beginning answers, and what an ask for changes from a time does. */
    status: records<Status>("ch-bfe-status.json"),
    changes: (_from: string): Status[] => [],
  };
  const down = new Set<keyof typeof answers>();
  let roles = createRoleState();
  /** As a process started again: nothing held from the polls before. */
  const restart = () => {
    roles = createRoleState();
  };
  let asked: string[] = [];
  /** `failing`: every role due fails, so the poll does. */
  const poll = async (minutes: number, failing = false) => {
    asked = [];
    const result = await runSource(source, {
      sql: db.sql,
      env: {},
      roles,
      fetch: async (input) => {
        const url = new URL(String(input));
        const from = url.searchParams.get("date_from");
        const path = url.pathname.split("/").pop() as "locations" | "status" | "tariffs";
        const role = path === "status" && from !== "2020-01-01T00:00:00Z" ? "changes" : path;
        asked.push(role === "changes" ? `changes ${from}` : role);
        if (down.has(role)) return new Response(null, { status: 403 });
        const data = role === "changes" ? answers.changes(from!) : answers[role];
        return new Response(JSON.stringify({ data, status_code: 1000 }));
      },
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => new Date(START + minutes * MINUTES).toISOString(),
      model: { registry, instanceId: "test.local" },
    });
    if (failing) expect(result.error).toContain("HTTP 403");
    else expect(result.error).toBeUndefined();
    return asked.sort();
  };
  return { answers, down, poll, restart };
}

const live = async (table: "feature" | "offer") =>
  (
    await db.sql<{ id: string }[]>`
      SELECT id FROM ${db.sql(`conditions.${table}`)}
       WHERE source_id = ${feed.id} AND tombstoned_at IS NULL ORDER BY id`
  ).map((r) => r.id);

/** The state in effect of each charge point of a site. */
const latest = async (site: string) =>
  Object.fromEntries(
    (
      await db.sql<{ component: string; value: string }[]>`
        SELECT template #>> '{subject,componentKey}' AS component, value_text AS value
          FROM conditions.observation_latest
         WHERE source_id = ${feed.id} AND feature_id = ${`oc:feature:${feed.id}:${site}`}
           AND NOT (reading ? 'validUntil')`
    ).map((r) => [r.component, r.value]),
  );

/** A status of an EVSE of the site as the API lists it. */
const ionity = (uid: string, status: string, last_updated: string): Status => ({
  ...records<Status>("ch-bfe-status.json").find((s) => s.evse_uid === uid)!,
  status,
  last_updated,
});

const states = {
  "CH*IOY*E213601": "charging",
  "CH*IOY*E213602": "available",
  "CH*IOY*E213603": "available",
  "CH*IOY*E213604": "charging",
  "CH*IOY*E213605": "charging",
  "CH*IOY*E213606": "blocked",
};

describe("Switzerland's national feed in storage", () => {
  it("takes the place of the sites published from the OICP files under the same id", async () => {
    const url = "https://data.geo.admin.ch/oicp";
    const oicp: CatalogFeed = {
      ...feed,
      format: "oicp",
      endpoints: {
        main: { url: `${url}/data`, cadenceSec: 3600 },
        status: { url: `${url}/status`, cadenceSec: 300 },
      },
    };
    await runSource(oicp, {
      sql: db.sql,
      env: {},
      roles: createRoleState(),
      fetch: async (input) =>
        new Response(file(String(input).endsWith("data") ? "oicp-data.json" : "oicp-status.json")),
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => new Date(START - 5 * MINUTES).toISOString(),
      model: { registry, instanceId: "test.local" },
    });
    const before = await live("feature");
    expect(before.length).toBeGreaterThan(0);

    const { poll } = harness();
    await poll(0);
    const after = await live("feature");
    expect(after).toHaveLength(5);
    expect(after.filter((id) => before.includes(id))).toEqual([]);

    // Their states end with them, once three complete polls bear out that every one is gone.
    const held = async () =>
      (
        await db.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM conditions.observation_latest
           WHERE source_id = ${feed.id} AND feature_id = ANY(${before})
             AND NOT (reading ? 'validUntil')`
      )[0]!.n;
    await poll(180);
    expect(await held()).toBeGreaterThan(0);
    await poll(360);
    expect(await held()).toBe(0);
    expect(await latest(IONITY)).toEqual(states);
  });

  it("asks for the changes since its last answer, which leave every other state as it was", async () => {
    const { answers, poll } = harness();
    expect(await poll(0)).toEqual([
      "changes 2026-12-29T10:39:00Z",
      "locations",
      "status",
      "tariffs",
    ]);
    expect(await latest(IONITY)).toEqual(states);

    answers.changes = () => [ionity("CH*IOY*E213602", "CHARGING", "2026-12-29T10:44:00Z")];
    expect(await poll(5)).toEqual(["changes 2026-12-29T10:39:00Z"]);
    expect(await latest(IONITY)).toEqual({ ...states, "CH*IOY*E213602": "charging" });
    expect(await poll(10)).toEqual(["changes 2026-12-29T10:44:00Z"]);
  });

  it("reads the changes of a long outage over as many answers as they take", async () => {
    const changes = feed.endpoints["changes"]!;
    const { answers, down, poll } = harness({
      ...feed,
      endpoints: {
        ...feed.endpoints,
        changes: { ...changes, pagination: { ...changes.pagination, pageSize: 3 } as never },
      },
    });
    await poll(0);
    down.add("changes");
    for (const minutes of [5, 30, 45]) await poll(minutes, true);
    expect(await latest(IONITY)).toEqual(states);

    down.delete("changes");
    const received = [
      ionity("CH*IOY*E213601", "AVAILABLE", "2026-12-29T10:50:00Z"),
      ionity("CH*IOY*E213602", "CHARGING", "2026-12-29T10:55:00Z"),
      ionity("CH*IOY*E213603", "CHARGING", "2026-12-29T11:00:00Z"),
      ionity("CH*IOY*E213604", "AVAILABLE", "2026-12-29T11:10:00Z"),
      ionity("CH*IOY*E213605", "AVAILABLE", "2026-12-29T11:20:00Z"),
    ];
    answers.changes = (from) =>
      received.filter((s) => Date.parse(s.last_updated) >= Date.parse(from)).slice(0, 3);
    // From its last answer, at 10:40, on.
    expect(await poll(50)).toEqual([
      "changes 2026-12-29T10:39:00Z",
      "changes 2026-12-29T10:59:00Z",
      "changes 2026-12-29T11:19:00Z",
    ]);
    expect(await latest(IONITY)).toEqual({
      "CH*IOY*E213601": "available",
      "CH*IOY*E213602": "charging",
      "CH*IOY*E213603": "charging",
      "CH*IOY*E213604": "available",
      "CH*IOY*E213605": "available",
      "CH*IOY*E213606": "blocked",
    });
  });

  describe("where the list dates a stale state after the status that replaced it", () => {
    /** As three eCarUp EVSEs of 29 December: UNKNOWN minutes to hours after AVAILABLE or CHARGING. */
    const reversed = (locations: Location[]) => {
      for (const { evses } of locations)
        for (const evse of evses)
          if (evse.uid.startsWith("CH*IOY*")) {
            evse.status = "UNKNOWN";
            evse.last_updated = "2026-12-29T10:39:30Z";
          }
    };

    it("a first poll without the status role reads no state, and the next one the right ones", async () => {
      const { answers, down, poll } = harness();
      reversed(answers.locations);
      down.add("status").add("changes");
      await poll(0);
      expect(await live("feature")).toHaveLength(5);
      expect(await latest(IONITY)).toEqual({});
      down.clear();
      await poll(5);
      expect(await latest(IONITY)).toEqual(states);
    });

    it("the states stand while the status role fails, after a restart and once it is back", async () => {
      const { answers, down, poll, restart } = harness();
      reversed(answers.locations);
      await poll(0);
      const alpenland = await latest("CH*SHE*430");
      expect(alpenland).toEqual({ "1688": "available", "1690": "unknown" });
      down.add("status").add("changes");
      // Each reads the location list again, and so parses in full.
      for (const minutes of [180, 185, 365, 545]) {
        if (minutes === 185) restart();
        expect(await poll(minutes)).toContain("locations");
        expect(await latest(IONITY)).toEqual(states);
        expect(await latest("CH*SHE*430")).toEqual(alpenland);
      }
      expect(await live("feature")).toHaveLength(5);
      down.clear();
      await poll(550);
      expect(await latest(IONITY)).toEqual(states);
    });
  });

  it("keeps the prices while the tariffs fail, also after a restart", async () => {
    const { down, poll, restart } = harness();
    await poll(0);
    const offers = await live("offer");
    expect(offers).toHaveLength(5);
    down.add("tariffs");
    await poll(180);
    restart();
    await poll(185);
    expect(await live("offer")).toEqual(offers);
  });
});
