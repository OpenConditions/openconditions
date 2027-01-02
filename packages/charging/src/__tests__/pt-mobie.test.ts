import { drainSkipped } from "@openconditions/ingest-framework";
import { describe, expect, test } from "vitest";
import { catalogFeed, datexFixture, parseContext } from "./helpers/charging-feed.js";
import { components } from "./helpers/components.js";
import { chargingReaders } from "./helpers/readers.js";
import { sealFailures } from "./helpers/seal.js";
import { byReadingId } from "./helpers/status-only.js";

const FEED = "pt-mobie-charging";
const CTX = parseContext("2026-12-30T15:00:00Z");
const format = chargingReaders["datex2"]!;

function parse() {
  drainSkipped(FEED);
  const out = format.parse(
    catalogFeed(FEED),
    { main: [datexFixture("pt-mobie-table.xml")], status: [datexFixture("pt-mobie-status.xml")] },
    CTX,
  );
  expect(sealFailures([...out.features, ...out.observations, ...out.offers])).toEqual([]);
  return out;
}

const site = (out: ReturnType<typeof parse>, id: string) =>
  out.features.find((f) => f["id"] === `oc:feature:${FEED}:${id}`);

const readings = (out: ReturnType<typeof parse>, id: string) =>
  Object.fromEntries(
    out.observations
      .filter(
        (o) => (o["subject"] as { featureId: string }).featureId === `oc:feature:${FEED}:${id}`,
      )
      .map((o) => [
        (o["subject"] as { componentKey: string }).componentKey,
        (o["result"] as { value: string }).value,
      ]),
  );

describe("pt-mobie-charging", () => {
  test("a charge point is read with its address, operator, plug and status", () => {
    const out = parse();
    const amadora = site(out, "EZC-AMD-00051");
    expect(amadora).toMatchObject({
      operator: { name: [{ text: "EZ - CHARG3, Lda" }] },
      location: {
        geometry: { type: "Point", coordinates: [-9.226767, 38.78791] },
        address: {
          street: "Estrada Santo Eloi, 25",
          postalCode: "2650-114",
          city: "Amadora",
          country: "PT",
        },
      },
      access: { authentication: ["rfid", "app"] },
    });
    const parts = components(amadora);
    expect(parts.map((c) => c.key)).toEqual(["PT*EZC*E*AMD*00051*1", "PT*EZC*E*AMD*00051*1/1"]);
    expect(parts[1]!.details).toMatchObject({
      standard: "IEC_62196_T2",
      format: "socket",
      powerType: "AC_3_PHASE",
    });
    expect(readings(out, "EZC-AMD-00051")).toEqual({ "PT*EZC*E*AMD*00051*1": "out_of_order" });
  });

  test("the status file's prices, which do not say what they cover, are no offers", () => {
    expect(datexFixture("pt-mobie-status.xml").toString()).toContain("minimumDeliveryFee");
    expect(parse().offers).toEqual([]);
  });

  test("what a site offers, the vehicles it takes and the largest of them", () => {
    const aljustrel = site(parse(), "CNT-0207PL0001");
    expect(aljustrel?.["amenities"]).toEqual(["cafe", "food_shopping", "toilets", "parking"]);
    const parts = components(aljustrel);
    expect(parts.find((c) => c.kind === "charging_bay")).toMatchObject({
      key: "bay:1",
      details: {
        vehicleTypes: ["personal_vehicle", "van"],
        // 3.5 t, in kilograms as OCPI's limits are.
        maxVehicleWeight: { value: 3500, unit: "kg" },
        maxVehicleHeight: { value: 2.1, unit: "m" },
        maxVehicleLength: { value: 5, unit: "m" },
        maxVehicleWidth: { value: 2.1, unit: "m" },
      },
    });
    for (const evse of parts.filter((c) => c.kind === "evse"))
      expect(evse.details["bays"]).toEqual([{ key: "bay:1" }]);
    // The model holds no number of spaces of a charging site's car park: two sites state one.
    expect(drainSkipped(FEED)).toEqual({ unknown_value: 2 });
  });

  test("an operator's stations at one place are one site", () => {
    const out = parse();
    expect(out.features).toHaveLength(5);
    const merged = out.features.filter((f) =>
      components(f).some((c) => c.key.startsWith("PT*SGM*E*GMR*")),
    );
    expect(merged).toHaveLength(1);
    expect(components(merged[0]).filter((c) => c.kind === "evse")).toHaveLength(6);
  });

  test("two sites that number a point alike each keep their own status", () => {
    const status = datexFixture("pt-mobie-status.xml").toString();
    const at = status.indexOf('id="HGP-FAR-HOTEL-OCCIDENTAL-FARO-C01"');
    const main = [datexFixture("pt-mobie-table.xml")];
    const body = Buffer.from(
      status.slice(0, at) +
        status.slice(at).replace("<ns3:status>available<", "<ns3:status>charging<"),
    );
    const out = format.parse(catalogFeed(FEED), { main, status: [body] }, CTX);
    const evses = (id: string) => Object.values(readings(out, id));
    expect(evses("FCT-FLG-00017")).toEqual(["available", "available", "available"]);
    expect(evses("HGP-FAR-HOTEL-OCCIDENTAL-FARO-C01")).toEqual(["charging"]);
  });

  const statusXml = () => datexFixture("pt-mobie-status.xml").toString();
  const tableXml = () => datexFixture("pt-mobie-table.xml").toString();
  const parseText = (table: string, status: string, ctx = CTX) =>
    format.parse(
      catalogFeed(FEED),
      { main: [Buffer.from(table)], status: [Buffer.from(status)] },
      ctx,
    );
  const element = (xml: string, tag: string, id: string) => {
    const start = xml.lastIndexOf(`<${tag}`, xml.indexOf(`id="${id}"`));
    return xml.slice(start, xml.indexOf(`</${tag}>`, start) + tag.length + 3);
  };

  test("a site open all hours is open 24/7", () => {
    expect(site(parse(), "FCT-FLG-00017")).toMatchObject({ openingHours: { osm: "24/7" } });
  });

  test("a point listed twice is one charge point, unknown while its statuses disagree", () => {
    const point = element(tableXml(), "ns6:refillPoint", "GMR-00022-02");
    const available = element(statusXml(), "ns3:refillPointStatus", "GMR-00022-02");
    const broken = available.replace(">available<", ">outOfOrder<");
    for (const pair of [available + broken, broken + available]) {
      const out = parseText(
        tableXml().replace(point, point + point),
        statusXml().replace(available, pair),
      );
      const id = "SGM-GMR-00021";
      const keys = components(site(out, id))
        .filter((c) => c.kind === "evse")
        .map((c) => c.key);
      expect(keys).toHaveLength(6);
      expect(readings(out, id)["PT*SGM*E*GMR*00022*02"]).toBe("unknown");
    }
  });

  test("a site whose points are all planned is planned", () => {
    const status = statusXml();
    const of = element(
      status,
      "ns3:energyInfrastructureSiteStatus",
      "HGP-FAR-HOTEL-OCCIDENTAL-FARO-C01",
    );
    const out = parseText(tableXml(), status.replace(of, of.replace(">available<", ">planned<")));
    expect(site(out, "HGP-FAR-HOTEL-OCCIDENTAL-FARO-C01")).toMatchObject({ lifecycle: "planned" });
    expect(site(out, "FCT-FLG-00017")).toMatchObject({ lifecycle: "operational" });
  });

  test("a status is as of its publication, and none once that is no longer renewed", () => {
    const out = parse();
    expect(out.observations[0]).toMatchObject({
      phenomenonTime: { instant: "2026-12-30T14:55:03.976Z" },
    });
    const later = parseText(tableXml(), statusXml(), parseContext("2026-12-30T16:00:00Z"));
    expect(later.features).toHaveLength(5);
    expect(later.observations).toEqual([]);
  });

  test("the status alone gives the readings of a full parse", () => {
    const out = parse();
    const only = format.parseStatus!(
      catalogFeed(FEED),
      { status: [datexFixture("pt-mobie-status.xml")] },
      CTX,
      out.statusIndex!,
    );
    expect(out.observations).toHaveLength(13);
    expect(byReadingId(only.observations)).toEqual(byReadingId(out.observations));
  });
});
