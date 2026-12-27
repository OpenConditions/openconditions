import {
  type Attribution,
  buildAttributionPresentation,
} from "@openmapx/integration-sdk/attribution";
import type { BBox } from "@openmapx/integration-sdk/geo";
import type { HazardsProvider } from "@openmapx/integration-sdk/hazards";
import {
  createMockIntegrationContext,
  type FakeHttpRequest,
  fakeHttpClient,
  nth,
} from "@openmapx/integration-sdk/testing";
import type * as GeoJSON from "geojson";
import { assert, describe, expect, test } from "vitest";
import { pointOf, textOf } from "../src/backend/hazards/map.js";
import { createHazardsProvider } from "../src/backend/hazards/provider.js";
import { setup } from "../src/backend/index.js";
import {
  createLiveSources,
  type LiveSources,
  type OcSource,
  toDataSource,
  type UpdatableLiveSources,
} from "../src/backend/sources.js";
import stringsDe from "../strings/de.json" with { type: "json" };
import stringsEn from "../strings/en.json" with { type: "json" };
import fire from "./fixtures/observations-fire.json" with { type: "json" };
import grid from "./fixtures/observations-grid.json" with { type: "json" };
import alertsAnswer from "./fixtures/situations-alerts.json" with { type: "json" };
import naturalAnswer from "./fixtures/situations-natural.json" with { type: "json" };
import sourcesAnswer from "./fixtures/sources-hazards.json" with { type: "json" };
import { connectedClient, found } from "./support.js";

/*
 * The fixtures are OpenConditions answers built from the parsers of its
 * `packages/hazards` over their captured feeds; see fixtures/README.md.
 */

type Rec = Record<string, unknown>;

const BASE_URL = "http://openconditions.test:4100";
const SERVICE = { url: BASE_URL };
const BBOX: BBox = [-180, -90, 180, 90];
const METEOALARM = "eu-meteoalarm-alerts";
const NWS = "us-nws-alerts";
const VIIRS = "nasa-firms-viirs-fires";
const MODIS = "nasa-firms-modis-fires";
const SLSTR = "eumetsat-slstr-fires";
const NOTICE =
  "Time delays between this website and the www.meteoalarm.org website are possible. For the most up-to-date awareness information as published by the participating National Meteorological and Hydrological Services, please refer to www.meteoalarm.org.";

const clone = <T>(value: T): T => structuredClone(value);
const ocSources = (): OcSource[] => clone(sourcesAnswer.sources) as unknown as OcSource[];

const COPERNICUS_LICENSE = {
  kind: "custom",
  id: "LicenseRef-Copernicus-Sentinel-Data",
  namespace: "openconditions:licences",
  name: "Legal notice on the use of Copernicus Sentinel Data and Service Information",
  url: "https://sentinels.copernicus.eu/documents/247904/690755/Sentinel_Data_Legal_Notice",
};

/**
 * The EUMETSAT SLSTR feed as `/sources` lists it. The hazards fixture predates
 * the feed, so the entry is written here in the shape of the FIRMS entries.
 */
function slstrSource(): OcSource {
  const modis = found(ocSources().find((s) => s.id === MODIS));
  return {
    ...modis,
    id: SLSTR,
    name: "EUMETSAT Sentinel-3 SLSTR active fires",
    format: "slstr-frp",
    qualifier: "slstr",
    operator: "eumetsat",
    license: COPERNICUS_LICENSE.id,
    // `/sources` resolves the catalogue's `{year}` to the current year.
    attribution: "Contains modified Copernicus Sentinel data 2026, processed by EUMETSAT",
    homepage: "https://data.eumetsat.int/product/EO:EUM:DAT:0417",
    privacyUrl: "https://www.eumetsat.int/privacy-policy",
    rights: { ...modis.rights, attributionRequired: true },
    licensing: {
      version: 1,
      bindings: [
        {
          scope: "data",
          subject: "EUMETSAT Sentinel-3 SLSTR active fires",
          license: COPERNICUS_LICENSE,
        },
      ],
    },
  } as unknown as OcSource;
}

/** The hazards sources with the SLSTR feed listed too. */
const withSlstr = (): OcSource[] => [...ocSources(), slstrSource()];

/** The live list as the integration builds it from a `/sources` answer. */
function liveSources(list: OcSource[] = ocSources()): UpdatableLiveSources {
  const live = createLiveSources();
  live.update(list.flatMap((s) => toDataSource(s) ?? []));
  live.updateDescribed(list);

  return live;
}

const situationIds = (answer: { records: Rec[] }) => answer.records.map((r) => String(r.id));

type Responder = (path: string, params: Record<string, unknown>) => unknown;

function providerWith(responder: Responder, sources: LiveSources = liveSources()) {
  const http = fakeHttpClient((req: FakeHttpRequest) => {
    const path = new URL(req.url).pathname;
    const params = (req.options?.params ?? {}) as Record<string, unknown>;
    return responder(path, params);
  });
  const client = connectedClient(SERVICE, null, http);
  const now = () => new Date("2026-10-09T02:00:00.000Z");
  const provider: HazardsProvider = createHazardsProvider(client, sources, { now });
  return { provider, calls: http.calls };
}

const callParams = (calls: FakeHttpRequest[], i = 0) =>
  (calls[i]?.options?.params ?? {}) as Record<string, unknown>;

/** A keyset-paged answer of `records`, as the API serves a collection. */
function paged(records: Rec[], params: Record<string, unknown>) {
  const limit = Number(params.limit);
  const start = params.cursor ? Number(params.cursor) : 0;
  const page = records.slice(start, start + limit);
  const end = start + page.length;
  return { records: page, next: end < records.length ? String(end) : null };
}

describe("alerts", () => {
  const serve: Responder = (path) => (path === "/situations" ? clone(alertsAnswer) : undefined);

  test("maps the recorded answer; a source's notice goes with its alerts and one without a geometry is dropped", async () => {
    const { provider, calls } = providerWith(serve);
    const result = await provider.getAlerts(BBOX);

    expect(result.partial).toBeUndefined();
    expect(result.alerts.map((a) => a.sources)).toEqual([[METEOALARM], [NWS]]);
    const [austria, juneau] = result.alerts as [
      (typeof result.alerts)[number],
      (typeof result.alerts)[number],
    ];
    expect(austria).toMatchObject({
      id: "oc:situation:eu-meteoalarm-alerts:2.49.0.0.40.0.AT.-20261005084325_ATNT_803",
      groupId: "2.49.0.0.40.0.AT.-20261005083327_ATNT_803",
      type: "thunderstorm",
      event: "Gewitterwarnung",
      headline: "Gewitterwarnung",
      areaDescription: "Dornbirn",
      severity: "Moderate",
      urgency: "future",
      certainty: "likely",
      sent: "2026-10-05T08:43:25+02:00",
      onset: "2026-10-05T08:43:25+02:00",
      expires: "2026-10-05T09:43:25+02:00",
      senderName: "GeoSphere Austria",
      web: "http://warnungen.zamg.at/html/de/heute/Gewitter/at/vorarlberg/",
      notices: [NOTICE],
    });
    expect(austria.geometry.type).toBe("Polygon");
    expect(austria.description).toContain("Gewittern");
    expect(austria.contributors).toContainEqual(
      expect.objectContaining({
        sourceId: METEOALARM,
        name: "EUMETNET - MeteoAlarm",
        licensing: expect.objectContaining({
          bindings: [
            expect.objectContaining({
              license: expect.objectContaining({
                kind: "custom",
                name: expect.stringMatching(/MeteoAlarm/),
              }),
            }),
          ],
        }),
      }),
    );
    expect(juneau).toMatchObject({ severity: "Minor", notices: [] });

    expect(callParams(calls)).toMatchObject({
      bbox: "-180,-90,180,90",
      domain: "hazards",
      kind: "alert",
      limit: 5000,
    });
    expect(callParams(calls)).not.toHaveProperty("simplify");
  });

  test("an alert drawn from a location table credits the table beside its source; one without credits none", async () => {
    const DGU =
      "Contains information of the State Geodetic Administration of the Republic of Croatia (Državna geodetska uprava) under the Open Licence: Upravne jedinice INSPIRE, 2026-10-11, https://geoportal.dgu.hr/services/atom/au/xml; county boundaries simplified";
    const template = found((alertsAnswer.records as unknown as Rec[])[0]);
    const location = template.location as Rec;
    const croatian = {
      ...template,
      id: "oc:situation:eu-meteoalarm-alerts:hr-1",
      location: {
        ...location,
        geometryOrigin: "derived",
        admin: { country: "HR", geocodes: [{ scheme: "nuts", code: "HR050" }] },
        locationTable: {
          ref: "DGU Upravne jedinice INSPIRE",
          version: "2026-10-11",
          attribution: DGU,
          license: "LicenseRef-OD-HR",
        },
      },
    };
    const { provider } = providerWith(() => ({ records: [template, croatian], next: null }));
    const [austria, croatia] = (await provider.getAlerts(BBOX)).alerts;
    assert.isDefined(austria);
    assert.isDefined(croatia);

    const credit = {
      sourceId: METEOALARM,
      name: "DGU Upravne jedinice INSPIRE (2026-10-11)",
      url: "https://data.gov.hr/otvorena-dozvola",
      licensing: {
        version: 1,
        bindings: [
          {
            scope: "data",
            subject: "DGU Upravne jedinice INSPIRE (2026-10-11)",
            license: {
              kind: "custom",
              namespace: "openconditions:licences",
              id: "LicenseRef-OD-HR",
              name: "Otvorena dozvola / Open Licence (Croatia)",
              url: "https://data.gov.hr/otvorena-dozvola",
            },
          },
        ],
        declarations: [{ text: "LicenseRef-OD-HR" }],
      },
      attributionText: DGU,
      // The county outlines are simplified into the alert's area: the table's data is changed.
      modified: true,
    };
    expect(croatia.contributors).toContainEqual(credit);
    // MeteoAlarm's warning only names the counties; drawing them changes nothing it said.
    const meteoalarm = (alert: typeof croatia) =>
      found(alert.contributors).filter(
        (c) => c.sourceId === METEOALARM && !c.attributionText?.startsWith("Contains"),
      );
    expect(meteoalarm(croatia).some((c) => c.name !== NOTICE && c.licensing !== undefined)).toBe(
      true,
    );
    expect(meteoalarm(croatia)).toContainEqual(expect.objectContaining({ name: NOTICE }));
    expect(meteoalarm(croatia).every((c) => c.modified === undefined)).toBe(true);
    // Austria's area is unioned and simplified from MeteoAlarm's own region shapes.
    expect(meteoalarm(austria).some((c) => c.modified === true)).toBe(true);
    expect(found(croatia.contributors).filter((c) => c.attributionText === DGU)).toHaveLength(1);
    // The Open Licence's statement stays beside the drawn area, with its licence linked.
    const shown = buildAttributionPresentation(credit as Attribution, "map").visibleHtml;
    expect(shown).toContain("Državna geodetska uprava");
    expect(shown).toContain('href="https://data.gov.hr/otvorena-dozvola"');
    expect(found(austria.contributors).some((c) => c.name.startsWith("DGU"))).toBe(false);
  });

  test("asks for simplified geometries when the caller does", async () => {
    const { provider, calls } = providerWith(serve);
    await provider.getAlerts(BBOX, { simplifyDeg: 0.01 });
    expect(callParams(calls)).toMatchObject({ simplify: 0.01 });
  });

  test("a disallowed source is left out", async () => {
    const { provider } = providerWith(serve);
    const result = await provider.getAlerts(BBOX, { excludedSourceIds: [METEOALARM] });
    expect(result.alerts.map((a) => a.sources)).toEqual([[NWS]]);
  });

  test("a record of a source the instance does not list is left out", async () => {
    const { provider } = providerWith(
      serve,
      liveSources(ocSources().filter((s) => s.id !== METEOALARM)),
    );
    const result = await provider.getAlerts(BBOX);
    expect(result.alerts.map((a) => a.sources)).toEqual([[NWS]]);
  });

  test.each([{ cursors: ["a", "a"] }, { cursors: ["a", "b", "a"] }])(
    "rejects a cursor cycle in empty alert pages ($cursors)",
    async ({ cursors }) => {
      let page = 0;
      const { provider, calls } = providerWith(() => ({
        records: [],
        next: cursors[page++] ?? null,
      }));

      await expect(provider.getAlerts(BBOX)).rejects.toThrow(/repeated cursor/i);
      expect(calls).toHaveLength(cursors.length);
    },
  );

  test("bounds advancing empty pages and marks the area incomplete", async () => {
    let calls = 0;
    const { provider } = providerWith(() => ({
      ...(calls === 0 ? alertsAnswer : { records: [] }),
      next: ++calls < 300 ? String(calls) : null,
    }));
    const result = await provider.getAlerts(BBOX);
    expect(result.alerts.length).toBeGreaterThan(0);
    expect(result.partial).toBe("area");
    expect(calls).toBe(256);
  });

  test("follows advancing cursors through empty pages to alerts", async () => {
    const { provider, calls } = providerWith((_, params) => {
      const cursor = Number(params.cursor ?? 0);
      return cursor < 128 ? { records: [], next: String(cursor + 1) } : alertsAnswer;
    });

    const result = await provider.getAlerts(BBOX);
    expect(result.alerts.map((a) => a.sources)).toEqual([[METEOALARM], [NWS]]);
    expect(result.partial).toBeUndefined();
    expect(calls).toHaveLength(129);
  });

  test("a dropped later page fails the whole alert read", async () => {
    const { provider, calls } = providerWith((_, params) => {
      if (params.cursor === "more") throw new Error("connection dropped");
      return { ...alertsAnswer, next: "more" };
    });
    await expect(provider.getAlerts(BBOX)).rejects.toThrow(/connection dropped/);
    expect(calls).toHaveLength(2);
  });

  test("reads pages up to 20,000 situations and says the area is partly covered beyond", async () => {
    const template = found((alertsAnswer.records as unknown as Rec[])[0]);
    const records = Array.from({ length: 25_000 }, (_, i) => ({ ...template, id: `a${i}` }));
    const { provider, calls } = providerWith((path, params) =>
      path === "/situations" ? paged(records, params) : undefined,
    );
    const result = await provider.getAlerts(BBOX);

    expect(calls).toHaveLength(4);
    expect(result.alerts).toHaveLength(20_000);
    expect(result.partial).toBe("area");
    expect(calls[0]?.options?.maxResponseBytes).toBe(64 * 1024 * 1024);
  });

  test("texts come in the requested language, else the first the alert carries", async () => {
    const { provider } = providerWith(serve);
    const english = found((await provider.getAlerts(BBOX, { lang: "en-US" })).alerts[0]);
    expect(english).toMatchObject({
      event: "Thunderstormwarning",
      headline: "Thunderstormwarning",
      areaDescription: "Dornbirn",
      senderName: "GeoSphere Austria",
    });
    expect(english.description).toContain("thunderstorms are possible");
    expect(english.instruction).toContain("BE AWARE");

    const other = found((await provider.getAlerts(BBOX, { lang: "fr" })).alerts[0]);
    expect(other.headline).toBe("Gewitterwarnung");
    expect(other.description).toContain("Gewittern");
  });

  test("a record of another origin passes without being a listed feed; a feed record of an unlisted source does not", async () => {
    const template = found((alertsAnswer.records as unknown as Rec[])[0]);
    const provenance = template.provenance as Rec;
    const crowd = {
      ...template,
      id: "crowd-1",
      provenance: { ...provenance, origin: "crowd", sourceId: "crowd" },
    };
    const stray = {
      ...template,
      id: "stray",
      provenance: { ...provenance, sourceId: "x-unlisted" },
    };
    const { provider } = providerWith(() => ({ records: [crowd, stray], next: null }));
    const result = await provider.getAlerts(BBOX);
    expect(result.alerts.map((a) => a.id)).toEqual(["crowd-1"]);
  });

  test("a malformed page fails the read", async () => {
    const { provider } = providerWith(() => ({ records: "nope", next: null }));
    await expect(provider.getAlerts(BBOX)).rejects.toThrow(/Malformed/);
  });
});

describe("natural hazards", () => {
  const types = ["earthquake", "wildfire", "smoke", "volcano", "sea_ice"] as const;
  const serve: Responder = (path, params) => {
    if (path !== "/situations") return undefined;
    const wanted = String(params.type).split(",");
    return paged(
      naturalAnswer.records.filter((row) => wanted.includes(row.type)),
      params,
    );
  };
  const hazards = async () =>
    (await providerWith(serve).provider.getNaturalHazards(BBOX, { types })).hazards;
  const byId = (list: Awaited<ReturnType<typeof hazards>>, id: string) =>
    found(
      list.find((h) => h.id === `oc:situation:${id}`),
      id,
    );

  test("an earthquake carries its depth, tsunami flag and event page", async () => {
    const quake = byId(await hazards(), "usgs-quakes:us6000u0xi");
    expect(quake).toMatchObject({
      type: "earthquake",
      point: [168.1889, -15.5411],
      name: "102 km NE of Norsup, Vanuatu",
      headline: "M 6.3 - 102 km NE of Norsup, Vanuatu",
      magnitude: { value: 6.3, scale: "mww" },
      depthM: 10000,
      tsunamiFlag: false,
      feltReports: 5,
      mmi: 7.654,
      reviewed: true,
      ended: true,
      start: "2026-10-08T09:00:07.768Z",
      detailUrl: "https://earthquake.usgs.gov/earthquakes/eventpage/us6000u0xi",
      severity: { label: "minor", declared: "green" },
      sources: ["usgs-quakes"],
    });
    expect(quake.contributors?.[0]).toMatchObject({
      sourceId: "usgs-quakes",
      name: "U.S. Geological Survey",
    });
    expect(byId(await hazards(), "usgs-quakes:us6000ty43").tsunamiFlag).toBe(true);
  });

  test("a severity of no impact stays none, not unknown", async () => {
    const answer = clone(naturalAnswer);
    const records = answer.records as unknown as Rec[];
    const quake = found(records.find((r) => String(r.id).endsWith("us6000u0xi")));
    quake.severity = { label: "none" };
    const other = found(records.find((r) => String(r.id).endsWith("us6000ty43")));
    other.severity = { label: "none", declaredRaw: "green" };
    const { provider } = providerWith((path) => (path === "/situations" ? answer : undefined));
    const list = (await provider.getNaturalHazards(BBOX, { types })).hazards;
    expect(byId(list, "usgs-quakes:us6000u0xi").severity).toEqual({ label: "none" });
    expect(byId(list, "usgs-quakes:us6000ty43").severity).toEqual({
      label: "none",
      declared: "green",
    });
  });

  test("a polygon hazard is drawn at the vertex mean of its outer rings", async () => {
    const fire = byId(await hazards(), "us-nifc-fires:DB5448A6-FCAC-4041-A817-6F8198161DBA");
    const record = found(
      (naturalAnswer.records as unknown as Rec[]).find((r) =>
        String(r.id).endsWith("DB5448A6-FCAC-4041-A817-6F8198161DBA"),
      ),
    );
    const geometry = (record.location as { geometry: GeoJSON.MultiPolygon }).geometry;
    const vertices = geometry.coordinates.flatMap((polygon) => found(polygon[0]).slice(0, -1));
    const meanLng = vertices.reduce((sum, p) => sum + found(p[0]), 0) / vertices.length;
    const meanLat = vertices.reduce((sum, p) => sum + found(p[1]), 0) / vertices.length;
    expect(fire.point).toEqual([meanLng, meanLat]);
    expect(fire).toMatchObject({
      type: "wildfire",
      subtype: "wildfire_perimeter",
      name: "Tartar",
      areaHa: 63951.39,
      containmentPct: 100,
      ignitionCause: "natural",
      ended: false,
      country: "US",
      region: "US-ID",
    });
    expect(fire.geometry.type).toBe("MultiPolygon");
  });

  test("a wildfire with 150,000 perimeter vertices still returns its geometry and mark", async () => {
    const fire = found(naturalAnswer.records.find((r) => r.type === "wildfire"));
    const ring = Array.from({ length: 150_000 }, (_, i) => {
      const angle = (2 * Math.PI * i) / 150_000;
      return [-115 + Math.cos(angle), 49 + Math.sin(angle)];
    });
    ring.push(ring[0]);
    const geometry = { type: "Polygon", coordinates: [ring] };
    const { provider } = providerWith(() => ({
      records: [{ ...fire, location: { ...fire.location, geometry } }],
      next: null,
    }));
    const { hazards } = await provider.getNaturalHazards(BBOX, { types: ["wildfire"] });
    const hazard = found(hazards[0]);
    expect(hazard.point[0]).toBeCloseTo(-115, 9);
    expect(hazard.point[1]).toBeCloseTo(49, 9);
    assert(hazard.geometry.type === "Polygon");
    expect(hazard.geometry.coordinates[0]).toHaveLength(150_001);
  });

  test("each outer ring drops its last valid position unless it is the only one", () => {
    const outer = [[1, 2], null, [3, 4], [150, -20], [3]];
    const hole = [
      [10, 10],
      [11, 10],
      [11, 11],
      [10, 10],
    ];
    const single = [null, [5, 6, 9], ["7", 8]];
    const invalid = [null, [], [1, "2"]];
    expect(
      pointOf({ type: "MultiPolygon", coordinates: [[outer, hole], [single], [invalid]] }),
    ).toEqual([3, 4]);
    expect(pointOf({ type: "Polygon", coordinates: [invalid, hole] })).toBeNull();
  });

  test("nested geometries sum the same vertices in order across the antimeridian", () => {
    const lons = [178.8, -179.2, -178.4, -177.6, 178.9, 179.2, -179.1, 178.3, -177.8];
    const points = lons.map((lon, i) => [lon, i]);
    const collection = {
      type: "GeometryCollection",
      geometries: [
        { type: "Point", coordinates: points[0] },
        { type: "MultiPoint", coordinates: points.slice(1, 3) },
        {
          type: "GeometryCollection",
          geometries: [
            { type: "LineString", coordinates: points.slice(3, 5) },
            { type: "MultiLineString", coordinates: [points.slice(5, 7), points.slice(7)] },
          ],
        },
      ],
    };
    const wrapped = lons.reduce((sum, lon) => sum + (lon < 0 ? lon + 360 : lon), 0);
    expect(pointOf(collection)).toEqual([wrapped / points.length - 360, 4]);
    expect(
      pointOf({
        type: "MultiPoint",
        coordinates: [
          [-90, 0],
          [90, 0],
        ],
      }),
    ).toEqual([0, 0]);
  });

  test("the vertex mean of a ring leaves out its closing position", () => {
    expect(
      pointOf({
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [4, 0],
            [4, 2],
            [0, 2],
            [0, 0],
          ],
        ],
      }),
    ).toEqual([2, 1]);
    expect(pointOf({ type: "Point", coordinates: [7, 8] })).toEqual([7, 8]);
  });

  test("a polygon across the antimeridian is drawn near 180, not near 0", () => {
    const ring = (west: number, east: number): number[][] => [
      [west, 50],
      [east, 50],
      [east, 54],
      [west, 54],
      [west, 50],
    ];
    const east = found(pointOf({ type: "Polygon", coordinates: [ring(179, -179)] }));
    expect(Math.abs(east[0])).toBeCloseTo(180, 9);
    expect(east[1]).toBe(52);
    const shifted = found(pointOf({ type: "Polygon", coordinates: [ring(178, -178)] }));
    expect(Math.abs(shifted[0])).toBeCloseTo(180, 9);
    const west = found(
      pointOf({
        type: "MultiPolygon",
        coordinates: [[ring(179, 180)], [ring(-180, -178)]],
      }),
    );
    expect(west[0]).toBeCloseTo(-179.75, 9);
    expect(pointOf({ type: "Polygon", coordinates: [] })).toBeNull();
  });

  test("smoke density and detection window, and a volcano's event page", async () => {
    const list = await hazards();
    expect(byId(list, "us-noaa-hms-smoke:2026273-2")).toMatchObject({
      type: "smoke",
      density: "light",
      detection: {
        satellite: "GOES-WEST",
        start: "2026-09-30T12:00:00Z",
        end: "2026-09-30T15:00:00Z",
      },
      ended: false,
    });
    expect(byId(list, "nasa-eonet-events:EONET_20710")).toMatchObject({
      type: "volcano",
      detailUrl: "https://volcano.si.edu/volcano.cfm?vn=357070",
    });
  });

  test("asks by type, subtype and window; a window ends now", async () => {
    const { provider, calls } = providerWith(serve);
    await provider.getNaturalHazards(BBOX, {
      types: ["wildfire", "smoke"],
      subtypes: ["wildfire_perimeter"],
      since: "2026-10-02T02:00:00.000Z",
      simplifyDeg: 0.001,
    });
    expect(callParams(calls)).toMatchObject({
      domain: "hazards",
      kind: "natural_hazard",
      type: "wildfire,smoke",
      subtype: "wildfire_perimeter",
      from: "2026-10-02T02:00:00.000Z",
      to: "2026-10-09T02:00:00.000Z",
      simplify: 0.001,
      limit: 5000,
    });

    await provider.getNaturalHazards(BBOX, { types: ["smoke"] });
    const current = callParams(calls, 1);
    expect(current).not.toHaveProperty("from");
    expect(current).not.toHaveProperty("to");
    expect(current).not.toHaveProperty("subtype");
  });

  test("a hazard of a type the contract does not name is left out", async () => {
    const answer = clone(naturalAnswer) as unknown as { records: Rec[] };
    answer.records[0] = { ...found(answer.records[0]), type: "meteor" };
    const { provider } = providerWith(() => answer);
    const result = await provider.getNaturalHazards(BBOX, { types });
    expect(result.hazards).toHaveLength(naturalAnswer.records.length - 1);
  });

  test("names come in the requested language", async () => {
    const answer = clone(naturalAnswer) as unknown as { records: Rec[] };
    const quake = found(answer.records.find((r) => String(r.id).endsWith("us6000u0xi")));
    (quake.details as Rec).name = [
      { lang: "en", text: "Norsup" },
      { lang: "fr", text: "Norsup (fr)" },
    ];
    const { provider } = providerWith(() => answer);
    const named = async (lang?: string) =>
      (await provider.getNaturalHazards(BBOX, { types, ...(lang ? { lang } : {}) })).hazards.find(
        (h) => h.id.endsWith("us6000u0xi"),
      )?.name;
    expect(await named("fr-CA")).toBe("Norsup (fr)");
    expect(await named("de")).toBe("Norsup");
    expect(await named()).toBe("Norsup");
  });

  test("no type asks for nothing", async () => {
    const { provider, calls } = providerWith(serve);
    expect(await provider.getNaturalHazards(BBOX, { types: [] })).toEqual({ hazards: [] });
    expect(calls).toHaveLength(0);
  });
});

describe("fire detections", () => {
  /** The `/observations/latest` answer, narrowed by the requested `source` and paged. */
  const serve: Responder = (path, params) => {
    if (path !== "/observations/latest") return undefined;
    const wanted = new Set(String(params.source).split(","));
    const records = (fire.records as unknown as Rec[]).filter((r) =>
      wanted.has(String((r.provenance as Rec).sourceId)),
    );
    return paged(records, params);
  };
  // Only these four one-degree cells contain the seven VIIRS detections.
  const viirsGrid = { cells: grid.cells.slice(1, 5), sources: [VIIRS] };
  const since = "2026-10-06T02:00:00.000Z";

  test("a VIIRS read keeps only the VIIRS feeds; confidence is a word and the pass a day or night", async () => {
    const { provider, calls } = providerWith(serve);
    const result = await provider.getFirePixels(BBOX, { since, instrument: "viirs", limit: 5000 });

    expect(callParams(calls)).toMatchObject({
      bbox: "-180,-90,180,90",
      property: "fire.frp",
      since,
      source: VIIRS,
      limit: 5000,
    });
    expect(result.partial).toBeUndefined();
    expect(result.pixels).toHaveLength(7);
    expect(result.pixels[0]).toMatchObject({
      point: [12.35023, -0.64101],
      observedAt: "2026-10-07T00:01:00Z",
      frpMW: 0.69,
      brightnessK: 303.36,
      instrument: "viirs",
      satellite: "N21",
      confidence: { level: "nominal" },
      dayNight: "night",
      sources: [VIIRS],
    });
    expect(result.pixels.every((p) => p.instrument === "viirs")).toBe(true);
  });

  test("a MODIS read keeps only the MODIS feed; confidence is a percentage", async () => {
    const { provider, calls } = providerWith(serve);
    const result = await provider.getFirePixels(BBOX, { since, instrument: "modis", limit: 5000 });

    expect(callParams(calls)).toMatchObject({ source: MODIS });
    expect(result.pixels.map((p) => p.confidence)).toEqual([
      { percent: 83 },
      { percent: 20 },
      { percent: 92 },
    ]);
    expect(result.pixels.map((p) => p.dayNight)).toEqual(["night", "night", "day"]);
    expect(result.pixels[2]).toMatchObject({
      frpMW: 101.39,
      instrument: "modis",
      satellite: "T",
      sources: [MODIS],
    });
  });

  test("an SLSTR read keeps only the SLSTR feed; confidence is the class with its percentage", async () => {
    const modis = found(
      (fire.records as unknown as Rec[]).find((r) => (r.provenance as Rec).sourceId === MODIS),
    );
    const reading = {
      ...clone(modis),
      id: `oc:observation:${SLSTR}:1`,
      provenance: {
        ...clone(modis.provenance as Rec),
        sourceId: SLSTR,
        sourceFormat: "slstr-frp",
      },
      extras: { instrument: "slstr", satellite: "S3A", brightnessK: 341.2, daynight: "night" },
      quality: { supplierCode: "low", confidence: 0.97 },
    };
    const { provider, calls } = providerWith(
      (path, params) => (path === "/observations/latest" ? paged([reading], params) : undefined),
      liveSources(withSlstr()),
    );
    const result = await provider.getFirePixels(BBOX, { since, instrument: "slstr", limit: 5000 });

    expect(callParams(calls)).toMatchObject({ property: "fire.frp", source: SLSTR });
    expect(result.pixels).toHaveLength(1);
    expect(result.pixels[0]).toMatchObject({
      frpMW: 14.13,
      brightnessK: 341.2,
      instrument: "slstr",
      satellite: "S3A",
      confidence: { level: "low", percent: 97 },
      dayNight: "night",
      sources: [SLSTR],
    });
    expect(result.pixels[0]?.contributors?.map((c) => c.sourceId)).toContain(SLSTR);
  });

  test("a repeated cursor fails the fire read even if the replay would fill the limit", async () => {
    const { provider, calls } = providerWith(() => ({ records: [fire.records[0]], next: "1" }));
    await expect(
      provider.getFirePixels(BBOX, { since, instrument: "viirs", limit: 2 }),
    ).rejects.toThrow(/repeated cursor/i);
    expect(calls).toHaveLength(2);
  });

  test("clamps an oversized final page even when the server reports no next cursor", async () => {
    const { provider, calls } = providerWith(() => ({
      records: fire.records.slice(0, 2),
      next: null,
    }));
    const result = await provider.getFirePixels(BBOX, { since, instrument: "viirs", limit: 1 });
    expect(callParams(calls)).toMatchObject({ limit: 1 });
    expect(result.pixels).toMatchObject([{ point: [12.35023, -0.64101] }]);
    expect(result.partial).toBe("area");
  });

  test("a read stops at the limit and says the area is partly covered", async () => {
    const { provider, calls } = providerWith(serve);
    const result = await provider.getFirePixels(BBOX, { since, instrument: "viirs", limit: 3 });
    expect(result.pixels).toHaveLength(3);
    expect(result.partial).toBe("area");
    expect(callParams(calls)).toMatchObject({ limit: 3 });
  });

  test("a feed the deployment disallows is not read", async () => {
    const { provider, calls } = providerWith(serve);
    const result = await provider.getFirePixels(BBOX, {
      since,
      instrument: "viirs",
      limit: 5000,
      excludedSourceIds: [VIIRS],
    });
    expect(result).toEqual({ pixels: [] });
    expect(calls).toHaveLength(0);
  });

  test("a reading without a radiated power is left out", async () => {
    const { provider } = providerWith((path, params) => {
      const answer = serve(path, params) as { records: Rec[] };
      answer.records[0] = { ...found(answer.records[0]), result: { type: "text", value: "n/a" } };
      return answer;
    });
    const result = await provider.getFirePixels(BBOX, { since, instrument: "viirs", limit: 5000 });
    expect(result.pixels).toHaveLength(6);
    expect(result.pixels.every((p) => p.instrument === "viirs")).toBe(true);
  });

  test("density cells carry their count, sum and maximum, and the sources the answer names", async () => {
    const { provider, calls } = providerWith((path) =>
      path === "/observations/grid" ? clone(viirsGrid) : undefined,
    );
    const result = await provider.getFireDensity([-30, -60, 60, 70], {
      since,
      instrument: "viirs",
      cellDeg: 1,
    });

    expect(calls).toHaveLength(1);
    expect(callParams(calls)).toEqual({
      property: "fire.frp",
      bbox: "-30,-60,60,70",
      cellDeg: 1,
      since,
      source: VIIRS,
    });
    expect(result.cells).toHaveLength(4);
    expect(result.cells[0]).toEqual({
      point: [11.5, -0.5],
      count: 2,
      frpSumMW: 6.96,
      frpMaxMW: 3.69,
      sources: [],
      contributors: [],
    });
    expect(result.sources).toEqual([VIIRS]);
    expect(result.partial).toBeUndefined();
  });

  test("a box of more cells than one grid read takes is read in strips, each cell once", async () => {
    const { provider, calls } = providerWith((path) =>
      path === "/observations/grid" ? clone(viirsGrid) : undefined,
    );
    const result = await provider.getFireDensity(BBOX, { since, instrument: "viirs", cellDeg: 1 });

    const strips = calls.map((call) =>
      String((call.options?.params as Record<string, unknown> | undefined)?.bbox)
        .split(",")
        .map(Number),
    );
    expect(strips.length).toBeGreaterThan(1);
    for (const [west, south, east, north] of strips) {
      // One-degree cells: a box counts every cell its edges touch.
      const cells =
        (Math.floor(found(east)) - Math.floor(found(west)) + 1) *
        (Math.floor(found(north)) - Math.floor(found(south)) + 1);
      expect(cells).toBeLessThanOrEqual(50_000);
    }
    expect(strips[0]?.[0]).toBe(-180);
    expect(strips.at(-1)?.[2]).toBe(180);
    let previousEast: number | undefined;
    for (const [west, , east] of strips) {
      if (previousEast !== undefined) expect(west).toBe(previousEast);
      previousEast = east;
    }
    // Every strip answered the same cells: each is counted once.
    expect(result.cells).toHaveLength(4);
    expect(result.sources).toEqual([VIIRS]);
  });

  test.each([
    new Error("dropped connection"),
    new DOMException("request aborted", "AbortError"),
    new DOMException("deadline exceeded", "TimeoutError"),
  ])("a strip's $name cancels only the other requests in that density read", async (error) => {
    const first = Promise.withResolvers<never>();
    const slow = Promise.withResolvers<typeof viirsGrid>();
    let requests = 0;
    const { provider, calls } = providerWith(() =>
      requests++ === 0 ? first.promise : slow.promise,
    );
    const query = { since, instrument: "viirs", cellDeg: 0.25 } as const;
    const failed = provider.getFireDensity(BBOX, query);
    const siblings = calls.slice(1);
    expect(siblings).toHaveLength(21);
    const independent = provider.getFireDensity(BBOX, query);

    first.reject(error);
    await expect(failed).rejects.toBe(error);
    for (const call of siblings) expect(call.options?.signal?.aborted).toBe(true);

    slow.resolve(viirsGrid);
    const result = await independent;
    expect(result.cells).toHaveLength(4);
    expect(result.sources).toEqual([VIIRS]);
    expect(result.partial).toBeUndefined();
    for (const call of calls.slice(22)) expect(call.options?.signal?.aborted).toBe(false);
  });

  test("a read that leaves out low-confidence detections asks for nominal confidence or more", async () => {
    const { provider, calls } = providerWith((path, params) =>
      path === "/observations/grid" ? clone(viirsGrid) : serve(path, params),
    );
    await provider.getFirePixels(BBOX, {
      since,
      instrument: "viirs",
      limit: 5000,
      excludeLowConfidence: true,
    });
    await provider.getFireDensity([-30, -60, 60, 70], {
      since,
      instrument: "viirs",
      cellDeg: 1,
      excludeLowConfidence: true,
    });
    await provider.getFirePixels(BBOX, {
      since,
      instrument: "viirs",
      limit: 5000,
      excludeLowConfidence: false,
    });

    expect(calls.map((c) => callParams([c]).minConfidence)).toEqual([
      "nominal",
      "nominal",
      undefined,
    ]);
  });

  test("a source the answer names but the instance does not list is not named", async () => {
    const { provider } = providerWith(
      (path) => (path === "/observations/grid" ? clone(grid) : undefined),
      liveSources(ocSources().filter((s) => s.id !== MODIS)),
    );
    const result = await provider.getFireDensity(BBOX, { since, instrument: "viirs", cellDeg: 1 });
    expect(result.sources).toEqual([VIIRS]);
  });
});

describe("before the first source list", () => {
  const answer: Responder = () => {
    throw new Error("no read expected");
  };
  const none = createLiveSources();

  test("every read is empty and unavailable", async () => {
    const { provider, calls } = providerWith(answer, none);
    const since = "2026-10-06T02:00:00.000Z";
    expect(await provider.getAlerts(BBOX)).toEqual({ alerts: [], partial: "unavailable" });
    expect(await provider.getNaturalHazards(BBOX, { types: ["earthquake"] })).toEqual({
      hazards: [],
      partial: "unavailable",
    });
    expect(await provider.getFirePixels(BBOX, { since, instrument: "viirs", limit: 10 })).toEqual({
      pixels: [],
      partial: "unavailable",
    });
    expect(await provider.getFireDensity(BBOX, { since, instrument: "viirs", cellDeg: 1 })).toEqual(
      {
        cells: [],
        sources: [],
        partial: "unavailable",
      },
    );
    expect(calls).toHaveLength(0);
  });
});

describe("the live source list", () => {
  test("noticeOf names the publisher's notice of a listed source only", () => {
    const live = liveSources();
    expect(live.noticeOf(METEOALARM)).toBe(NOTICE);
    expect(live.noticeOf(NWS)).toBeUndefined();
    expect(liveSources(ocSources().filter((s) => s.id !== METEOALARM)).noticeOf(METEOALARM)).toBe(
      undefined,
    );
  });

  test("fireSources are the listed fire-pixel feeds of an instrument", () => {
    const live = liveSources(withSlstr());
    expect(live.fireSources("viirs")).toEqual([VIIRS]);
    expect(live.fireSources("modis")).toEqual([MODIS]);
    expect(live.fireSources("slstr")).toEqual([SLSTR]);
    expect(liveSources().fireSources("slstr")).toEqual([]);
    const without = liveSources(withSlstr().filter((s) => s.id !== VIIRS));
    expect(without.fireSources("viirs")).toEqual([]);
    expect(createLiveSources().fireSources("viirs")).toEqual([]);
  });

  test("a feed of another format with a fire-pixel qualifier is not a fire-pixel feed", () => {
    const list = withSlstr().map((s) =>
      s.id === NWS
        ? { ...s, qualifier: "firms-viirs" }
        : s.id === MODIS
          ? { ...s, qualifier: "slstr" }
          : s,
    );
    expect(liveSources(list).fireSources("viirs")).toEqual([VIIRS]);
    expect(liveSources(list).fireSources("slstr")).toEqual([SLSTR]);
  });
});

describe("text", () => {
  const value = [
    { lang: "de-DE", text: "Gewitter" },
    { lang: "en-GB", text: "Thunderstorm" },
  ];

  test("takes the request language by its primary subtag, else the first", () => {
    expect(textOf(value, "en")).toBe("Thunderstorm");
    expect(textOf(value, "EN-US")).toBe("Thunderstorm");
    expect(textOf(value, "fr")).toBe("Gewitter");
    expect(textOf(value)).toBe("Gewitter");
    expect(textOf([])).toBeUndefined();
    expect(textOf(undefined)).toBeUndefined();
  });
});

describe("setup and legal disclosure", () => {
  test("setup registers the hazards provider; none without a resolved ingest service", async () => {
    const ctx = createMockIntegrationContext({
      id: "openconditions",
      requiredServices: { "openconditions-ingest": BASE_URL },
    });
    await setup(ctx);
    expect(ctx.registered.hazards.map((p) => p.id)).toEqual(["hazards-openconditions"]);

    const bare = createMockIntegrationContext({ id: "openconditions" });
    await setup(bare);
    expect(bare.registered.hazards).toEqual([]);
  });

  test("the hazards domain has its data-flow disclosure in both languages", () => {
    for (const strings of [stringsEn, stringsDe]) {
      const flow = strings.dataSources["domain:hazards"];
      expect(flow.purpose.length).toBeGreaterThan(0);
      expect(flow.dataSent.length).toBeGreaterThan(0);
      expect(flow.dataReceived.length).toBeGreaterThan(0);
    }
  });

  test("the answers in the fixtures name the sources the list carries", () => {
    const ids = new Set(ocSources().map((s) => s.id));
    const named = [...fire.records, ...alertsAnswer.records, ...naturalAnswer.records].map(
      (r) => (r as unknown as { provenance: { sourceId: string } }).provenance.sourceId,
    );
    expect(named.every((id) => ids.has(id))).toBe(true);
    expect(situationIds(alertsAnswer as unknown as { records: Rec[] })).toHaveLength(3);
  });
});

describe("captured hazard contributor receipts", () => {
  test("density metadata belongs to its keyed cell and never expands the collection sources", async () => {
    const a = { sourceId: "parent-a", name: "Publisher A" };
    const notice = { sourceId: "parent-a", name: "Required notice" };
    const b = { sourceId: "parent-b", name: "Publisher B" };
    const answer = {
      cells: [
        [10.5, 45.5, 1, 10, 10],
        [12.5, 47.5, 2, 30, 20],
      ],
      sources: [VIIRS, MODIS],
      cell_contributors: [
        {
          longitude: 12.5,
          latitude: 47.5,
          sources: ["parent-b"],
          native_sources: [VIIRS],
          contributors: [b],
          lineage_complete: false,
        },
        {
          longitude: 10.5,
          latitude: 45.5,
          sources: ["parent-a"],
          native_sources: [VIIRS],
          contributors: [a, notice],
        },
      ],
    };
    const { provider } = providerWith(() => answer);
    const result = await provider.getFireDensity([10, 45, 13, 48], {
      since: "2026-10-09T00:00:00Z",
      instrument: "viirs",
      cellDeg: 1,
    });
    expect(result.cells).toMatchObject([
      {
        point: [10.5, 45.5],
        sources: ["parent-a"],
        nativeSources: [VIIRS],
        contributors: [a, notice],
      },
      { point: [12.5, 47.5], sources: ["parent-b"], contributors: [b], lineageComplete: false },
    ]);
    expect(result.sources).toEqual([VIIRS, MODIS]);
    a.name = "Changed upstream";
    expect(nth(result.cells, 0).contributors?.[0]?.name).toBe("Publisher A");
  });

  test("legacy density retains usable values with unknown per-cell receipts", async () => {
    const { provider } = providerWith(() => ({
      cells: [[10.5, 45.5, 1, 10, 10]],
      sources: [VIIRS, MODIS],
    }));
    const result = await provider.getFireDensity([10, 45, 13, 48], {
      since: "2026-10-09T00:00:00Z",
      instrument: "viirs",
      cellDeg: 1,
    });
    expect(result.cells).toMatchObject([{ count: 1, contributors: [], sources: [] }]);
  });

  test("a captured canonical receipt overrides current catalogue metadata including an explicit empty receipt", async () => {
    const record = clone(alertsAnswer.records[0]) as unknown as Rec;
    const captured = [
      { sourceId: "canonical-parent", name: "Captured publisher" },
      { sourceId: "canonical-parent", name: "Captured notice" },
    ];
    record.contributors = captured;
    const { provider } = providerWith(() => ({ records: [record], next: null }));
    const alert = found((await provider.getAlerts(BBOX)).alerts[0]);
    expect(alert).toMatchObject({ contributors: captured });
    found(captured[0]).name = "Changed after acquisition";
    expect((alert as { contributors?: { name: string }[] }).contributors?.[0]?.name).toBe(
      "Captured publisher",
    );
    record.contributors = [];
    expect((await provider.getAlerts(BBOX)).alerts[0]).toMatchObject({ contributors: [] });
  });
});

test("copies exact live metadata and required notices when a legacy hazard is acquired", async () => {
  const live = liveSources();
  const { provider } = providerWith(() => clone(alertsAnswer), live);
  const alert = found((await provider.getAlerts(BBOX)).alerts[0]);
  const receipt = structuredClone(alert.contributors);
  expect(receipt?.some((a) => a.name === NOTICE)).toBe(true);
  expect(
    receipt?.some(
      (a) =>
        a.sourceId === METEOALARM &&
        a.licensing?.bindings.some((b) => b.license.url?.includes("terms-and-conditions")),
    ),
  ).toBe(true);
  const updated = ocSources().map((source) => ({
    ...source,
    name: "Changed catalogue",
    notice: "Changed notice",
  }));
  live.update(updated.flatMap((source) => toDataSource(source) ?? []));
  live.updateDescribed(updated);
  expect(alert.contributors).toEqual(receipt);
  const obtained = live.contributors?.(METEOALARM);
  if (obtained?.[0]) obtained[0].name = "Caller changed its copy";
  expect(live.contributors?.(METEOALARM)?.[0]?.name).toBe("Changed catalogue");
});
