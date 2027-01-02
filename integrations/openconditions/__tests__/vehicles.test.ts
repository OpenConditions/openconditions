import type { BBox } from "@openmapx/integration-sdk/geo";
import { type FakeHttpRequest, fakeHttpClient } from "@openmapx/integration-sdk/testing";
import { assert, describe, expect, test } from "vitest";
import { createOpenConditionsClient } from "../src/backend/client.js";
import type { LiveSources } from "../src/backend/sources.js";
import { readingToServiceVehicle } from "../src/backend/vehicles/map.js";
import { createServiceVehicleProvider } from "../src/backend/vehicles/provider.js";
import observationsResponse from "./fixtures/observations-vehicles.json" with { type: "json" };
import trailsResponse from "./fixtures/observations-vehicles-trails.json" with { type: "json" };
import { BASE_URL, EVERY_SOURCE } from "./support.js";

/*
 * `observations-vehicles.json` is the `GET /observations/latest?property=vehicle.position` answer
 * for eight Digitraffic maintenance trackings, built from OpenConditions' own parser; see
 * fixtures/README.md.
 */

type Rec = Record<string, unknown>;

const BBOX: BBox = [19, 59, 32, 71];
const FEED = "fi-digitraffic-maintenance";
/** Before the first of the eight positions expires. */
const NOW = new Date("2026-10-14T23:25:00Z");

type Body = { records: Rec[]; next: string | null };
const body = () => structuredClone(observationsResponse) as unknown as Body;

function providerWith(
  answer: (req: FakeHttpRequest) => unknown,
  sources: LiveSources = EVERY_SOURCE,
  now = NOW,
) {
  const http = fakeHttpClient((req: FakeHttpRequest) =>
    req.url === `${BASE_URL}/observations/latest` ? answer(req) : undefined,
  );
  const client = createOpenConditionsClient({ url: BASE_URL }, null, http);
  assert.exists(client);
  return { http, provider: createServiceVehicleProvider(client, sources, { now: () => now }) };
}

describe("service-vehicles-openconditions", () => {
  test("reads the vehicle positions in effect, with their tasks and Harja's credit", async () => {
    const { http, provider } = providerWith(() => body());
    const { vehicles, partial } = await provider.searchVehicles(BBOX);

    expect(http.calls[0]?.options?.params).toMatchObject({
      acquisition: "stored",
      bbox: BBOX.join(","),
      property: "vehicle.position",
      limit: 1000,
    });
    expect(partial).toBeUndefined();
    expect(vehicles).toHaveLength(8);
    const sanding = vehicles.find((v) => v.tasks.includes("SPOT_SANDING"));
    assert.isDefined(sanding);
    expect(sanding).toMatchObject({
      coordinates: [27.119327, 68.100155],
      spreaderOn: true,
      observedAt: "2026-10-14T23:20:45Z",
      expiresAt: "2026-10-14T23:30:45Z",
      activity: "sanding",
      sources: [FEED],
    });
    expect(sanding).not.toHaveProperty("trail");
    expect(sanding.attributions).toEqual([
      {
        sourceId: FEED,
        name: "Fintraffic Digitraffic road maintenance tracking",
        url: "https://www.digitraffic.fi/en/road-traffic/",
        licensing: expect.objectContaining({ version: 1 }),
        attributionText: "Source: Fintraffic / digitraffic.fi, license CC 4.0 BY",
      },
      expect.objectContaining({
        sourceId: FEED,
        name: "Fintraffic Digitraffic road maintenance tracking – Harja/Väylävirasto",
        publisher: { name: "Harja/Väylävirasto" },
      }),
    ]);
    expect(vehicles.find((v) => v.bearingDeg === 288)?.tasks).toEqual([
      "LEVELLING_OF_ROAD_SHOULDERS",
    ]);
  });

  test("reads a ploughing vehicle's blade and activity", () => {
    const [record] = body().records;
    assert.isDefined(record);
    const value = (record.result as Rec).value as Rec;
    Object.assign(value, { activity: "plowing", plowUp: false, spreaderOn: true });
    (record.extras as Rec).tasks = ["PLOUGHING_AND_SLUSH_REMOVAL", "SPOT_SANDING"];
    expect(readingToServiceVehicle(record)).toMatchObject({
      activity: "plowing",
      plowDown: true,
      spreaderOn: true,
      tasks: ["PLOUGHING_AND_SLUSH_REMOVAL", "SPOT_SANDING"],
    });
  });

  test("reads where a vehicle has just been as its trail, ending at its point", () => {
    const trails = structuredClone(trailsResponse) as unknown as Body;
    const vehicles = trails.records.flatMap((r) => readingToServiceVehicle(r) ?? []);
    expect(vehicles).toHaveLength(trails.records.length);
    const poles = vehicles.find((v) => v.trail?.length === 6);
    assert.isDefined(poles);
    expect(poles.trail).toEqual([
      [26.803067, 61.386519],
      [26.802662, 61.386244],
      [26.800866, 61.385386],
      [26.799587, 61.384773],
      [26.79815, 61.38408],
      [26.797545, 61.383693],
    ]);
    expect(poles.coordinates).toEqual([26.797545, 61.383693]);
    // A vehicle that stood still has none.
    expect(vehicles.filter((v) => v.trail === undefined)).toHaveLength(3);
    // A trail that is no line of positions is none.
    const [record] = trails.records;
    assert.isDefined(record);
    ((record.result as Rec).value as Rec).trail = { type: "LineString", coordinates: [[1, 2]] };
    const vehicle = readingToServiceVehicle(record);
    assert.isNotNull(vehicle);
    expect(vehicle).not.toHaveProperty("trail");
  });

  test("follows a reopened vehicle to its next position, whose trail passes where it stood", async () => {
    // No search before: the id alone says where to look, as after a restart.
    const { provider } = providerWith(
      () => structuredClone(trailsResponse),
      EVERY_SOURCE,
      new Date("2026-10-15T07:05:00Z"),
    );
    // The vehicle two positions before its current one.
    const earlier = "oc:observation:fi-digitraffic-maintenance:earlier~26.800866~61.385386";
    await expect(provider.getVehicle(earlier)).resolves.toMatchObject({
      id: earlier,
      coordinates: [26.797545, 61.383693],
    });
    // Another vehicle near where it stood is not taken for it.
    const lone = "oc:observation:fi-digitraffic-maintenance:lone~26.790000~61.380000";
    await expect(provider.getVehicle(lone)).resolves.toBeNull();
  });

  test("skips credits for a nonmatching position even when its malformed trail contains the place", async () => {
    const other = observationsResponse.records[1];
    const target = observationsResponse.records[3];
    const at = target.location.geometry.coordinates;
    let reads = 0;
    const unrelated = {
      ...other,
      provenance: {
        ...other.provenance,
        get attribution() {
          reads++;
          return other.provenance.attribution;
        },
      },
      result: {
        ...other.result,
        value: { ...other.result.value, trail: { type: "LineString", coordinates: [at, null] } },
      },
    };
    // The target has a new record id and only its location gives its point.
    const moved = { ...target, result: { ...target.result, value: {} } };
    const { provider } = providerWith(() => ({ records: [unrelated, moved], next: null }));
    const id = "earlier~24.8810375~60.164677";
    await expect(provider.getVehicle(id)).resolves.toMatchObject({
      id,
      coordinates: at,
      sources: [FEED],
      attributions: expect.arrayContaining([expect.objectContaining({ sourceId: FEED })]),
    });
    expect(reads).toBe(0);
    expect((await provider.searchVehicles(BBOX)).vehicles).toHaveLength(2);
    expect(reads).toBeGreaterThan(0);
  });

  test("prefers a later exact id, otherwise keeps the first eligible point or trail match", async () => {
    const first = observationsResponse.records[1];
    const later = observationsResponse.records[3];
    const recordId = "record~embedded";
    const id = `${recordId}~24.881037~60.164677`;
    const trail = {
      type: "LineString",
      coordinates: [later.result.value.point.coordinates, first.result.value.point.coordinates],
    };
    const passing = {
      ...first,
      result: { ...first.result, value: { ...first.result.value, trail } },
    };
    const exact = {
      ...first,
      id: recordId,
      provenance: { ...first.provenance, sourceId: "other" },
    };
    const { provider } = providerWith((req) =>
      req.options?.params?.cursor
        ? { records: [exact], next: null }
        : { records: [passing, later], next: "next" },
    );
    await expect(provider.getVehicle(id)).resolves.toMatchObject({ id, sources: ["other"] });
    await expect(provider.getVehicle(id, { excludedSourceIds: ["other"] })).resolves.toMatchObject({
      id,
      trail: trail.coordinates,
      sources: [FEED],
    });
  });

  test("still reports a malformed later page after an exact match", async () => {
    const record = observationsResponse.records[3];
    const { provider } = providerWith((req) =>
      req.options?.params?.cursor ? { records: null } : { records: [record], next: "next" },
    );
    await expect(provider.getVehicle(`${record.id}~24.881037~60.164677`)).rejects.toThrow(
      "Malformed /observations/latest page",
    );
  });

  test("an exact record id cannot bypass expiry, source admission or placed id validation", async () => {
    const record = observationsResponse.records[3];
    const outside = { type: "Point", coordinates: [200, 60] };
    const records = [
      { ...record, freshness: { expiresAt: NOW.toISOString() } },
      { ...record, provenance: { ...record.provenance, sourceId: "unlisted" } },
      { ...record, result: { ...record.result, value: { point: outside } } },
    ];
    const { provider } = providerWith(() => ({ records, next: null }), {
      ...EVERY_SOURCE,
      has: (sourceId) => sourceId === FEED,
    });
    await expect(provider.getVehicle(`${record.id}~24.881037~60.164677`)).resolves.toBeNull();
  });

  test("leaves out an expired position, one of an excluded or unlisted source, and another property", async () => {
    const later = providerWith(() => body(), EVERY_SOURCE, new Date("2026-10-14T23:31:00Z"));
    expect((await later.provider.searchVehicles(BBOX)).vehicles.map((v) => v.observedAt)).toEqual([
      "2026-10-14T23:21:16Z",
      "2026-10-14T23:21:54.200Z",
    ]);
    const { provider } = providerWith(() => body());
    await expect(provider.searchVehicles(BBOX, { excludedSourceIds: [FEED] })).resolves.toEqual({
      vehicles: [],
    });
    const unlisted = providerWith(() => body(), { ...EVERY_SOURCE, has: () => false });
    await expect(unlisted.provider.searchVehicles(BBOX)).resolves.toEqual({ vehicles: [] });
    const [record] = body().records;
    assert.isDefined(record);
    expect(readingToServiceVehicle({ ...record, property: "fire.frp" })).toBeNull();
  });

  test("reads every page and marks both the position cap and a non-progressing page partial", async () => {
    const pages = providerWith((req) => {
      const answer = body();
      return req.options?.params?.cursor === undefined
        ? { records: answer.records.slice(0, 4), next: "4" }
        : { records: answer.records.slice(4), next: null };
    });
    const { vehicles, partial } = await pages.provider.searchVehicles(BBOX);
    expect(vehicles).toHaveLength(8);
    expect(partial).toBeUndefined();
    expect(pages.http.calls[1]?.options?.params).toMatchObject({
      acquisition: "stored",
      cursor: "4",
    });

    const endless = providerWith(() => ({ records: [], next: "more" }));
    const capped = await endless.provider.searchVehicles(BBOX);
    expect(capped).toEqual({ vehicles: [], partial: "area" });

    const [template] = body().records;
    assert.isDefined(template);
    const records = Array.from({ length: 3001 }, (_, index) => ({
      ...template,
      id: `position-${index}`,
    }));
    const limited = providerWith((req) => {
      const offset = Number(req.options?.params?.cursor ?? 0);
      const limit = Number(req.options?.params?.limit);
      return {
        records: records.slice(offset, offset + limit),
        next: offset + limit < records.length ? String(offset + limit) : null,
      };
    });
    const atLimit = await limited.provider.searchVehicles(BBOX);
    expect(atLimit.vehicles).toHaveLength(3000);
    expect(atLimit.partial).toBe("area");
    expect(limited.http.calls).toHaveLength(3);
  });

  test.each([
    { cursors: ["17", "17"], kept: ["2026-10-14T23:18:21Z"] },
    { cursors: ["17", "23", "17"], kept: ["2026-10-14T23:18:21Z", "2026-10-14T23:19:22Z"] },
  ])("keeps only positions before the repeated cursor in $cursors", async ({ cursors, kept }) => {
    const { records } = body();
    let page = 0;
    const { http, provider } = providerWith(() => ({
      records: records.slice(page, page + 1),
      next: cursors[page++] ?? null,
    }));

    const { vehicles, partial } = await provider.searchVehicles(BBOX);
    expect(vehicles.map((v) => v.observedAt)).toEqual(kept);
    expect(partial).toBe("area");
    expect(http.calls).toHaveLength(cursors.length);
  });

  test("opens a position by reading the box around the place its id carries", async () => {
    const searched = providerWith(() => body());
    const { vehicles } = await searched.provider.searchVehicles(BBOX);
    const target = vehicles[2];
    const targetRecord = body().records[2];
    assert.isDefined(target);
    assert.isDefined(targetRecord);
    expect(target.id).toBe(
      `${targetRecord.id}~${target.coordinates[0].toFixed(6)}~${target.coordinates[1].toFixed(6)}`,
    );

    // Another process, one that never searched, opens it from its id alone.
    const { http, provider } = providerWith(() => body());
    await expect(provider.getVehicle(target.id)).resolves.toMatchObject({
      id: target.id,
      coordinates: target.coordinates,
    });
    expect(http.calls[0]?.options?.params?.acquisition).toBe("stored");
    const box = String(http.calls[0]?.options?.params?.bbox).split(",").map(Number);
    expect(box[0]).toBeLessThan(target.coordinates[0]);
    expect(box[2]).toBeGreaterThan(target.coordinates[0]);

    // An id without a place is none this provider made, and is not looked for.
    await expect(provider.getVehicle("oc:observation:elsewhere:1")).resolves.toBeNull();
    await expect(provider.getVehicle("oc:observation:elsewhere:1~east~north")).resolves.toBeNull();
    expect(http.calls).toHaveLength(1);
  });

  test("rejects empty record and coordinate tokens before lookup", async () => {
    const { http, provider } = providerWith(() => body());
    for (const id of ["~27.119327~68.100155", "  ~0~0", "id~~0", "id~0~", "id~ ~0", "id~0~  "]) {
      await expect(provider.getVehicle(id)).resolves.toBeNull();
    }
    expect(http.calls).toEqual([]);

    const zero = "record~embedded~0.000000~0.000000";
    await provider.getVehicle(zero);
    expect(http.calls).toHaveLength(1);
  });

  test("serves nothing until the source list arrives", async () => {
    const waiting = providerWith(() => body(), { ...EVERY_SOURCE, ready: false });
    await expect(waiting.provider.searchVehicles(BBOX)).resolves.toEqual({
      vehicles: [],
      partial: "unavailable",
    });
    await expect(
      waiting.provider.getVehicle(
        "oc:observation:fi-digitraffic-maintenance:earlier~26.800866~61.385386",
      ),
    ).resolves.toBeNull();
    expect(waiting.http.calls).toEqual([]);
  });

  test("fails on an answer that is no page of readings", async () => {
    const { provider } = providerWith(() => ({ error: "maintenance" }));
    await expect(provider.searchVehicles(BBOX)).rejects.toThrow(/Malformed/);
  });
});
