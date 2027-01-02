import {
  __resetSkips,
  drainSkipped,
  fetchEndpoint,
  missingCredentials,
  type ParseOutput,
} from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { catalogFeed, fixture, parseContext } from "./helpers/charging-feed.js";
import { connectorsOf, evsesOf, siteFor } from "./helpers/components.js";
import { chargingReaders } from "./helpers/readers.js";
import { sealFailures } from "./helpers/seal.js";

const FEED = "gb-plug-charging";
const GULF_GARAGE = "GB*PLG*102";
const TELFORD = "GB*PLG*133";
const ELMWOOD = "GB*PLG*58";
const LICENCE =
  '<https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/>; rel="license"';

const siteOf = siteFor(FEED);
const siteId = (id: string) => `oc:feature:${FEED}:${id}`;

function parse(): ParseOutput {
  const out = chargingReaders["ocpi"]!.parse(
    catalogFeed(FEED),
    { main: [fixture("gb-plug-locations.json")], tariffs: [fixture("gb-plug-tariffs.json")] },
    parseContext("2026-12-30T14:21:36Z"),
  );
  expect(sealFailures([...out.features, ...out.observations, ...out.offers])).toEqual([]);
  return out;
}

const readings = (out: ParseOutput) =>
  out.observations.map((o) => {
    const subject = o["subject"] as { featureId: string; componentKey: string };
    return [subject.featureId, subject.componentKey, (o["result"] as { value: string }).value];
  });

describe("gb-plug-charging", () => {
  beforeEach(() => __resetSkips());

  test("its locations are sites, but for the one whose only charge point is removed", () => {
    const out = parse();
    expect(out.features.map((f) => f["id"]).sort()).toEqual(
      [GULF_GARAGE, TELFORD, ELMWOOD].map(siteId).sort(),
    );
    expect(evsesOf(siteOf(out, GULF_GARAGE)).map((c) => c.key)).toEqual(["319", "334"]);
    expect(drainSkipped(FEED)).toEqual({});
  });

  test("a status stands for 30 days after its last change", () => {
    // Elmwood's last changed on 16 November.
    expect(readings(parse()).sort()).toEqual([
      [siteId(GULF_GARAGE), "319", "available"],
      [siteId(GULF_GARAGE), "334", "available"],
      [siteId(TELFORD), "463", "available"],
      [siteId(TELFORD), "504", "available"],
    ]);
  });

  test("a price is before VAT, with the idle fee that only the tariff's text names", () => {
    const out = parse();
    const offer = out.offers.find(
      (o) => (o["subject"] as { id: string }).id === siteId(GULF_GARAGE),
    );
    expect(offer).toMatchObject({
      currency: "GBP",
      priceIncludesVat: false,
      elements: [{ components: [{ type: "energy", price: { amount: "0.6667" }, vatPct: 20 }] }],
      minPrice: { amount: "0.25", currency: "GBP" },
      altText: [
        {
          lang: "en",
          text: "£0.80 per kWh, £0.25 per minute idle fee from 31 minutes without charging, minimum charge £0.30. Prices include VAT at 20%.",
        },
      ],
    });
    for (const evse of ["319", "334"]) {
      const [connector] = connectorsOf(siteOf(out, GULF_GARAGE), evse);
      expect(connector?.details["tariffRefs"]).toEqual([offer?.["id"]]);
    }
  });

  test("a connector without a power, at 0 A, has none made up for it", () => {
    const [connector] = connectorsOf(siteOf(parse(), TELFORD), "504");
    expect(connector?.details).toMatchObject({ standard: "IEC_62196_T2", maxVoltage: 230 });
    expect(connector?.details).not.toHaveProperty("maxPowerKw");
    expect(connector?.details).not.toHaveProperty("maxAmperage");
  });

  test("the key goes with every page, and only the next page's link is followed", async () => {
    const feed = catalogFeed(FEED);
    const credentials = { "gb-plug-charging.api_key": "test-key" };
    expect(missingCredentials(feed, {})).toEqual(["gb-plug-charging.api_key"]);
    expect(missingCredentials(feed, credentials)).toEqual([]);

    const { data, ...envelope } = JSON.parse(
      fixture("gb-plug-locations.json").toString("utf8"),
    ) as { data: unknown[] };
    const url = "https://plugcharging.co.uk/ocpi/2.2.1/locations";
    const next = `${url}?offset=2&limit=2`;
    const asked: [url: string, authorization: string | null][] = [];
    const result = await fetchEndpoint(
      feed,
      "main",
      async (input, init) => {
        const page = String(input);
        asked.push([page, new Headers(init?.headers).get("authorization")]);
        const records = page === next ? data.slice(2) : data.slice(0, 2);
        return new Response(JSON.stringify({ ...envelope, data: records }), {
          headers: {
            "x-total-count": String(data.length),
            link: page === next ? LICENCE : `<${next}>; rel="next", ${LICENCE}`,
          },
        });
      },
      { credentials },
    );
    expect(asked).toEqual([
      [url, "Token test-key"],
      [next, "Token test-key"],
    ]);
    expect(result).toMatchObject({ status: "fetched" });
    expect((result as { buffers: Buffer[] }).buffers).toHaveLength(2);
  });
});
