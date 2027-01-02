import { readFileSync } from "node:fs";
import { type CatalogFeed, createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { createRoleState } from "../pipeline/run.js";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";

const base = repoFeed("fr-irve-charging");
/** The French feed without its live states, which the offers do not depend on. */
const feed: CatalogFeed = {
  ...base,
  disabled: undefined,
  endpoints: { main: base.endpoints["main"]!, tariffs: base.endpoints["tariffs"]! },
};
const STATIC = readFileSync(
  new URL("../../../../packages/charging/src/__tests__/fixtures/irve-static.csv", import.meta.url),
  "utf8",
);
const SEMUR = "FRBFCPVDIUF";
const LYON = "FR073P777022";
const HEADER = "raw,start,end,id_pdc_itinerance";

/** A row of the tariff export: 0.40 EUR/kWh at `pdc`, until `end` when it has one. */
function tariff(id: string, pdc: string, end = "") {
  const raw = {
    id,
    currency: "EUR",
    elements: [{ price_components: [{ type: "ENERGY", price: 0.4, vat: 20, step_size: 1 }] }],
    last_updated: "2026-12-01T00:00:00Z",
  };
  const quoted = (value: unknown) => `"${JSON.stringify(value).replaceAll('"', '""')}"`;
  return `${quoted(raw)},2026-12-01 00:00:00+00:00,${end},${quoted([pdc])}`;
}
const PRICES = [
  HEADER,
  tariff("open", "FRBFCEVDIUF1"),
  tariff("ending", "FR073ERJ5G5279", "2026-12-29 00:00:00+00:00"),
].join("\n");

/** NDW's OCPI feed, whose locations name each connector's tariffs. */
const ocpi: CatalogFeed = { ...repoFeed("nl-ndw-charging"), disabled: undefined };

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(() => db?.close());
beforeEach(async () => {
  await db.sql`TRUNCATE conditions.feature, conditions.offer, conditions.source CASCADE`;
  await db.sql`TRUNCATE conditions.feature_revision, conditions.offer_revision`;
  await syncSources(db.sql, [feed, ocpi]);
});

/** One poll of a process just started, unless `roles` carries a running one's payloads. */
function poll(
  at: string,
  tariffs: string | undefined,
  {
    main = STATIC,
    roles = createRoleState(),
    src = feed,
    status,
  }: {
    main?: string;
    roles?: ReturnType<typeof createRoleState>;
    src?: CatalogFeed;
    status?: string;
  } = {},
) {
  return runSource(src, {
    sql: db.sql,
    roles,
    now: () => at,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input) === src.endpoints["main"]!.url) return new Response(main);
      const body = String(input) === src.endpoints["status"]?.url ? status : tariffs;
      return body === undefined ? new Response("unavailable", { status: 500 }) : new Response(body);
    }) as typeof fetch,
  });
}

/** The live offers by their site, with the revision and the end each is stored with. */
const offers = async () =>
  (
    await db.sql<{ site: string; revision: number; end: Date | null }[]>`
      SELECT record->'subject'->>'id' AS site, revision::int AS revision, valid_to AS end
        FROM conditions.offer WHERE tombstoned_at IS NULL ORDER BY 1 DESC`
  ).map((o) => [o.site.split(":").at(-1), o.revision, o.end?.toISOString() ?? null]);

/** The live offers no connector names, and the references that name no live offer. */
async function dangling() {
  const live = (
    await db.sql<{ id: string }[]>`SELECT id FROM conditions.offer WHERE tombstoned_at IS NULL`
  ).map((o) => o.id);
  const refs = (
    await db.sql<{ ref: string }[]>`
      SELECT DISTINCT ref FROM conditions.feature f,
             jsonb_array_elements(f.record->'components') c,
             jsonb_array_elements_text(c->'details'->'tariffRefs') ref
       WHERE f.tombstoned_at IS NULL`
  ).map((r) => r.ref);
  return [...live.filter((id) => !refs.includes(id)), ...refs.filter((ref) => !live.includes(ref))];
}

const revisions = async () =>
  (
    await db.sql<{ n: number }[]>`
      SELECT ((SELECT count(*) FROM conditions.feature_revision)
            + (SELECT count(*) FROM conditions.offer_revision))::int AS n`
  )[0]!.n;

const ENDS = "2026-12-29T00:00:00.000Z";

test("only a missing status file keeps a reading the next poll omits", async () => {
  const src = { ...base, disabled: undefined };
  await syncSources(db.sql, [src]);
  await ensureObservationPartitions(db.sql, {
    now: new Date("2026-12-28T10:00:00Z"),
    classes: retentionClasses(productionRegistry()),
  });
  const header =
    "id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage,etat_prise_type_2,etat_prise_type_combo_ccs,etat_prise_type_chademo,etat_prise_type_ef";
  const statusOf = (...points: string[]) =>
    [header, ...points.map((id) => `${id},en_service,libre,2026-12-28T09:00:00Z,,,,`)].join("\n");
  const active = async () =>
    (
      await db.sql<{ point: string }[]>`
    SELECT template #>> '{subject,componentKey}' AS point FROM conditions.observation_latest
    WHERE source_id = ${src.id} AND NOT (reading ? 'validUntil') ORDER BY 1`
    ).map((r) => r.point);
  const points = ["FRBFCEVDIUF1", "FRBFCEVDIUF2"];
  await poll("2026-12-28T10:00:00Z", PRICES, { src, status: statusOf(...points) });
  expect(await active()).toEqual(points);
  await poll("2026-12-28T10:05:00Z", undefined, { src });
  expect(await active()).toEqual(points);
  await poll("2026-12-28T10:10:00Z", undefined, { src, status: statusOf("FRBFCEVDIUF2") });
  expect(await active()).toEqual(["FRBFCEVDIUF2"]);
  expect(await offers()).toHaveLength(2);
});

test("after a restart, a failed tariff download leaves the valid prices and their references", async () => {
  expect(await poll("2026-12-28T10:00:00Z", PRICES)).toMatchObject({ outcome: "changed" });
  const published = [
    [SEMUR, 1, null],
    [LYON, 1, ENDS],
  ];
  expect(await offers()).toEqual(published);
  expect(await dangling()).toEqual([]);
  const written = await revisions();

  const result = await poll("2026-12-28T11:00:00Z", undefined);
  expect(result.error).toBeUndefined();
  expect(await offers()).toEqual(published);
  expect(await dangling()).toEqual([]);
  expect(await revisions()).toBe(written);

  // Back again, the same answer changes nothing either.
  await poll("2026-12-28T12:00:00Z", PRICES);
  expect(await offers()).toEqual(published);
  expect(await revisions()).toBe(written);
});

test("the poll after a failed one keeps them too, in the same process", async () => {
  await poll("2026-12-28T10:00:00Z", PRICES);
  const roles = createRoleState();
  await poll("2026-12-28T11:00:00Z", undefined, { roles });
  await poll("2026-12-30T11:00:00Z", undefined, { roles });
  expect(await offers()).toEqual([[SEMUR, 1, null]]);
  expect(await dangling()).toEqual([]);
});

test("a price that ends during the outage is withdrawn with its references, not extended", async () => {
  await poll("2026-12-28T10:00:00Z", PRICES);
  await poll("2026-12-29T00:00:00Z", undefined);
  expect(await offers()).toEqual([[SEMUR, 1, null]]);
  expect(await dangling()).toEqual([]);
});

test("the prices of a site that leaves during the outage leave with it", async () => {
  await poll("2026-12-28T10:00:00Z", PRICES);
  const main = STATIC.split("\n")
    .filter((line) => !line.includes(SEMUR))
    .join("\n");
  await poll("2026-12-28T11:00:00Z", undefined, { main });
  expect(await offers()).toEqual([[LYON, 1, ENDS]]);
  expect(await dangling()).toEqual([]);
});

test("an answer that removes a price withdraws it", async () => {
  await poll("2026-12-28T10:00:00Z", PRICES);
  await poll("2026-12-28T11:00:00Z", [HEADER, tariff("open", "FRBFCEVDIUF1")].join("\n"));
  expect(await offers()).toEqual([[SEMUR, 1, null]]);
  await poll("2026-12-28T12:00:00Z", HEADER);
  expect(await offers()).toEqual([]);
  expect(await dangling()).toEqual([]);
});

test("a first poll without the tariffs publishes the sites, and the prices follow", async () => {
  const roles = createRoleState();
  expect(await poll("2026-12-28T10:00:00Z", undefined, { roles })).toMatchObject({
    outcome: "changed",
  });
  expect(await offers()).toEqual([]);
  await poll("2026-12-28T10:10:00Z", PRICES, { roles });
  expect(await offers()).toHaveLength(2);
  expect(await dangling()).toEqual([]);
});

/** The French base without the rows of `pdc`. */
const without = (pdc: string) =>
  STATIC.split("\n")
    .filter((line) => !line.includes(pdc))
    .join("\n");

test("the price of a charge point its site lost during the outage is withdrawn, the site staying", async () => {
  await poll("2026-12-28T10:00:00Z", PRICES);
  await poll("2026-12-28T11:00:00Z", undefined, { main: without("FRBFCEVDIUF1") });
  const [site] = await db.sql`
    SELECT id FROM conditions.feature WHERE id LIKE ${`%:${SEMUR}`} AND tombstoned_at IS NULL`;
  expect(site).toBeDefined();
  expect(await offers()).toEqual([[LYON, 1, ENDS]]);
  expect(await dangling()).toEqual([]);
});

test("a price another charge point of the site still names stays", async () => {
  // One row names both points, as the export does.
  const both = tariff("open", "FRBFCEVDIUF1").replace(
    '[""FRBFCEVDIUF1""]',
    '[""FRBFCEVDIUF1"",""FRBFCEVDIUF2""]',
  );
  await poll("2026-12-28T10:00:00Z", [HEADER, both].join("\n"));
  await poll("2026-12-28T11:00:00Z", undefined, { main: without("FRBFCEVDIUF1") });
  expect(await offers()).toEqual([[SEMUR, 1, null]]);
  expect(await dangling()).toEqual([]);
});

/** One OCPI location with a connector per entry, each naming those tariffs. */
const location = (
  connectors: Record<string, string[] | undefined>,
  id = "L1",
  latitude = "52.373",
) => ({
  country_code: "NL",
  party_id: "ABC",
  id,
  operator: { name: "Example" },
  publish: true,
  address: "Dam 1",
  city: "Amsterdam",
  country: "NLD",
  coordinates: { latitude, longitude: "4.893" },
  time_zone: "Europe/Amsterdam",
  last_updated: "2026-12-01T00:00:00Z",
  evses: Object.entries(connectors).map(([uid, tariffIds]) => ({
    uid,
    status: "AVAILABLE",
    last_updated: "2026-12-28T09:00:00Z",
    connectors: [
      {
        id: "1",
        standard: "IEC_62196_T2",
        format: "SOCKET",
        power_type: "AC_3_PHASE",
        max_voltage: 230,
        max_amperage: 16,
        ...(tariffIds === undefined ? {} : { tariff_ids: tariffIds }),
        last_updated: "2026-12-01T00:00:00Z",
      },
    ],
  })),
});
const locations = (connectors: Record<string, string[] | undefined>) =>
  JSON.stringify([location(connectors)]);
const ocpiTariffs = (...ids: string[]) =>
  JSON.stringify(
    ids.map((id) => ({
      country_code: "NL",
      party_id: "ABC",
      id,
      currency: "EUR",
      elements: [{ price_components: [{ type: "ENERGY", price: 0.4, vat: 21, step_size: 1 }] }],
      last_updated: "2026-12-01T00:00:00Z",
    })),
  );

/** The tariff ids each charge point's connector names in the stored site. */
const namedBy = async () =>
  Object.fromEntries(
    (
      await db.sql<{ evse: string; refs: string[] | null }[]>`
        SELECT c->>'parentKey' AS evse, c->'details'->'tariffRefs' AS refs
          FROM conditions.feature f, jsonb_array_elements(f.record->'components') c
         WHERE f.source_id = ${ocpi.id} AND f.tombstoned_at IS NULL AND c->>'kind' = 'connector'`
    ).map(({ evse, refs }) => [evse, (refs ?? []).map((ref) => ref.split(":").at(-1))]),
  );

test("a connector that names another tariff goes unpriced until it is read; an unchanged one keeps its price", async () => {
  const src = ocpi;
  const tariffs = ocpiTariffs("old", "moved", "same");
  const before = { a: ["old"], b: ["same"], c: ["same"], d: ["moved"] };
  await poll("2026-12-28T10:00:00Z", tariffs, { src, main: locations(before) });
  expect(await namedBy()).toEqual(before);
  const written = await revisions();

  // Nothing changed but the outage.
  await poll("2026-12-28T10:30:00Z", undefined, { src, main: locations(before) });
  expect(await namedBy()).toEqual(before);
  expect(await revisions()).toBe(written);

  // `a` moves to a tariff not read yet, `c` to one that stands, `d` to none.
  const after = { a: ["new-rate"], b: ["same"], c: ["moved"], d: undefined };
  await poll("2026-12-28T11:00:00Z", undefined, { src, main: locations(after) });
  expect(await namedBy()).toEqual({ a: [], b: ["same"], c: ["moved"], d: [] });
  expect(await offers()).toHaveLength(2);
  expect(await dangling()).toEqual([]);

  await poll("2026-12-28T12:00:00Z", ocpiTariffs("new-rate", "moved", "same"), {
    src,
    main: locations(after),
  });
  expect(await namedBy()).toEqual({ a: ["new-rate"], b: ["same"], c: ["moved"], d: [] });
  expect(await dangling()).toEqual([]);
});

test("when a site splits during an outage, a connector cannot borrow the other site's price", async () => {
  const src = ocpi;
  const tariffs = ocpiTariffs("old", "same");
  const pair = (latitude: string) =>
    JSON.stringify([location({ a: ["old"] }), location({ b: ["same"] }, "L2", latitude)]);
  await poll("2026-12-28T10:00:00Z", tariffs, { src, main: pair("52.37301") });
  expect((await offers()).map(([site]) => site)).toEqual(["NL*ABC*L1", "NL*ABC*L1"]);
  const main = pair("52.390");
  await poll("2026-12-28T11:00:00Z", undefined, { src, main });
  expect(await namedBy()).toEqual({ a: ["old"], b: [] });
  expect(await dangling()).toEqual([]);
  await poll("2026-12-28T12:00:00Z", tariffs, { src, main });
  expect((await offers()).map(([site]) => site)).toEqual(["NL*ABC*L2", "NL*ABC*L1"]);
  expect(await namedBy()).toEqual({ a: ["old"], b: ["same"] });
  expect(await dangling()).toEqual([]);
});

test("a first poll without the tariffs stores no reference to one it has not read", async () => {
  await poll("2026-12-28T10:00:00Z", undefined, { src: ocpi, main: locations({ a: ["old"] }) });
  expect(await namedBy()).toEqual({ a: [] });
});

test("invalid status responses never establish a shrink or renew the IRVE publication", async () => {
  const src = { ...base, disabled: undefined };
  const roles = createRoleState();
  const fetchState = createFetchState();
  const start = Date.parse("2026-12-28T10:00:00Z");
  await syncSources(db.sql, [src]);
  await ensureObservationPartitions(db.sql, {
    now: new Date(start),
    classes: retentionClasses(productionRegistry()),
  });
  const header = "id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage";
  const record = "FRBFCEVDIUF1,en_service,libre,2026-12-28T09:00:00Z";
  const good = [header, record, record.replace("UF1", "UF2")].join("\n");
  let tick = 0;
  let staticReads = 0;
  const run = (status: string) => {
    const at = new Date(start + tick++ * 600_000).toISOString();
    return runSource(src, {
      sql: db.sql,
      roles,
      fetchState,
      now: () => at,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch: async (input) => {
        if (String(input) === src.endpoints["main"]!.url) {
          staticReads++;
          return new Response(STATIC);
        }
        if (String(input) === src.endpoints["status"]!.url)
          return new Response(status, { headers: { etag: `"${tick}"` } });
        return new Response(PRICES);
      },
    });
  };
  const live = async () => db.sql`
    SELECT value_text FROM conditions.observation_latest
    WHERE source_id = ${src.id} AND NOT (reading ? 'validUntil')`;
  const publication = async () => db.sql`
    SELECT last_success_at, freshness_deadline, last_publication_at, publication_revision,
           ARRAY(SELECT accepted_attempt FROM conditions.source_endpoint
                  WHERE source_id = source ORDER BY role) AS accepted
      FROM conditions.source_status WHERE source = ${src.id}`;
  expect((await run(good)).error).toBeUndefined();
  expect(await live()).toHaveLength(2);
  expect(roles.statusIndexWhole).toBe(true);
  const before = await publication();
  const validators = new Map(fetchState.conditional);
  expect([...validators.values()].map(({ etag }) => etag)).toContain('"1"');
  for (const body of [
    "<!doctype html><html><body>Please sign in</body></html>",
    "Unavailable, try again later",
    "station;bogus\nxxx;bbb\n",
    [header, record.replace("UF1", "UNKNOWN")].join("\n"),
  ]) {
    for (let i = 0; i < 3; i++) {
      expect((await run(body)).error).toBeDefined();
      expect(
        await db.sql`SELECT 1 FROM conditions.source_shrink WHERE source_id = ${src.id}`,
      ).toHaveLength(0);
      expect(await publication()).toEqual(before);
      expect(fetchState.conditional).toEqual(validators);
      expect(await live()).toHaveLength(2);
    }
  }
  expect(
    (await run(good.replace("libre", "occupe").replace("09:00", "11:00"))).error,
  ).toBeUndefined();
  expect(await live()).toContainEqual({ value_text: "occupied" });
  for (let i = 0; i < 2; i++) {
    expect((await run(header)).withheld).toBe(2);
    expect(await live()).toHaveLength(2);
  }
  expect((await run(header)).error).toBeUndefined();
  expect(await live()).toHaveLength(0);
  expect(staticReads).toBe(1);
}, 60_000);
