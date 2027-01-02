import { readFileSync } from "node:fs";
import { effectStateOnlyAt, situationEffects, type Validity } from "@openconditions/model";
import { describe, expect, it } from "vitest";
import { roadsReaders } from "./helpers/readers.js";
import { roadFeed } from "./helpers/road-feed.js";

const feed = roadFeed({
  id: "us-ca-caltrans-d04-events",
  format: "caltrans-lcs",
  caltransDistrict: 4,
  snapshot: { completeness: "complete", recordsPath: "data" },
});
const at = "2026-07-31T12:05:00.000Z";
const row = () =>
  JSON.parse(readFileSync(new URL("./fixtures/caltrans-lcs/d04.json", import.meta.url), "utf8"))
    .data[0].lcs;
function parse(rows: unknown[], fetchedAt = at) {
  return roadsReaders["caltrans-lcs"]!.parse(
    feed,
    { main: [Buffer.from(JSON.stringify({ data: rows.map((lcs) => ({ lcs })) }))] },
    { fetchedAt, cadenceSec: 300, reference: {} },
  );
}

describe("Caltrans LCS", () => {
  it("uses the publisher index and endpoints, and keeps approved work planned past its start", () => {
    const r = row();
    const out = parse([r, r], "2026-07-31T12:11:00Z");
    expect(out.records).toMatchObject({ inputCount: 2, accepted: 1, duplicates: 1 });
    expect(out.situations).toMatchObject([
      {
        id: `oc:situation:${feed.id}:${r.index}`,
        kind: "closure",
        subtype: "ramp",
        temporality: "scheduled",
        validity: {
          status: "planned",
          start: "2026-07-31T12:10:00.000Z",
          end: "2026-07-31T15:00:00.000Z",
        },
        location: {
          geometry: {
            type: "MultiPoint",
            coordinates: [
              [-122.4, 37.6],
              [-122.399, 37.602],
            ],
          },
          roads: [{ ref: "US-101", carriageway: "exit", to: "Example Avenue" }],
          direction: { compass: "N" },
        },
        effects: [{ kind: "closure", scope: "ramp", actionStatus: "approved" }],
        provenance: { recordId: r.index, sourceFormat: "caltrans-lcs" },
        freshness: { expiresAt: "2026-07-31T12:15:00.000Z" },
      },
    ]);
  });
  it("uses the actual start, even before the planned one, and ignores the open end sentinel", () => {
    const r = row();
    r.closure.code1097 = {
      isCode1097: "true",
      code1097Timestamp: { code1097Epoch: String(Date.parse("2026-07-31T11:57:00Z") / 1000) },
    };
    r.closure.facility = "On Ramp";
    r.closure.durationOfClosure = "Long Term";
    Object.assign(r.closure.closureTimestamp, {
      isClosureEndIndefinite: "true",
      closureEndEpoch: "32503708740",
      closureEndDate: "2999-12-31",
      closureEndTime: "23:59:00",
    });
    const [s] = parse([r]).situations;
    expect(s).toMatchObject({
      location: { roads: [{ carriageway: "entry" }] },
      effects: [{ scope: "ramp", actionStatus: "implemented" }],
      validity: { status: "active", start: "2026-07-31T11:57:00.000Z", startVerified: true },
    });
    expect(s?.["validity"]).not.toHaveProperty("end");
  });
  it("keeps overnight closures across the clock change but does not fill gaps in daily or intermittent work", () => {
    const r = row();
    const epoch = (date: string) => String(Date.parse(date) / 1000);
    const start = "2026-10-31T22:00:00-07:00";
    const inside = "2026-11-01T01:15:00-08:00";
    r.recordTimestamp.recordEpoch = epoch(inside);
    r.closure.code1097 = { isCode1097: "true", code1097Timestamp: { code1097Epoch: epoch(start) } };
    const window = r.closure.closureTimestamp;
    window.closureStartEpoch = epoch(start);
    const state = () => {
      const s = parse([r], inside).situations[0]!;
      return effectStateOnlyAt(
        situationEffects(s)[0]!,
        s["validity"] as Validity,
        new Date(inside),
      );
    };
    window.closureEndEpoch = epoch("2026-11-01T05:00:00-08:00");
    expect(state()).toBe("active");
    r.closure.durationOfClosure = "Intermittent";
    expect(state()).toBe("unknown");
    r.closure.durationOfClosure = "Standard";
    window.closureEndEpoch = epoch("2026-11-02T05:00:00-08:00");
    expect(state()).toBe("unknown");
  });
  it("distinguishes bidirectional road work, partial lanes and alternating traffic", () => {
    const r = row();
    r.location.begin.beginRoute = r.location.end.endRoute = "SR-17";
    r.location.travelFlowDirection = "North / South";
    const c = r.closure;
    c.facility = "Conventional Hwy";
    expect(parse([r]).situations[0]).toMatchObject({
      location: { roads: [{ ref: "CA-17" }], direction: { value: "both" } },
      effects: [{ scope: "road" }],
    });
    c.totalExistingLanes = "3";
    c.typeOfClosure = "Lane";
    c.lanesClosed = "1, 2";
    const effect = () => situationEffects(parse([r]).situations[0]!)[0];
    expect(effect()).toMatchObject({
      vehicleImpact: "some_lanes_closed",
      normalization: "complete",
    });
    c.totalExistingLanes = "3e0";
    expect(effect()).toMatchObject({ normalization: "partial" });
    c.totalExistingLanes = "3";
    for (const token of ["1, 1", "4", "1, 2, 3", "RShoulder", "1, Left HOV"]) {
      c.lanesClosed = token;
      expect(effect()).toMatchObject({ normalization: "partial" });
    }
    c.typeOfClosure = "One-Way Traffic";
    c.lanesClosed = "1";
    expect(effect()).toMatchObject({ vehicleImpact: "alternating_one_way" });
  });
  it("does not turn closures of special facilities or conflicting evidence into road blocks", () => {
    const r = row();
    for (const [facility, scope] of [
      ["HOV", "facility"],
      ["Surface Street", "facility"],
      ["Rest Area", "rest_area"],
    ] as const) {
      r.closure.facility = facility;
      expect(parse([r]).situations[0]).toMatchObject({
        effects: [{ scope, normalization: "partial" }],
      });
    }
    r.closure.facility = "Mainline";
    expect(parse([r]).situations[0]).toMatchObject({
      effects: [{ scope: "carriageway", normalization: "complete" }],
    });
    r.closure.lanesClosed = "1";
    expect(parse([r]).situations[0]).toMatchObject({ effects: [{ normalization: "partial" }] });
  });
  it("checks the direction at the highway end of a ramp and keeps unverifiable connectors off routes", () => {
    const r = row();
    r.location.begin.beginDirection = "South";
    r.location.end.endDirection = "North";
    const effect = () => situationEffects(parse([r]).situations[0]!)[0];
    expect(effect()).toMatchObject({ scope: "ramp", normalization: "partial" });
    r.closure.facility = "On Ramp";
    expect(effect()).toMatchObject({ scope: "ramp", normalization: "complete" });
    r.closure.facility = "Connector";
    r.location.begin.beginDirection = "North";
    expect(effect()).toMatchObject({ scope: "ramp", normalization: "partial" });
  });
  it("accounts for cancellation, completion and expiration before considering a closure", () => {
    const rows = [row(), row(), row()];
    rows[0].closure.code1022.isCode1022 = "true";
    rows[1].closure.code1098.isCode1098 = "true";
    rows[2].recordTimestamp.recordEpoch = String(Date.parse("2026-07-31T15:00:00Z") / 1000);
    expect(parse(rows.slice(0, 2).map((r, i) => ({ ...r, index: `r${i}` })))).toMatchObject({
      records: { terminal: 2 },
      situations: [],
    });
    expect(parse([rows[2]], "2026-07-31T15:00:00Z").records).toMatchObject({ terminal: 1 });
  });
  it("leaves a row that cannot be read as it was, and reads the others", () => {
    const good = { ...row(), index: "good" };
    const id = (index: string) => `oc:situation:${feed.id}:${index}`;
    const { index } = row();
    type Row = ReturnType<typeof row>;
    for (const [change, ids, settled = []] of [
      [(x: Row) => (x.closure.code1022.isCode1022 = "maybe"), [index]],
      [(x: Row) => (x.closure.closureTimestamp.closureEndEpoch = ""), [index]],
      [(x: Row) => (x.closure.closureTimestamp.closureEndEpoch = "1700000000"), [index]],
      [(x: Row) => (x.closure.code1097.isCode1097 = "true"), [index]],
      [(x: Row) => (x.location = { form: x.location }), [index]],
      [(x: Row) => (x.recordTimestamp = null), [index]],
      [(x: Row) => (x.index = ""), []],
      [(x: Row) => (x.index = "   "), []],
      // Done is done, whatever else of it cannot be read.
      [
        (x: Row) =>
          Object.assign(x, { location: null, closure: { code1098: { isCode1098: "true" } } }),
        [],
        [index],
      ],
    ] as [(x: Row) => unknown, string[], string[]?][]) {
      const bad = row();
      change(bad);
      const out = parse([bad, good]);
      expect(out.situations.map((s) => s["id"])).toEqual([id("good")]);
      if (settled.length > 0) {
        expect(out.unread).toBeUndefined();
        expect(out.records).toMatchObject({ terminal: 1, accepted: 1 });
        continue;
      }
      expect(out.unread).toMatchObject({
        entries: 1,
        ids: ids.map(id),
        unnamed: 1 - ids.length,
        // It lasts as long as the rows beside it.
        expiresAt: "2026-07-31T12:15:00.000Z",
      });
      expect(out.situationsComplete).toBe(true);
    }
  });
  it("fails closed on ambiguous identities, wrong district and stale data", () => {
    const r = row();
    expect(() =>
      parse([r, { ...row(), closure: { ...r.closure, facility: "Mainline" } }]),
    ).toThrow();
    for (const change of [
      (x: typeof r) => (x.location.begin.beginDistrict = "3"),
      // Nothing gives the time of the file.
      (x: typeof r) => (x.recordTimestamp.recordEpoch = "soon"),
    ]) {
      const bad = row();
      change(bad);
      expect(() => parse([bad])).toThrow();
    }
    const other = row();
    other.index = "r2";
    other.recordTimestamp.recordEpoch = String(Number(r.recordTimestamp.recordEpoch) + 300);
    expect(() => parse([r, other])).toThrow(/mixed generation/);
    expect(() => parse([r], "2026-07-31T12:15:00Z")).toThrow();
    expect(() => parse([r], "2026-07-31T11:00:00Z")).toThrow();
  });
  it("does not withdraw a district from a dateless empty file or invent a missing endpoint", () => {
    expect(parse([]).situationsComplete).toBe(false);
    const r = row();
    r.location.begin.beginLongitude = "";
    expect(parse([r])).toMatchObject({ records: { unlocatable: 1 }, situations: [] });
  });
});
