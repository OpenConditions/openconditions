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

/** A poll of the feed as the service runs it, its roles kept from one to the next. */
function harness() {
  const answers = {
    locations: records<object>("ch-bfe-locations.json"),
    tariffs: records<object>("ch-bfe-tariffs.json"),
    /** What the walk from the beginning answers, and what an ask for changes does. */
    status: records<Status>("ch-bfe-status.json"),
    changes: [] as Status[],
  };
  const down = new Set<keyof typeof answers>();
  let roles = createRoleState();
  /** As a process started again: nothing held from the polls before. */
  const restart = () => {
    roles = createRoleState();
  };
  let asked: string[] = [];
  const poll = async (minutes: number) => {
    asked = [];
    const result = await runSource(feed, {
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
        return new Response(JSON.stringify({ data: answers[role], status_code: 1000 }));
      },
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => new Date(START + minutes * MINUTES).toISOString(),
      model: { registry, instanceId: "test.local" },
    });
    expect(result.error).toBeUndefined();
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

    answers.changes = [
      {
        ...answers.status.find((s) => s.evse_uid === "CH*IOY*E213602")!,
        status: "CHARGING",
        last_updated: "2026-12-29T10:44:00Z",
      },
    ];
    expect(await poll(5)).toEqual(["changes 2026-12-29T10:39:00Z"]);
    expect(await latest(IONITY)).toEqual({ ...states, "CH*IOY*E213602": "charging" });
    expect(await poll(10)).toEqual(["changes 2026-12-29T10:44:00Z"]);
  });

  it("keeps the states while the status role fails, also after a restart", async () => {
    const { down, poll, restart } = harness();
    await poll(0);
    down.add("status").add("changes");
    await poll(180);
    expect(await latest(IONITY)).toEqual(states);
    restart();
    await poll(185);
    // The list's older states do not replace those read before.
    expect(await latest(IONITY)).toEqual(states);
    expect(await live("feature")).toHaveLength(5);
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
