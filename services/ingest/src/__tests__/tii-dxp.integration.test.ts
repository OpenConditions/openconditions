import { readFileSync } from "node:fs";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRoleState, runSource } from "../pipeline/run.js";
import { repoFeed } from "./helpers/catalog.js";

interface Answer {
  cpo: {
    idro_id: string;
    locations?: { evses?: { uid: string; status?: string }[] }[];
  }[];
}

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../../../../packages/charging/src/__tests__/fixtures/${name}`, import.meta.url),
      "utf8",
    ),
  ) as Answer;

const feed = repoFeed("ie-tii-charging");
const registry = productionRegistry();
const START = Date.parse("2026-12-28T10:42:31Z");
const DAY = 86_400_000;

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  await ensureObservationPartitions(db.sql, {
    now: new Date(START),
    classes: retentionClasses(registry),
  });
  await syncSources(db.sql, [feed]);
}, 120_000);
afterEach(async () => {
  await db?.close();
}, 30_000);

/** A poll of the feed as the service runs it, its roles kept from one to the next. */
function harness() {
  const answers = {
    static: fixture("tii-dxp-static.json"),
    dynamic: fixture("tii-dxp-dynamic.json"),
    tariffs: fixture("tii-dxp-tariffs.json"),
  };
  const roles = createRoleState();
  let requested: string[] = [];
  const poll = async (offsetMs: number) => {
    requested = [];
    const result = await runSource(feed, {
      sql: db.sql,
      env: {},
      roles,
      fetch: async (input) => {
        const role = String(input).split("/").pop() as keyof typeof answers;
        requested.push(role);
        return new Response(JSON.stringify(answers[role]));
      },
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => new Date(START + offsetMs).toISOString(),
      model: { registry, instanceId: "test.local" },
    });
    expect(result.error).toBeUndefined();
    return requested.sort();
  };
  return { answers, poll };
}

const live = async (table: "feature" | "offer", party: string) =>
  (
    await db.sql<{ id: string }[]>`
      SELECT id FROM ${db.sql(`conditions.${table}`)}
       WHERE source_id = ${feed.id} AND tombstoned_at IS NULL
         AND id LIKE ${`%:${party}*%`} ORDER BY id`
  ).map((r) => r.id);

const latest = async (site: string) =>
  Object.fromEntries(
    (
      await db.sql<{ component: string; value: string }[]>`
        SELECT template #>> '{subject,componentKey}' AS component, value_text AS value
          FROM conditions.observation_latest
         WHERE source_id = ${feed.id} AND feature_id = ${`oc:feature:${feed.id}:${site}`}`
    ).map((r) => [r.component, r.value]),
  );

describe("Ireland's national feed in storage", () => {
  it.each<[string, Answer["cpo"][number]]>([
    ["empty", { idro_id: "IE-ESB", locations: [] }],
    ["missing", { idro_id: "IE-ESB" }],
  ])(
    "an operator whose list is %s, beside healthy ones, keeps its sites and offers",
    async (_, lost) => {
      const { answers, poll } = harness();
      await poll(0);
      const sites = await live("feature", "IE*ESB");
      const offers = await live("offer", "IE*ESB");
      expect(sites).toHaveLength(2);
      expect(offers.length).toBeGreaterThan(0);
      const healthy = answers.static;

      // ESB's list is lost, the others' are whole.
      answers.static = {
        cpo: healthy.cpo.map((cpo) => (cpo.idro_id === "IE-ESB" ? lost : cpo)),
      };
      await poll(DAY);
      expect(await live("feature", "IE*ESB")).toEqual(sites);
      expect(await live("offer", "IE*ESB")).toEqual(offers);

      // A complete answer withdraws again.
      answers.static = {
        cpo: healthy.cpo.map((cpo) =>
          cpo.idro_id === "IE-ESB" ? { ...cpo, locations: cpo.locations!.slice(1) } : cpo,
        ),
      };
      await poll(2 * DAY);
      expect(await live("feature", "IE*ESB")).toHaveLength(1);
    },
  );

  it.each([
    ["REMOVED", "removed"],
    ["PLANNED", "planned"],
  ])("a point %s between two status polls no longer shows as available", async (code, value) => {
    const { answers, poll } = harness();
    const site = "GB*WNI*268";
    await poll(0);
    expect(await poll(300_000)).toEqual(["dynamic"]);
    expect(await latest(site)).toEqual({ "597": "available", "598": "available" });

    for (const cpo of answers.dynamic.cpo)
      if (cpo.idro_id === "IE-WNI")
        for (const evse of cpo.locations![0]!.evses!) if (evse.uid === "597") evse.status = code;
    expect(await poll(600_000)).toEqual(["dynamic"]);
    expect(await latest(site)).toEqual({ "597": value, "598": "available" });
  });
});
