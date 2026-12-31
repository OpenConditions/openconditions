import { readFileSync } from "node:fs";
import { REVISIONED_CLASSES } from "@openconditions/core/server";
import type { RecordDraft } from "@openconditions/ingest-framework";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncEventPublication,
  syncSources,
} from "@openconditions/storage";
import {
  createTestDatabase,
  type GuardedChange,
  type GuardedTable,
  guardPublications,
  type PublicationGuard,
  type TestDatabase,
} from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  publishFeatures,
  publishFlows,
  publishReadings,
  publishSituations,
  writeModel,
} from "../pipeline/publish.js";
import { runSource } from "../pipeline/run.js";
import { openPollAttempt, upsertSourceStatus } from "../pipeline/source-status.js";
import { repoFeed } from "./helpers/catalog.js";
import { draft } from "./helpers/flow-series.js";
import { fakeLookup } from "./helpers/on-demand.js";
import { registry, situationDraft } from "./helpers/situations.js";

type Rec = Record<string, unknown>;

/**
 * Every poll that changes what a reader sees, published as the ingest run
 * publishes it, under the guard and again with its stamps kept back.
 */
const EVENTS = "de-autobahn-events";
const FLOW = "nl-ndw-flow";
const PARKING = "de-parking";
const model = writeModel({ registry, instanceId: "test.local" });
const at = (minute: number) => `2026-10-01T10:${String(minute).padStart(2, "0")}:00.000Z`;

let db: TestDatabase;
let sql: postgres.Sql;
let guard: PublicationGuard;

const provenance = (source: string, recordId: string) => ({
  origin: "feed",
  sourceId: source,
  sourceFormat: "datex2",
  accessMode: "bulk",
  recordId,
  attribution: { provider: "Test", license: "CC0-1.0" },
  privacy: { class: "authoritative" },
});
const location = (lon = 4.9) => ({
  geometry: { type: "Point", coordinates: [lon, 52.4] },
  extent: "point",
  geometryOrigin: "source",
  fuzziness: "exact",
});
const site = (source: string, local: string, over: Rec = {}): RecordDraft => ({
  id: `oc:feature:${source}:${local}`,
  class: "feature",
  kind: "measurement_site",
  type: "traffic",
  temporality: "static",
  lifecycle: "operational",
  details: { kind: "measurement_site", v: 1, measuredProperties: ["traffic.speed"] },
  location: location(),
  provenance: provenance(source, local),
  freshness: { fetchedAt: at(0) },
  ...over,
});
const rate = (local: string, over: Rec = {}): RecordDraft => ({
  id: `oc:offer:${PARKING}:${local}`,
  class: "offer",
  kind: "parking_rate",
  temporality: "static",
  subject: { class: "feature", id: `oc:feature:${PARKING}:${local}` },
  currency: "EUR",
  elements: [
    { components: [{ type: "parking_time", price: { amount: "2.50", currency: "EUR" } }] },
  ],
  validity: { status: "active" },
  location: location(),
  provenance: provenance(PARKING, local),
  freshness: { fetchedAt: at(0) },
  ...over,
});
const reading = (local: string, minute: number, property: string, result: Rec): RecordDraft =>
  draft(
    FLOW,
    {
      site: local,
      at: at(minute),
      geometry: { type: "Point", coordinates: [4.9, 52.4] },
      attribution: { provider: "NDW", license: "CC0-1.0" },
    },
    property,
    result,
  );
const speed = (local: string, minute: number, value: number) =>
  reading(local, minute, "traffic.speed", { type: "quantity", value, unit: "km/h" });
const los = (local: string, minute: number, value: string) =>
  reading(local, minute, "traffic.los", { type: "category", value, vocabulary: "los" });

/** What each poll of `source` at `minute` hands the publication beside its records. */
async function poll(source: string, minute: number) {
  const id = await openPollAttempt(sql, source, at(minute));
  const input = {
    rejected: 0,
    poll: { at: at(minute), id },
    durationMs: 1,
    now: at(minute),
    model,
  };
  return [{ id: source, freshnessWindowSec: 900 }, input] as const;
}
async function events(minute: number, situations: RecordDraft[]) {
  const [src, input] = await poll(EVENTS, minute);
  const { summary } = await publishSituations(sql, src, { ...input, situations });
  expect(summary.rejected).toEqual([]);
}
async function flow(
  minute: number,
  output: { situations?: RecordDraft[]; features?: RecordDraft[]; observations: RecordDraft[] },
) {
  const [src, input] = await poll(FLOW, minute);
  const { summary } = await publishFlows(sql, src, {
    ...input,
    output: { situations: [], features: [], ...output },
  });
  expect(summary.rejected).toEqual([]);
}
type FeaturesInput = Parameters<typeof publishFeatures>[2];
async function sites(
  minute: number,
  output: Partial<FeaturesInput["output"]>,
  over: Partial<FeaturesInput> = {},
) {
  const [src, input] = await poll(PARKING, minute);
  const { summary } = await publishFeatures(sql, src, {
    ...input,
    ...over,
    output: { features: [], offers: [], observations: [], ...output },
  });
  expect(summary.rejected).toEqual([]);
}

/** One poll of JMA's earthquake index naming one report. */
async function jma(minute: number, report: string) {
  const feed = { ...repoFeed("jp-jma-quakes"), disabled: undefined };
  const clock = at(minute);
  const url = `https://www.data.jma.go.jp/developer/xml/data/${report}_0_VXSE52_010000.xml`;
  const xml = readFileSync(
    new URL(
      "../../../../packages/hazards/src/__tests__/fixtures/jma/33_12_01_240613_VXSE52.xml",
      import.meta.url,
    ),
    "utf8",
  ).replace("2012-02-14T12:42:53Z", clock);
  const result = await runSource(feed, {
    sql,
    now: () => clock,
    lookup: fakeLookup,
    jmaNativeEntry: new URL("../../dist/jma-native-child.js", import.meta.url),
    model: { registry, instanceId: "test.local" },
    env: { OPENCONDITIONS_JMA_EGRESS_ID: "guard-test" },
    fetch: (async (input: RequestInfo | URL) =>
      new Response(
        String(input).includes("/data/")
          ? xml
          : `<feed xmlns="http://www.w3.org/2005/Atom"><updated>${clock}</updated><entry><id>${url}</id><link href="${url}"/></entry></feed>`,
      )) as typeof fetch,
  });
  expect(result.error).toBeUndefined();
}

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
  await ensureObservationPartitions(sql, {
    classes: retentionClasses(registry),
    now: new Date(at(0)),
  });
  await syncEventPublication(sql, REVISIONED_CLASSES);
  await syncSources(sql, [{ ...repoFeed("jp-jma-quakes"), restricted: false }]);
  guard = await guardPublications(sql);
}, 120_000);
afterAll(async () => {
  await db?.close();
}, 30_000);
beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.feature, conditions.offer,
    conditions.observation_latest, conditions.federation_outbox, conditions.source_publication,
    conditions.source_confirmation, conditions.source_status, conditions.jma_state,
    conditions.jma_download CASCADE`;
});

interface Path {
  name: string;
  changes: readonly GuardedTable[];
  before?: () => Promise<unknown>;
  act: () => Promise<unknown>;
}

const PATHS: Path[] = [
  {
    name: "a situations poll that adds, changes and withdraws",
    changes: ["situation"],
    before: () => events(0, [situationDraft("a"), situationDraft("b")]),
    act: () =>
      events(1, [
        situationDraft("a", { headline: [{ lang: "de", text: "gesperrt" }] }),
        situationDraft("c"),
      ]),
  },
  {
    name: "a flow poll with its sites, readings and derived congestion",
    changes: ["feature", "observation_latest", "situation"],
    before: () => flow(0, { features: [site(FLOW, "s1")], observations: [speed("s1", 0, 80)] }),
    act: () =>
      flow(1, {
        features: [site(FLOW, "s1", { location: location(5) })],
        observations: [speed("s1", 1, 20), los("s1", 1, "queuing")],
        situations: [situationDraft("jam", {}, FLOW)],
      }),
  },
  {
    name: "a features poll that restates a site, drops another and ends a state",
    changes: ["feature", "offer"],
    before: () =>
      sites(0, {
        features: [site(PARKING, "p1"), site(PARKING, "p2")],
        offers: [rate("p1"), rate("p2")],
      }),
    act: () =>
      sites(1, {
        features: [site(PARKING, "p1", { location: location(5) })],
        offers: [rate("p1", { validity: { status: "active", end: at(50) } })],
      }),
  },
  {
    name: "sites a poll does not speak for, given a deadline",
    changes: ["feature", "offer"],
    before: () =>
      sites(0, {
        features: [site(PARKING, "p1"), site(PARKING, "p2")],
        offers: [rate("p1"), rate("p2")],
      }),
    act: () =>
      sites(1, {
        features: [site(PARKING, "p1")],
        offers: [rate("p1")],
        publication: {
          stated: { idPrefixes: [`oc:feature:${PARKING}:p1`], unread: [], graceSec: 3600 },
        } as never,
      }),
  },
  {
    name: "a site that comes back without the role its price is read from",
    changes: ["feature", "offer"],
    before: async () => {
      const both = [site(PARKING, "p1"), site(PARKING, "p2")];
      await sites(0, { features: both, offers: [rate("p1"), rate("p2")] });
      const stated = { idPrefixes: [`oc:feature:${PARKING}:p1`], unread: [], graceSec: 3600 };
      await sites(1, {
        features: [both[0]!],
        offers: [rate("p1")],
        publication: { stated } as never,
      });
    },
    act: () =>
      sites(
        2,
        {
          features: [site(PARKING, "p1"), site(PARKING, "p2")],
          publication: {
            stated: { idPrefixes: [`oc:feature:${PARKING}:`], unread: [], graceSec: 3600 },
          } as never,
        },
        { offersLeftOut: true },
      ),
  },
  {
    name: "a states poll, and a state it no longer lists",
    changes: ["observation_latest"],
    before: () => flow(0, { observations: [los("s1", 0, "queuing"), los("s2", 0, "free_flow")] }),
    act: async () => {
      const [src, input] = await poll(FLOW, 1);
      await publishReadings(sql, src, {
        ...input,
        observations: [los("s1", 1, "free_flow")],
        statesComplete: true,
      });
    },
  },
  {
    name: "a JMA report through its durable state",
    changes: ["situation"],
    act: () => jma(3, "20261001100300"),
  },
];

const visible = (changes: readonly GuardedChange[]) => changes.filter((c) => c.shows !== "nothing");

describe("every poll a reader can see is published", () => {
  it.each(PATHS)("$name", async ({ changes, before, act }) => {
    await before?.();
    const watched = await guard.watch(act);
    expect(watched.filter((c) => c.problem !== null)).toEqual([]);
    expect([...new Set(visible(watched).map((c) => c.table))].sort()).toEqual([...changes]);
  });

  it.each(PATHS)("and the guard notices when it is not: $name", async (path) => {
    await path.before?.();
    const watched = await guard.without("stamps", path.act);
    const caught = new Set(watched.filter((c) => c.problem !== null).map((c) => c.table));
    expect([...caught].sort()).toEqual([...path.changes]);
  });
});

describe("a poll that changes nothing", () => {
  const confirmations = () =>
    sql`SELECT scope, version::int AS version, polled_at FROM conditions.source_confirmation
      WHERE source_id = ${EVENTS} ORDER BY scope`;
  const publication = () =>
    sql`SELECT version::int AS version FROM conditions.source_publication WHERE source_id = ${EVENTS}`;

  it("confirms what stands without a version, a row or an event, and so does a 304", async () => {
    await events(0, [situationDraft("a")]);
    const watched = await guard.watch(async () => {
      await events(1, [situationDraft("a")]);
      const id = await openPollAttempt(sql, EVENTS, at(2));
      await upsertSourceStatus(sql, EVENTS, {
        freshnessWindowSec: 900,
        outcome: "validated_unchanged",
        attemptAt: at(2),
        attemptId: id,
        networkValidated: true,
        confirms: ["situation", "feature", "offer", "state", "transient"],
      });
    });
    expect(watched).toEqual([]);
    expect(await publication()).toEqual([{ version: 1 }]);
    expect(await confirmations()).toEqual([
      { scope: "situation", version: 1, polled_at: new Date(at(2)) },
    ]);
    expect(await sql`SELECT 1 FROM conditions.federation_outbox`).toHaveLength(1);
  });

  it("confirms nothing when it failed, and a level of service it saw again stays its row's", async () => {
    await events(0, [situationDraft("a")]);
    await upsertSourceStatus(sql, EVENTS, {
      freshnessWindowSec: 900,
      outcome: "failed",
      attemptAt: at(1),
      networkValidated: false,
      error: "down",
    });
    expect(await confirmations()).toMatchObject([{ polled_at: new Date(at(0)) }]);

    await flow(2, { observations: [los("s1", 2, "queuing")] });
    const watched = await guard.watch(() => flow(3, { observations: [los("s1", 3, "queuing")] }));
    // `los_confirmed_at` moved: a note for the road speeds, which no reader sees.
    expect(watched.map(({ shows, problem }) => ({ shows, problem }))).toEqual([
      { shows: "nothing", problem: null },
    ]);
  });
});
