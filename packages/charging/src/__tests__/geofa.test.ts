import { digestPayload, drainSkipped } from "@openconditions/ingest-framework";
import { expect, test } from "vitest";
import { catalogFeed, fixture, parseContext } from "./helpers/charging-feed.js";
import { chargingReaders } from "./helpers/readers.js";
import { sealFailures } from "./helpers/seal.js";

const row = (properties: Record<string, unknown> = {}) => ({
  type: "Feature",
  geometry: { type: "MultiPoint", coordinates: [[12, 55]] },
  properties: {
    objekt_id: "a",
    versions_id: "v1",
    off_kode: 1,
    statuskode: 3,
    ladefacilitet_type_kode: 1,
    tilgaengelighed_type_kode: 1,
    antal_ladepunkter: 2,
    internationalt_id: "DK*SPA*E1",
    internationalt_id1: "DK*SPA*E2",
    stiktype: "Type2",
    anvendelsesgrad_kwh: 150,
    ...properties,
  },
});
const collection = (features: ReturnType<typeof row>[], name: string | undefined) =>
  Buffer.from(
    JSON.stringify({
      type: "FeatureCollection",
      ...(name === undefined ? {} : { crs: { properties: { name } } }),
      features,
    }),
  );

const parse = (rows = [row()], at = "2026-11-07T12:00:00Z") =>
  chargingReaders["geofa"]!.parse(
    catalogFeed("dk-geofa-charging"),
    {
      main: [collection(rows, "EPSG:4326")],
    },
    parseContext(at),
  );
test("GeoFA emits named static EVSEs, unknown physical state, no invented power or readings", () => {
  const out = parse();
  expect(out.features).toHaveLength(1);
  expect(out.features[0]).toMatchObject({
    lifecycle: "unknown",
    components: expect.arrayContaining([expect.objectContaining({ kind: "evse" })]),
  });
  expect(out.observations).toEqual([]);
  expect(out.offers).toEqual([]);
  expect(JSON.stringify(out.features)).not.toMatch(/maxPowerKw|amperage|measuredAt/);
  expect(sealFailures(out.features)).toEqual([]);
});
test.each([
  { off_kode: 2 },
  { statuskode: 2 },
  { ladefacilitet_type_kode: 2 },
  { tilgaengelighed_type_kode: 5 },
])("excludes outside public car scope %j", (p) => expect(parse([row(p)]).features).toEqual([]));
test("count disagreement keeps evidence and no fabricated components", () => {
  const f = parse([row({ antal_ladepunkter: 8 })]).features[0]!;
  expect(f["components"] ?? []).toEqual([]);
  expect(f["extras"]).toMatchObject({
    internationalt_id: "DK*SPA*E1",
    internationalt_id1: "DK*SPA*E2",
    antal_ladepunkter: 8,
  });
});
test("validity uses Copenhagen dates including DST and inclusive end day", () => {
  expect(parse([row({ gyldig_fra: "2026-03-29" })], "2026-03-28T22:59:59Z").features).toHaveLength(
    0,
  );
  expect(parse([row({ gyldig_fra: "2026-03-29" })], "2026-03-28T23:00:00Z").features).toHaveLength(
    1,
  );
  expect(parse([row({ gyldig_til: "2026-03-29" })], "2026-03-29T21:59:59Z").features).toHaveLength(
    1,
  );
  expect(parse([row({ gyldig_til: "2026-03-29" })], "2026-03-29T22:00:00Z").features).toHaveLength(
    0,
  );
});

test.each([0, -1, 1, 7])("unresolved count %s never multiplies points", (count) => {
  const { features } = parse([row({ antal_ladepunkter: count })]);
  expect(features).toMatchObject([{ id: "oc:feature:dk-geofa-charging:a" }]);
  expect(features[0]!["components"] ?? []).toEqual([]);
});
test.each([1, 2, 3, null])("explicit plan status %s overrides default", (plan) =>
  expect(parse([row({ planstatus_kode: plan })]).features[0]?.["lifecycle"]).toBe(
    plan === 1 ? "operational" : plan === 2 ? "planned" : "unknown",
  ),
);
test("page order and source revisions preserve component identity", () => {
  const a = parse().features[0]!;
  const b = parse([
    row({ versions_id: "v2", internationalt_id: "DK*SPA*E2", internationalt_id1: "DK*SPA*E1" }),
  ]).features[0]!;
  expect(a["id"]).toBe(b["id"]);
  expect(a["components"]).toEqual(b["components"]);
});
test("all six nonempty IDs must agree with the declared count", () => {
  const f = parse([
    row({
      antal_ladepunkter: 6,
      internationalt_id2: "DK*SPA*E3",
      internationalt_id3: "DK*SPA*E4",
      internationalt_id4: "DK*SPA*E5",
      internationalt_id5: "DK*SPA*E6",
    }),
  ]).features[0]!;
  expect((f["components"] as unknown[]).length).toBe(6);
  expect(sealFailures([f])).toEqual([]);
});
test.each(["Type2", "Type 2"])("an explicit single-EVSE %s connector has no rating", (stiktype) => {
  const f = parse([row({ antal_ladepunkter: 1, internationalt_id1: "", stiktype })]).features[0]!;
  expect(f["components"]).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: "connector",
        details: { kind: "connector", v: 1, standard: "IEC_62196_T2" },
      }),
    ]),
  );
});
test("ambiguous CCS never invents a connector standard", () =>
  expect(
    (
      parse([row({ antal_ladepunkter: 1, internationalt_id1: "", stiktype: "CCS" })]).features[0]![
        "components"
      ] as unknown[]
    ).length,
  ).toBe(1));
test.each(["2026-02-30", "2026-01-01T12:00:00", "nonsense"])(
  "invalid administrative date %s refuses the snapshot",
  (gyldig_fra) => expect(() => parse([row({ gyldig_fra })])).toThrow(/validity/),
);
test("strict snapshot still rejects duplicate facility identities", () => {
  const feed = catalogFeed("dk-geofa-charging");
  feed.endpoints["main"]!.geofa = {};
  expect(() =>
    chargingReaders["geofa"]!.parse(
      feed,
      {
        main: [collection([row(), row()], "EPSG:4326")],
      },
      parseContext("2026-11-09T06:00:00Z"),
    ),
  ).toThrow(/duplicate/);
});

test("bounded real GeoFA captures seal in both CRSs and respect exclusions", () => {
  for (const name of ["unsorted4326", "unsorted25832", "twoids", "planned", "bicycles"]) {
    const body = fixture(`geofa/${name}.json`);
    const out = chargingReaders["geofa"]!.parse(
      catalogFeed("dk-geofa-charging"),
      { main: [body] },
      parseContext("2026-11-07T12:00:00Z"),
    );
    expect(sealFailures(out.features), name).toEqual([]);
    expect(out.observations).toEqual([]);
    expect(out.offers).toEqual([]);
    expect(out.features.length, name).toBe(name === "bicycles" ? 0 : 2);
  }
});

test("captured count eight remains unresolved and preserves the named ID", () => {
  const out = chargingReaders["geofa"]!.parse(
    catalogFeed("dk-geofa-charging"),
    { main: [fixture("geofa/count8.json")] },
    parseContext("2026-11-07T12:00:00Z"),
  );
  // The other captured count-eight facility is a bicycle facility outside this scope.
  expect(out.features).toHaveLength(1);
  for (const f of out.features) expect(f["components"] ?? []).toEqual([]);
  expect(JSON.stringify(out.features)).toContain("DK*CLE*E191091");
});
test.each(
  [
    [],
    [
      [12, 55],
      [13, 56],
    ],
    [[null, 55]],
    [[12, 100]],
  ].map((coordinates) => ({ coordinates })),
)("invalid source geometry %j refuses the snapshot", ({ coordinates }) => {
  const r = row();
  r.geometry.coordinates = coordinates as unknown as number[][];
  expect(() => parse([r])).toThrow(/point/);
});
test("projection and CRS84 captures agree on placement", () => {
  const result = (name: string) =>
    chargingReaders["geofa"]!.parse(
      catalogFeed("dk-geofa-charging"),
      { main: [fixture(`geofa/${name}.json`)] },
      parseContext("2026-11-07T12:00:00Z"),
    );
  const a = result("unsorted4326").features[0]!;
  const b = result("unsorted25832").features[0]!;
  expect(a["id"]).toBe(b["id"]);
  expect(a["location"]).toEqual(b["location"]);
});

test("unsafe source attributes and external links never enter inventory records", () => {
  const f = parse([
    row({
      bruger_id: "PRIVATE-UPLOADER",
      kontak_ved: "PRIVATE-CONTACT",
      sagsnr: "PRIVATE-CASE",
      foto_link: "https://example.org/private-photo",
      link: "https://example.org/tariffs",
    }),
  ]).features[0]!;
  expect(JSON.stringify(f)).not.toMatch(/PRIVATE|private-photo|tariffs/);
});

test("reordering pages preserves canonical facility and component drafts", () => {
  const feed = catalogFeed("dk-geofa-charging");
  const bodies = [
    row(),
    row({ objekt_id: "b", internationalt_id: "DK*SPA*E3", internationalt_id1: "DK*SPA*E4" }),
  ].map((feature) => collection([feature], "EPSG:4326"));
  const one = chargingReaders["geofa"]!.parse(
    feed,
    { main: bodies },
    parseContext("2026-11-07T12:00:00Z"),
  );
  const two = chargingReaders["geofa"]!.parse(
    feed,
    { main: [...bodies].reverse() },
    parseContext("2026-11-07T12:00:00Z"),
  );
  expect(one.features).toEqual(two.features);
  expect(sealFailures(two.features)).toEqual([]);
});

test("rejects distinct EVSE IDs that collapse to one component key", () => {
  expect(() =>
    parse([
      row({
        internationalt_id: "DK*SPA*EA/B",
        internationalt_id1: "DK*SPA*EA#B",
      }),
    ]),
  ).toThrow(/conflicting EVSE component key/);
});

test("non-withdrawing GeoFA inventory expires at the earlier static TTL or Copenhagen end day", () => {
  const feed = catalogFeed("dk-geofa-charging");
  feed.endpoints["main"]!.geofa = { nonWithdrawing: true };
  const at = "2026-10-25T00:00:00Z";
  const out = chargingReaders["geofa"]!.parse(
    feed,
    {
      main: [collection([row({ gyldig_til: "2026-10-25" })], "EPSG:4326")],
    },
    parseContext(at),
  );
  expect(out.qualification).toBe("unqualified");
  expect(out.features[0]?.["freshness"]).toEqual({
    fetchedAt: at,
    expiresAt: "2026-10-25T23:00:00.000Z",
  });
});

const parsePartial = (features: ReturnType<typeof row>[]) => {
  const feed = catalogFeed("dk-geofa-charging");
  feed.endpoints["main"]!.geofa = { nonWithdrawing: true };
  return chargingReaders["geofa"]!.parse(
    feed,
    {
      main: [collection(features, "EPSG:4326")],
    },
    parseContext("2026-11-09T06:00:00Z"),
  );
};
test("partial inventory preserves every agreeing version without selecting a revision", () => {
  const rows = [row(), row({ versions_id: "v2" })];
  const out = parsePartial(rows);
  expect(out.features).toHaveLength(1);
  expect(out.features[0]?.["extras"]).toMatchObject({ geofaVersions: ["v1", "v2"] });
  expect(out.features[0]?.["provenance"]).not.toHaveProperty("recordVersion");
  expect(out.features).toEqual(parsePartial([...rows].reverse()).features);
  expect(sealFailures(out.features)).toEqual([]);
  expect(() => parsePartial([row(), row({ versions_id: "v2", antal_ladepunkter: 3 })])).toThrow(
    /conflicting facility/,
  );
});
test("partial inventory suppresses components for all ambiguous owners including unresolved claims", () => {
  const rows = [
    row(),
    row({ objekt_id: "b", antal_ladepunkter: 8 }),
    row({ objekt_id: "c", internationalt_id: "DK*SPA*E3", internationalt_id1: "DK*SPA*E4" }),
  ];
  const out = parsePartial(rows);
  expect(out.features).toHaveLength(3);
  expect(out.features.slice(0, 2).map((f) => f["components"] ?? [])).toEqual([[], []]);
  expect(out.features[2]?.["components"]).toHaveLength(2);
  expect(out.features).toEqual(parsePartial([...rows].reverse()).features);
  expect(sealFailures(out.features)).toEqual([]);
});

test("equivalent spellings within one facility remain unresolved", () => {
  const out = parsePartial([
    row({ internationalt_id: "DK*SPA*E1", internationalt_id1: "dkspae1" }),
  ]);
  expect(out.features).toMatchObject([{ id: "oc:feature:dk-geofa-charging:a" }]);
  expect(out.features[0]!["components"] ?? []).toEqual([]);
});

test("all five captured duplicate facilities preserve agreeing payloads and both revisions", () => {
  const features = JSON.parse(fixture("geofa/agreeing-versions.json").toString()).features;
  const out = parsePartial(features);
  expect(out.features).toHaveLength(5);
  for (const f of out.features) {
    expect((f["extras"] as Record<string, unknown>)["geofaVersions"]).toHaveLength(2);
    expect(f["provenance"]).not.toHaveProperty("recordVersion");
  }
  expect(out.features).toEqual(parsePartial([...features].reverse()).features);
  expect(sealFailures(out.features)).toEqual([]);
});

test("a plug label that assigns no plug is counted", () => {
  const counted = (body: Parameters<typeof parsePartial>[0]) => {
    drainSkipped("dk-geofa-charging");
    const [site] = parsePartial(body).features;
    const plugs = ((site?.["components"] ?? []) as { kind: string }[]).filter(
      (c) => c.kind === "connector",
    );
    return [plugs.length, drainSkipped("dk-geofa-charging")];
  };
  const one = { antal_ladepunkter: 1, internationalt_id: "DK*SPA*E1", internationalt_id1: "" };
  expect(counted([row({ ...one, stiktype: "Type 2" })])).toEqual([1, {}]);
  expect(counted([row({ ...one, stiktype: "" })])).toEqual([0, {}]);
  // "CCS" does not say which of the two it is.
  expect(counted([row({ ...one, stiktype: "CCS" })])).toEqual([0, { unknown_value: 1 }]);
  // One label of a facility of two charge points is neither's.
  const two = {
    antal_ladepunkter: 2,
    internationalt_id: "DK*SPA*E1",
    internationalt_id1: "DK*SPA*E2",
  };
  expect(counted([row({ ...two, stiktype: "Type 2" })])).toEqual([0, { unknown_value: 1 }]);
});

test("agreeing coordinates in different CRSs cannot coalesce a facility", () => {
  const feed = catalogFeed("dk-geofa-charging");
  feed.endpoints["main"]!.geofa = { nonWithdrawing: true };
  const bodies = ["EPSG:4326", "EPSG:25832"].map((name) => collection([row()], name));
  expect(() =>
    chargingReaders["geofa"]!.parse(feed, { main: bodies }, parseContext("2026-11-09T06:00:00Z")),
  ).toThrow(/CRS/);
});

test("version reconciliation rejects changed geometry or physical identity", () => {
  const changed = row({ versions_id: "v2" });
  changed.geometry.coordinates = [[12.1, 55]];
  expect(() => parsePartial([row(), changed])).toThrow(/conflicting facility/);
  expect(() =>
    parsePartial([row(), row({ versions_id: "v2", internationalt_id: "DK*SPA*E3" })]),
  ).toThrow(/conflicting facility/);
});

test("CRS aliases share geographic axes but missing declaration needs byte-bound request evidence", () => {
  const feed = catalogFeed("dk-geofa-charging");
  const url = feed.endpoints["main"]!.url!;
  const bodies = ["urn:ogc:def:crs:OGC:1.3:CRS84", undefined].map((name) =>
    collection([row()], name),
  );
  const ctx = { ...parseContext("2026-11-09T06:00:00Z"), endpointUrls: { main: url } };
  expect(() => chargingReaders["geofa"]!.parse(feed, { main: [bodies[1]!] }, ctx)).toThrow(/CRS/);
  const evidence = bodies.map((body) => digestPayload(url, body));
  feed.endpoints["main"]!.geofa = { nonWithdrawing: true };
  expect(
    chargingReaders["geofa"]!.parse(
      feed,
      { main: bodies },
      { ...ctx, payloadEvidence: { main: evidence } },
    ).features,
  ).toHaveLength(1);
  expect(() =>
    chargingReaders["geofa"]!.parse(
      feed,
      { main: bodies },
      { ...ctx, payloadEvidence: { main: evidence.map((e) => ({ ...e, sha256: "wrong" })) } },
    ),
  ).toThrow(/CRS/);
});

test.each(["EPSG:3857", "EPSG:25832"])("request evidence cannot override declared %s", (name) => {
  const feed = catalogFeed("dk-geofa-charging");
  feed.endpoints["main"]!.geofa = { nonWithdrawing: true };
  const bodies = ["urn:ogc:def:crs:OGC:1.3:CRS84", name].map((crs) => collection([row()], crs));
  expect(() =>
    chargingReaders["geofa"]!.parse(
      feed,
      { main: bodies },
      {
        ...parseContext("2026-11-09T06:00:00Z"),
        endpointUrls: { main: feed.endpoints["main"]!.url! },
        payloadEvidence: {
          main: bodies.map((b) => digestPayload(feed.endpoints["main"]!.url!, b)),
        },
      },
    ),
  ).toThrow(/CRS/);
});

test.each([
  ["request", "GetCapabilities"],
  ["service", "WMS"],
  ["outputFormat", "text/xml"],
  ["resultType", "hits"],
  ["filter", "unrelated"],
  ["count", "0"],
  ["count", "2001"],
  ["startIndex", "-1"],
  ["startIndex", "1.5"],
  ["startIndex", "9007199254740992"],
])("missing CRS evidence rejects contradictory %s=%s", (key, value) => {
  const feed = catalogFeed("dk-geofa-charging");
  const request = new URL(feed.endpoints["main"]!.url!);
  request.searchParams.set(key!, value!);
  const body = collection([row()], undefined);
  expect(() =>
    chargingReaders["geofa"]!.parse(
      feed,
      { main: [body] },
      {
        ...parseContext("2026-11-09T06:00:00Z"),
        endpointUrls: { main: feed.endpoints["main"]!.url! },
        payloadEvidence: { main: [digestPayload(request.href, body)] },
      },
    ),
  ).toThrow(/CRS/);
});

test("missing CRS evidence permits bounded pagination and rejects duplicate query semantics", () => {
  const feed = catalogFeed("dk-geofa-charging");
  const body = collection([row()], undefined);
  const parseRequest = (request: URL) =>
    chargingReaders["geofa"]!.parse(
      feed,
      { main: [body] },
      {
        ...parseContext("2026-11-09T06:00:00Z"),
        endpointUrls: { main: feed.endpoints["main"]!.url! },
        payloadEvidence: { main: [digestPayload(request.href, body)] },
      },
    );
  const request = new URL(feed.endpoints["main"]!.url!);
  request.searchParams.set("count", "500");
  request.searchParams.set("startIndex", "5500");
  expect(parseRequest(request).features).toHaveLength(1);
  for (const key of ["request", "REQUEST", "count", "COUNT", "startIndex", "STARTINDEX"]) {
    const duplicate = new URL(request);
    duplicate.searchParams.append(key, key.toLowerCase() === "request" ? "GetFeature" : "1");
    expect(() => parseRequest(duplicate)).toThrow(/CRS/);
  }
});

/** Pages as the host acquired them, with the evidence of their requests. */
const parseAcquired = (pages: Buffer[]) => {
  const feed = catalogFeed("dk-geofa-charging");
  const url = feed.endpoints["main"]!.url!;
  return chargingReaders["geofa"]!.parse(
    feed,
    { main: pages },
    {
      ...parseContext("2026-11-09T06:00:00Z"),
      endpointUrls: { main: url },
      payloadEvidence: { main: pages.map((page) => digestPayload(url, page)) },
    },
  );
};
const other = { internationalt_id: "DK*SPA*E3", internationalt_id1: "DK*SPA*E4" };

test.each(["EPSG:25832", "urn:ogc:def:crs:EPSG::4326", "EPSG:3857"])(
  "an acquired page may not answer in %s, which was not asked for",
  (name) => {
    expect(() => parseAcquired([collection([], name)])).toThrow(/acquisition CRS changed/);
  },
);

test("acquired pages keep the Danish order of their ids, across pages too", () => {
  const ids = ["025fa062-f51e-11ef-a3bb-07aeb99a9881", "025aac3c-4a82-11f1-b600-37a923807e06"];
  const [first, second] = [
    collection([row({ objekt_id: ids[0] })], "EPSG:4326"),
    collection([row({ objekt_id: ids[1], ...other })], "EPSG:4326"),
  ];
  expect(parseAcquired([first!, second!]).features).toHaveLength(2);
  expect(() => parseAcquired([second!, first!])).toThrow(/unordered/);
});

test("a publication that may withdraw nothing says so itself", () => {
  const out = parseAcquired([collection([row()], "EPSG:4326")]);
  expect(out).toMatchObject({ qualification: "unqualified", featuresComplete: false });
});
