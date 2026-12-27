import { expect, test } from "vitest";
import { parsePowerKw } from "../site.js";
import { catalogFeed, parseContext } from "./helpers/charging-feed.js";
import { sealFailures } from "./helpers/seal.js";
import { fullAndStatus } from "./helpers/status-only.js";

const ctx = parseContext("2026-10-06T06:00:00Z");
const json = (value: unknown) => [Buffer.from(JSON.stringify(value))];
const station = (id: string, longitude = 5, latitude = 52) => ({
  id,
  coordinates: { latitude, longitude },
  operator: { name: "Operator" },
});
const charger = (uid: string, id = "1") => ({ uid, status: "AVAILABLE", connectors: [{ id }] });
const ocpi = (locations: unknown[], states: unknown[] = []) =>
  fullAndStatus("ocpi", catalogFeed("nl-ndw-charging"), { main: json(locations) }, ctx, {
    status: json(states),
  });

test("colocation reserves occupied prefixes and original keys, including bays and later members", () => {
  const { full, status } = ocpi([
    {
      ...station("A"),
      parking_places: [{ id: "p" }],
      evses: [charger("1"), charger("B:1"), charger("B:bay:p")],
    },
    {
      ...station("B"),
      parking_places: [{ id: "p" }],
      evses: [{ ...charger("1", "2"), parking: [{ parking_id: "p" }] }],
    },
    { ...station("C"), evses: [charger("B:1:2")] },
  ]);
  expect(full.features).toHaveLength(1);
  expect(sealFailures([...full.features, ...full.observations])).toEqual([]);
  const components = full.features[0]!["components"] as { key: string; kind: string }[];
  expect(components).toContainEqual(expect.objectContaining({ key: "B:1:2", kind: "evse" }));
  expect(components).toContainEqual(
    expect.objectContaining({ key: "B:1:3/2", parentKey: "B:1:3" }),
  );
  expect(components.find((c) => c.key === "B:1:3")).toMatchObject({
    details: { bays: [{ key: "B:bay:p:2" }] },
  });
  expect(components).toContainEqual(
    expect.objectContaining({ key: "B:bay:p:2", kind: "charging_bay" }),
  );
  expect(full.observations).toHaveLength(5);
  expect(full.observations).toContainEqual(
    expect.objectContaining({ subject: expect.objectContaining({ componentKey: "B:1:3" }) }),
  );
  expect(status.observations).toEqual(full.observations);
});

test("raw OCPI UIDs that normalize alike keep distinct connectors and status targets in either order", () => {
  const evses = [charger("A/B"), { ...charger("A_B", "2"), status: "CHARGING" }, charger("A/B:2")];
  for (const points of [evses, evses.toReversed()]) {
    const { full, status } = ocpi(
      [{ ...station("A"), evses: points }],
      [
        { uid: "A/B", status: "CHARGING" },
        { uid: "A_B", status: "AVAILABLE" },
      ],
    );
    expect(full.features[0]).toMatchObject({
      components: [
        { key: "A_B", details: { uid: "A_B" } },
        { key: "A_B/2" },
        { key: "A_B:2", details: { uid: "A/B:2" } },
        { key: "A_B:2/1" },
        { key: "A_B:3", details: { uid: "A/B" } },
        { key: "A_B:3/1" },
      ],
    });
    expect(new Set(full.observations.map((o) => o["id"])).size).toBe(3);
    for (const [out, value] of [
      [full, "available"],
      [status, "charging"],
    ] as const) {
      expect(
        out.observations.find(
          (o) => (o["subject"] as { componentKey: string }).componentKey === "A_B:3",
        ),
      ).toMatchObject({ result: { value } });
    }
    expect(sealFailures([...full.features, ...full.observations, ...status.observations])).toEqual(
      [],
    );
  }
});

test("a numeric tie keeps the same lead, provenance and subjects on reversal", () => {
  const locations = ["1", "01"].map((id) => ({ ...station(id), evses: [charger(id)] }));
  for (const order of [locations, locations.toReversed()]) {
    const { full } = ocpi(order);
    expect(full.features).toMatchObject([
      { id: "oc:feature:nl-ndw-charging:01", provenance: { recordId: "01" } },
    ]);
    for (const reading of full.observations)
      expect(reading["subject"]).toMatchObject({ featureId: "oc:feature:nl-ndw-charging:01" });
  }
});

test("numeric ties in bay, point and connector keys have a stable order", () => {
  const keys = ["p1", "p01"];
  const { full } = ocpi([
    {
      ...station("A"),
      parking_places: keys.map((id) => ({ id })),
      evses: keys.map((uid) => ({ uid, connectors: keys.map((id) => ({ id })) })),
    },
  ]);
  expect((full.features[0]!["components"] as { key: string }[]).map((c) => c.key)).toEqual([
    "p01",
    "p01/p01",
    "p01/p1",
    "p1",
    "p1/p01",
    "p1/p1",
    "bay:p01",
    "bay:p1",
  ]);
});

test("the 15 metre search crosses the date line and still checks distance", () => {
  const { full } = ocpi([
    station("A", 179.99999, 0),
    station("B", -179.99999, 0),
    station("C", -179.9998, 0),
  ]);
  expect(full.features.map((f) => f["id"])).toEqual([
    "oc:feature:nl-ndw-charging:A",
    "oc:feature:nl-ndw-charging:C",
  ]);
});

test("OCPI removes reversed tariffs and their references after interpreting publisher time", () => {
  const tariff = {
    currency: "EUR",
    elements: [{ price_components: [{ type: "ENERGY", price: 0.25 }] }],
    start_date_time: "2026-10-06T12:00:00",
  };
  const { full } = fullAndStatus(
    "ocpi",
    catalogFeed("nl-ndw-charging"),
    {
      main: json([
        {
          ...station("A"),
          time_zone: "Europe/Amsterdam",
          evses: [
            { uid: "a", connectors: [{ id: "1", tariff_ids: ["reverse", "valid", "open"] }] },
          ],
        },
      ]),
      tariffs: json([
        { ...tariff, id: "reverse", end_date_time: "2026-10-06T12:30:00+03:00" },
        { ...tariff, id: "valid", end_date_time: "2026-10-06T10:00:00.001Z" },
        { ...tariff, id: "open" },
      ]),
    },
    ctx,
  );
  expect(full.offers.map((o) => o["validity"])).toEqual([
    { status: "active", start: "2026-10-06T10:00:00Z", end: "2026-10-06T10:00:00.001Z" },
    { status: "active", start: "2026-10-06T10:00:00Z" },
  ]);
  expect(full.features[0]).toMatchObject({
    components: [
      { key: "a" },
      {
        details: {
          tariffRefs: ["oc:offer:nl-ndw-charging:A:valid", "oc:offer:nl-ndw-charging:A:open"],
        },
      },
    ],
  });
  expect(sealFailures([...full.features, ...full.offers])).toEqual([]);
});

test("power stays positive after rounding to whole watts", () => {
  expect(parsePowerKw("0.1 W")).toBeUndefined();
  expect(parsePowerKw(0.1, "W")).toBeUndefined();
  expect(parsePowerKw("0.5 W")).toBe(0.001);
  expect(parsePowerKw(0.0001)).toBe(0.0001);
});

test("DATEX qualified status keys preserve pipe characters within each identity", () => {
  const payload = (type: string, body: string) =>
    Buffer.from(
      `<d2:payload xmlns:d2="http://datex2.eu/schema/3/d2Payload" xmlns:egi="http://datex2.eu/schema/3/energyInfrastructure" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="egi:EnergyInfrastructure${type}Publication" modelBaseVersion="3">${body}</d2:payload>`,
    );
  const site = (
    id: string,
    station: string,
    point = "D",
  ) => `<egi:energyInfrastructureSite id="${id}">
 <locationReference><pointByCoordinates><pointCoordinates><latitude>48.1</latitude><longitude>11.5</longitude></pointCoordinates></pointByCoordinates></locationReference>
 <egi:energyInfrastructureStation id="${station}"><egi:refillPoint xsi:type="egi:ElectricChargingPoint" id="${point}"/></egi:energyInfrastructureStation>
 </egi:energyInfrastructureSite>`;
  const { full, status } = fullAndStatus(
    "datex2",
    catalogFeed("es-dgt-charging"),
    {
      main: [
        payload(
          "Table",
          `<egi:energyInfrastructureTable id="t">${site("A", "B|C")}${site("A|B", "C")}${site("E", "F", "G")}${site("H", "I", "J")}</egi:energyInfrastructureTable>`,
        ),
      ],
      status: [
        payload(
          "Status",
          `<egi:energyInfrastructureSiteStatus id="A"><egi:energyInfrastructureStationStatus id="B|C">
 <egi:refillPointStatus id="D"><egi:status>available</egi:status></egi:refillPointStatus>
 </egi:energyInfrastructureStationStatus></egi:energyInfrastructureSiteStatus>
 <egi:energyInfrastructureSiteStatus id="E"><egi:energyInfrastructureStationStatus id="F">
 <egi:refillPointStatus id="G"><egi:status>charging</egi:status></egi:refillPointStatus>
 </egi:energyInfrastructureStationStatus></egi:energyInfrastructureSiteStatus>
 <egi:energyInfrastructureSiteStatus><egi:energyInfrastructureStationStatus>
 <egi:refillPointStatus id="G"><egi:status>available</egi:status></egi:refillPointStatus>
 <egi:refillPointStatus id="J"><egi:status>available</egi:status></egi:refillPointStatus>
 </egi:energyInfrastructureStationStatus></egi:energyInfrastructureSiteStatus>`,
        ),
      ],
    },
    ctx,
  );
  expect(full.features).toHaveLength(4);
  expect(full.observations).toMatchObject([
    { subject: { featureId: "oc:feature:es-dgt-charging:A", componentKey: "D" } },
    {
      subject: { featureId: "oc:feature:es-dgt-charging:E", componentKey: "G" },
      result: { value: "charging" },
    },
    {
      subject: { featureId: "oc:feature:es-dgt-charging:H", componentKey: "J" },
      result: { value: "available" },
    },
  ]);
  expect(status.observations).toEqual(full.observations);
});
