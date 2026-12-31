import { buildRegistry, kernelModule, sealRecord } from "@openconditions/model";
import { roadsModule } from "@openconditions/model-roads";
import { describe, expect, it } from "vitest";
import { parseDatexSituations, parseDatexSnapshot } from "../datex.js";
import {
  datexDocument,
  parseMeasured,
  DATEX_TEST_SOURCE as source,
} from "./helpers/datex-records.js";
import { parseEvents } from "./helpers/readers.js";
import { roadFeed } from "./helpers/road-feed.js";

const feed = roadFeed({ id: source.id, snapshot: { completeness: "complete" } });
const closure = (status: string, timeSpec?: string) =>
  datexDocument("v3", {
    recordClass: "RoadOrCarriagewayOrLaneManagement",
    body: `<:operatorActionStatus>${status}</:operatorActionStatus><:complianceOption>mandatory</:complianceOption>
    <:roadOrCarriagewayOrLaneManagementType>roadClosed</:roadOrCarriagewayOrLaneManagementType>`,
    timeSpec,
  });

describe("DATEX publication accounting", () => {
  const first = closure("implemented")
    .replace(/^<\?xml[^>]+>\s*/, "")
    .replace(/<sit:situationRecordVersionTime>.*?<\/sit:situationRecordVersionTime>/, "");
  const empty = first.replace(/<sit:situation id=[\s\S]*?<\/sit:situation>/, "");
  const second = first
    .replace('id="R1"', 'id="R2"')
    .replace('id="S1"', 'id="S2"')
    .replace("09:00:00Z", "09:30:00Z");
  const container = (...payloads: string[]) =>
    `<messageContainer>${payloads.join("")}</messageContainer>`;

  it.each([
    [empty, first],
    [first, empty],
  ])("counts an active record beside an empty publication in order %#", (a, b) => {
    const xml = container(a, b);
    const parsed = parseEvents(feed, [Buffer.from(xml)]);
    expect(parsed.records).toMatchObject({ inputCount: 1, accepted: 1 });
    expect(parsed.situations).toHaveLength(1);
    expect(parseDatexSituations(xml, source)).toHaveLength(1);
  });

  it("does not lose an empty record in a later payload", () => {
    const malformed = second.replace(
      /<sit:situationRecord [\s\S]*?<\/sit:situationRecord>/,
      "<sit:situationRecord/>",
    );
    const report = parseDatexSnapshot(container(first, malformed), source);
    expect(report.inputCount).toBe(2);
    expect(report.errors).toMatchObject([{ code: "missing_identity" }]);
  });

  it("uses each publication's own clock and grouping", () => {
    const report = parseDatexSnapshot(container(first, second), source);
    expect(report.errors).toEqual([]);
    expect(report.records.map((r) => [r.event?.situationId, r.event?.dataUpdatedAt])).toEqual([
      ["S1", "2026-09-18T09:00:00.000Z"],
      ["S2", "2026-09-18T09:30:00.000Z"],
    ]);
  });

  it.each([
    "<html><body>Unavailable</body></html>",
    '<payload type="ParkingTablePublication"/>',
    "<D2Payload><feedType>MeasuredDataPublication</feedType></D2Payload>",
  ])("rejects unrelated XML %s", (xml) => {
    expect(() => parseEvents(feed, [Buffer.from(xml)])).toThrow(/invalid_envelope/);
  });

  it.each([
    "<D2Payload><feedType>SituationPublication</feedType></D2Payload>",
    "<situationPublication/>",
    empty,
  ])("recognizes empty situation publication %#", (xml) => {
    expect(parseDatexSnapshot(xml, source)).toEqual({ inputCount: 0, records: [], errors: [] });
  });

  it("keeps a bare payloadPublication root with situation content", () => {
    const xml = datexDocument("v2", { recordClass: "Accident" });
    const bare = xml
      .slice(xml.indexOf("<payloadPublication"), xml.indexOf("</d2LogicalModel>"))
      .replace(
        'xsi:type="SituationPublication"',
        'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
      );
    expect(parseDatexSnapshot(bare, source)).toMatchObject({ inputCount: 1, errors: [] });
  });

  it("rejects equal-ranked contradictory closure effects in either partition order", () => {
    const implemented = Buffer.from(closure("implemented"));
    const rejected = Buffer.from(closure("rejected"));
    for (const pair of [
      [implemented, rejected],
      [rejected, implemented],
    ]) {
      expect(() => parseEvents(feed, pair)).toThrow(/snapshot version conflict/);
    }
    expect(parseEvents(feed, [implemented, implemented]).records).toMatchObject({
      duplicates: 1,
      accepted: 1,
    });
  });
});

describe("DATEX subsecond periods", () => {
  const registry = buildRegistry([kernelModule, roadsModule]);
  it.each(["001", "499", "500"])(
    "reports a 0.%s second period as inexact and still seals the situation",
    (fraction) => {
      const xml = closure(
        "implemented",
        `<:validPeriod><:startOfPeriod>2026-09-18T09:00:00Z</:startOfPeriod><:endOfPeriod>2026-09-18T09:00:00.${fraction}Z</:endOfPeriod></:validPeriod>`,
      );
      const [event] = parseDatexSituations(xml, source);
      expect(event?.situation?.effectIssues).toMatchObject([
        { code: "unsupported_schedule", sourceTokens: { subsecondBound: true } },
      ]);
      expect(event?.schedule).toBeUndefined();
      const [draft] = parseEvents(feed, [Buffer.from(xml)]).situations;
      expect(
        sealRecord(registry, draft!, {
          revision: 1,
          instanceId: "test.example",
          recordedAt: "2026-09-18T10:00:00.000Z",
        }),
      ).toMatchObject({ ok: true });
    },
  );
});

describe("DATEX restriction issues", () => {
  it.each([
    ["<:heightCharacteristic/>", "invalid_value"],
    [
      "<:heightCharacteristic><:comparisonOperator>lessThan</:comparisonOperator></:heightCharacteristic>",
      "unsupported_operator",
    ],
    [
      "<:heightCharacteristic><:comparisonOperator>greaterThan</:comparisonOperator><:vehicleHeight>-1</:vehicleHeight></:heightCharacteristic>",
      "invalid_value",
    ],
    ["<:vehicleType>constructor</:vehicleType>", "unknown_vehicle"],
  ])("retains %s as record evidence alongside valid facts", (invalid, code) => {
    const xml = datexDocument("v2", {
      recordClass: "RoadOrCarriagewayOrLaneManagement",
      body: `<:operatorActionStatus>implemented</:operatorActionStatus>
        <:forVehiclesWithCharacteristicsOf><:vehicleType>lorry</:vehicleType>${invalid}</:forVehiclesWithCharacteristicsOf>`,
    });
    const [event] = parseDatexSituations(xml, {
      ...source,
      id: "nl-ndw-events",
      licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
    });
    expect(event?.restrictionDetails?.facts).toMatchObject([
      { value: "truck", id: expect.stringContaining("vehicleType[0]") },
    ]);
    expect(event?.restrictionDetails?.issues).toContainEqual(
      expect.objectContaining({
        code,
        factId: null,
        sourcePath: expect.stringContaining("forVehiclesWithCharacteristicsOf[0]"),
      }),
    );
  });
});

describe.each(["v2", "v3"] as const)("DATEX %s measurement quality", (version) => {
  it.each(["true", "1"])(
    "excludes occupancy with dataError=%s from channel and site readings",
    (token) => {
      const { reading } = parseMeasured(version, [
        {
          type: "TrafficConcentration",
          body: `<:occupancy><:dataError>${token}</:dataError><:percentage>74</:percentage></:occupancy>`,
        },
        {
          type: "TrafficConcentration",
          body: "<:occupancy><:dataError>0</:dataError><:percentage>30</:percentage></:occupancy>",
        },
        {
          type: "TrafficSpeed",
          body: "<:averageVehicleSpeed><:speed>55</:speed></:averageVehicleSpeed>",
        },
        {
          type: "TrafficFlow",
          body: "<:vehicleFlow><:dataError>1</:dataError><:vehicleFlowRate>60</:vehicleFlowRate></:vehicleFlow>",
        },
      ]);
      expect(reading?.occupancy).toBe(30);
      expect(reading?.speedKph).toBe(55);
      expect(reading?.volume).toBeUndefined();
      expect(reading?.channels).toMatchObject([
        { key: "2", value: 30 },
        { key: "3", value: 55 },
      ]);
      expect(reading?.declaredChannels).toContainEqual({ key: "1", property: "traffic.occupancy" });
    },
  );
});
