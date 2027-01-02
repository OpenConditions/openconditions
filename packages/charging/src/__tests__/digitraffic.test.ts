import { __resetSkips, drainSkipped, type ParseOutput } from "@openconditions/ingest-framework";
import { describe, expect, test } from "vitest";
import { catalogFeed, ocpiFixture, parseContext } from "./helpers/charging-feed.js";
import { components } from "./helpers/components.js";
import { chargingReaders } from "./helpers/readers.js";
import { sealFailures } from "./helpers/seal.js";
import { byReadingId, fullAndStatus } from "./helpers/status-only.js";

const FETCHED = "2026-10-06T00:05:00Z";

const digitrafficPayloads = () => ({
  main: [ocpiFixture("digitraffic-locations.json")],
  status: [ocpiFixture("digitraffic-statuses.json")],
  tariffs: [ocpiFixture("digitraffic-tariffs.json")],
});

function parse(over: Partial<ReturnType<typeof digitrafficPayloads>> = {}): ParseOutput {
  const out = chargingReaders["digitraffic"]!.parse(
    catalogFeed("fi-digitraffic-charging"),
    { ...digitrafficPayloads(), ...over },
    parseContext(FETCHED),
  );
  expect(sealFailures([...out.features, ...out.observations, ...out.offers])).toEqual([]);
  return out;
}

describe("digitraffic", () => {
  test("Digitraffic: a status from the status role lands on its EVSE", () => {
    const out = parse();
    const tesla = out.features.find(
      (f) =>
        f["id"] ===
        "oc:feature:fi-digitraffic-charging:FI*TSL*1d7c95f5-5924-461e-9d99-ae5396eab63c",
    );
    expect(
      components(tesla)
        .filter((c) => c.kind === "evse")
        .map((c) => c.key),
    ).toEqual(["FI*TSL*E5FTM6K", "FI*TSL*E5FTM6L"]);
    const reading = out.observations.find(
      (o) => (o["subject"] as { componentKey: string }).componentKey === "FI*TSL*E5FTM6L",
    );
    expect(reading).toMatchObject({
      property: "charging.evse_status",
      subject: { featureId: tesla!["id"] },
      result: { value: "available" },
      // As of the operator's own update time.
      phenomenonTime: { instant: "2026-10-05T23:20:37Z" },
    });
    // Every status of the fixture names an EVSE of a location; Wattery's
    // last changed on 2026-09-03, over 30 days back, and is no reading.
    expect(out.observations).toHaveLength(8);
    expect(
      out.observations.map((o) => (o["subject"] as { componentKey: string }).componentKey),
    ).not.toContain("FI*WTY*E13355*1");
    // A connector's tariff ids are the offers of its site's tariffs.
    expect(
      components(tesla).find((c) => c.key === "FI*TSL*E5FTM6L/1")?.details["tariffRefs"],
    ).toEqual([
      "oc:offer:fi-digitraffic-charging:FI*TSL*1d7c95f5-5924-461e-9d99-ae5396eab63c:e81d652e-a5c7-439c-b0ff-e12fb621e0ce",
    ]);
  });

  test("Digitraffic: a tariff of nothing whose text names an amount is no free charge", () => {
    const wattery = (text: string) => {
      const doc = JSON.parse(ocpiFixture("digitraffic-tariffs.json").toString("utf8"));
      const tariff = JSON.stringify(doc).replace("Price: 0.23 EUR + spot", text);
      const out = parse({ tariffs: [Buffer.from(tariff)] });
      const site = out.features.find((f) => String(f["id"]).endsWith(":FI*WTY*347"));
      return {
        tariffText: (site?.["details"] as { tariffText?: unknown } | undefined)?.tariffText,
        offers: out.offers.filter((o) => String(o["id"]).includes(":FI*WTY*347:")).length,
        refs: components(site).some((c) => "tariffRefs" in c.details),
      };
    };
    for (const text of ["Price: 0.23 EUR + spot", "0,23 €/kWh", "EUR 12 per session"])
      expect(wattery(text), text).toEqual({
        tariffText: [{ lang: "fi", text }],
        offers: 0,
        refs: false,
      });
    // No amount beside a currency, or an amount of nothing.
    for (const text of ["Ilmainen", "Free for 30 min", "0.00 EUR"])
      expect(wattery(text), text).toEqual({ tariffText: undefined, offers: 1, refs: true });
  });

  test("Digitraffic: Tesla's congestion fee, whose conditions this feed leaves out, claims none", () => {
    const tesla = parse().offers.find((o) => String(o["id"]).includes("FI*TSL*"));
    const elements = tesla?.["elements"] as Record<string, unknown>[];
    expect(elements).toMatchObject([
      {
        components: [{ type: "congestion_time", price: { amount: "0" }, unit: "h" }],
        restrictions: { maxDuration: { value: 300, unit: "s" } },
      },
      { components: [{ type: "congestion_time", price: { amount: "30" }, unit: "h" }] },
      { components: [{ type: "energy", price: { amount: "0.31" } }] },
    ]);
    expect(elements[1]).not.toHaveProperty("restrictions");
  });

  test("Digitraffic: the statuses alone, through the full parse's index, give the full parse's readings", () => {
    const { full, status } = fullAndStatus(
      "digitraffic",
      catalogFeed("fi-digitraffic-charging"),
      digitrafficPayloads(),
      parseContext(FETCHED),
    );
    expect(full.observations).toHaveLength(8);
    expect(byReadingId(status.observations)).toEqual(byReadingId(full.observations));
    expect(status.rejected).toBe(0);
  });

  test("Digitraffic: the energy mix, help phone, logo, parking places and Finnish opening times", () => {
    __resetSkips();
    const doc = JSON.parse(ocpiFixture("digitraffic-locations.json").toString("utf8")) as {
      features: { properties: Record<string, unknown> }[];
    };
    const props = doc.features[0]!.properties;
    const evse = (props["evses"] as Record<string, unknown>[])[0]!;
    Object.assign(props, {
      helpPhone: "+358 9 000",
      energyMix: {
        isGreenEnergy: true,
        supplierName: "Helen",
        energyProductName: "Tuuli",
        energySources: [{ source: "WIND", percentage: 100 }],
        environmentalImpact: [{ category: "CARBON_DIOXIDE", amount: 0 }],
      },
      parkingPlaces: [
        { id: "P1", vehicleTypes: ["VAN"], restrictedToType: false, reservationRequired: false },
      ],
      openingTimes: {
        twentyfourseven: false,
        regularHours: [{ weekday: 1, periodBegin: "08:00", periodEnd: "20:00" }],
        exceptionalClosings: [
          { periodBegin: "2026-12-24T00:00:00Z", periodEnd: "2026-12-25T00:00:00Z" },
        ],
      },
    });
    (props["operator"] as { details: Record<string, unknown> }).details["logo"] = {
      url: "https://op.example/logo.png",
      category: "OPERATOR",
      type: "png",
    };
    evse["parking"] = [{ parkingId: "P1", evsePosition: "LEFT" }];
    const out = chargingReaders["digitraffic"]!.parse(
      catalogFeed("fi-digitraffic-charging"),
      {
        main: [Buffer.from(JSON.stringify(doc))],
        status: [Buffer.from(JSON.stringify({ statuses: [{ status: "AVAILABLE" }] }))],
      },
      parseContext(FETCHED),
    );
    expect(sealFailures(out.features)).toEqual([]);
    const draft = out.features.find((f) => String(f["id"]).endsWith(String(props["id"])));
    expect(draft).toMatchObject({
      images: [{ url: "https://op.example/logo.png", category: "operator_logo", format: "png" }],
      openingHours: { osm: "Mo 08:00-20:00", timezone: "Europe/Helsinki" },
      details: {
        hotline: "+358 9 000",
        energyMix: {
          isGreen: true,
          supplierName: "Helen",
          productName: "Tuuli",
          sources: [{ source: "wind", pct: 100 }],
          impacts: [{ category: "carbon_dioxide", gPerKwh: 0 }],
        },
      },
    });
    expect(components(draft).find((c) => c.kind === "charging_bay")?.details).toMatchObject({
      vehicleTypes: ["van"],
    });
    // A status without its EVSE id is malformed.
    expect(drainSkipped("fi-digitraffic-charging")).toEqual({ malformed: 1 });
  });

  test("Digitraffic: a tariff without a currency is skipped as malformed, not the poll failed", () => {
    const page = JSON.parse(ocpiFixture("digitraffic-tariffs.json").toString("utf8")) as {
      tariffs: Record<string, unknown>[];
    };
    page.tariffs[0]!["currency"] = null;
    __resetSkips();
    const out = chargingReaders["digitraffic"]!.parse(
      catalogFeed("fi-digitraffic-charging"),
      {
        main: [ocpiFixture("digitraffic-locations.json")],
        tariffs: [Buffer.from(JSON.stringify(page))],
      },
      parseContext(FETCHED),
    );
    expect(out.features).toHaveLength(5);
    expect(drainSkipped("fi-digitraffic-charging")["malformed"]).toBe(1);
  });
});
