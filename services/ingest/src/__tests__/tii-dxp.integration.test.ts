import { readFileSync } from "node:fs";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  sweepRecords,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRoleState } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { acceptedAt } from "./helpers/endpoint-account.js";

interface Answer {
  cpo: {
    idro_id: string;
    locations?: {
      id?: string;
      evses?: { uid: string; status?: string; connectors?: { tariff_ids?: string[] }[] }[];
    }[];
    tariffs?: { id?: string; end_date_time?: string }[];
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
  /** The roles whose downloads fail. */
  const down = new Set<string>();
  let roles = createRoleState();
  /** As a process started again: nothing held from the polls before. */
  const restart = () => {
    roles = createRoleState();
  };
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
        if (down.has(role)) return new Response("unavailable", { status: 500 });
        return new Response(JSON.stringify(answers[role]));
      },
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => new Date(START + offsetMs).toISOString(),
      model: { registry, instanceId: "test.local" },
    });
    expect(result.error).toBeUndefined();
    // PostgreSQL records completion on its own clock. Place only the accepted
    // attempt on the fixture clock, leaving any held part's earlier deadline intact.
    const at = new Date(START + offsetMs);
    const [moved] = await db.sql<{ id: string }[]>`
      UPDATE conditions.source_status s SET accepted_finished_at = a.attempted_at
      FROM conditions.source_poll_attempt a
      WHERE s.source = ${feed.id} AND a.source = s.source AND a.id = s.accepted_attempt_id
        AND s.accepted_finished_at IS NOT NULL AND a.attempted_at = ${at}
      RETURNING a.id`;
    if (moved) await acceptedAt(db.sql, feed.id, Number(moved.id), at.toISOString());
    return requested.sort();
  };
  return { answers, down, poll, restart };
}

const live = async (table: "feature" | "offer", party: string) =>
  (
    await db.sql<{ id: string }[]>`
      SELECT id FROM ${db.sql(`conditions.${table}`)}
       WHERE source_id = ${feed.id} AND tombstoned_at IS NULL
         AND id LIKE ${`%:${party}*%`} ORDER BY id`
  ).map((r) => r.id);

/** The offers the live connectors of an operator name. */
const named = async (party: string) =>
  (
    await db.sql<{ ref: string }[]>`
      SELECT DISTINCT ref FROM conditions.feature f,
             jsonb_array_elements(f.record->'components') c,
             jsonb_array_elements_text(c->'details'->'tariffRefs') ref
       WHERE f.source_id = ${feed.id} AND f.tombstoned_at IS NULL
         AND f.id LIKE ${`%:${party}*%`} ORDER BY ref`
  ).map((r) => r.ref);

/** How many readings of an operator's charge points still hold. */
const holding = async (party: string) =>
  (
    await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM conditions.observation_latest
       WHERE source_id = ${feed.id} AND feature_id LIKE ${`%:${party}*%`}
         AND NOT (reading ? 'validUntil')`
  )[0]!.n;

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

describe("Ireland's national feed in storage", () => {
  const without = (answer: Answer, idroId: string): Answer => ({
    cpo: answer.cpo.filter((cpo) => cpo.idro_id !== idroId),
  });
  const sweep = (offsetMs: number) =>
    sweepRecords(db.sql, {
      registry,
      instanceId: "test.local",
      now: new Date(START + offsetMs).toISOString(),
      maxAgeSec: 30 * 86_400,
      historyDays: 30,
    });

  it.each<[string, Answer["cpo"]]>([
    ["empty", [{ idro_id: "IE-ESB", locations: [] }]],
    ["missing", [{ idro_id: "IE-ESB" }]],
  ])("an operator whose list is %s keeps its sites and offers", async (_, lost) => {
    const { answers, poll } = harness();
    await poll(0);
    const sites = await live("feature", "IE*ESB");
    const offers = await live("offer", "IE*ESB");
    expect(sites).toHaveLength(2);
    expect(offers.length).toBeGreaterThan(0);

    answers.static = { cpo: [...lost, ...without(answers.static, "IE-ESB").cpo] };
    await poll(DAY);
    expect(await live("feature", "IE*ESB")).toEqual(sites);
    expect(await live("offer", "IE*ESB")).toEqual(offers);
  });

  it("an operator gone from every file at once stays a week, without a status, and then leaves", async () => {
    const { answers, poll } = harness();
    await poll(0);
    const sites = await live("feature", "IE*ESB");
    const offers = await live("offer", "IE*ESB");
    const whole = { ...answers };
    const leave = () => {
      answers.static = without(whole.static, "IE-ESB");
      answers.dynamic = without(whole.dynamic, "IE-ESB");
      answers.tariffs = without(whole.tariffs, "IE-ESB");
    };

    leave();
    await poll(DAY);
    // Keep the national files current. The operator's week still runs from day one.
    for (let day = 2; day <= 7; day++) await poll(day * DAY);
    await sweep(8 * DAY - 1000);
    expect(await live("feature", "IE*ESB")).toEqual(sites);
    expect(await live("offer", "IE*ESB")).toEqual(offers);
    expect(await named("IE*ESB")).toEqual(offers);
    expect(await holding("IE*ESB")).toBe(0);

    // Back before the week is over: nothing lapses.
    Object.assign(answers, whole);
    await poll(8 * DAY - 500);
    await sweep(9 * DAY);
    expect(await live("feature", "IE*ESB")).toEqual(sites);
    expect(await live("offer", "IE*ESB")).toEqual(offers);
    expect(await holding("IE*ESB")).toBeGreaterThan(0);

    leave();
    for (let day = 10; day <= 17; day++) await poll(day * DAY);
    await sweep(17 * DAY + 1000);
    expect(await live("feature", "IE*ESB")).toEqual([]);
    expect(await live("offer", "IE*ESB")).toEqual([]);
    expect(await live("feature", "IE*EPO")).toHaveLength(2);
  });

  it("a location listed but unreadable keeps its site and price, and holds back no other's withdrawal", async () => {
    const { answers, poll } = harness();
    await poll(0);
    const sites = await live("feature", "IE*ESB");
    const offers = await live("offer", "IE*ESB");
    const [tralee, tramore] = answers.static.cpo.find((c) => c.idro_id === "IE-ESB")!.locations!;
    const answer = (esb: object[]) => ({
      cpo: whole.cpo.map((cpo) => {
        if (cpo.idro_id === "IE-ESB") return { ...cpo, locations: esb };
        return cpo.idro_id === "IE-EPO" ? { ...cpo, locations: cpo.locations!.slice(1) } : cpo;
      }),
    });
    const whole = answers.static;

    answers.static = answer([tralee!, { ...tramore, coordinates: undefined }]);
    await poll(DAY);
    expect(await live("feature", "IE*ESB")).toEqual(sites);
    expect(await live("offer", "IE*ESB")).toEqual(offers);
    expect(await named("IE*ESB")).toEqual(offers);
    expect(await live("feature", "IE*EPO")).toHaveLength(1);

    // No longer listed at all: withdrawn.
    answers.static = answer([tralee!]);
    await poll(2 * DAY);
    expect(await live("feature", "IE*ESB")).toHaveLength(1);
    expect(await live("offer", "IE*ESB")).toEqual(await named("IE*ESB"));
  });

  it.each([false, true])(
    "an absent operator does not block another's withdrawal (tariff outage %s)",
    async (outage) => {
      const { answers, poll, restart, down } = harness();
      await poll(0);
      const esb = await live("feature", "IE*ESB");
      const prices = await live("offer", "IE*ESB");
      restart();
      if (outage) down.add("tariffs");
      answers.static = {
        cpo: without(answers.static, "IE-ESB").cpo.map((cpo) =>
          cpo.idro_id === "IE-EPO" ? { ...cpo, locations: cpo.locations!.slice(1) } : cpo,
        ),
      };
      await poll(DAY);
      expect(await live("feature", "IE*EPO")).toHaveLength(1);
      expect(await live("offer", "IE*EPO")).toEqual(await named("IE*EPO"));
      expect(await live("feature", "IE*ESB")).toEqual(esb);
      expect(await live("offer", "IE*ESB")).toEqual(prices);
    },
  );

  it.each(["party_id", "country_code"] as const)(
    "a location without %s cannot replace its qualified site",
    async (key) => {
      const { answers, poll } = harness();
      await poll(0);
      const sites = await live("feature", "IE*ESB");
      const prices = await live("offer", "IE*ESB");
      const location = answers.static.cpo.find((cpo) => cpo.idro_id === "IE-ESB")!.locations![1]!;
      Reflect.deleteProperty(location, key);
      await poll(DAY);
      expect(await live("feature", "IE*ESB")).toEqual(sites);
      expect(await live("offer", "IE*ESB")).toEqual(prices);
      const other = await db.sql`SELECT id FROM conditions.feature WHERE source_id = ${feed.id}
        AND tombstoned_at IS NULL AND id NOT LIKE '%*%'`;
      expect(other).toHaveLength(0);
    },
  );

  it("a retained site drops references to expired offers during an outage", async () => {
    const { answers, poll, restart, down } = harness();
    const esb = answers.tariffs.cpo.find((cpo) => cpo.idro_id === "IE-ESB")!;
    for (const tariff of esb.tariffs!)
      tariff.end_date_time = new Date(START + 1.5 * DAY).toISOString();
    await poll(0);
    const prices = await live("offer", "IE*ESB");
    expect(prices).toHaveLength(2);
    answers.static = without(answers.static, "IE-ESB");
    restart();
    down.add("tariffs");
    await poll(DAY);
    expect(await named("IE*ESB")).toEqual(prices);
    await poll(2 * DAY);
    expect(await live("feature", "IE*ESB")).toHaveLength(2);
    expect(await live("offer", "IE*ESB")).toEqual([]);
    expect(await named("IE*ESB")).toEqual([]);
    await poll(7 * DAY);
    await sweep(8 * DAY + 1000);
    expect(await live("feature", "IE*ESB")).toEqual([]);
    expect(await live("feature", "IE*EPO")).toHaveLength(2);
  });

  it("an unidentified location cannot preserve a readable site's superseded price", async () => {
    const { answers, poll } = harness();
    await poll(0);
    const esb = answers.static.cpo.find((cpo) => cpo.idro_id === "IE-ESB")!;
    esb.locations![1] = {};
    for (const evse of esb.locations![0]!.evses!)
      for (const connector of evse.connectors!) connector.tariff_ids = ["new-rate"];
    const tariffs = answers.tariffs.cpo.find((cpo) => cpo.idro_id === "IE-ESB")!;
    tariffs.tariffs = [{ ...tariffs.tariffs![0]!, id: "new-rate" }];
    await poll(DAY);
    const refs = await named("IE*ESB");
    expect(refs).toHaveLength(2);
    expect(refs.some((ref) => ref.endsWith(":new-rate"))).toBe(true);
    expect(await live("offer", "IE*ESB")).toEqual(refs);
  });

  it("an unidentified location does not start the grace period for a readable site's prices", async () => {
    const { answers, poll, restart, down } = harness();
    await poll(0);
    const esb = answers.static.cpo.find((cpo) => cpo.idro_id === "IE-ESB")!;
    const [readable, missing] = esb.locations!.map((l) => `oc:feature:${feed.id}:IE*ESB*${l.id}`);
    esb.locations![1] = {};
    restart();
    down.add("tariffs");
    await poll(DAY);
    expect(await live("feature", "IE*ESB")).toHaveLength(2);
    expect(await live("offer", "IE*ESB")).toHaveLength(2);
    const prices = await db.sql`
      SELECT record->'subject'->>'id' AS site, expires_at FROM conditions.offer
       WHERE source_id = ${feed.id} AND id LIKE '%:IE*ESB*%' AND tombstoned_at IS NULL
       ORDER BY expires_at NULLS FIRST`;
    expect(prices).toEqual([
      { site: readable, expires_at: null },
      { site: missing, expires_at: new Date(START + 8 * DAY) },
    ]);
    await poll(7 * DAY);
    // A malformed list cannot renew the national files. The next complete
    // answer omits ESB altogether, starting the other site's own week.
    down.clear();
    answers.static = without(answers.static, "IE-ESB");
    await poll(8 * DAY);
    await sweep(8 * DAY + 1000);
    expect(await live("feature", "IE*ESB")).toEqual([readable]);
    const refs = await named("IE*ESB");
    expect(refs).toHaveLength(1);
    expect(await live("offer", "IE*ESB")).toEqual(refs);
  });

  it("an operator returning without tariffs keeps its valid offers past the old grace period", async () => {
    const { answers, poll, restart, down } = harness();
    const whole = answers.static;
    await poll(0);
    const prices = await live("offer", "IE*ESB");
    expect(prices.length).toBeGreaterThan(0);
    answers.static = without(whole, "IE-ESB");
    await poll(DAY);
    // The last good tariff file must still cover the end of the operator's week.
    await poll(6.5 * DAY);
    restart();
    down.add("tariffs");
    answers.static = whole;
    await poll(7.5 * DAY);
    await sweep(8 * DAY + 1000);
    expect(await live("offer", "IE*ESB")).toEqual(prices);
    expect(await named("IE*ESB")).toEqual(prices);

    // Another successful site poll still cannot renew the missing tariffs. They stand for
    // two days and the twenty minutes their file may come late.
    await poll(8.5 * DAY);
    await sweep(8.5 * DAY + 21 * 60_000);
    expect(await live("feature", "IE*ESB")).toHaveLength(2);
    expect(await live("offer", "IE*ESB")).toEqual([]);
  });

  it.each(["PLANNED", "REMOVED"])(
    "a full poll ends the old reading of a %s point even without tariffs",
    async (code) => {
      const { answers, poll, restart, down } = harness();
      const site = "GB*WNI*268";
      await poll(0);
      expect(await latest(site)).toEqual({ "597": "available", "598": "available" });
      const location = answers.dynamic.cpo.find((c) => c.idro_id === "IE-WNI")!.locations![0]!;
      location.evses!.find((evse) => evse.uid === "597")!.status = code;
      restart();
      down.add("tariffs");
      await poll(300_000);
      await poll(600_000);
      expect(await latest(site)).toEqual({ "598": "available" });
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

  it("a failed tariff download after a restart keeps the prices still valid, and no other", async () => {
    const { answers, down, poll, restart } = harness();
    // ESB's prices end between the second and the third poll.
    for (const cpo of answers.tariffs.cpo)
      if (cpo.idro_id === "IE-ESB")
        for (const tariff of cpo.tariffs!)
          tariff.end_date_time = new Date(START + 1.5 * DAY).toISOString();
    await poll(0);
    const esb = await live("offer", "IE*ESB");
    const epo = await live("offer", "IE*EPO");
    expect(esb.length).toBeGreaterThan(0);
    expect(epo.length).toBeGreaterThan(0);
    expect(await named("IE*ESB")).toEqual(esb);

    down.add("tariffs");
    restart();
    await poll(DAY);
    expect(await live("offer", "IE*ESB")).toEqual(esb);
    expect(await named("IE*ESB")).toEqual(esb);

    restart();
    await poll(2 * DAY);
    expect(await live("feature", "IE*ESB")).toHaveLength(2);
    expect(await live("offer", "IE*ESB")).toEqual([]);
    expect(await named("IE*ESB")).toEqual([]);
    expect(await live("offer", "IE*EPO")).toEqual(epo);
    expect(await named("IE*EPO")).toEqual(epo);
  });

  it("a connector that changes tariff during the outage is unpriced until the new one is read", async () => {
    const { answers, down, poll, restart } = harness();
    await poll(0);
    const epo = await live("offer", "IE*EPO");
    down.add("tariffs");
    restart();
    const esb = answers.static.cpo.find((cpo) => cpo.idro_id === "IE-ESB")!;
    for (const location of esb.locations!)
      for (const evse of location.evses!)
        for (const connector of evse.connectors!) connector.tariff_ids = ["new-rate"];
    await poll(DAY);
    expect(await live("feature", "IE*ESB")).toHaveLength(2);
    expect(await named("IE*ESB")).toEqual([]);
    expect(await live("offer", "IE*ESB")).toEqual([]);
    // The connectors that name what they named keep their price.
    expect(await live("offer", "IE*EPO")).toEqual(epo);
    expect(await named("IE*EPO")).toEqual(epo);

    down.clear();
    const tariffs = answers.tariffs.cpo.find((cpo) => cpo.idro_id === "IE-ESB")!;
    tariffs.tariffs = [{ ...tariffs.tariffs![0]!, id: "new-rate" }];
    restart();
    await poll(2 * DAY);
    expect(await live("offer", "IE*ESB")).toHaveLength(2);
    expect(await named("IE*ESB")).toEqual(await live("offer", "IE*ESB"));
  });
});
