import { fakeHttpClient } from "@openmapx/integration-sdk/testing";
import { describe, expect, it } from "vitest";
import type { Rec } from "../src/backend/features/record.js";
import { featureCollectionToRoadFlowSegments } from "../src/backend/road-conditions/flow.js";
import {
  createRoadConditionsProvider,
  type RoadConditionsProviderOptions,
} from "../src/backend/road-conditions/provider.js";
import type { LiveSources } from "../src/backend/sources.js";
import { BASE_URL, connectedClient, EVERY_SOURCE, listed } from "./support.js";

/**
 * How far a road read goes and what its answer says of the rest: what it asks
 * OpenConditions for, where it stops, and what it holds then.
 */
const BBOX: [number, number, number, number] = [6.8, 51.3, 7.2, 51.6];
type Params = Record<string, unknown>;

const record = (source: string, n: number, over: Rec = {}): Rec => ({
  id: `oc:situation:${source}:${String(n).padStart(6, "0")}`,
  class: "situation",
  kind: "restriction",
  type: "access",
  revision: 1,
  severity: { label: "minor" },
  validity: { status: "active" },
  effects: [],
  location: { geometry: { type: "Point", coordinates: [7, 51.4] } },
  provenance: { origin: "feed", sourceId: source, attribution: { provider: source } },
  freshness: { fetchedAt: "2026-09-11T10:00:00Z" },
  ...over,
});
const closure = (n: number) =>
  record("de-nw-verkehr-events", n, { kind: "closure", severity: { label: "unknown" } });
const limits = (count: number) =>
  Array.from({ length: count }, (_, i) => record("de-nw-sevas-conditions", i));

interface Answers {
  /** Fails the page with this number, counted from 0. */
  fails?: number;
  options?: RoadConditionsProviderOptions;
  sources?: LiveSources;
  onPage?: () => void;
}

/** OpenConditions with `records` in the order it was asked to list them in, page by page. */
function road(records: Rec[], { fails, options, sources = EVERY_SOURCE, onPage }: Answers = {}) {
  const asked: Params[] = [];
  const http = fakeHttpClient((req) => {
    if (req.url.endsWith("/segments/conditions.json"))
      return { schema_version: 2, complete: true, conditions: [] };
    const params = (req.options?.params ?? {}) as Params;
    asked.push(params);
    onPage?.();
    if (asked.length - 1 === fails) throw new Error("503");
    const closes = (r: Rec) => (r.kind === "closure" ? 0 : 1);
    const all = [...records].sort((a, b) =>
      params.order === "closures" && closes(a) !== closes(b)
        ? closes(a) - closes(b)
        : String(a.id) < String(b.id)
          ? -1
          : 1,
    );
    const from = Number(params.cursor ?? 0);
    const to = from + Number(params.limit);
    return { records: all.slice(from, to), next: to < all.length ? String(to) : null };
  });
  const client = connectedClient({ url: BASE_URL }, null, http);
  return { provider: createRoadConditionsProvider(client, sources, options), asked };
}

describe("what a road read asks for", () => {
  it.each(["display", "alerts", "routing"] as const)(
    "asks for road situations alone, what closes a road first, for %s",
    async (use) => {
      const { provider, asked } = road([closure(1)]);
      await provider.getEventsFor(use, BBOX);
      expect(asked).toEqual([expect.objectContaining({ domain: "roads", order: "closures" })]);
    },
  );

  it("does so for a host that names no use and for a complete read", async () => {
    const { provider, asked } = road([closure(1)]);
    await provider.getEvents(BBOX);
    await provider.getRoutingEvents?.(BBOX);
    for (const params of asked)
      expect(params).toMatchObject({ domain: "roads", order: "closures" });
  });
});

describe("where a road read stops", () => {
  const closures = Array.from({ length: 12 }, (_, i) => closure(i));
  const closed = (events: readonly { kind: string }[]) =>
    events.filter(({ kind }) => kind === "closure").length;

  it("holds every closure among more lorry limits than a map shows, and says that it is not all", async () => {
    const answer = await road([...limits(2_100), ...closures]).provider.getEventsFor(
      "display",
      BBOX,
    );
    expect([answer.events.length, closed(answer.events), answer.partial]).toEqual([
      2_000,
      12,
      "area",
    ]);
  });

  it.each(["alerts", "routing"] as const)("reads them all for %s", async (use) => {
    const { provider } = road([...limits(12_000), ...closures]);
    const answer = await provider.getEventsFor(use, BBOX);
    expect([answer.events.length, closed(answer.events), answer.partial]).toEqual([
      12_012,
      12,
      undefined,
    ]);
  });

  it("stops at its budget of situations or of time, closures in hand", async () => {
    const many = await road([...limits(20_100), ...closures]).provider.getEventsFor("alerts", BBOX);
    expect([many.events.length, closed(many.events), many.partial]).toEqual([20_000, 12, "area"]);

    let clock = 0;
    const slow = road([...limits(12_000), ...closures], {
      options: { now: () => clock },
      onPage: () => {
        clock += 6_000;
      },
    });
    const late = await slow.provider.getEventsFor("alerts", BBOX);
    expect([slow.asked.length, closed(late.events), late.partial]).toEqual([2, 12, "area"]);
  });

  it("keeps the closures it has when a later page fails, and fails with the first", async () => {
    const records = [...limits(6_000), ...closures];
    const answer = await road(records, { fails: 1 }).provider.getEventsFor("alerts", BBOX);
    expect([closed(answer.events), answer.partial]).toEqual([12, "unavailable"]);
    await expect(road(records, { fails: 0 }).provider.getEventsFor("alerts", BBOX)).rejects.toThrow(
      "503",
    );
    const excludedSourceIds = ["de-nw-verkehr-events"];
    const without = await road(records, { fails: 1 }).provider.getEventsFor("alerts", BBOX, {
      excludedSourceIds,
    });
    expect(closed(without.events)).toBe(0);
  });

  it("fails a read that promises every situation rather than cut it", async () => {
    await expect(
      road(limits(5_001), { fails: 1 }).provider.getRoutingEvents?.(BBOX),
    ).rejects.toThrow("503");
    await expect(road(limits(100_001)).provider.getRoutingEvents?.(BBOX)).rejects.toThrow(
      /Incomplete/,
    );
  });
});

describe("whom a road read serves", () => {
  const report = record("crowd", 1, {
    provenance: { origin: "crowd", sourceId: "crowd", attribution: {} },
  });
  const jam = record("nl-ndw-speeds", 1, {
    provenance: { origin: "derived", sourceId: "nl-ndw-speeds", attribution: {} },
  });

  it("serves reports while the instance credits them, and what it derived from a listed feed", async () => {
    const sources = listed("nl-ndw-speeds");
    const { provider } = road([report, jam], { sources });
    const ids = async () => (await provider.getEventsFor("display", BBOX)).events.map((e) => e.id);
    expect(await ids()).toEqual([jam.id]);
    sources.updateCrowd({ sourceId: "crowd", name: "Reports" });
    expect(await ids()).toEqual([report.id, jam.id]);
    sources.update([]);
    expect(await ids()).toEqual([report.id]);
  });

  it("names a feed of a peer that it cannot credit, once", async () => {
    const warned: string[] = [];
    const sent = (source: string) =>
      record(source, 1, {
        provenance: { origin: "feed", sourceId: source, originChain: [{ instanceId: "p" }] },
      });
    const { provider } = road([sent("xx-b"), sent("xx-a"), record("own-feed", 1)], {
      sources: listed("nl-ndw-speeds"),
      options: { log: { warn: (message) => warned.push(message) } },
    });
    await provider.getEventsFor("display", BBOX);
    await provider.getEventsFor("alerts", BBOX);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("xx-a, xx-b");
    expect(warned[0]).not.toContain("own-feed");
  });
});

it("tells the measured stretches of one segment apart", () => {
  const stretch = (from?: number, to?: number) => ({
    type: "Feature",
    geometry: {
      type: "LineString",
      coordinates: [
        [5, 52],
        [5.1, 52],
      ],
    },
    properties: {
      segment_id: "way/100/3:f",
      ...(from === undefined ? {} : { from_fraction: from, to_fraction: to }),
    },
  });
  const features = [stretch(0, 0.4), stretch(0.4, 0.8), stretch(0.8, 1), stretch()];
  const segments = featureCollectionToRoadFlowSegments({ features }, "p", EVERY_SOURCE);
  expect(segments.map(({ id }) => id)).toEqual([
    "way/100/3:f@0-0.4",
    "way/100/3:f@0.4-0.8",
    "way/100/3:f@0.8-1",
    "way/100/3:f",
  ]);
});

describe("the flow of a box with more stretches than one answer holds", () => {
  const LIMIT = 4;
  const feature = (lng: number, measured: boolean) => ({
    type: "Feature",
    geometry: {
      type: "LineString",
      coordinates: [
        [lng, 51.4],
        [lng + 0.001, 51.4],
      ],
    },
    properties: {
      segment_id: `${lng}:f`,
      ...(measured
        ? {
            los: "stationary",
            lineage_version: 1,
            field_lineage_complete: { los: true },
            field_contributors: { los: [{ sourceId: "s", name: "s" }] },
          }
        : {}),
    },
  });
  /** OpenConditions with a limit of four, measured stretches first. */
  async function flow(measured: number[], base: number[]) {
    const asked: string[] = [];
    const http = fakeHttpClient((req) => {
      const bbox = String(req.options?.params?.bbox);
      asked.push(bbox);
      const [west = 0, , east = 0] = bbox.split(",").map(Number);
      const inside = (lngs: number[], is: boolean) =>
        lngs.filter((lng) => lng >= west && lng <= east).map((lng) => feature(lng, is));
      const all = [...inside(measured, true), ...inside(base, false)];
      return {
        type: "FeatureCollection",
        features: all.slice(0, LIMIT),
        ...(all.length > LIMIT ? { truncated: true } : {}),
      };
    });
    const client = connectedClient({ url: BASE_URL }, null, http);
    const segments = await createRoadConditionsProvider(client, EVERY_SOURCE).getFlow?.(BBOX);
    return { jams: segments?.filter(({ los }) => los === "stationary").length, asked };
  }
  const across = (count: number) =>
    Array.from({ length: count }, (_, i) => Number((6.81 + (0.38 * i) / count).toFixed(3)));

  it("asks once while only segments without a speed are left out", async () => {
    expect(await flow(across(3), across(9))).toMatchObject({ jams: 3, asked: { length: 1 } });
  });

  it("reads it in halves rather than lose a jam, and fails when that is not enough", async () => {
    const { jams, asked } = await flow(across(7), []);
    expect([jams, asked.length]).toEqual([7, 3]);
    await expect(flow(across(40), [])).rejects.toThrow(/Incomplete/);
  });
});
