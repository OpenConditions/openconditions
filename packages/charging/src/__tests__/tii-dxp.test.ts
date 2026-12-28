import {
  __resetSkips,
  drainSkipped,
  type FeedPayloads,
  type ParseOutput,
} from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { chargingDomain } from "../domain.js";
import { catalogFeed, fixture, parseContext } from "./helpers/charging-feed.js";
import { components } from "./helpers/components.js";
import { sealFailures } from "./helpers/seal.js";
import { byReadingId, fullAndStatus } from "./helpers/status-only.js";

const FETCHED = "2026-12-28T10:42:31Z";
const FEED = "ie-tii-charging";
const SITE = `oc:feature:${FEED}:`;

const dxpPayloads = () => ({
  main: [fixture("tii-dxp-static.json")],
  status: [fixture("tii-dxp-dynamic.json")],
  tariffs: [fixture("tii-dxp-tariffs.json")],
});
const json = (doc: unknown) => [Buffer.from(JSON.stringify(doc))];

function parse(payloads: FeedPayloads = dxpPayloads()): ParseOutput {
  const out = chargingDomain.formats["tii-dxp"]!.parse(
    catalogFeed(FEED),
    payloads,
    parseContext(FETCHED),
  );
  expect(sealFailures([...out.features, ...out.observations, ...out.offers])).toEqual([]);
  return out;
}

const siteOf = (out: ParseOutput, id: string) => out.features.find((f) => f["id"] === SITE + id);
const statusesOf = (out: ParseOutput, id: string) =>
  Object.fromEntries(
    out.observations.flatMap((o) => {
      const subject = o["subject"] as { featureId: string; componentKey: string };
      return subject.featureId === SITE + id
        ? [[subject.componentKey, (o["result"] as { value: string }).value]]
        : [];
    }),
  );

describe("tii-dxp", () => {
  beforeEach(() => __resetSkips());

  test("every operator's locations are sites, one id of two operators two of them", () => {
    const out = parse();
    expect(out.features).toHaveLength(6);
    const id = "35492516-6802-11e9-9606-42010a840003";
    expect(siteOf(out, `IE*EPO*${id}`)).toMatchObject({
      name: [{ text: "ePower EV Charging Irish Rail - Tralee" }],
      location: { address: { city: "Tralee", country: "IE" } },
    });
    expect(siteOf(out, `IE*ESB*${id}`)).toBeDefined();
    const connector = components(siteOf(out, `IE*EPO*${id}`)).find((c) => c.key === "991/991");
    expect(connector?.details).toMatchObject({
      standard: "IEC_62196_T2_COMBO",
      maxPowerKw: 120,
      tariffRefs: [`oc:offer:${FEED}:IE*EPO*${id}:cb2031e4300cd7cbaa48ce5b48b2f87f`],
    });
  });

  test("the status role gives each EVSE its state, one uid of two operators its own to each", () => {
    const out = parse();
    // ESB's and ePower's EVSEs 1703 and 1704 are not the same.
    const esb = "IE*ESB*3c502a3a-6802-11e9-b724-42010a840003";
    expect(statusesOf(out, esb)).toEqual({ "1703": "charging", "1704": "available" });
    expect(statusesOf(out, "IE*EPO*a8d9adf4-f6a3-11ee-87b4-42010aa40043")).toEqual({
      "1703": "available",
      "1704": "available",
    });
    // As of the EVSE's own last_updated.
    expect(
      out.observations.find((o) => (o["result"] as { value: string }).value === "charging"),
    ).toMatchObject({ phenomenonTime: { instant: "2026-12-28T10:16:10Z" } });
    // An operator whose OCPI country is not the location's.
    expect(statusesOf(out, "GB*WNI*268")).toEqual({ "597": "available", "598": "available" });
  });

  test("the prices of a tariff, its unset restrictions left out", () => {
    const out = parse();
    const offer = out.offers.find((o) => String(o["id"]).includes(":GB*WNI*268:"));
    expect(offer).toMatchObject({ kind: "energy_tariff", currency: "EUR" });
    expect((offer!["elements"] as unknown[])[0]).toMatchObject({
      components: [{ type: "energy", price: { amount: "0.5413" }, vatPct: 9, unit: "kW.h" }],
      restrictions: { startTime: "00:00", endTime: "23:59", days: ["WE"] },
    });
  });

  test("the statuses alone, through the full parse's index, give the full parse's readings", () => {
    const { full, status } = fullAndStatus(
      "tii-dxp",
      catalogFeed(FEED),
      dxpPayloads(),
      parseContext(FETCHED),
    );
    expect(full.observations).toHaveLength(12);
    expect(byReadingId(status.observations)).toEqual(byReadingId(full.observations));
    expect(status.rejected).toBe(0);
  });

  test("a record that cannot be read is skipped, not the poll failed", () => {
    parse({
      main: json({ cpo: [{ locations: [{ id: "L1" }, { coordinates: {} }] }] }),
      status: json({ cpo: [{ locations: [{ id: "L1" }, { evses: [{ uid: "1" }] }] }] }),
      tariffs: json({ cpo: [{ tariffs: [{ id: "T" }] }] }),
    });
    expect(drainSkipped(FEED)).toEqual({ no_geometry: 1, malformed: 4 });
  });

  test.each([
    ["not JSON", "<html>"],
    ["no cpo list", '{"data":[]}'],
    ["no operator", '{"cpo":[]}'],
    ["an operator without its list", '{"cpo":[{"locations":[{}]},{"idro_id":"IE-ESB"}]}'],
    ["no record", '{"cpo":[{"locations":[]}]}'],
  ])("an answer with %s fails the poll rather than withdraw the country", (_, body) => {
    expect(() => parse({ main: [Buffer.from(body)] })).toThrow();
    expect(() => parse({ ...dxpPayloads(), status: [Buffer.from(body)] })).toThrow();
  });
});
