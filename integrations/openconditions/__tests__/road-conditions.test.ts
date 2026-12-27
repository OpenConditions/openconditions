import { formatLicensing, licensingFromDeclaration } from "@openmapx/integration-sdk/attribution";
import type { RoadConditionsProvider } from "@openmapx/integration-sdk/road";
import { fakeHttpClient } from "@openmapx/integration-sdk/testing";
import { assert, describe, expect, expectTypeOf, it } from "vitest";
import { featureCollectionToRoadFlowSegments } from "../src/backend/road-conditions/flow.js";
import { createRoadConditionsProvider } from "../src/backend/road-conditions/provider.js";
import { situationToRoadConditionEvent } from "../src/backend/road-conditions/situation.js";
import { createLiveSources, type LiveSources } from "../src/backend/sources.js";
import { connectedClient, licensingOf } from "./support.js";

type Rec = Record<string, unknown>;
type Params = Record<string, unknown> | undefined;

const BASE_URL = "http://openconditions.test:4100";

/** A situation record as `GET /situations` serves it. */
/** A mapped situation; the test fails if the record maps to no event. */
function roadEvent(situationRecord: Rec) {
  const event = situationToRoadConditionEvent(situationRecord);
  assert.isNotNull(event, "the situation maps to no road-condition event");
  return event;
}

function situation(local: string, over: Rec = {}): Rec {
  return {
    id: `oc:situation:nl-ndw-events:${local}`,
    class: "situation",
    kind: "closure",
    type: "closure",
    subtype: "full",
    revision: 1,
    temporality: "live",
    planned: false,
    certainty: "observed",
    severity: { label: "major", source: "derived" },
    headline: [{ lang: "nl", text: "A2 dicht" }],
    validity: { status: "active", start: "2026-09-11T08:00:00Z" },
    effects: [
      {
        id: `${local}/closure`,
        kind: "closure",
        v: 1,
        scope: "road",
        applicability: { kind: "all" },
        compliance: "mandatory",
        normalization: "complete",
      },
    ],
    location: {
      geometry: { type: "Point", coordinates: [5.0, 52.0] },
      extent: "point",
      geometryOrigin: "source",
      fuzziness: "exact",
      roads: [{ ref: "A2" }],
    },
    provenance: {
      origin: "feed",
      sourceId: "nl-ndw-events",
      attribution: {
        provider: "NDW",
        license: "CC0-1.0",
        licensing: licensingFromDeclaration("CC0-1.0", undefined),
      },
    },
    freshness: { fetchedAt: "2026-09-11T10:00:00.000Z" },
    ...over,
  };
}

/** `/segments/conditions.json` v2 evidence of one effect of a record revision. */
function evidence(recordId: string, effectId: string, revision = 1) {
  return {
    routing_evidence: {
      schema_version: 2,
      record_class: "situation",
      record_id: recordId,
      effect_id: effectId,
      record_revision: revision,
      binding_status: "exact",
    },
  };
}

/** An OpenConditions API serving `records` in pages of the requested size, and `conditions` as the evidence. */
function api(
  records: Rec[],
  conditions: unknown = { schema_version: 2, complete: true, conditions: [] },
) {
  return (url: string, params: Params): unknown => {
    if (url.endsWith("/segments/conditions.json")) return conditions;
    if (!url.endsWith("/situations")) return undefined;
    const limit = Number(params?.limit);
    const start =
      params?.cursor === undefined ? 0 : records.findIndex((r) => r.id === params.cursor) + 1;
    const page = records.slice(start, start + limit);
    return { records: page, next: start + limit < records.length ? page.at(-1)?.id : null };
  };
}

/** The OpenConditions road provider implements every optional road capability. */
type FullRoadConditionsProvider = RoadConditionsProvider &
  Required<
    Pick<
      RoadConditionsProvider,
      "getFlow" | "getRoutingEvents" | "getBindings" | "getOperationalEvidence"
    >
  >;
function isFullProvider(p: RoadConditionsProvider): p is FullRoadConditionsProvider {
  return Boolean(p.getFlow && p.getRoutingEvents && p.getBindings && p.getOperationalEvidence);
}

function provider(
  opts: {
    serve?: (url: string, params: Params) => unknown;
    capture?: (url: string, params: Params, headers: Record<string, string> | undefined) => void;
    token?: string;
    sources?: LiveSources;
  } = {},
): FullRoadConditionsProvider {
  const http = fakeHttpClient((req) => {
    const params = req.options?.params as Params;
    opts.capture?.(req.url, params, req.options?.headers);
    const body = opts.serve?.(req.url, params);
    if (body instanceof Error) throw body;
    return body ?? { type: "FeatureCollection", features: [] };
  });
  const client = connectedClient({ url: BASE_URL }, opts.token ?? null, http);
  const created = createRoadConditionsProvider(client, opts.sources ?? EVERY_SOURCE);
  assert(isFullProvider(created), "the road provider lacks an optional capability");
  return created;
}

/** A live list that lists every source, for the tests that are not about the list. */
const EVERY_SOURCE: LiveSources = {
  ready: true,
  has: () => true,
  link: () => undefined,
  crowd: () => undefined,
  noticeOf: () => undefined,
  fireSources: () => [],
};

/** A live list of `ids`, as the `/sources` sync fills it. */
function listed(...ids: string[]) {
  const live = createLiveSources();
  live.update(ids.map((sourceId) => ({ sourceId, url: `https://${sourceId}.example` })));
  return live;
}

describe("road-conditions provider and the live source list", () => {
  const BBOX: [number, number, number, number] = [4, 51, 6, 53];
  const fi = situation("f", {
    id: "oc:situation:fi-digitraffic-events:f",
    provenance: { origin: "feed", sourceId: "fi-digitraffic-events", attribution: {} },
  });
  const child = situation("c", {
    id: "oc:situation:nl-child:c",
    provenance: {
      origin: "feed",
      sourceId: "nl-child",
      attribution: { provider: "C", parentSourceId: "nl-parent" },
    },
  });
  const crowd = situation("r", {
    id: "oc:situation:crowd:r",
    provenance: { origin: "crowd", sourceId: "crowd", attribution: {} },
  });
  const records = [situation("a"), fi, child, crowd];

  it("rejects every read before the first list rather than answer no conditions", async () => {
    const calls: string[] = [];
    const p = provider({
      serve: api(records),
      capture: (url) => calls.push(url),
      sources: createLiveSources(),
    });
    await expect(p.getEvents(BBOX)).rejects.toThrow(/source list/);
    await expect(p.getFlow(BBOX)).rejects.toThrow(/source list/);
    await expect(p.getRoutingEvents(BBOX)).rejects.toThrow(/source list/);
    expect(calls).toEqual([]);
  });

  it("serves only listed feeds, their catalogue children and non-feed records", async () => {
    const live = listed("nl-ndw-events", "nl-parent");
    const p = provider({ serve: api(records), sources: live });
    const ids = ["oc:situation:nl-ndw-events:a", "oc:situation:nl-child:c", "oc:situation:crowd:r"];
    expect((await p.getEvents(BBOX)).map((e) => e.id)).toEqual(ids);
    expect((await p.getRoutingEvents(BBOX)).events.map((e) => e.id)).toEqual(ids);
  });

  it("carries a child's captured parent identity without borrowing catalogue notices", async () => {
    const live = listed("nl-parent");
    live.updateDescribed([
      { id: "nl-parent", format: "datex2", notice: "Required publisher notice" },
    ]);
    const [event] = await provider({ serve: api([child]), sources: live }).getEvents(BBOX);
    assert.isDefined(event);
    expect(event.source).toBe("nl-child");
    expect(event.attribution).toMatchObject({
      sourceId: "nl-parent",
    });
    expect(event.attribution.notice).toBeUndefined();
    expect(JSON.stringify(event.contributors)).not.toContain("Required publisher notice");
  });

  it("credits a listed feed's LicenseRef- licence by its captured name", async () => {
    const LICENSE = "LicenseRef-NDW-Terms";
    const named = situation("n", {
      provenance: {
        origin: "feed",
        sourceId: "nl-ndw-events",
        attribution: {
          provider: "NDW",
          license: LICENSE,
          licensing: {
            version: 1,
            bindings: [
              {
                scope: "data",
                subject: "NDW data",
                license: {
                  kind: "custom",
                  namespace: "test:ndw",
                  id: LICENSE,
                  name: "NDW terms of use",
                },
              },
            ],
          },
        },
      },
    });
    const live = listed("nl-ndw-events");

    const p = provider({ serve: api([named]), sources: live });
    const [event] = await p.getEvents(BBOX);
    assert.isDefined(event);
    expect(event.attribution.provider).toBe("NDW");
    expect(formatLicensing(licensingOf(event.attribution))).toBe("NDW terms of use");
    assert.isDefined(p.getRoutingEvents);
    const [routed] = (await p.getRoutingEvents(BBOX)).events;
    assert.isDefined(routed);
    expect(formatLicensing(licensingOf(routed.attribution))).toBe("NDW terms of use");
  });

  it("stops serving a source once a refresh drops it", async () => {
    const live = listed("nl-ndw-events", "fi-digitraffic-events");
    const p = provider({ serve: api(records), sources: live });
    expect((await p.getEvents(BBOX)).map((e) => e.id)).toContain(
      "oc:situation:fi-digitraffic-events:f",
    );
    live.update([{ sourceId: "nl-ndw-events", url: "https://www.ndw.nu" }]);
    expect((await p.getEvents(BBOX)).map((e) => e.id)).toEqual([
      "oc:situation:nl-ndw-events:a",
      "oc:situation:crowd:r",
    ]);
  });

  it("uses the final exclusions and live list but keeps credits from the page that supplied them", async () => {
    const live = listed("fi-digitraffic-events", "nl-parent");
    const excludedSourceIds = ["nl-ndw-events"];
    const attribution = { provider: "NDW", notice: "Original notice" };
    const first = situation("a", {
      provenance: { origin: "feed", sourceId: "nl-ndw-events", attribution },
    });
    const road = provider({
      sources: live,
      serve(url, params) {
        if (url.endsWith("/segments/conditions.json")) {
          return { schema_version: 2, complete: true, conditions: [] };
        }
        if (!params?.cursor) return { records: [first, fi, child], next: "second" };
        excludedSourceIds[0] = "nl-parent";
        live.update([
          { sourceId: "nl-ndw-events", url: "https://www.ndw.nu" },
          { sourceId: "nl-parent", url: "https://nl-parent.example" },
        ]);
        attribution.notice = "Replacement notice";
        return { records: [crowd], next: null };
      },
    });
    const events = await road.getEvents(BBOX, { excludedSourceIds });
    expect(events.map((e) => e.id)).toEqual([first.id, crowd.id]);
    expect(events[0]?.attribution.notice).toBe("Original notice");
    expect(events[0]?.contributors).toContainEqual({
      sourceId: "nl-ndw-events",
      name: "Original notice",
    });
  });
});

describe("road-conditions provider", () => {
  it("getEvents maps returned situations to events", async () => {
    const records = Array.from({ length: 3 }, (_, i) => situation(`s${i}`));
    const events = await provider({ serve: api(records) }).getEvents([4, 51, 6, 53]);
    expect(events.map((e) => e.id)).toEqual(records.map((r) => r.id));
    expect(events[0]).toMatchObject({
      source: "nl-ndw-events",
      provider: "road-conditions-openconditions",
      kind: "closure",
      type: "closure",
      severity: { label: "major" },
      headline: [{ lang: "nl", text: "A2 dicht" }],
      effects: [{ kind: "closure", scope: "road" }],
    });
    // No condition row: the situation's effects are unbound, never left to raw geometry.
    expect(events[0]?.routingEvidence).toEqual({});
  });

  it("passes the query's filters to the record API and walks pages with the cursor", async () => {
    const calls: Params[] = [];
    const records = Array.from({ length: 1500 }, (_, i) =>
      situation(`s${String(i).padStart(4, "0")}`),
    );
    const events = await provider({
      serve: api(records),
      capture: (url, params) => url.endsWith("/situations") && calls.push(params),
    }).getEvents([4, 51, 6, 53], {
      kinds: ["closure", "roadworks"],
      excludeKinds: ["incident", "public_event"],
      types: ["works"],
      minSeverity: "major",
      horizonDays: 7,
    });
    expect(events).toHaveLength(1500);
    expect(events[0]?.id).toBe("oc:situation:nl-ndw-events:s0000");
    expect(events.at(-1)?.id).toBe("oc:situation:nl-ndw-events:s1499");
    expect(calls).toEqual([
      {
        bbox: "4,51,6,53",
        limit: 1000,
        kind: "closure,roadworks",
        excludeKind: "incident,public_event",
        type: "works",
        minSeverity: "major",
        horizonDays: 7,
      },
      expect.objectContaining({ cursor: "oc:situation:nl-ndw-events:s0999" }),
    ]);
  });

  it("reads a situation's bindings and their reasons from the record API", async () => {
    const urls: string[] = [];
    const answer = {
      record: situation("s1"),
      binding: {
        status: "unresolved",
        confidence: null,
        directionMode: "unknown",
        reason: "conflicting_direction",
        boundAt: "2026-09-11T10:00:00.000Z",
      },
      effectBindings: {
        "s1/closure": { status: "ambiguous", reason: "direction_undecided" },
        "s1/limit": { status: "exact", reason: null },
        "s1/garbage": "x",
      },
    };
    const p = provider({
      serve: (url) => (url.includes("/situations/") ? answer : undefined),
      capture: (url) => urls.push(url),
    });
    expect(await p.getBindings("oc:situation:nl-ndw-events:s1")).toEqual({
      situation: { status: "unresolved", reason: "conflicting_direction" },
      effects: {
        "s1/closure": { status: "ambiguous", reason: "direction_undecided" },
        "s1/limit": { status: "exact", reason: null },
      },
    });
    expect(urls).toEqual([
      `${BASE_URL}/situations/${encodeURIComponent("oc:situation:nl-ndw-events:s1")}`,
    ]);
  });

  it("fails a bindings read before the source list is read, and never asks for another kind of id", async () => {
    const urls: string[] = [];
    const notReady = provider({
      sources: { ...EVERY_SOURCE, ready: false },
      capture: (url) => urls.push(url),
    });
    await expect(notReady.getBindings("oc:situation:nl-ndw-events:s1")).rejects.toThrow(
      /source list/,
    );
    expect(await provider({ capture: (url) => urls.push(url) }).getBindings("..")).toBeNull();
    expect(urls).toEqual([]);
  });

  it("gives no bindings for an unknown situation or one of an excluded source", async () => {
    const missing = provider({
      serve: (url) =>
        url.includes("/situations/") ? { status: 404, headers: {}, body: null } : undefined,
    });
    expect(await missing.getBindings("oc:situation:x")).toBeNull();
    const known = provider({
      serve: (url) =>
        url.includes("/situations/")
          ? { record: situation("s1"), binding: { status: "exact", reason: null } }
          : undefined,
    });
    expect(
      await known.getBindings("oc:situation:nl-ndw-events:s1", {
        excludedSourceIds: ["nl-ndw-events"],
      }),
    ).toBeNull();
  });

  it("leaves a threshold the record API does not take to the orchestrator", async () => {
    const calls: Params[] = [];
    const p = provider({
      serve: api([situation("a")]),
      capture: (url, params) => url.endsWith("/situations") && calls.push(params),
    });
    await p.getEvents([4, 51, 6, 53], { minSeverity: "none" });
    await p.getEvents([4, 51, 6, 53], { minSeverity: "unknown" });
    expect(calls.map((params) => params?.minSeverity)).toEqual([undefined, undefined]);
  });

  it("reads every endpoint with the operator token", async () => {
    const seen: Array<[string, string | undefined]> = [];
    const p = provider({
      token: "op-token",
      serve: (url, params) =>
        url.endsWith("/feeds/status") ? { feeds: [] } : api([situation("a")])(url, params),
      capture: (url, _params, headers) => seen.push([url, headers?.Authorization]),
    });
    await p.getEvents([4, 51, 6, 53]);
    await p.getRoutingEvents([4, 51, 6, 53]);
    await p.getFlow([4, 51, 6, 53]);
    await p.getOperationalEvidence();
    expect(new Set(seen.map(([url]) => url.slice(BASE_URL.length)))).toEqual(
      new Set(["/situations", "/segments/conditions.json", "/segments.geojson", "/feeds/status"]),
    );
    expect(seen.every(([, auth]) => auth === "Bearer op-token")).toBe(true);
  });

  it.each([
    {
      reason: "the severity filter matches nothing",
      records: [],
      query: { minSeverity: "critical" as const },
    },
    {
      reason: "the caller excludes the only source",
      records: [situation("a")],
      query: { excludedSourceIds: ["nl-ndw-events"] },
    },
    {
      reason: "the only situation has no geometry",
      records: [situation("a", { location: {} })],
      query: {},
    },
  ])("skips display evidence when $reason", async ({ records, query }) => {
    const calls: string[] = [];
    const road = provider({ serve: api(records), capture: (url) => calls.push(url) });
    expect(await road.getEvents([4, 51, 6, 53], query)).toEqual([]);
    expect(calls).toEqual([`${BASE_URL}/situations`]);
  });

  it("attaches evidence when a later page supplies the first display event", async () => {
    const a = situation("a");
    const closure = evidence(String(a.id), "a/closure");
    const road = provider({
      serve: (url, params) => {
        if (url.endsWith("/segments/conditions.json")) {
          return { schema_version: 2, complete: true, conditions: [closure] };
        }
        return params?.cursor === "second"
          ? { records: [a], next: null }
          : { records: [], next: "second" };
      },
    });
    expect(await road.getEvents([4, 51, 6, 53])).toMatchObject([
      { id: a.id, routingEvidence: { "a/closure": closure.routing_evidence } },
    ]);
  });

  it("rejects a failed situation read even when no events have arrived", async () => {
    const road = provider({ serve: () => new Error("503") });
    await expect(road.getEvents([4, 51, 6, 53])).rejects.toThrow("503");
  });

  it("attaches evidence to a display read when it can, and keeps the situations when it cannot", async () => {
    const a = situation("a", { revision: 2 });
    const b = situation("b", { revision: 5 });
    const conditions = {
      schema_version: 2,
      complete: true,
      conditions: [
        evidence(String(a.id), "a/closure", 2),
        // b changed after the walk: its evidence is left out, not half-attached.
        evidence(String(b.id), "b/closure", 6),
      ],
    };
    const events = await provider({ serve: api([a, b], conditions) }).getEvents([4, 51, 6, 53]);
    expect(events.map((e) => e.routingEvidence && Object.keys(e.routingEvidence))).toEqual([
      ["a/closure"],
      [],
    ]);
    for (const broken of [
      new Error("503"),
      { schema_version: 1, complete: true, conditions: [] },
    ]) {
      const shown = await provider({ serve: api([a], broken) }).getEvents([4, 51, 6, 53]);
      // The evidence could not be read: no effect of the situation counts as bound.
      expect(shown.map((e) => [e.id, e.routingEvidence])).toEqual([[a.id, {}]]);
    }
  });

  it("stops a display read after its cap", async () => {
    const records = Array.from({ length: 2500 }, (_, i) =>
      situation(`s${String(i).padStart(4, "0")}`),
    );
    expect(await provider({ serve: api(records) }).getEvents([4, 51, 6, 53])).toHaveLength(2000);
  });

  it("counts excluded records toward the display cap without converting the last page", async () => {
    const records = Array.from({ length: 2000 }, (_, i) => situation(String(i)));
    let reads = 0;
    Object.defineProperty(records[1999], "location", {
      get() {
        reads++;
        return {};
      },
    });
    records.push(situation("past-cap", { provenance: { sourceId: "other" } }));
    const road = provider({ serve: api(records) });
    expect(await road.getEvents([4, 51, 6, 53], { excludedSourceIds: ["nl-ndw-events"] })).toEqual(
      [],
    );
    expect(reads).toBe(0);
  });

  it("skips a blocked child's event and keeps evidence for an allowed duplicate ID", async () => {
    const first = situation("a");
    const blocked = situation("a", {
      revision: 2,
      provenance: { sourceId: "child", attribution: { parentSourceId: "parent" } },
    });
    let reads = 0;
    Object.defineProperty(blocked, "contributors", {
      get() {
        reads++;
        return [];
      },
    });
    const closure = evidence(String(first.id), "a/closure");
    const road = provider({
      serve: api([first, blocked], { schema_version: 2, complete: true, conditions: [closure] }),
    });
    expect(await road.getEvents([4, 51, 6, 53], { excludedSourceIds: ["parent"] })).toMatchObject([
      { id: first.id, routingEvidence: { "a/closure": closure.routing_evidence } },
    ]);
    expect(reads).toBe(0);
  });

  it("removes excluded sources and their catalogue children", async () => {
    const child = situation("c", {
      provenance: {
        origin: "feed",
        sourceId: "nl-child",
        attribution: {
          provider: "C",
          license: "CC0-1.0",
          parentSourceId: "nl-parent",
          licensing: licensingFromDeclaration("CC0-1.0", undefined),
        },
      },
    });
    const events = await provider({ serve: api([situation("a"), child]) }).getEvents(
      [4, 51, 6, 53],
      { excludedSourceIds: ["nl-parent"] },
    );
    expect(events.map((e) => e.id)).toEqual(["oc:situation:nl-ndw-events:a"]);
  });

  it("requires a feeds list for road evidence but accepts an empty list without metadata", async () => {
    for (const status of [{}, { feeds: {} }, { feeds: null }]) {
      await expect(provider({ serve: () => status }).getOperationalEvidence()).rejects.toThrow(
        "Malformed /feeds/status answer",
      );
    }
    await expect(
      provider({ serve: () => ({ feeds: [] }) }).getOperationalEvidence(),
    ).resolves.toMatchObject({ feeds: [], truncated: false });
  });

  it("maps bounded operational status and graph evidence", async () => {
    const p = provider({
      serve: (url) =>
        url.endsWith("/feeds/status")
          ? {
              schemaVersion: "2.0",
              instanceId: "oc-eu-1",
              collectedAt: "2026-09-11T10:00:00.000Z",
              graph: { generation: "graph-1", status: "ready", regions: ["de"] },
              feeds: [
                {
                  id: "de-child",
                  domain: "roads",
                  parentSourceId: "de-parent",
                  lastAttemptAt: "2026-09-11T09:59:00.000Z",
                  lastOutcome: "changed",
                  lastNetworkSuccessAt: "2026-09-11T09:59:00.000Z",
                  lastPublicationAt: "2026-09-11T09:59:30.000Z",
                  publicationRevision: 3,
                  freshnessDeadline: "2026-09-11T10:14:00.000Z",
                  freshnessWindowSec: 900,
                  cadenceSec: 300,
                  activeEvents: 8,
                  lastInserted: 2,
                  lastUpdated: 1,
                  lastDeleted: 1,
                  lastRejected: 4,
                  consecutiveFailures: 0,
                  binding: {
                    exact: 5,
                    likely: 1,
                    ambiguous: 1,
                    unresolved: 1,
                    noCoverage: 0,
                    unattempted: 0,
                    obsolete: 0,
                    notApplicable: 0,
                    reasons: [
                      {
                        status: "ambiguous",
                        reason: "direction_undecided",
                        situations: 1,
                        effects: 2,
                      },
                      { status: "unresolved", reason: "no_candidates", situations: 1, effects: 0 },
                      { status: "unresolved", situations: 3 },
                      "garbage",
                    ],
                  },
                },
              ],
            }
          : undefined,
    });
    const evidenceOut = await p.getOperationalEvidence();
    expect(evidenceOut).toMatchObject({
      schemaVersion: 1,
      instanceId: "oc-eu-1",
      truncated: false,
    });
    expect(evidenceOut.feeds[0]).toMatchObject({
      sourceId: "de-child",
      parentSourceId: "de-parent",
      lastSuccessfulCheckAt: "2026-09-11T09:59:00.000Z",
      publicationRevision: "3",
      expectedIntervalSeconds: 300,
      activeEventCount: 8,
      changedCount: 4,
      rejectedCount: 4,
      graph: { generation: "graph-1", status: "ready", regions: ["de"] },
      bindingCounts: { exact: 5, likely: 1 },
      // A reason row without a status and reason, or not a row at all, is left out.
      bindingReasons: [
        { status: "ambiguous", reason: "direction_undecided", situations: 1, effects: 2 },
        { status: "unresolved", reason: "no_candidates", situations: 1, effects: 0 },
      ],
      status: "healthy",
      action: null,
    });
  });

  it("reads revision 0 as no publication, and leaves out feeds of other domains and disabled ones", async () => {
    const p = provider({
      serve: (url) =>
        url.endsWith("/feeds/status")
          ? {
              instanceId: "oc-eu-1",
              collectedAt: "2026-09-11T10:00:00.000Z",
              graph: { generation: "graph-1", status: "ready", regions: ["de"] },
              feeds: [
                { id: "de-new", domain: "roads", publicationRevision: 0, lastOutcome: "failed" },
                { id: "de-off", domain: "roads", state: "disabled" },
                { id: "de-bnetza-charging", domain: "charging", publicationRevision: 4 },
              ],
            }
          : undefined,
    });
    const { feeds } = await p.getOperationalEvidence();
    expect(feeds.map((feed) => [feed.sourceId, feed.publicationRevision])).toEqual([
      ["de-new", null],
    ]);
  });

  it("withholds a retained speed after its catalogue parent leaves the accepted list", async () => {
    const sources = listed("de-bw-autobahn-flow");
    const road = provider({ sources, serve: () => flowFc });
    expect((await road.getFlow([4, 51, 6, 53])).map((s) => s.id)).toEqual(["500:f", "700:f"]);
    sources.update([]);
    expect((await road.getFlow([4, 51, 6, 53])).map((s) => s.id)).toEqual(["700:f"]);
  });

  it("withholds readings with missing, incomplete, graph-only or mixed unlisted speed credits", async () => {
    const sources = listed("de-bw-autobahn-flow");
    const measured = flowFc.features[0]!;
    const fields = measured.properties.field_contributors!;
    for (const [speed, complete] of [
      [undefined, true],
      [[], true],
      [[graph], true],
      [[feed, { sourceId: "removed", name: "Removed" }], true],
      [[feed], false],
    ] as const) {
      const properties = {
        ...measured.properties,
        field_contributors: { ...fields, speed },
        field_lineage_complete: { ...measured.properties.field_lineage_complete, speed: complete },
      };
      const road = provider({
        sources,
        serve: () => ({ features: [{ ...measured, properties }] }),
      });
      expect(await road.getFlow([4, 51, 6, 53])).toEqual([]);
    }
  });

  it("preserves a declared-only blocked segment without inventing a speed", async () => {
    const road = provider({
      sources: listed(feed.sourceId),
      serve: () => ({
        features: [
          {
            geometry: flowFc.features[0]!.geometry,
            properties: {
              segment_id: "blocked:f",
              los: "blocked",
              confidence: "measured",
              lineage_version: 1,
              field_contributors: { geometry: [graph], los: [feed], confidence: [feed] },
              field_lineage_complete: { geometry: true, los: true, confidence: true },
            },
          },
        ],
      }),
    });
    const [segment] = await road.getFlow([4, 51, 6, 53]);
    expect(segment).toMatchObject({ id: "blocked:f", los: "blocked", confidence: "measured" });
    expect(segment?.currentSpeedKph).toBeUndefined();
    expect(segment?.speedRatio).toBeUndefined();
  });

  it("getFlow fetches /segments.geojson at the ingest service with the bbox as a comma-joined param", async () => {
    const fakeFc = flowFc;
    let capturedUrl = "";
    let capturedParams: Params;
    const segments = await provider({
      serve: () => fakeFc,
      capture: (url, params) => {
        capturedUrl = url;
        capturedParams = params;
      },
    }).getFlow([4, 51, 6, 53]);

    expect(capturedUrl).toBe(`${BASE_URL}/segments.geojson`);
    expect(capturedParams).toEqual({ bbox: "4,51,6,53" });
    expect(segments).toHaveLength(2);
    expect(segments[0]).toMatchObject({
      id: "500:f",
      direction: "f",
      speedRatio: 0.5,
      los: "heavy",
      confidence: "measured",
      currentSpeedKph: 50,
      freeFlowSpeedKph: 100,
      source: "road-conditions-openconditions",
    });
  });
});

describe("complete routing reads", () => {
  it.each(["getEvents", "getRoutingEvents"] as const)(
    "rejects a cursor cycle in %s",
    async (read) => {
      const cursors = ["a", "b", "a"];
      const road = provider({
        serve: () => ({ records: [], next: cursors.shift() ?? null }),
      });
      await expect(road[read]([4, 51, 6, 53])).rejects.toThrow(/repeated cursor/i);
    },
  );

  it("rejects incomplete routing data when empty pages keep advancing the cursor", async () => {
    let pages = 0;
    const road = provider({
      serve: () => {
        pages++;
        if (pages > 20) return new Error("unexpected extra request");
        return { records: pages === 1 ? [situation("a")] : [], next: String(pages) };
      },
    });
    await expect(road.getRoutingEvents([4, 51, 6, 53])).rejects.toThrow(/page limit/i);
    expect(pages).toBe(20);
  });

  it("reads every page, past the display cap, unfiltered", async () => {
    const calls: Params[] = [];
    const records = Array.from({ length: 6001 }, (_, i) =>
      situation(`s${String(i).padStart(5, "0")}`),
    );
    const result = await provider({
      serve: api(records),
      capture: (url, params) => url.endsWith("/situations") && calls.push(params),
    }).getRoutingEvents([4, 51, 6, 53]);
    expect(result).toMatchObject({ complete: true });
    expect(result.events).toHaveLength(6001);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({ bbox: "4,51,6,53", limit: 5000 });
  });

  it("attaches each effect's evidence to its situation", async () => {
    const a = situation("a", { revision: 3 });
    const conditions = {
      schema_version: 2,
      complete: true,
      conditions: [evidence(String(a.id), "a/closure", 3)],
    };
    const { events } = await provider({ serve: api([a], conditions) }).getRoutingEvents([
      4, 51, 6, 53,
    ]);
    expect(events[0]?.routingEvidence).toEqual({
      "a/closure": expect.objectContaining({ record_revision: 3, binding_status: "exact" }),
    });
  });

  it("keeps evidence in snapshot order with own keys and the last value for each effect", async () => {
    const ids = ["constructor", "toString", "__proto__"];
    const a = situation("a", { effects: ids.map((id) => effect(id, "closure")) });
    const b = situation("b", { effects: [effect("__proto__", "closure")] });
    const first = evidence(String(a.id), "__proto__");
    const last = { ...first.routing_evidence, binding_revision: 2 };
    const road = provider({
      serve: api([a, b], {
        schema_version: 2,
        complete: true,
        conditions: [
          evidence(String(b.id), "__proto__"),
          first,
          evidence(String(a.id), "constructor"),
          { routing_evidence: last },
          evidence(String(a.id), "toString"),
        ],
      }),
    });
    const { events } = await road.getRoutingEvents([4, 51, 6, 53]);
    expect(events.map((e) => e.id)).toEqual([a.id, b.id]);
    const attached = events[0]?.routingEvidence;
    assert.isDefined(attached);
    expect(Object.getPrototypeOf(attached)).toBe(Object.prototype);
    expect(Object.keys(attached)).toEqual(["__proto__", "constructor", "toString"]);
    expect(Object.getOwnPropertyDescriptor(attached, "__proto__")).toEqual({
      value: last,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(Object.entries(events[1]?.routingEvidence ?? {})).toEqual([
      ["__proto__", expect.objectContaining({ record_id: b.id })],
    ]);
  });

  it.each([
    ["revision", "a/closure", 2],
    ["effect", "b/closure", 1],
  ] as const)(
    "isolates a changed %s on display and rejects it for routing",
    async (_, id, revision) => {
      const a = situation("a", {
        effects: [effect("a/closure", "closure"), effect("a/second", "closure")],
      });
      const b = situation("b");
      const road = provider({
        serve: api([a, b], {
          schema_version: 2,
          complete: true,
          conditions: [
            evidence(String(a.id), "a/closure"),
            evidence(String(a.id), id, revision),
            evidence(String(b.id), "b/closure"),
            evidence(String(a.id), "a/second"),
          ],
        }),
      });
      const shown = await road.getEvents([4, 51, 6, 53]);
      expect(shown.map((e) => Object.keys(e.routingEvidence ?? {}))).toEqual([[], ["b/closure"]]);
      await expect(road.getRoutingEvents([4, 51, 6, 53])).rejects.toThrow(
        /changed during routing read/,
      );
    },
  );

  it("never leaks partially attached evidence into the display fallback", async () => {
    const a = situation("a");
    const road = provider({
      serve: api([a], {
        schema_version: 2,
        complete: true,
        conditions: [evidence(String(a.id), "a/closure"), null],
      }),
    });
    const [shown] = await road.getEvents([4, 51, 6, 53]);
    expect(shown?.routingEvidence).toEqual({});
    await expect(road.getRoutingEvents([4, 51, 6, 53])).rejects.toThrow();
  });

  it("leaves out evidence of a situation the walk did not return", async () => {
    const conditions = {
      schema_version: 2,
      complete: true,
      conditions: [evidence("oc:situation:nl-ndw-events:elsewhere", "x/closure")],
    };
    const { events } = await provider({
      serve: api([situation("a")], conditions),
    }).getRoutingEvents([4, 51, 6, 53]);
    expect(events.map((e) => e.routingEvidence)).toEqual([{}]);
  });

  it("does not read a failed page, a malformed page or incomplete evidence as empty coverage", async () => {
    const records = [situation("a")];
    for (const serve of [
      (url: string, params: Params) =>
        url.endsWith("/situations") ? new Error("503") : api(records)(url, params),
      (url: string, params: Params) =>
        url.endsWith("/situations") ? { records: "nope" } : api(records)(url, params),
      api(records, { schema_version: 2, complete: false, conditions: [] }),
      api(records, { schema_version: 1, complete: true, conditions: [] }),
      api(records, {}),
      api([], new Error("503")),
      api([], { schema_version: 2, complete: false, conditions: [] }),
    ]) {
      await expect(provider({ serve }).getRoutingEvents([4, 51, 6, 53])).rejects.toThrow();
    }
  });
});

const effect = (id: string, kind: string, fields: Rec = {}): Rec => ({
  id,
  kind,
  v: 1,
  applicability: { kind: "all" },
  compliance: "mandatory",
  normalization: "complete",
  source: { path: "situationRecord[0]", tokens: { raw: "x" } },
  ...fields,
});

function record(over: Rec = {}): Rec {
  return {
    id: "oc:situation:fi-digitraffic-events:GUID1",
    class: "situation",
    kind: "roadworks",
    type: "works",
    subtype: "resurfacing",
    groupId: "GUID1",
    revision: 2,
    temporality: "scheduled",
    planned: true,
    certainty: "likely",
    severity: { label: "moderate", level: 2, source: "declared" },
    headline: [
      { lang: "fi", text: "Tietyö" },
      { lang: "en", text: "Road works" },
    ],
    description: [{ lang: "fi", text: "Päällystystyö" }],
    validity: {
      status: "planned",
      start: "2026-09-20T06:00:00Z",
      end: "2026-09-30T18:00:00Z",
      periods: [
        {
          startTime: "06:00",
          duration: "PT12H",
          repeatFrequency: "P1D",
          scheduleTimezone: "Europe/Helsinki",
        },
      ],
    },
    effects: [effect("GUID1/speed_limit", "speed_limit", { limit: { value: 50, unit: "km/h" } })],
    details: {
      kind: "roadworks",
      v: 1,
      phases: [
        {
          id: "phase-1",
          validity: {
            status: "active",
            start: "2026-09-21T06:00:00Z",
            end: "2026-09-22T18:00:00Z",
          },
          effects: [
            effect("GUID1/lane_restriction", "lane_restriction", {
              vehicleImpact: "some_lanes_closed",
            }),
          ],
        },
      ],
    },
    location: {
      geometry: {
        type: "LineString",
        coordinates: [
          [24.9, 60.1],
          [24.95, 60.12],
        ],
      },
      extent: "linear",
      geometryOrigin: "source",
      fuzziness: "exact",
      roads: [
        { ref: "1", name: [{ lang: "fi", text: "Turunväylä" }], class: "motorway", from: "Espoo" },
      ],
      direction: {
        value: "positive",
        basis: "road_reference",
        bearingDeg: 280,
        toward: "Turku",
        text: "kohti Turkua",
      },
    },
    provenance: {
      origin: "feed",
      sourceId: "fi-digitraffic-events",
      sourceUpdatedAt: "2026-09-19T12:00:00Z",
      attribution: {
        provider: "Fintraffic / Digitraffic",
        license: "CC-BY-4.0",
        licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
        licensing: licensingFromDeclaration(
          "CC-BY-4.0",
          "https://creativecommons.org/licenses/by/4.0/",
        ),
      },
    },
    freshness: { fetchedAt: "2026-09-19T12:05:00.000Z", expiresAt: "2026-09-19T12:20:00.000Z" },
    ...over,
  };
}

describe("situationToRoadConditionEvent", () => {
  it("maps a situation record field for field", () => {
    expect(situationToRoadConditionEvent(record(), "road-conditions-openconditions")).toEqual({
      id: "oc:situation:fi-digitraffic-events:GUID1",
      source: "fi-digitraffic-events",
      provider: "road-conditions-openconditions",
      contributors: [
        {
          sourceId: "fi-digitraffic-events",
          name: "Fintraffic / Digitraffic",
          attributionText: "Fintraffic / Digitraffic",
          licensing: licensingFromDeclaration(
            "CC-BY-4.0",
            "https://creativecommons.org/licenses/by/4.0/",
          ),
        },
      ],
      groupId: "GUID1",
      kind: "roadworks",
      type: "works",
      subtype: "resurfacing",
      severity: { label: "moderate", level: 2 },
      certainty: "likely",
      temporality: "scheduled",
      planned: true,
      headline: [
        { lang: "fi", text: "Tietyö" },
        { lang: "en", text: "Road works" },
      ],
      description: [{ lang: "fi", text: "Päällystystyö" }],
      geometry: {
        type: "LineString",
        coordinates: [
          [24.9, 60.1],
          [24.95, 60.12],
        ],
      },
      roads: [
        { ref: "1", name: [{ lang: "fi", text: "Turunväylä" }], class: "motorway", from: "Espoo" },
      ],
      direction: {
        value: "positive",
        basis: "road_reference",
        bearingDeg: 280,
        toward: "Turku",
        text: "kohti Turkua",
      },
      validity: {
        status: "planned",
        start: "2026-09-20T06:00:00Z",
        end: "2026-09-30T18:00:00Z",
        periods: [
          {
            startTime: "06:00",
            duration: "PT12H",
            repeatFrequency: "P1D",
            scheduleTimezone: "Europe/Helsinki",
          },
        ],
      },
      effects: [
        expect.objectContaining({ id: "GUID1/speed_limit", limit: { value: 50, unit: "km/h" } }),
        expect.objectContaining({ id: "GUID1/lane_restriction" }),
      ],
      origin: "feed",
      attribution: {
        provider: "Fintraffic / Digitraffic",
        licensing: licensingFromDeclaration(
          "CC-BY-4.0",
          "https://creativecommons.org/licenses/by/4.0/",
        ),
      },
      updatedAt: "2026-09-19T12:00:00Z",
      fetchedAt: "2026-09-19T12:05:00.000Z",
      expiresAt: "2026-09-19T12:20:00.000Z",
    });
  });

  it("keeps a phase effect to its phase's window and drops every effect's parser trace", () => {
    const event = roadEvent(record());
    expect(event.effects[1]?.validity).toEqual({
      status: "active",
      start: "2026-09-21T06:00:00Z",
      end: "2026-09-22T18:00:00Z",
    });
    const [firstEffect] = event.effects;
    assert.isDefined(firstEffect);
    expect(firstEffect.validity).toBeUndefined();
    expect(event.effects.every((e) => !("source" in e))).toBe(true);
  });

  it("keeps a declared no-impact severity and reads labels it does not know as unknown", () => {
    const rated = (severity: Rec, validity: Rec = { status: "active" }) =>
      roadEvent(record({ severity, validity }));
    expect(rated({ label: "none", source: "declared" }).severity).toEqual({ label: "none" });
    expect(rated({ label: "catastrophic", source: "declared" }).severity).toEqual({
      label: "unknown",
    });
    expect(rated({ label: "none" }, { status: "paused" }).validity).toEqual({ status: "unknown" });
  });

  it("carries why an ended situation ended", () => {
    const ended = record({ validity: { status: "ended", endedReason: "withdrawn_from_feed" } });
    expect(roadEvent(ended).validity).toEqual({
      status: "ended",
      endedReason: "withdrawn_from_feed",
    });
  });

  it("carries a crowd situation's evidence", () => {
    const crowd = record({
      provenance: {
        origin: "crowd",
        sourceId: "crowd",
        attribution: { provider: "OpenConditions" },
      },
      evidence: {
        state: "corroborated",
        confidenceScore: 0.8,
        routingEligible: true,
        corroborations: 3,
      },
    });
    expect(situationToRoadConditionEvent(crowd)).toMatchObject({
      origin: "crowd",
      evidence: { state: "corroborated", confidenceScore: 0.8, routingEligible: true },
    });
  });

  it("shows a captured custom licence by its name and preserves an SPDX id", () => {
    const LICENSE = "LicenseRef-TfL-Transport-Data-Service";
    const NAME = "TfL Transport Data Service licence (OGL v2.0 with TfL amendments)";
    const TERMS = "https://tfl.gov.uk/corporate/terms-and-conditions/transport-data-service";
    const tfl = record({
      provenance: {
        origin: "feed",
        sourceId: "gb-tfl-events",
        attribution: {
          provider: "Transport for London",
          license: LICENSE,
          licenseUrl: TERMS,
          licensing: {
            version: 1,
            bindings: [
              {
                scope: "data",
                subject: "TfL data",
                license: {
                  kind: "custom",
                  namespace: "openconditions:licences",
                  id: LICENSE,
                  name: NAME,
                  url: TERMS,
                },
              },
            ],
          },
        },
      },
    });

    expect(roadEvent(tfl).attribution).toEqual({
      provider: "Transport for London",
      licensing:
        (tfl.provenance as Rec).attribution &&
        ((tfl.provenance as Rec).attribution as Rec).licensing,
    });
    expect(roadEvent(record()).attribution).toMatchObject({
      licensing: { bindings: [{ license: { kind: "spdx", expression: "CC-BY-4.0" } }] },
    });
    expect(formatLicensing(licensingOf(roadEvent(tfl).attribution))).toBe(NAME);
  });

  it("credits the TMC location table a situation was placed with, once, beside its source", () => {
    const BAST = "Location Code List 22.0 — Bundesanstalt für Straßenwesen (BASt)";
    const base = record();
    const placed = (over: Rec = {}) =>
      record({
        ...over,
        location: {
          ...(base.location as Rec),
          geometryOrigin: "tmc_table",
          locationTable: {
            ref: "TMC 58/1",
            version: "22.0",
            attribution: BAST,
            license: "CC-BY-4.0",
          },
        },
      });
    const credit = {
      sourceId: "fi-digitraffic-events",
      name: "TMC 58/1 (22.0)",
      url: "https://creativecommons.org/licenses/by/4.0/",
      licensing: {
        version: 1,
        bindings: [
          {
            scope: "data",
            subject: "TMC 58/1 (22.0)",
            license: { kind: "spdx", expression: "CC-BY-4.0" },
          },
        ],
        declarations: [{ text: "CC-BY-4.0" }],
      },
      attributionText: BAST,
    };

    const event = roadEvent(placed());
    expect(event.contributors).toEqual([
      expect.objectContaining({ name: "Fintraffic / Digitraffic" }),
      credit,
    ]);
    // A producer's own receipts stay authoritative for the source; the table is added.
    const native = { sourceId: "fi-digitraffic-events", name: "Fintraffic" };
    expect(roadEvent(placed({ contributors: [native, credit] })).contributors).toEqual([
      native,
      credit,
    ]);
    // A table that states no notice has nothing to credit.
    const silent = record({
      location: {
        ...(base.location as Rec),
        locationTable: { ref: "TMC 6/1", version: "6.13" },
      },
    });
    expect(roadEvent(silent).contributors).toHaveLength(1);
  });

  it("cannot show a situation it has no place for", () => {
    const unplaced = record({ location: { geometry: null, openlr: "CwRbWyNG9RpsCQCb/jsbtAT/" } });
    expect(situationToRoadConditionEvent(unplaced)).toBeNull();
  });
});

// Captured credits use the catalogue parent ID for child feeds.
const feed = { sourceId: "de-bw-autobahn-flow", name: "Autobahn" };
const graph = { sourceId: "openstreetmap", name: "OpenStreetMap" };
const flowFc = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      geometry: {
        type: "LineString",
        coordinates: [
          [5, 52],
          [5.1, 52.1],
        ],
      },
      properties: {
        segment_id: "500:f",
        dir: "f",
        highway: "motorway",
        ref: "A2",
        speed_ratio: 0.5,
        los: "heavy",
        confidence: "measured",
        lineage_version: 1,
        field_contributors: {
          speed: [feed],
          freeFlow: [graph],
          ratio: [feed, graph],
          los: [feed, graph],
          confidence: [feed],
          geometry: [graph],
        },
        field_lineage_complete: {
          speed: true,
          freeFlow: true,
          ratio: true,
          los: true,
          confidence: true,
          geometry: true,
        },
        current_kph: 50,
        free_flow_kph: 100,
        observed_at: "2026-07-01T00:00:00.000Z",
      },
    },
    // A base segment with no fused speed row yet: no speed props at all.
    {
      type: "Feature",
      geometry: {
        type: "LineString",
        coordinates: [
          [6, 53],
          [6.1, 53.1],
        ],
      },
      properties: { segment_id: "700:f", dir: "f", highway: "primary" },
    },
    // Malformed: no segment_id -> dropped.
    {
      type: "Feature",
      geometry: {
        type: "LineString",
        coordinates: [
          [0, 0],
          [1, 1],
        ],
      },
      properties: {},
    },
    // Non-LineString geometry -> dropped.
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [0, 0] },
      properties: { segment_id: "900:f" },
    },
  ],
};

describe("featureCollectionToRoadFlowSegments", () => {
  const sources = listed(feed.sourceId);

  it("requires a live source list for every collection", () => {
    expectTypeOf(featureCollectionToRoadFlowSegments).parameters.toEqualTypeOf<
      [unknown, string, LiveSources]
    >();
  });

  it("maps a fully-populated feature to a RoadFlowSegment, stamping the provider id as source", () => {
    const segments = featureCollectionToRoadFlowSegments(
      flowFc,
      "road-conditions-openconditions",
      sources,
    );
    const measured = segments.find((s) => s.id === "500:f");
    assert.isDefined(measured);
    expect(measured).toMatchObject({
      id: "500:f",
      direction: "f",
      currentSpeedKph: 50,
      freeFlowSpeedKph: 100,
      speedRatio: 0.5,
      los: "heavy",
      confidence: "measured",
      roads: "A2",
      source: "road-conditions-openconditions",
      observedAt: "2026-07-01T00:00:00.000Z",
    });
    expect(measured.geometry).toEqual({
      type: "LineString",
      coordinates: [
        [5, 52],
        [5.1, 52.1],
      ],
    });
  });

  it("defaults a speed-less base segment to los:unknown, confidence:typical, and omits speed fields", () => {
    const segments = featureCollectionToRoadFlowSegments(
      flowFc,
      "road-conditions-openconditions",
      sources,
    );
    const base = segments.find((s) => s.id === "700:f");
    assert.isDefined(base);
    expect(base.los).toBe("unknown");
    expect(base.confidence).toBe("typical");
    expect(base.currentSpeedKph).toBeUndefined();
    expect(base.freeFlowSpeedKph).toBeUndefined();
    expect(base.speedRatio).toBeUndefined();
    expect(base.roads).toBeUndefined();
    expect(base.observedAt).toBeUndefined();
  });

  it("drops features with no segment_id or a non-LineString geometry", () => {
    const segments = featureCollectionToRoadFlowSegments(
      flowFc,
      "road-conditions-openconditions",
      sources,
    );
    expect(segments).toHaveLength(2);
    expect(segments.map((s) => s.id)).toEqual(["500:f", "700:f"]);
  });

  it("reads a malformed body as no segments", () => {
    expect(() =>
      featureCollectionToRoadFlowSegments({}, "road-conditions-openconditions", sources),
    ).toThrow(/Malformed flow/);
    expect(() =>
      featureCollectionToRoadFlowSegments(null, "road-conditions-openconditions", sources),
    ).toThrow(/Malformed flow/);
    expect(
      featureCollectionToRoadFlowSegments(
        { type: "FeatureCollection", features: [] },
        "road-conditions-openconditions",
        sources,
      ),
    ).toEqual([]);
  });

  it("falls back to los:unknown / confidence:typical for off-list upstream values", () => {
    const segments = featureCollectionToRoadFlowSegments(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: {
              type: "LineString",
              coordinates: [
                [5, 52],
                [5.1, 52.1],
              ],
            },
            properties: {
              segment_id: "500:f",
              dir: "f",
              lineage_version: 1,
              field_contributors: { los: [feed], confidence: [feed] },
              field_lineage_complete: { los: true, confidence: true },
              los: "gridlocked",
              confidence: "vibes",
            },
          },
        ],
      },
      "road-conditions-openconditions",
      sources,
    );
    expect(segments[0]?.los).toBe("unknown");
    expect(segments[0]?.confidence).toBe("typical");
  });

  it("maps dir:b to direction:b", () => {
    const segments = featureCollectionToRoadFlowSegments(
      {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            geometry: {
              type: "LineString",
              coordinates: [
                [5, 52],
                [5.1, 52.1],
              ],
            },
            properties: { segment_id: "500:b", dir: "b" },
          },
        ],
      },
      "road-conditions-openconditions",
      sources,
    );
    expect(segments[0]?.direction).toBe("b");
  });
});

describe("situation acquisition receipts", () => {
  it("keeps captured parent identities without importing current catalogue page metadata", async () => {
    const sources = createLiveSources();
    const metadata = (name: string) => [
      {
        sourceId: "parent",
        name,
        url: "https://parent.test",
        licensing: licensingFromDeclaration("CC0-1.0"),
      },
    ];
    sources.update(metadata("First page"));
    let page = 0;
    const client = {
      async get(path: string) {
        if (path !== "/situations") return { schema_version: 2, complete: true, conditions: [] };
        page++;
        const records = [
          situation(String(page), {
            provenance: {
              sourceId: page === 3 ? "parent-child" : "child",
              origin: "federation",
              attribution: page === 3 ? {} : { parentSourceId: "parent" },
            },
          }),
        ];
        sources.update(metadata(page === 1 ? "Second page" : "Later"));
        return { records, next: page < 3 ? String(page) : null };
      },
    };
    const events = await createRoadConditionsProvider(client as never, sources).getEvents([
      4, 51, 6, 53,
    ]);
    expect(events.map((event) => event.contributors?.map((c) => c.name))).toEqual([
      ["parent"],
      ["parent"],
      ["parent-child"],
    ]);
  });
  it("preserves captured record credits and native empty receipts across catalogue changes", async () => {
    const sources = createLiveSources();
    const old = {
      sourceId: "parent",
      name: "Old publisher",
      url: "https://old.test",
      licensing: licensingFromDeclaration("CC-BY-4.0"),
      attribution: "Old required notice",
    };
    sources.update([old]);
    sources.updateDescribed([{ id: "parent", format: "datex", notice: "Old extra notice" }]);
    let started!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((r) => {
      started = r;
    });
    const pending = new Promise<void>((r) => {
      release = r;
    });
    const records = [
      situation("a", {
        provenance: {
          sourceId: "child",
          origin: "feed",
          attribution: { provider: "Child", parentSourceId: "parent", notice: "Record notice" },
        },
      }),
      situation("b", {
        contributors: [],
        provenance: {
          sourceId: "child",
          origin: "feed",
          attribution: { parentSourceId: "parent" },
        },
      }),
    ];
    const client = {
      async get(path: string) {
        if (path === "/situations") {
          started();
          await pending;
          return { records, next: null };
        }
        return { schema_version: 2, complete: true, conditions: [] };
      },
    };
    const read = createRoadConditionsProvider(client as never, sources).getEvents([4, 51, 6, 53]);
    await ready;
    sources.update([{ ...old, name: "New publisher", attribution: "New required notice" }]);
    sources.updateDescribed([{ id: "parent", format: "datex", notice: "New extra notice" }]);
    release();
    const result = await read;
    expect(result[0]?.contributors).toEqual([
      { sourceId: "parent", name: "Child", attributionText: "Child", modified: true },
      { sourceId: "parent", name: "Record notice" },
    ]);
    expect(result[1]?.contributors).toEqual([]);
  });
});
