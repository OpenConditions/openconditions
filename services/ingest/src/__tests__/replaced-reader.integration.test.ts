import { type CatalogFeed, createFetchState } from "@openconditions/ingest-framework";
import { buildRegistry } from "@openconditions/model";
import { productionModules } from "@openconditions/model-registry";
import { ensureObservationPartitions, retentionClasses } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { ImporterRunner } from "../importers/runner.js";
import { createRoleState } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { permittedFeed } from "./helpers/catalog.js";
import { fuelStations } from "./helpers/fuel-stations.js";
import { defineStubDomain, type StubFormat, stubImporters } from "./helpers/stub-importers.js";

const LIST = "reader-list";
const SITES_AND_PRICES = "reader-sites-prices";
const START = Date.parse("2026-10-03T10:00:00Z");

const text = (buffers: readonly Buffer[] = []) => buffers.map((b) => b.toString("utf8"));
const stations = (feed: CatalogFeed, payloads: Readonly<Record<string, readonly Buffer[]>>) =>
  fuelStations(feed, payloads, {
    format: feed.format,
    fetchedAt: "2026-10-03T10:00:00Z",
    productsComplete: true,
  });
const format = {
  kind: "features",
  products: ["fuel"],
  produces: { kinds: ["fuel_station", "energy_tariff"], properties: ["fuel.price"] },
} satisfies Partial<StubFormat>;

const testDomain = defineStubDomain({
  id: "fuel",
  products: ["fuel"],
  formats: {
    [LIST]: { ...format, roles: { main: { required: true } }, parse: stations },
    [SITES_AND_PRICES]: {
      ...format,
      roles: { sites: { required: true }, prices: { required: true } },
      parse(feed, payloads) {
        const prices = Object.assign({}, ...text(payloads["prices"]).map((t) => JSON.parse(t)));
        const sites = text(payloads["sites"]).flatMap((t) => JSON.parse(t) as { id: string }[]);
        const main = [Buffer.from(JSON.stringify(sites.map((s) => ({ ...s, e5: prices[s.id] }))))];
        return stations(feed, { main });
      },
    },
  },
});
vi.mock("../domains.js", async (original) => {
  const { withFuelDomain } = await import("./helpers/fuel-domain.js");
  return withFuelDomain(await original<typeof import("../domains.js")>(), () => testDomain);
});

let db: TestDatabase;
let sql: postgres.Sql;
const registry = buildRegistry(productionModules);
beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
  const classes = retentionClasses(registry);
  await ensureObservationPartitions(sql, { classes, now: new Date(START) });
}, 120_000);
afterAll(() => db?.close(), 30_000);

const feedOf = (
  operator: string,
  endpoints: CatalogFeed["endpoints"],
  over: Partial<CatalogFeed> = {},
) =>
  permittedFeed(
    {
      operator,
      product: "fuel",
      name: "Stations",
      format: LIST,
      tier: "authoritative",
      endpoints,
      freshnessWindowSec: 900,
      license: "CC0-1.0",
      terms: { url: "https://example.test/licence", reviewedAt: "2026-10-01" },
      attribution: "Stations",
      privacyUrl: "https://example.test/privacy",
      ...over,
    },
    { domain: "fuel", region: "de", file: "feeds/fuel/de.jsonc", maintainers: [] },
  );

/** Readers of one family, each naming its stations by its own digest, one of them installed. */
function readers() {
  const real = stubImporters(testDomain);
  const state = { installed: "a", decodes: [] as string[] };
  const runner: ImporterRunner = {
    ...real,
    artifact: async (family) => ({
      ...(await real.artifact(family)),
      digest: state.installed.repeat(64),
    }),
    async run(artifact, request) {
      const reader = artifact.digest.slice(0, 1);
      state.decodes.push(reader);
      const answer = await real.run(artifact, request);
      for (const draft of answer.records.features) {
        draft["name"] = [{ lang: "en", text: `read by ${reader}` }];
      }
      return answer;
    },
  };
  return { state, runner };
}

/** A publisher whose answers stand unchanged unless a test replaces them. */
function publisher(bodies: Record<string, unknown>) {
  const asked: string[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    const etag = `"${JSON.stringify(bodies[pathname]).length}"`;
    const held = new Headers(init?.headers).get("if-none-match");
    asked.push(`${pathname} ${held === null ? "whole" : "conditional"}`);
    return held === etag
      ? new Response(null, { status: 304 })
      : new Response(JSON.stringify(bodies[pathname]), { headers: { etag } });
  }) as typeof globalThis.fetch;
  return { bodies, asked, fetch };
}

function pollsOf(feed: CatalogFeed, runner: ImporterRunner, fetch: typeof globalThis.fetch) {
  const roles = createRoleState();
  const fetchState = createFetchState();
  return (minute: number, as: CatalogFeed = feed) =>
    runSource(as, {
      sql,
      fetch,
      roles,
      fetchState,
      importers: runner,
      now: () => new Date(START + minute * 60_000).toISOString(),
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      model: { registry, instanceId: "test.local" },
    });
}

const names = async (feed: CatalogFeed) =>
  (
    await sql<{ name: string }[]>`
      SELECT record #>> '{name,0,text}' AS name FROM conditions.feature
       WHERE source_id = ${feed.id} ORDER BY id`
  ).map(({ name }) => name);

const station = (id: string) => ({ id, lon: 8.4, lat: 49.4, e5: "1.799" });
const at = (path: string) => `https://example.test${path}`;

it("a replaced reader asks for a document it holds no copy of as a whole", async () => {
  const feed = feedOf("single", { main: { url: at("/list"), cadenceSec: 900 } });
  const { state, runner } = readers();
  const { asked, fetch } = publisher({ "/list": [station("a")] });
  const poll = pollsOf(feed, runner, fetch);
  await poll(0);
  expect(await names(feed)).toEqual(["read by a"]);

  state.installed = "b";
  expect(await poll(20)).toMatchObject({ outcome: "changed" });
  expect(await names(feed)).toEqual(["read by b"]);
  // What the new reader decoded is as good a base as the old one's was.
  expect(await poll(40)).toMatchObject({ outcome: "validated_unchanged" });
  expect(asked).toEqual(["/list whole", "/list whole", "/list conditional"]);
  expect(state.decodes).toEqual(["a", "b"]);
});

it("a replaced reader decodes held payloads again without downloading them", async () => {
  const feed = feedOf(
    "roles",
    {
      sites: { url: at("/sites"), cadenceSec: 900 },
      prices: { url: at("/prices"), cadenceSec: 900 },
    },
    { format: SITES_AND_PRICES },
  );
  const { state, runner } = readers();
  const { asked, fetch } = publisher({ "/sites": [station("a")], "/prices": { a: "1.799" } });
  const poll = pollsOf(feed, runner, fetch);
  await poll(0);

  state.installed = "b";
  expect(await poll(20)).toMatchObject({ outcome: "changed" });
  expect(await names(feed)).toEqual(["read by b"]);
  expect(await poll(40)).toMatchObject({ outcome: "validated_unchanged" });
  expect(asked.slice(0, 2).sort()).toEqual(["/prices whole", "/sites whole"]);
  expect(asked.slice(2).every((request) => request.endsWith("conditional"))).toBe(true);
  expect(state.decodes).toEqual(["a", "b"]);
});

it("a replaced reader decodes the held documents of several URLs again", async () => {
  const feed = feedOf("urls", { main: { urls: [at("/north"), at("/south")], cadenceSec: 900 } });
  const { state, runner } = readers();
  const { asked, fetch } = publisher({ "/north": [station("n")], "/south": [station("s")] });
  const poll = pollsOf(feed, runner, fetch);
  await poll(0);

  state.installed = "b";
  expect(await poll(20)).toMatchObject({ outcome: "changed" });
  expect(await names(feed)).toEqual(["read by b", "read by b"]);
  expect(await poll(40)).toMatchObject({ outcome: "validated_unchanged" });
  expect(asked.slice(2).every((request) => request.endsWith("conditional"))).toBe(true);
  expect(state.decodes).toEqual(["a", "b"]);
});

it("an unchanged answer is read again once the feed is read for something else", async () => {
  const feed = feedOf("selection", { main: { url: at("/list"), cadenceSec: 900 } });
  const { state, runner } = readers();
  const { asked, fetch } = publisher({ "/list": [station("a")] });
  const poll = pollsOf(feed, runner, fetch);
  const wider = { ...feed, outputs: ["prices", "history"] };
  await poll(0);
  expect(await poll(20, wider)).toMatchObject({ outcome: "changed" });
  expect(await poll(40, wider)).toMatchObject({ outcome: "validated_unchanged" });
  expect(asked).toEqual(["/list whole", "/list whole", "/list conditional"]);
  expect(state.decodes).toEqual(["a", "a"]);
});

it("an answer counts for the reader that decoded it, not the one installed when it was asked for", async () => {
  const feed = feedOf("during", { main: { url: at("/list"), cadenceSec: 900 } });
  const { state, runner } = readers();
  const { asked, fetch } = publisher({ "/list": [station("a")] });
  const poll = pollsOf(feed, runner, async (input, init) => {
    state.installed = "b";
    return fetch(input, init);
  });
  await poll(0);
  expect(state.decodes).toEqual(["b"]);
  expect(await poll(20)).toMatchObject({ outcome: "validated_unchanged" });
  expect(asked).toEqual(["/list whole", "/list conditional"]);
});

it("a reader whose decode failed is no proof, and the next one starts from the accepted answer", async () => {
  const feed = feedOf("failed", { main: { url: at("/list"), cadenceSec: 900 } });
  const { state, runner } = readers();
  const { asked, fetch } = publisher({ "/list": [station("a")] });
  let broken = false;
  const failing: ImporterRunner = {
    ...runner,
    run: (artifact, request) =>
      broken ? Promise.reject(new Error("no reader")) : runner.run(artifact, request),
  };
  const poll = pollsOf(feed, failing, fetch);
  await poll(0);
  state.installed = "b";
  broken = true;
  expect(await poll(20)).toMatchObject({ error: expect.stringContaining("no reader") });
  broken = false;
  // The old reader is back: what it decoded still stands.
  state.installed = "a";
  expect(await poll(40)).toMatchObject({ outcome: "validated_unchanged" });
  expect(asked).toEqual(["/list whole", "/list whole", "/list conditional"]);
});
