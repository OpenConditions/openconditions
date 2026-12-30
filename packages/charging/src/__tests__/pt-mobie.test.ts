import { drainSkipped } from "@openconditions/ingest-framework";
import { describe, expect, test } from "vitest";
import { chargingDomain } from "../domain.js";
import { catalogFeed, datexFixture, parseContext } from "./helpers/charging-feed.js";
import { components } from "./helpers/components.js";
import { sealFailures } from "./helpers/seal.js";
import { byReadingId } from "./helpers/status-only.js";

const FEED = "pt-mobie-charging";
const CTX = parseContext("2026-12-30T15:00:00Z");
const format = chargingDomain.formats["datex2"]!;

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
    expect(drainSkipped(FEED)).toEqual({});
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
