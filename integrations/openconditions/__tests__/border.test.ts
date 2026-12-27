import type { BBox } from "@openmapx/integration-sdk/geo";
import {
  createMockIntegrationContext,
  type FakeHttpRequest,
  fakeHttpClient,
} from "@openmapx/integration-sdk/testing";
import { describe, expect, test } from "vitest";
import { recordToBorderCrossing } from "../src/backend/border/map.js";
import { createBorderCrossingProvider } from "../src/backend/border/provider.js";
import { type LatestReading, rec } from "../src/backend/features/record.js";
import { setup } from "../src/backend/index.js";
import type { LiveSources } from "../src/backend/sources.js";
import stringsDe from "../strings/de.json" with { type: "json" };
import stringsEn from "../strings/en.json" with { type: "json" };
import featuresResponse from "./fixtures/features-border.json" with { type: "json" };
import { connectedClient, found, nth } from "./support.js";

/*
 * `features-border.json` is the `GET /features?kind=border_crossing&canonical=1&expand=components,latest`
 * answer for five crossings, built from OpenConditions' own CBP and CBSA parsers and its canonical
 * view; see fixtures/README.md.
 */

type Rec = Record<string, unknown>;

const BASE_URL = "http://openconditions.test:4100";
const BBOX: BBox = [-110, 31, -67, 49.5];
/** Seven minutes after CBP's page. */
const NOW = new Date("2026-10-14T23:45:00Z");
const CBP = "us-cbp-waits";
const CBSA = "ca-cbsa-waits";

type Body = { records: Rec[]; latest: Record<string, LatestReading[]> };
const body = () => structuredClone(featuresResponse) as unknown as Body;
const named = (answer: Body, name: string) =>
  found(
    answer.records.find((r) => JSON.stringify(r.name).includes(`"${name}"`)),
    name,
  );

const EVERY_SOURCE: LiveSources = {
  ready: true,
  has: () => true,
  link: () => undefined,
  crowd: () => undefined,
  noticeOf: () => undefined,
  fireSources: () => [],
};

function providerWith(answer: unknown, sources: LiveSources = EVERY_SOURCE) {
  const http = fakeHttpClient((req: FakeHttpRequest) =>
    req.url === `${BASE_URL}/features` ? answer : undefined,
  );
  const client = connectedClient({ url: BASE_URL }, null, http);
  return { http, provider: createBorderCrossingProvider(client, sources, { now: () => NOW }) };
}

function crossing(name: string, excluded?: (id: string) => boolean, now = NOW) {
  const answer = body();
  const record = named(answer, name);
  return recordToBorderCrossing(
    record,
    found(answer.latest[String(record.id)], "the crossing's readings"),
    excluded,
    undefined,
    now,
  );
}

describe("border-crossings-openconditions", () => {
  test("reads the canonical border crossings with every queue's wait", async () => {
    const { http, provider } = providerWith(body());
    const { crossings, partial } = await provider.searchCrossings(BBOX);

    expect(http.calls[0]?.options?.params).toMatchObject({
      bbox: BBOX.join(","),
      kind: "border_crossing",
      canonical: 1,
      expand: "components,latest",
    });
    expect(partial).toBeUndefined();
    expect(crossings.map((c) => c.name).sort()).toEqual([
      "Calais: Milltown",
      "Douglas (Raul Hector Castro)",
      "Emerson",
      "Peace Bridge",
      "Thousand Islands Bridge",
    ]);
  });

  test("keeps the CBSA office id when a crossing loses another agency's member", async () => {
    const answer = body();
    const peace = named(answer, "Peace Bridge");
    const old = String(peace.id);
    const id = "oc:feature:ca-cbsa-waits:peace-bridge";
    const { provider } = providerWith(answer);
    const { crossings } = await provider.searchCrossings(BBOX);
    expect(crossings.find((c) => c.name === "Peace Bridge")?.id).toBe(id);
    expect(crossings.find((c) => c.name === "Emerson")?.id).toBe(
      "oc:feature:ca-cbsa-waits:emerson",
    );
    expect(crossings.find((c) => c.name === "Thousand Islands Bridge")?.id).toBe(
      "oc:feature:ca-cbsa-waits:thousand-islands-bridge",
    );
    await expect(provider.getCrossing(old)).resolves.toMatchObject({
      id: old,
      name: "Peace Bridge",
    });

    peace.id = "oc:feature:conditions.example:relinked";
    answer.latest[String(peace.id)] = found(answer.latest[old]);
    delete answer.latest[old];
    const provenance = rec(peace.provenance);
    provenance.derivedFrom = { records: [{ id }] };
    provenance.mergedSources = [];
    await expect(provider.getCrossing(id)).resolves.toMatchObject({
      id,
      name: "Peace Bridge",
      sources: [CBSA],
    });
    expect(recordToBorderCrossing(peace, [])?.id).toBe(id);
    provenance.recordId = "Different office";
    expect(recordToBorderCrossing(peace, [])?.id).toBe(peace.id);
  });

  test("one crossing both agencies publish carries both directions and both credits", () => {
    const peace = found(crossing("Peace Bridge"));
    expect(peace).toMatchObject({
      coordinates: [-78.9056, 42.9069],
      countries: ["CA", "US"],
      location: "Fort Erie, ON/Buffalo, NY",
      open: "open",
      sources: [CBSA, CBP],
    });
    expect(peace.queues.map((q) => [q.key, q.from, q.to, q.status, q.waitMinutes])).toEqual([
      ["commercial", "US", "CA", "delay", 11],
      ["passenger", "US", "CA", "delay", 2],
      [`${CBP}/commercial/standard`, "CA", "US", "no_delay", 6],
      [`${CBP}/passenger/standard`, "CA", "US", "no_delay", 4],
      [`${CBP}/passenger/trusted_traveller`, "CA", "US", "no_delay", 0],
      [`${CBP}/passenger/ready_lane`, "CA", "US", "closed", undefined],
    ]);
    expect(peace.queues[3]).toMatchObject({
      mode: "passenger",
      program: "standard",
      lanesOpen: 1,
      updatedAt: "2026-10-14T23:27:00Z",
      stale: false,
    });
    expect(peace.attributions.map((a) => [a.sourceId, a.name])).toEqual([
      [CBSA, "CBSA border wait times"],
      [CBP, "CBP border wait times"],
    ]);
  });

  test("an excluded agency takes its queues, its status and its credit with it", () => {
    const peace = found(crossing("Peace Bridge", (id) => id === CBP));
    expect(peace.queues.map((q) => q.key)).toEqual(["commercial", "passenger"]);
    expect(peace.open).toBeUndefined();
    expect(peace.sources).toEqual([CBSA]);
    // The survivor's agency excluded, the crossing is not shown.
    expect(crossing("Peace Bridge", (id) => id === CBSA)).toBeNull();
  });

  test("a wait older than two hours is stale, and a closed crossing says so", () => {
    const islands = found(crossing("Thousand Islands Bridge"));
    const intoUs = islands.queues.find((q) => q.key === `${CBP}/passenger/standard`);
    expect(intoUs).toMatchObject({ status: "no_delay", waitMinutes: 0, stale: true });
    expect(crossing("Calais: Milltown")).toMatchObject({
      open: "closed",
      openingHours: "08:00-16:00",
      queues: [{ key: "passenger/standard", status: "closed", stale: false }],
    });
    expect(crossing("Douglas (Raul Hector Castro)")).toMatchObject({
      countries: ["MX", "US"],
      openingHours: "24/7",
    });
  });

  test("a crossing closed for months is closed while the status's validity lasts", () => {
    const answer = body();
    const record = named(answer, "Calais: Milltown");
    const readings = found(answer.latest[String(record.id)]).map((r) =>
      r.property === "facility.open_status"
        ? {
            ...r,
            phenomenonTime: { instant: "2026-03-02T12:00:00Z" },
            validUntil: "2026-10-15T00:08:05Z",
          }
        : r,
    );
    expect(recordToBorderCrossing(record, readings, undefined, undefined, NOW)?.open).toBe(
      "closed",
    );
    const unbounded = readings.map((r) => {
      if (r.property !== "facility.open_status") return r;
      const { validUntil: _validUntil, ...rest } = r;
      return rest;
    });
    expect(recordToBorderCrossing(record, unbounded, undefined, undefined, NOW)).not.toHaveProperty(
      "open",
    );
  });

  test("a status past its validity states nothing", () => {
    const later = found(crossing("Peace Bridge", undefined, new Date("2026-10-15T02:00:00Z")));
    expect(later.open).toBeUndefined();
    expect(later.queues).toHaveLength(6);
    expect(later.queues.every((q) => q.stale)).toBe(true);
  });

  test("takes a crossing's hours from a member when the survivor states none", async () => {
    // CBSA survives the Peace Bridge cluster and states no hours; CBP's member states them.
    const perSource = {
      records: [
        {
          id: `oc:feature:${CBP}:090101`,
          kind: "border_crossing",
          provenance: { sourceId: CBP },
          openingHours: { osm: "24/7", twentyFourSeven: true, timezone: "America/New_York" },
        },
      ],
      next: null,
    };
    const http = fakeHttpClient((req: FakeHttpRequest) =>
      req.url === `${BASE_URL}/features`
        ? req.options?.params?.canonical === 0
          ? perSource
          : body()
        : undefined,
    );
    const client = connectedClient({ url: BASE_URL }, null, http);
    const provider = createBorderCrossingProvider(client, EVERY_SOURCE, { now: () => NOW });

    const { crossings } = await provider.searchCrossings(BBOX);
    const peace = found(crossings.find((c) => c.name === "Peace Bridge"));
    expect(peace.openingHours).toBe("24/7");
    // Calais states its own hours and keeps them.
    expect(crossings.find((c) => c.name === "Calais: Milltown")?.openingHours).toBe("08:00-16:00");

    await expect(provider.getCrossing(peace.id)).resolves.toMatchObject({ openingHours: "24/7" });
    const withoutCbp = await provider.searchCrossings(BBOX, { excludedSourceIds: [CBP] });
    expect(withoutCbp.crossings.find((c) => c.name === "Peace Bridge")).not.toHaveProperty(
      "openingHours",
    );
  });

  test.each([
    { cursors: ["a", "a"], hours: "24/7" },
    { cursors: ["a", "b", "a"], hours: "08:00-16:00" },
  ])(
    "keeps the last member hours before a cursor repeats in $cursors",
    async ({ cursors, hours }) => {
      const member = { id: `oc:feature:${CBP}:090101`, provenance: { sourceId: CBP } };
      let page = 0;
      const http = fakeHttpClient((req: FakeHttpRequest) => {
        if (req.url !== `${BASE_URL}/features`) return undefined;
        if (req.options?.params?.canonical !== 0) return body();
        const osm = ["24/7", "08:00-16:00", "10:00-14:00"][page];
        return { records: [{ ...member, openingHours: { osm } }], next: cursors[page++] ?? null };
      });
      const client = connectedClient({ url: BASE_URL }, null, http);
      const provider = createBorderCrossingProvider(client, EVERY_SOURCE, { now: () => NOW });

      const { crossings, partial } = await provider.searchCrossings(BBOX);
      expect(crossings).toHaveLength(5);
      expect(crossings.find((c) => c.name === "Peace Bridge")?.openingHours).toBe(hours);
      expect(partial).toBeUndefined();
      expect(http.calls.filter((c) => c.options?.params?.canonical === 0)).toHaveLength(
        cursors.length,
      );
    },
  );

  test("a crossing's detail finds a member up to the linking distance away", async () => {
    // The CBP member stands 1.5 km north of the CBSA survivor the crossing is placed at.
    const memberAt: readonly [lon: number, lat: number] = [-78.9056, 42.9204];
    const member = {
      id: `oc:feature:${CBP}:090101`,
      kind: "border_crossing",
      location: { geometry: { type: "Point", coordinates: memberAt } },
      provenance: { sourceId: CBP },
      openingHours: { osm: "24/7" },
    };
    const http = fakeHttpClient((req: FakeHttpRequest) => {
      if (req.url !== `${BASE_URL}/features`) return undefined;
      if (req.options?.params?.canonical !== 0) return body();
      const bbox = String(req.options.params.bbox).split(",").map(Number);
      const [w, s, e, n] = [nth(bbox, 0), nth(bbox, 1), nth(bbox, 2), nth(bbox, 3)];
      const [lon, lat] = memberAt;
      const inside = lon >= w && lon <= e && lat >= s && lat <= n;
      return { records: inside ? [member] : [], next: null };
    });
    const client = connectedClient({ url: BASE_URL }, null, http);
    const provider = createBorderCrossingProvider(client, EVERY_SOURCE, { now: () => NOW });

    // A view ending just south of the member still reaches it.
    const { crossings } = await provider.searchCrossings([-79, 42.85, -78.8, 42.915]);
    const peace = found(crossings.find((c) => c.name === "Peace Bridge"));
    expect(peace.openingHours).toBe("24/7");
    await expect(provider.getCrossing(peace.id)).resolves.toMatchObject({ openingHours: "24/7" });
  });

  test("reads the members only when a merged crossing lacks hours", async () => {
    const answer = body();
    const single = (r: Rec) =>
      ((rec(r.provenance).derivedFrom as Rec | undefined)?.records as unknown[] | undefined)
        ?.length === 1;
    const answerOfSingles = {
      ...answer,
      records: answer.records.filter(single),
    };
    const http = fakeHttpClient((req: FakeHttpRequest) =>
      req.url === `${BASE_URL}/features` ? answerOfSingles : undefined,
    );
    const client = connectedClient({ url: BASE_URL }, null, http);
    const provider = createBorderCrossingProvider(client, EVERY_SOURCE, { now: () => NOW });
    const { crossings } = await provider.searchCrossings(BBOX);
    expect(crossings.map((c) => c.name).sort()).toEqual([
      "Calais: Milltown",
      "Douglas (Raul Hector Castro)",
      "Emerson",
    ]);
    expect(http.calls.filter((c) => c.options?.params?.canonical === 0)).toEqual([]);
  });

  test("a failed read of the members costs the hours, not the crossings", async () => {
    const http = fakeHttpClient((req: FakeHttpRequest) => {
      if (req.url !== `${BASE_URL}/features`) return undefined;
      if (req.options?.params?.canonical === 0) throw new Error("timeout");
      return body();
    });
    const client = connectedClient({ url: BASE_URL }, null, http);
    const provider = createBorderCrossingProvider(client, EVERY_SOURCE, { now: () => NOW });
    const { crossings } = await provider.searchCrossings(BBOX);
    expect(crossings).toHaveLength(5);
  });

  test("serves nothing until the source list arrives, and nothing of a source it does not list", async () => {
    const waiting = providerWith(body(), { ...EVERY_SOURCE, ready: false });
    await expect(waiting.provider.searchCrossings(BBOX)).resolves.toEqual({
      crossings: [],
      partial: "unavailable",
    });
    await expect(waiting.provider.getCrossing("x")).resolves.toBeNull();
    const unlisted = providerWith(body(), { ...EVERY_SOURCE, has: () => false });
    await expect(unlisted.provider.searchCrossings(BBOX)).resolves.toEqual({ crossings: [] });
  });

  test("setup registers the border-crossings provider; none without a resolved ingest service", async () => {
    const ctx = createMockIntegrationContext({
      id: "openconditions",
      requiredServices: { "openconditions-ingest": BASE_URL },
    });
    await setup(ctx);
    expect(ctx.registered.borderCrossings.map((p) => p.id)).toEqual([
      "border-crossings-openconditions",
    ]);

    const bare = createMockIntegrationContext({ id: "openconditions" });
    await setup(bare);
    expect(bare.registered.borderCrossings).toEqual([]);
  });

  test("the data-flow disclosure names what crossings send and receive", () => {
    for (const strings of [stringsEn, stringsDe]) {
      const domain = strings.dataSources["domain:border-crossings"];
      expect(domain.purpose).toBeTruthy();
      expect(domain.dataSent).toBeTruthy();
      expect(domain.dataReceived).toBeTruthy();
    }
  });
});
