import { type CatalogFeed, geofaDigest } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { syncSources } from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterAll, beforeAll, expect, test } from "vitest";
import { registerApiRoutes } from "../api/routes.js";
import { registerScope } from "../api/scope.js";
import { createParseProcess } from "../pipeline/parse-process.js";
import { runSource } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";

let db: TestDatabase;
const child = createParseProcess({ minBytes: 0 });
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await child.close();
  await db?.close();
});
const row = (id: string) => ({
  type: "Feature",
  geometry: { type: "MultiPoint", coordinates: [[12, 55]] },
  properties: {
    objekt_id: id,
    versions_id: "v1",
    off_kode: 1,
    statuskode: 3,
    ladefacilitet_type_kode: 1,
    tilgaengelighed_type_kode: 1,
    planstatus_kode: 1,
    antal_ladepunkter: 1,
    internationalt_id: `DK*SPA*E${id}`,
    stiktype: "Type 2",
  },
});
const base = repoFeed("dk-geofa-charging");
function feed(rows: unknown[]): CatalogFeed {
  return {
    ...base,
    disabled: undefined,
    endpoints: {
      main: {
        ...base.endpoints["main"]!,
        geofa: { qualification: { count: rows.length, sha256: geofaDigest(rows) } },
      },
    },
  };
}
let minute = 0;
const now = () => new Date(Date.parse("2026-11-07T12:00:00Z") + minute * 60_000).toISOString();
async function run(src: CatalogFeed, rows: unknown[], status = 200) {
  return runSource(src, {
    sql: db.sql,
    parseProcess: child,
    now,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    fetch: (async () =>
      new Response(JSON.stringify({ type: "FeatureCollection", features: rows }), {
        status,
      })) as typeof fetch,
  });
}
function runNonWithdrawing(src: CatalogFeed, data: unknown[]) {
  return runSource(src, {
    sql: db.sql,
    parseProcess: child,
    now,
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    fetch: (async (input: RequestInfo | URL) =>
      new URL(String(input)).searchParams.get("resultType") === "hits"
        ? new Response(`<wfs:FeatureCollection numberMatched="${data.length}"/>`)
        : new Response(
            JSON.stringify({ type: "FeatureCollection", features: data }),
          )) as typeof fetch,
  });
}

async function active() {
  const [r] =
    await db.sql`select count(*)::int as n from conditions.feature where source_id=${base.id} and tombstoned_at is null`;
  return r!.n;
}
test("GeoFA runSource publishes qualified inventory through PostGIS and public API, and retains last good on failure", async () => {
  const rows = [row("1"), row("2")];
  const src = feed(rows);
  await syncSources(db.sql, [src]);
  expect(await run(src, rows)).toMatchObject({ outcome: "changed" });
  expect(await active()).toBe(2);
  const app = Fastify();
  registerScope(app, undefined);
  registerApiRoutes(app, db.sql, { registry: productionRegistry(), now: () => new Date(now()) });
  try {
    const res = await app.inject({
      method: "GET",
      url: "/features?bbox=11.9,54.9,12.1,55.1&kind=charging_site",
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().records).toHaveLength(2);
    expect(res.body).toContain("@geodanmark");
    expect(res.body).toContain("CC-BY-4.0");
    expect(res.body).toContain(
      "https://www.geodanmark.dk/home/vejledninger/vilkaar-for-data-anvendelse/",
    );
    for (const ext of ["geojson", "jsonld"]) {
      const exported = await app.inject({
        method: "GET",
        url: `/features.${ext}?bbox=11.9,54.9,12.1,55.1&kind=charging_site`,
      });
      expect(exported.statusCode, exported.body).toBe(200);
      expect(exported.body).toContain("@geodanmark");
      expect(exported.body).toContain("CC-BY-4.0");
    }
    // An unreviewed upstream credit must still suppress public egress.
    await db.sql`update conditions.feature set record=jsonb_set(record,'{provenance,upstream}', '[{"publisher":"Unreviewed upstream","license":"UNREVIEWED"}]'::jsonb) where id=${"oc:feature:dk-geofa-charging:1"}`;
    const withheld = await app.inject({
      method: "GET",
      url: "/features?bbox=11.9,54.9,12.1,55.1&kind=charging_site",
    });
    expect(withheld.json().records).toHaveLength(1);
    await db.sql`update conditions.feature set record=record #- '{provenance,upstream}' where id=${"oc:feature:dk-geofa-charging:1"}`;
  } finally {
    await app.close();
  }
  expect((await run(src, [rows[0]])).error).toMatch(/GeoFA/);
  expect(await active()).toBe(2);
  expect((await run(src, [], 503)).error).toMatch(/GeoFA/);
  expect(await active()).toBe(2);
  const unqualified = { ...src, endpoints: { main: { ...base.endpoints["main"]!, geofa: {} } } };
  expect((await run(unqualified, [])).error).toMatch(/qualification/);
  expect(await active()).toBe(2);
  const subset = [rows[0]!];
  expect((await run(feed(subset), subset)).outcome).toBe("changed");
  expect(await active()).toBe(1);
  // Even a qualified empty generation must pass the ordinary confirmation guard.
  expect((await run(feed([]), [])).error).toMatch(/shrank/);
  expect(await active()).toBe(1);
  minute = 5;
  expect((await run(feed([]), [])).error).toMatch(/shrank/);
  minute = 10;
  expect((await run(feed([]), [])).outcome).toBe("complete_empty");
  expect(await active()).toBe(0);
});

test("GeoFA non-withdrawing inventory refresh preserves absent facilities and bounds expiry", async () => {
  await db.sql`truncate conditions.feature cascade`;
  const rows = [row("1"), row("2")];
  const src: CatalogFeed = {
    ...base,
    disabled: undefined,
    endpoints: { main: { ...base.endpoints["main"]!, geofa: { nonWithdrawing: true } } },
  };
  await syncSources(db.sql, [src]);
  const runPartial = (rows: unknown[]) => runNonWithdrawing(src, rows);
  expect((await runPartial(rows)).outcome).toBe("changed");
  expect(await active()).toBe(2);
  const initialExpiry = new Date(Date.parse(now()) + 172800000).toISOString();
  minute++;
  expect((await runPartial([rows[0]])).outcome).toBe("changed");
  expect(await active()).toBe(2);
  const stored = await db.sql`select record from conditions.feature where source_id=${base.id}`;
  for (const r of stored)
    expect(r.record.freshness.expiresAt).toBe(
      r.record.id.endsWith(":1")
        ? new Date(Date.parse(now()) + 172800000).toISOString()
        : initialExpiry,
    );
  const app = Fastify();
  let readAt = new Date(now());
  registerScope(app, undefined);
  registerApiRoutes(app, db.sql, { registry: productionRegistry(), now: () => readAt });
  try {
    const url = "/features?bbox=11.9,54.9,12.1,55.1&kind=charging_site";
    const live = await app.inject({ method: "GET", url });
    expect(live.statusCode).toBe(200);
    expect(live.json().records).toHaveLength(2);
    readAt = new Date(Date.parse(now()) + 172800000);
    const expired = await app.inject({ method: "GET", url });
    expect(expired.statusCode).toBe(200);
    expect(expired.json().records).toHaveLength(0);
  } finally {
    await app.close();
  }
  expect((await runPartial([])).error).toMatch(/GeoFA/);
  expect(await active()).toBe(2);
});

test("partial EVSE ownership reconciles retained raw claims atomically until expiry", async () => {
  await db.sql`truncate conditions.feature cascade`;
  minute = 4320;
  const src = { ...base, disabled: undefined };
  await syncSources(db.sql, [src]);
  const a = row("a"),
    b = row("b");
  b.properties.internationalt_id = "dkspaea";
  let data = [a];
  const go = (snapshot = data) => runNonWithdrawing(src, snapshot);
  const app = Fastify();
  registerScope(app, undefined);
  registerApiRoutes(app, db.sql, { registry: productionRegistry(), now: () => new Date(now()) });
  const read = async () => {
    const response = await app.inject({
      method: "GET",
      url: "/features?bbox=11,54,13,56&kind=charging_site&expand=components",
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().records;
  };
  try {
    expect((await go()).outcome).toBe("changed");
    const original = await read();
    expect(original).toMatchObject([
      {
        id: "oc:feature:dk-geofa-charging:a",
        components: expect.arrayContaining([
          expect.objectContaining({ kind: "evse", key: "DK*SPA*Ea" }),
        ]),
      },
    ]);
    data = [b];
    minute++;
    expect((await go()).error).toMatch(/retained EVSE/);
    expect(await read()).toEqual(original);
    // Both observed owners can replace the old assertion with suppressed components.
    data = [a, b];
    minute++;
    expect((await go()).outcome).toBe("changed");
    const reconciled = await read();
    expect(reconciled.map((f: { id: string }) => f.id).sort()).toEqual([
      "oc:feature:dk-geofa-charging:a",
      "oc:feature:dk-geofa-charging:b",
    ]);
    expect(reconciled.every((f: { components?: unknown[] }) => !f.components?.length)).toBe(true);
    // Even unresolved retained counts participate in ownership.
    await db.sql`truncate conditions.feature cascade`;
    a.properties.antal_ladepunkter = 8;
    data = [a];
    minute++;
    expect((await go()).outcome).toBe("changed");
    data = [b];
    minute++;
    expect((await go()).error).toMatch(/retained EVSE/);
    minute += 2880;
    expect((await go()).outcome).toBe("changed");
    expect(await read()).toHaveLength(1);
    expect((await read())[0].components.length).toBeGreaterThan(0);
    await db.sql`truncate conditions.feature cascade`;
    minute++;
    // Of two polls at once one is not admitted; run after the other, it meets what that one kept.
    const racing = await Promise.all([go([a]), go([b])]);
    expect(racing.filter((r) => r.refused?.reason === "busy")).toHaveLength(1);
    expect(racing.filter((r) => r.outcome === "changed")).toHaveLength(1);
    expect(await read()).toHaveLength(1);
    minute++;
    expect((await go(racing[0]!.refused ? [a] : [b])).error).toMatch(/retained EVSE/);
    expect(await read()).toHaveLength(1);
  } finally {
    await app.close();
  }
});

test("a retained EVSE conflict sets aside only the claiming facility", async () => {
  await db.sql`truncate conditions.feature cascade`;
  // The earlier tests' fetch failures carry the real clock, ahead of this one.
  await db.sql`delete from conditions.source_status where source=${base.id}`;
  minute = 20_000;
  const src = { ...base, disabled: undefined };
  await syncSources(db.sql, [src]);
  const moved = { ...row("new"), properties: { ...row("new").properties } };
  moved.properties.internationalt_id = "DK SPA Eold";
  const ids = async () =>
    (
      await db.sql<{ id: string }[]>`
        select id from conditions.feature
         where source_id=${base.id} and tombstoned_at is null
           and (record->'freshness'->>'expiresAt')::timestamptz > ${now()}::timestamptz
         order by id`
    ).map((r) => r.id.split(":").at(-1));
  const status = async () =>
    (
      await db.sql`select last_outcome, last_rejected, last_error, consecutive_failures,
        last_success_at from conditions.source_status where source=${base.id}`
    )[0]!;

  expect((await runNonWithdrawing(src, [row("old"), row("other")])).outcome).toBe("changed");
  minute += 1440;
  const polledAt = now();
  expect(await runNonWithdrawing(src, [moved, row("new2"), row("other")])).toMatchObject({
    outcome: "changed",
    inserted: 1,
    rejected: 1,
  });
  expect(await ids()).toEqual(["new2", "old", "other"]);
  const conflicted = await status();
  expect(conflicted).toMatchObject({
    last_outcome: "changed",
    last_rejected: 1,
    consecutive_failures: 0,
    last_success_at: new Date(polledAt),
  });
  expect(conflicted["last_error"]).toContain(
    "oc:feature:dk-geofa-charging:new claims EVSE DKSPAEOLD of retained oc:feature:dk-geofa-charging:old",
  );

  // The previous owner has expired: the moved EVSE's facility is published.
  minute += 1440;
  expect((await runNonWithdrawing(src, [moved, row("new2"), row("other")])).outcome).toBe(
    "changed",
  );
  expect(await ids()).toEqual(["new", "new2", "other"]);
  expect(await status()).toMatchObject({ last_rejected: 0, last_error: null });
});
