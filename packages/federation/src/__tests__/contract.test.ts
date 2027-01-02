import { SecretsKey } from "@openconditions/core/server";
import { RECORD_CLASSES } from "@openconditions/model";
import { describe, expect, it } from "vitest";
import { boxStanding, meetsArea } from "../contract/area.js";
import {
  answersNames,
  ChecksAnswer,
  CONTRACT_MESSAGES,
  CurrentPage,
  CurrentRequest,
  contractSchemas,
  Interval,
  type PublishedRecord,
  projectRecord,
  Selection,
  selectionHash,
} from "../contract/index.js";
import { openToken, sealToken } from "../contract/token.js";

const point = (lon: number, lat: number) => ({ type: "Point", coordinates: [lon, lat] });

describe("a selection", () => {
  const readings = {
    source: "nl-ndw-flow",
    coverage: { observation: "current" },
    properties: ["traffic.speed", "traffic.flow", "traffic.speed"],
  };

  it("has one name however it is written", () => {
    const one = Selection.parse(readings);
    const other = Selection.parse({
      properties: ["traffic.flow", "traffic.speed"],
      coverage: { observation: "current" },
      source: "nl-ndw-flow",
    });
    expect(one.properties).toEqual(["traffic.flow", "traffic.speed"]);
    expect(selectionHash(one)).toBe(selectionHash(other));
    expect(selectionHash({ ...one, area: [4, 52, 5, 53] })).not.toBe(selectionHash(one));
  });

  it.each([
    ["observations without properties", { ...readings, properties: undefined }],
    ["properties without observations", { ...readings, coverage: { situation: "events" } }],
    ["no class", { source: "x", coverage: {} }],
    ["a class nobody promised anything of", { source: "x", coverage: { situation: true } }],
    ["a flat area", { source: "x", coverage: { offer: "current" }, area: [4, 52, 5, 52] }],
    [
      "a field it does not know",
      { source: "x", coverage: { offer: "current" }, domains: ["roads"] },
    ],
  ])("refuses %s", (_what, value) => {
    expect(Selection.safeParse(value).success).toBe(false);
  });
});

describe("an area", () => {
  const box: [number, number, number, number] = [4, 52, 5, 53];

  it.each([
    ["a point on its edge", point(5, 52.5), true],
    ["a point beside it", point(5.0001, 52.5), false],
    [
      "a line across it",
      {
        type: "LineString",
        coordinates: [
          [3, 52.5],
          [6, 52.6],
        ],
      },
      true,
    ],
    [
      "a line around its corner",
      {
        type: "LineString",
        coordinates: [
          [3.9, 51],
          [3.9, 53.5],
          [6, 53.5],
        ],
      },
      false,
    ],
    [
      "a line touching its corner",
      {
        type: "LineString",
        coordinates: [
          [3, 52],
          [5, 54],
        ],
      },
      true,
    ],
    [
      "a polygon that holds it",
      {
        type: "Polygon",
        coordinates: [
          [
            [0, 50],
            [9, 50],
            [9, 55],
            [0, 55],
            [0, 50],
          ],
        ],
      },
      true,
    ],
    [
      "a polygon whose hole holds it",
      {
        type: "Polygon",
        coordinates: [
          [
            [0, 50],
            [9, 50],
            [9, 55],
            [0, 55],
            [0, 50],
          ],
          [
            [3, 51],
            [3, 54],
            [6, 54],
            [6, 51],
            [3, 51],
          ],
        ],
      },
      false,
    ],
    [
      "one of many points",
      {
        type: "MultiPoint",
        coordinates: [
          [0, 0],
          [4.5, 52.5],
        ],
      },
      true,
    ],
    [
      "a member of a collection",
      { type: "GeometryCollection", geometries: [point(0, 0), point(4.5, 52.5)] },
      true,
    ],
    ["nothing", null, false],
  ])("is met or not by %s", (_what, geometry, met) => {
    expect(meetsArea(geometry, box)).toBe(met);
  });

  it("goes over the antimeridian", () => {
    const fiji: [number, number, number, number] = [177, -20, -178, -15];
    expect(meetsArea(point(179.5, -17), fiji)).toBe(true);
    expect(meetsArea(point(-179.5, -17), fiji)).toBe(true);
    expect(meetsArea(point(0, -17), fiji)).toBe(false);
    // The box around a shape split there spans the world and proves nothing.
    expect(boxStanding([-180, -18, 180, -16], fiji)).toBe("unclear");
    expect(boxStanding([178, -18, 179, -16], fiji)).toBe("within");
    expect(boxStanding([10, -18, 20, -16], fiji)).toBe("apart");
  });
});

describe("what a grant shows of a record", () => {
  const selection = Selection.parse({
    source: "s",
    coverage: { situation: "events" },
    area: [4, 52, 5, 53],
  });
  const record = (over: Record<string, unknown> = {}, provenance: Record<string, unknown> = {}) =>
    ({
      id: "oc:situation:s:1",
      class: "situation",
      kind: "incident",
      location: { geometry: point(4.5, 52.5) },
      extras: { note: "x" },
      provenance: {
        origin: "feed",
        sourceId: "s",
        accessMode: "bulk",
        attribution: { license: "CC0-1.0" },
        privacy: { class: "authoritative" },
        ...provenance,
      },
      ...over,
    }) as unknown as PublishedRecord;
  const shown = (r: PublishedRecord, federateExtras = false) =>
    projectRecord(r, selection, { federateExtras });

  it("carries extras only where its source passes them on", () => {
    expect(shown(record())).not.toHaveProperty("extras");
    expect(shown(record(), true)).toHaveProperty("extras");
  });

  it.each([
    ["an ended record", record({ tombstone: { reason: "withdrawn" } })],
    ["another source's", record({}, { sourceId: "t" })],
    ["another class", record({ class: "offer" })],
    ["one outside the area", record({ location: { geometry: point(6, 52.5) } })],
    ["one without a place", record({ location: { geometry: null } })],
    [
      "one it was given itself",
      record({}, { originChain: [{ instanceId: "x", receivedAt: "y" }] }),
    ],
    ["an on-demand answer", record({}, { accessMode: "on_demand" })],
    [
      "one that may not be passed on",
      record({}, { attribution: { license: "LicenseRef-Proprietary" } }),
    ],
    ["an unweighed crowd report", record({}, { origin: "crowd" })],
    ["a withdrawn crowd report", record({ evidence: { state: "negated" } }, { origin: "crowd" })],
    [
      "a crowd report too weak",
      record({ evidence: { state: "self_reported" } }, { origin: "crowd" }),
    ],
  ])("shows nothing of %s", (_what, r) => {
    expect(shown(r)).toBeUndefined();
  });

  it("shows a crowd report once corroborated, without who reported it", () => {
    const report = record(
      { evidence: { state: "corroborated" } },
      { origin: "crowd", reporter: { keyId: "secret" } },
    );
    expect(JSON.stringify(shown(report))).not.toContain("secret");
  });
});

describe("a walk's token", () => {
  const key = SecretsKey.parse("ab".repeat(32));
  const binding = {
    grant: "0b7d9a52-5a1e-4a3c-9a55-2f1d7c1f6b11",
    generation: 1,
    epoch: "6f0e9a8c-7d1f-4f0e-8a93-0f2b7d3f9c10",
    selectionHash: "00",
  };
  const base = {
    version: 7,
    fence: { situation: 123456 },
    at: "2026-10-01T10:00:00.000Z",
    boundary: null,
    empty: false,
  };

  it("comes back as it was given, and says nothing", () => {
    const token = sealToken(key, "base", binding, base);
    expect(openToken(key, "base", binding, token)).toEqual(base);
    expect(Buffer.from(token, "base64url").toString("latin1")).not.toContain("123456");
    expect(sealToken(key, "base", binding, base)).not.toBe(token);
  });

  it.each([
    ["grant", { grant: "7a1f1d3e-3b42-4f3a-8b0f-6a1a0f0f0c55" }],
    ["generation", { generation: 2 }],
    ["epoch", { epoch: "7a1f1d3e-3b42-4f3a-8b0f-6a1a0f0f0c55" }],
    ["selection", { selectionHash: "01" }],
  ])("opens for no other %s", (_what, over) => {
    const token = sealToken(key, "base", binding, base);
    expect(openToken(key, "base", { ...binding, ...over }, token)).toBeUndefined();
  });

  it("opens as nothing else, nor once altered", () => {
    const token = sealToken(key, "base", binding, base);
    expect(openToken(key, "next", binding, token)).toBeUndefined();
    expect(openToken(key, "base", binding, `${token.slice(0, -2)}AA`)).toBeUndefined();
    expect(openToken(key, "base", binding, "x")).toBeUndefined();
  });
});

describe("the positions a changes interval answers for", () => {
  const renewal = (...at: number[]) => ({ at, expiresAt: null });
  const item = (at: number) => ({ at, version: 1, record: {} });
  const accepts = (over: object) =>
    Interval.safeParse({
      class: "situation",
      after: 5,
      through: 10,
      mode: "changes",
      items: [],
      ...over,
    }).success;

  it("allows all three kinds of statement, including the last position", () => {
    expect(accepts({ items: [item(6)], ends: [8], renewals: [renewal(7, 10)] })).toBe(true);
  });

  it.each([
    { ends: [5] },
    { ends: [11] },
    { renewals: [renewal(5)] },
    { renewals: [renewal(11)] },
    { ends: [6, 6] },
    { renewals: [renewal(6), renewal(6)] },
    { items: [item(8), item(7)] },
    { items: [item(6)], ends: [6] },
    { items: [item(6)], renewals: [renewal(6)] },
    { ends: [6], renewals: [renewal(6)] },
  ])("rejects positions outside the interval or answered twice, %j", (over) => {
    expect(accepts(over)).toBe(false);
  });
});

it("a page either goes on or ends, and a whole interval states records only", () => {
  const page = {
    type: "CurrentPage",
    protocol: "0.4",
    origin: "a.example.org",
    audience: "b.example.org",
    grant: "0b7d9a52-5a1e-4a3c-9a55-2f1d7c1f6b11",
    generation: 1,
    epoch: "6f0e9a8c-7d1f-4f0e-8a93-0f2b7d3f9c10",
    source: "s",
    walk: "7a1f1d3e-3b42-4f3a-8b0f-6a1a0f0f0c55",
    page: 1,
    baseVersion: null,
    startVersion: 1,
    version: 1,
    at: "2026-10-01T10:00:00.000Z",
    history: { epoch: "6f0e9a8c-7d1f-4f0e-8a93-0f2b7d3f9c11", startedAt: "2026-09-01T10:00:00Z" },
    evidence: null,
    intervals: [],
  };
  expect(CurrentPage.safeParse(page).success).toBe(false);
  expect(CurrentPage.safeParse({ ...page, next: "abc" }).success).toBe(true);
  const place = { class: "situation", at: 7 };
  const named = { ...place, version: 1, record: {} };
  const answers = (over: object) =>
    CurrentPage.safeParse({ ...page, next: "abc", ...over }).success;
  expect(answers({ bodies: [named] })).toBe(true);
  expect(answers({ bodies: [{ ...named, version: 2 }] })).toBe(false);
  expect(answers({ bodies: [named], gone: [place] })).toBe(false);
  expect(answers({ gone: [place], withheld: [place] })).toBe(false);
  const request = CurrentRequest.parse({
    type: "CurrentRequest",
    protocol: page.protocol,
    origin: page.origin,
    audience: page.audience,
    grant: page.grant,
    generation: page.generation,
    epoch: page.epoch,
    walk: page.walk,
    page: page.page,
    bodies: [place],
  });
  const reply = (over: object) => CurrentPage.parse({ ...page, next: "abc", ...over });
  expect(answersNames(request, reply({ bodies: [named] }))).toBe(true);
  expect(answersNames(request, reply({ gone: [place] }))).toBe(true);
  expect(answersNames(request, reply({ withheld: [place] }))).toBe(true);
  expect(answersNames(request, reply({}))).toBe(false);
  expect(answersNames(request, reply({ gone: [place, { ...place, at: 8 }] }))).toBe(false);
  expect(answersNames(request, reply({ bodies: [named], withheld: [{ ...place, at: 8 }] }))).toBe(
    false,
  );
  const interval = { class: "situation", after: 0, through: 9, mode: "whole", items: [] };
  const ending = (i: object) =>
    CurrentPage.safeParse({ ...page, next: "abc", intervals: [i] }).success;
  expect(ending(interval)).toBe(true);
  expect(ending({ ...interval, ends: [3] })).toBe(false);
  expect(ending({ ...interval, mode: "changes", ends: [3] })).toBe(true);
});

it("a request names no more records than a page answers for, whatever their classes", () => {
  const request = (bodies: unknown) => ({
    type: "CurrentRequest",
    protocol: "0.4",
    origin: "a.example.org",
    audience: "b.example.org",
    grant: "0b7d9a52-5a1e-4a3c-9a55-2f1d7c1f6b11",
    generation: 1,
    epoch: "6f0e9a8c-7d1f-4f0e-8a93-0f2b7d3f9c10",
    walk: "7a1f1d3e-3b42-4f3a-8b0f-6a1a0f0f0c55",
    page: 1,
    bodies,
  });
  const named = (n: number) =>
    Array.from({ length: n }, (_, at) => ({ class: RECORD_CLASSES[at % 4], at }));
  const accepts = (n: number) => CurrentRequest.safeParse(request(named(n))).success;
  expect([0, 1, 200, 201].map(accepts)).toEqual([false, true, true, false]);
  // The published schema says so too, so an implementation that only has that refuses the same.
  const schema = contractSchemas().get("CurrentRequest") as { properties: { bodies: object } };
  expect(schema.properties.bodies).toMatchObject({ minItems: 1, maxItems: 200 });
});

it("rejects checks that give two decisions about the same grant", () => {
  const grant = "3865d556-48fd-46db-83a8-84622a61ddda";
  const first = { grant, status: "changed", events: false, controls: false };
  const checkedAt = "2026-10-01T10:00:00Z";
  expect(
    ChecksAnswer.safeParse({
      type: "ChecksAnswer",
      protocol: "0.4",
      origin: "a.example.org",
      audience: "b.example.org",
      history: { epoch: grant, startedAt: checkedAt },
      checkedAt,
      results: [first, { ...first, status: "ended", reason: "withdrawn" }],
    }).success,
  ).toBe(false);
});

describe("a reason a later publisher may give", () => {
  const id = "3865d556-48fd-46db-83a8-84622a61ddda";
  const at = "2026-10-01T10:00:00Z";
  const head = {
    protocol: "0.4",
    origin: "a.example.org",
    audience: "b.example.org",
    history: { epoch: id, startedAt: at },
  };
  const place = { version: 7, ordinal: 1 };
  const messages = (reason: string) => [
    {
      type: "ChecksAnswer",
      ...head,
      checkedAt: at,
      results: [
        { grant: id, status: "ended", reason, controls: false, events: false },
        {
          grant: "3865d556-48fd-46db-83a8-84622a61dddb",
          status: "changed",
          controls: false,
          events: false,
        },
      ],
    },
    { type: "GrantRefusal", ...head, grant: id, status: "stale", reason },
    {
      type: "GrantsAnswer",
      ...head,
      budget: { pages: 1, walks: 1 },
      results: [{ refused: reason, detail: "" }],
    },
    {
      type: "EventsPage",
      ...head,
      grant: id,
      generation: 1,
      epoch: id,
      source: "nl-ndw-events",
      after: null,
      through: place,
      events: [
        {
          at: place,
          class: "situation",
          position: 1,
          id: "oc:situation:nl-ndw-events:x",
          revision: 1,
          journalledAt: at,
          operation: "delete",
          reason,
        },
      ],
      gaps: [{ reason, after: { version: 0, ordinal: 0 }, through: place }],
      more: false,
    },
  ];
  const accepted = (reason: string) =>
    messages(reason).map(
      (message) =>
        CONTRACT_MESSAGES[message.type as keyof typeof CONTRACT_MESSAGES].safeParse(message)
          .success,
    );

  it("leaves the rest of the answer readable", () => {
    expect(accepted("moved_elsewhere")).toEqual([true, true, true, true]);
  });

  it.each(["", "Not a code", "x".repeat(65)])("is a short code, and not %j", (reason) => {
    expect(accepted(reason)).toEqual([false, false, false, false]);
  });

  it("does not stretch to a status, which says what to do", () => {
    const [answer] = messages("denied") as Record<string, unknown>[];
    const [first] = answer!["results"] as object[];
    const moved = { ...answer, results: [{ ...first, status: "moved" }] };
    expect(CONTRACT_MESSAGES.ChecksAnswer.safeParse(moved).success).toBe(false);
  });
});
