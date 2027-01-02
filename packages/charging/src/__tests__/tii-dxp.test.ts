import {
  __resetSkips,
  drainSkipped,
  type FeedPayloads,
  type ParseOutput,
} from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { catalogFeed, fixture, parseContext } from "./helpers/charging-feed.js";
import { components } from "./helpers/components.js";
import { chargingReaders } from "./helpers/readers.js";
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
interface Location {
  evses: { uid: string; status?: string; connectors: { tariff_ids?: string[] }[] }[];
}
interface Answer {
  cpo: {
    idro_id: string;
    locations?: (Location | Record<string, never>)[];
    tariffs?: { id: string }[];
  }[];
}
/** A fixture as JSON, `change` made to it. */
function changed(name: string, change: (answer: Answer) => void): Buffer[] {
  const answer = JSON.parse(fixture(name).toString("utf8")) as Answer;
  change(answer);
  return json(answer);
}
const operator = (answer: Answer, idroId: string) =>
  answer.cpo.find((cpo) => cpo.idro_id === idroId)!;
const json = (doc: unknown) => [Buffer.from(JSON.stringify(doc))];

function parse(payloads: FeedPayloads = dxpPayloads()): ParseOutput {
  const out = chargingReaders["tii-dxp"]!.parse(catalogFeed(FEED), payloads, parseContext(FETCHED));
  expect(sealFailures([...out.features, ...out.observations, ...out.offers])).toEqual([]);
  return out;
}

const prefixes = (out: ParseOutput) => out.publication!.stated!.idPrefixes;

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

  test("a tariff id names its own operator's tariff only, even when another's is the one left", () => {
    const shared = operator(
      JSON.parse(fixture("tii-dxp-tariffs.json").toString("utf8")) as Answer,
      "IE-ESB",
    ).tariffs![0]!.id;
    const out = parse({
      ...dxpPayloads(),
      main: changed("tii-dxp-static.json", (answer) => {
        for (const location of operator(answer, "IE-EPO").locations as Location[])
          for (const evse of location.evses)
            for (const connector of evse.connectors) connector.tariff_ids = [shared];
      }),
      tariffs: changed("tii-dxp-tariffs.json", (answer) => {
        operator(answer, "IE-ESB").tariffs = [];
        const own = operator(answer, "IE-EPO");
        own.tariffs = [{ ...own.tariffs![0]!, id: shared }];
      }),
    });
    const tariffRefs = (party: string) =>
      out.features
        .filter((f) => String(f["id"]).startsWith(`${SITE}IE*${party}*`))
        .flatMap((f) => components(f).filter((c) => c.kind === "connector"))
        .map((c) => (c.details as { tariffRefs?: string[] }).tariffRefs);
    expect(tariffRefs("ESB").length).toBeGreaterThan(0);
    expect(tariffRefs("ESB").every((refs) => refs === undefined)).toBe(true);
    expect(tariffRefs("EPO").length).toBeGreaterThan(0);
    expect(tariffRefs("EPO").every((refs) => refs?.length === 1)).toBe(true);
    expect(out.offers.filter((o) => String(o["id"]).includes(":IE*ESB*"))).toEqual([]);
  });

  test.each<[string, (answer: Answer) => void]>([
    [
      "is empty",
      (answer) => {
        operator(answer, "IE-ESB").locations = [];
      },
    ],
    [
      "is missing",
      (answer) => {
        delete operator(answer, "IE-ESB").locations;
      },
    ],
    [
      "cannot be read",
      (answer) => {
        operator(answer, "IE-ESB").locations = [{}, {}];
      },
    ],
    [
      "is gone with the operator",
      (answer) => {
        answer.cpo = answer.cpo.filter((cpo) => cpo.idro_id !== "IE-ESB");
      },
    ],
  ])("the answer does not speak for an operator whose list %s", (_, change) => {
    const out = parse({ ...dxpPayloads(), main: changed("tii-dxp-static.json", change) });
    expect(out.features).toHaveLength(4);
    const esb = [`${SITE}IE*ESB*`, `oc:offer:${FEED}:IE*ESB*`];
    expect(prefixes(out)).not.toEqual(expect.arrayContaining(esb));
    // An operator's prefix is its OCPI party, not its id in the envelope.
    expect(prefixes(out)).toContain(`${SITE}GB*WNI*`);
    const whole = parse();
    expect(prefixes(whole)).toEqual(expect.arrayContaining(esb));
    for (const { id } of [...whole.features, ...whole.offers])
      expect(prefixes(whole).some((prefix) => String(id).startsWith(prefix))).toBe(true);
  });

  test("the answer does not speak for a location it lists and that cannot be read", () => {
    const unreadable = (change: (location: Record<string, unknown>) => void) =>
      parse({
        ...dxpPayloads(),
        main: changed("tii-dxp-static.json", (answer) => {
          change(operator(answer, "IE-ESB").locations![1] as unknown as Record<string, unknown>);
        }),
      });
    const esb = `${SITE}IE*ESB*`;
    const named = unreadable((location) => {
      delete location["coordinates"];
    });
    expect(named.unread).toMatchObject({
      ids: [`${esb}3c502a3a-6802-11e9-b724-42010a840003`],
      unnamed: 0,
    });
    expect(prefixes(named)).toContain(esb);
    // Without its id, it may be any of the operator's.
    const unnamed = unreadable((location) => {
      delete location["id"];
    });
    expect(unnamed.unread).toBeUndefined();
    expect(prefixes(unnamed)).not.toContain(esb);
    expect(prefixes(unnamed)).toContain(`${SITE}IE*EPO*`);
  });

  test.each([
    ["REMOVED", "removed"],
    ["PLANNED", "planned"],
  ])("a point that becomes %s between two full parses is read as such", (code, value) => {
    const { full, status } = fullAndStatus(
      "tii-dxp",
      catalogFeed(FEED),
      dxpPayloads(),
      parseContext(FETCHED),
      {
        status: changed("tii-dxp-dynamic.json", (answer) => {
          for (const location of operator(answer, "IE-WNI").locations as Location[])
            for (const evse of location.evses) evse.status = code;
        }),
      },
    );
    expect(statusesOf(full, "GB*WNI*268")).toEqual({ "597": "available", "598": "available" });
    expect(statusesOf(status as ParseOutput, "GB*WNI*268")).toEqual({ "597": value, "598": value });
    expect(sealFailures(status.observations)).toEqual([]);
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
    ["no record", '{"cpo":[{"locations":[]}]}'],
  ])("an answer with %s fails the poll rather than withdraw the country", (_, body) => {
    expect(() => parse({ main: [Buffer.from(body)] })).toThrow();
    expect(() => parse({ ...dxpPayloads(), status: [Buffer.from(body)] })).toThrow();
  });
});
