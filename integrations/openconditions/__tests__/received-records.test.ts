import type { RoadConditionEvent } from "@openmapx/integration-sdk/road";
import { fakeHttpClient } from "@openmapx/integration-sdk/testing";
import { describe, expect, it } from "vitest";
import type { Rec } from "../src/backend/features/record.js";
import { createHazardsProvider } from "../src/backend/hazards/provider.js";
import { createParkingSiteProvider } from "../src/backend/parking/provider.js";
import { createRoadConditionsProvider } from "../src/backend/road-conditions/provider.js";
import type { LiveSources } from "../src/backend/sources.js";
import { createServiceVehicleProvider } from "../src/backend/vehicles/provider.js";
import { BASE_URL, connectedClient, listed } from "./support.js";

/**
 * Records a peer sent: for which uses a host gets them, what this instance's own
 * routing evidence may not attach to, and the gap an unlisted feed of a peer
 * leaves in an answer.
 */
const BBOX: [number, number, number, number] = [4, 51, 6, 53];
const FEED = "nl-ndw-events";
const EMPTY_EVIDENCE = { schema_version: 2, complete: true, conditions: [] };
type Params = Record<string, unknown> | undefined;

const RECEIPT = [
  { instanceId: "peer.example", viaPeer: "peer.example", receivedAt: "2026-09-11T10:00:00Z" },
];

function closure(local: string, { source = FEED, peer = false, over = {} as Rec } = {}): Rec {
  return {
    id: `oc:situation:${source}:${local}`,
    class: "situation",
    kind: "closure",
    type: "closure",
    revision: 1,
    severity: { label: "major" },
    validity: { status: "active" },
    effects: [{ id: `${local}/closure`, kind: "closure", scope: "road" }],
    location: { geometry: { type: "Point", coordinates: [5, 52] } },
    provenance: {
      origin: "feed",
      sourceId: source,
      attribution: { provider: source },
      ...(peer ? { originChain: RECEIPT } : {}),
    },
    freshness: { fetchedAt: "2026-09-11T10:00:00.000Z", expiresAt: "2026-09-11T10:10:00.000Z" },
    ...over,
  };
}

const evidenceOf = (record: Rec) => ({
  schema_version: 2,
  complete: true,
  conditions: [
    {
      routing_evidence: {
        schema_version: 2,
        record_class: "situation",
        record_id: record.id,
        effect_id: (record.effects as Rec[])[0]?.id,
        record_revision: record.revision,
        binding_status: "exact",
      },
    },
  ],
});

/** An instance that answers each read of `/situations` by the use it names. */
function road(
  answers: Partial<Record<"display" | "alerts" | "routing", Rec[]>>,
  { sources = listed(FEED) as LiveSources, evidence = EMPTY_EVIDENCE as unknown } = {},
) {
  const asked: Params[] = [];
  const http = fakeHttpClient((req) => {
    if (req.url.endsWith("/segments/conditions.json")) return evidence;
    const params = req.options?.params as Params;
    asked.push(params);
    const use = (params?.use ?? "display") as keyof typeof answers;
    return { records: answers[use] ?? [], next: null };
  });
  const client = connectedClient({ url: BASE_URL }, null, http);
  return { provider: createRoadConditionsProvider(client, sources), asked };
}

const ids = (events: readonly RoadConditionEvent[]) => events.map((event) => event.id);

describe("road situations a peer sent", () => {
  const own = closure("own");
  const sent = closure("sent", { peer: true });

  it("are read for the use the host names, and carry that grant's end", async () => {
    const warned = closure("sent", {
      peer: true,
      over: { freshness: { fetchedAt: "2026-09-11T10:00:00Z", expiresAt: "2026-09-11T10:02:00Z" } },
    });
    const { provider, asked } = road({ display: [own, sent], alerts: [own, warned] });
    const shown = await provider.getEventsFor("display", BBOX);
    expect(ids(shown.events)).toEqual([own.id, sent.id]);
    const alerts = await provider.getEventsFor("alerts", BBOX);
    expect(alerts.events.map((event) => event.expiresAt)).toEqual([
      "2026-09-11T10:10:00.000Z",
      "2026-09-11T10:02:00Z",
    ]);
    expect(asked.map((params) => params?.use)).toEqual([undefined, "alerts"]);
  });

  it("are not given for alerts or routing under a grant to display them", async () => {
    const { provider } = road({ display: [own, sent], alerts: [own], routing: [own] });
    for (const use of ["alerts", "routing"] as const) {
      expect(await provider.getEventsFor(use, BBOX)).toEqual({
        events: [expect.objectContaining({ id: own.id })],
      });
    }
    expect(ids((await provider.getRoutingEvents?.(BBOX))?.events ?? [])).toEqual([own.id]);
  });

  it("are left out for a host that names no use, which is not told the area is clear", async () => {
    const both = road({ display: [own, sent] });
    expect(ids(await both.provider.getEvents(BBOX))).toEqual([own.id]);
    await expect(road({ display: [sent] }).provider.getEvents(BBOX)).rejects.toThrow(/peer/);
    expect(await road({}).provider.getEvents(BBOX)).toEqual([]);
  });

  it("take no routing evidence of this instance's own copy when a source changes hands between the reads", async () => {
    // The same id and revision: the situations still came from the peer, the evidence no longer.
    const answers = { display: [own, sent], alerts: [own, sent], routing: [own, sent] };
    const { provider } = road(answers, { evidence: evidenceOf(closure("sent")) });
    for (const use of ["display", "alerts", "routing"] as const) {
      const { events } = await provider.getEventsFor(use, BBOX);
      expect(events.map((event) => event.routingEvidence)).toEqual([{}, {}]);
    }
    const routed = await provider.getRoutingEvents?.(BBOX);
    expect(routed?.events.map((event) => event.routingEvidence)).toEqual([{}, {}]);
    // This instance's own copy of it takes that evidence.
    const back = road({ display: [closure("sent")] }, { evidence: evidenceOf(closure("sent")) });
    const [event] = (await back.provider.getEventsFor("display", BBOX)).events;
    expect(Object.keys(event?.routingEvidence ?? {})).toEqual(["sent/closure"]);
  });

  it("read as the peer's when a walk returns both copies", async () => {
    const mine = closure("sent", {
      over: { freshness: { fetchedAt: "2026-09-11T10:01:00Z", expiresAt: "2026-09-11T10:30:00Z" } },
    });
    const evidence = evidenceOf(mine);
    const { provider } = road({ display: [mine, sent] }, { evidence });
    const { events } = await provider.getEventsFor("display", BBOX);
    expect(events.map((event) => [event.id, event.expiresAt, event.routingEvidence])).toEqual([
      [sent.id, "2026-09-11T10:10:00.000Z", {}],
    ]);
    // A host that names no use gets this instance's copy, and only that.
    expect(await provider.getEvents(BBOX)).toMatchObject([
      { expiresAt: "2026-09-11T10:30:00Z", routingEvidence: { "sent/closure": {} } },
    ]);
  });
});

describe("an unlisted feed of a peer", () => {
  const UNLISTED = "xx-peer-only";
  const sent = closure("x", { source: UNLISTED, peer: true });
  const child = (parentSourceId: string) =>
    closure("c", {
      peer: true,
      over: {
        provenance: {
          origin: "feed",
          sourceId: "nl-child",
          attribution: { provider: "C", parentSourceId },
          originChain: RECEIPT,
        },
      },
    });

  it("leaves a gap in the road situations, never an empty area", async () => {
    const answer = async (display: Rec[], excludedSourceIds?: string[]) =>
      road({ display }).provider.getEventsFor(
        "display",
        BBOX,
        excludedSourceIds ? { excludedSourceIds } : undefined,
      );
    expect(await answer([sent])).toEqual({ events: [], partial: "unavailable" });
    const some = await answer([closure("own"), sent]);
    expect([ids(some.events), some.partial]).toEqual([[closure("own").id], "unavailable"]);

    // Listed, a listed parent's child, and nothing at all are complete answers.
    expect((await answer([closure("s", { peer: true })])).partial).toBeUndefined();
    expect((await answer([child(FEED)])).events).toHaveLength(1);
    expect((await answer([child(FEED)])).partial).toBeUndefined();
    expect(await answer([child(UNLISTED)])).toEqual({ events: [], partial: "unavailable" });
    expect(await answer([])).toEqual({ events: [] });
    // An own feed the host did not accept, and a source the deployment left out, are as before.
    expect(await answer([closure("y", { source: UNLISTED })])).toEqual({ events: [] });
    expect(await answer([sent], [UNLISTED])).toEqual({ events: [] });
  });

  it("fails a complete routing read", async () => {
    const { provider } = road({ routing: [closure("own"), sent] });
    await expect(provider.getRoutingEvents?.(BBOX)).rejects.toThrow(/Incomplete/);
  });

  it("leaves a gap in hazards, places and vehicles", async () => {
    const answering = (records: Rec[]) =>
      connectedClient(
        { url: BASE_URL },
        null,
        fakeHttpClient(() => ({ records, latest: {}, offers: {}, next: null })),
      );
    const sources = listed(FEED);
    const from = (sourceId: string, peer: boolean): Rec => ({
      id: `oc:feature:${sourceId}:1`,
      provenance: { origin: "feed", sourceId, ...(peer ? { originChain: RECEIPT } : {}) },
    });
    for (const [records, partial] of [
      [[from(UNLISTED, true)], "unavailable"],
      [[from(UNLISTED, false)], undefined],
      [[], undefined],
    ] as const) {
      const client = answering([...records]);
      const hazards = createHazardsProvider(client, sources);
      const answers = [
        await hazards.getAlerts(BBOX),
        await hazards.getNaturalHazards(BBOX, { types: ["earthquake"] }),
        await createParkingSiteProvider(client, sources).searchSites(BBOX),
        await createServiceVehicleProvider(client, sources).searchVehicles(BBOX),
      ];
      expect(answers.map((answer) => answer.partial)).toEqual(Array(4).fill(partial));
    }
    const left = createHazardsProvider(answering([from(UNLISTED, true)]), sources);
    expect(await left.getAlerts(BBOX, { excludedSourceIds: [UNLISTED] })).toEqual({ alerts: [] });
  });
});
