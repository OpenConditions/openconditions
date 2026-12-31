import {
  __resetSkips,
  drainSkipped,
  type FeedPayloads,
  type ParseOutput,
} from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { catalogFeed, fixture, parseContext } from "./helpers/charging-feed.js";
import { connectorsOf, evsesOf, siteFor } from "./helpers/components.js";
import { chargingReaders } from "./helpers/readers.js";
import { sealFailures } from "./helpers/seal.js";

const FETCHED = "2026-12-30T13:21:43Z";
const FEED = "gr-myfah-charging";
const HALFMAN = "GR*JLT*GR-JLT-S350";
const AKRATA_AC = "GR*WAV*GR-WAV-S26182";
const AKRATA_DC = "GR*WAV*GR-WAV-S65236";
const MAKRAION = "GR*NRG*GR-NRG-S129964";
const CABINO = "GR*EVZ*GR-EVZ-S0000207";
const MENIDI = "GR*PPC*GR-PPC-Scs42231-L";
const HERAKLION = "GR*PPC*GR-PPC-Scs42946-L";

interface Evse {
  uid: string;
  evse_id: string;
  status: string;
  last_updated: string;
  connectors: { _openapiTariffs?: { elements: Record<string, unknown>[] }[] }[];
}
interface Location {
  id: string;
  evses: Evse[];
}

/** A file's fixture, `change` made to its locations, with the byte order mark the files have. */
function file(name: "static" | "dynamic", change: (locations: Location[]) => void = () => {}) {
  const envelope = JSON.parse(fixture(`gr-myfah-${name}.json`).toString("utf8")) as {
    Locations: Location[];
  };
  change(envelope.Locations);
  return Buffer.from(`\uFEFF${JSON.stringify(envelope)}`);
}

const format = () => chargingReaders["myfah"]!;
const siteOf = siteFor(FEED);
const evsesAt = (locations: Location[], id: string) => locations.find((l) => l.id === id)!.evses;

function parse(over: FeedPayloads = {}): ParseOutput {
  const payloads = { main: [file("static")], status: [file("dynamic")], ...over };
  const out = format().parse(catalogFeed(FEED), payloads, parseContext(FETCHED));
  expect(sealFailures([...out.features, ...out.observations, ...out.offers])).toEqual([]);
  return out;
}

const states = (out: Pick<ParseOutput, "observations">, id: string) =>
  Object.fromEntries(
    out.observations.flatMap((o) => {
      const subject = o["subject"] as { featureId: string; componentKey: string };
      const state = (o["result"] as { value: string }).value;
      const since = (o["phenomenonTime"] as { instant: string }).instant;
      return subject.featureId === `oc:feature:${FEED}:${id}`
        ? [[subject.componentKey, [state, since]]]
        : [];
    }),
  );
const offersOf = (out: ParseOutput, id: string) =>
  out.offers.filter((o) => (o["subject"] as { id: string }).id === `oc:feature:${FEED}:${id}`);
const refsOf = (out: ParseOutput, id: string, uid: string) =>
  connectorsOf(siteOf(out, id), uid).map((c) => c.details["tariffRefs"]);

describe("myfah", () => {
  beforeEach(() => __resetSkips());

  test("the locations meant for publication are sites, without the ones left behind", () => {
    // Not ELS Compact Charger (`publish` false), nor Karenta Heraklion, whose points moved.
    expect(
      parse()
        .features.map((f) => f["id"])
        .sort(),
    ).toEqual(
      [HALFMAN, AKRATA_AC, AKRATA_DC, MAKRAION, CABINO, MENIDI, HERAKLION]
        .map((id) => `oc:feature:${FEED}:${id}`)
        .sort(),
    );
  });

  test("a time without a zone is UTC", () => {
    expect(states(parse(), HERAKLION)).toEqual({
      "GR-PPC-EDEIBLUE-JNYY-65-1": ["available", "2026-12-30T13:05:37Z"],
      "GR-PPC-EDEIBLUE-JNYY-65-2": ["available", "2026-12-30T13:05:37Z"],
    });
  });

  test("a charge point listed at its old location too stands at the one that still reports it", () => {
    const out = parse();
    expect(evsesOf(siteOf(out, AKRATA_AC)).map((c) => c.key)).toEqual(["63728", "63729"]);
    expect(evsesOf(siteOf(out, AKRATA_DC)).map((c) => c.key)).toEqual(["157410", "157411"]);
  });

  test("one id at two locations that both report is two charge points, each with its own state", () => {
    const status = [
      file("dynamic", (locations) => {
        for (const evse of evsesAt(locations, "GR-WAV-S26182")) {
          evse.status = "CHARGING";
          evse.last_updated = "2026-12-28T04:23:56";
        }
      }),
    ];
    const out = parse({ status });
    expect(states(out, AKRATA_AC)["157410"]).toEqual(["charging", "2026-12-28T04:23:56Z"]);
    expect(states(out, AKRATA_DC)["157410"]).toEqual(["available", "2026-12-30T10:07:56Z"]);
  });

  test.each([
    ["within 30 days", "2026-12-01T13:22:00", 4],
    ["past 30 days", "2026-11-30T13:21:00", 2],
    ["once it reports again", "2026-12-30T13:20:00", 4],
  ])("a second entry of a charge point that last reported %s", (_, last_updated, points) => {
    const status = [
      file("dynamic", (locations) => {
        for (const evse of evsesAt(locations, "GR-WAV-S26182"))
          if (evse.uid.startsWith("1574")) evse.last_updated = last_updated;
      }),
    ];
    const out = parse({ status });
    expect(evsesOf(siteOf(out, AKRATA_AC))).toHaveLength(points);
    expect(evsesOf(siteOf(out, AKRATA_DC))).toHaveLength(2);
  });

  test("an old state alone removes no charge point", () => {
    const status = [
      file("dynamic", (locations) => {
        for (const evse of evsesAt(locations, "GR-NRG-S129964"))
          evse.last_updated = "2025-03-01T00:00:00";
      }),
    ];
    const out = parse({ status });
    expect(evsesOf(siteOf(out, MAKRAION))).toHaveLength(1);
    expect(states(out, MAKRAION)).toEqual({});
  });

  test("prices are before VAT where the tariff gives its rate, and say nothing of VAT where not", () => {
    const offers = offersOf(parse(), CABINO);
    expect(offers).toHaveLength(2);
    const [adHoc, unnamed] = ["ad_hoc", undefined].map((type) =>
      offers.find((o) => o["tariffType"] === type),
    );
    expect(adHoc).toMatchObject({
      currency: "EUR",
      priceIncludesVat: false,
      elements: [{ components: [{ type: "energy", price: { amount: "0.471698" }, vatPct: 6 }] }],
    });
    expect(unnamed).toMatchObject({
      elements: [{ components: [{ type: "energy", price: { amount: "0.45" } }] }],
    });
    expect(unnamed).not.toHaveProperty("priceIncludesVat");
    expect(drainSkipped(FEED)).toEqual({ malformed: 1 });
  });

  test("each connector names its own tariffs, one that says the same being one offer of the site", () => {
    const out = parse();
    expect(offersOf(out, HERAKLION)).toHaveLength(2);
    const [first, second] = ["1", "2"].map(
      (n) => refsOf(out, HERAKLION, `GR-PPC-EDEIBLUE-JNYY-65-${n}`)[0] as string[],
    );
    expect(first).toHaveLength(2);
    expect([...second!].sort()).toEqual([...first!].sort());
    // `null` in the file.
    expect(refsOf(out, CABINO, "1864095")).toEqual([undefined]);
  });

  test("a changed price is another offer, an unchanged one the same", () => {
    const ids = (out: ParseOutput, id: string) => offersOf(out, id).map((o) => o["id"]);
    const before = parse();
    const after = parse({
      status: [
        file("dynamic", (locations) => {
          const [evse] = evsesAt(locations, "GR-NRG-S129964");
          const [element] = evse!.connectors[0]!._openapiTariffs![0]!.elements;
          const components = element!["price_components"] as { type: string; price: string }[];
          components.find((c) => c.type === "ENERGY")!.price = "0.4300";
        }),
      ],
    });
    expect(ids(after, MAKRAION)).toHaveLength(1);
    expect(ids(after, MAKRAION)).not.toEqual(ids(before, MAKRAION));
    expect(ids(after, HERAKLION)).toEqual(ids(before, HERAKLION));
  });

  test("a tariff that lost the condition of its second parking price is no offer", () => {
    const out = parse();
    expect(offersOf(out, HALFMAN)).toEqual([]);
    expect(refsOf(out, HALFMAN, "1115")).toEqual([undefined]);
    expect(drainSkipped(FEED)).toEqual({ malformed: 1 });

    // Published with its condition, it is read.
    const status = [
      file("dynamic", (locations) => {
        const [evse] = evsesAt(locations, "GR-JLT-S350");
        const [element] = evse!.connectors[0]!._openapiTariffs![0]!.elements;
        element!["restrictions"] = { max_duration: 3600 };
      }),
    ];
    expect(offersOf(parse({ status }), HALFMAN)).toMatchObject([
      { elements: [{ restrictions: { maxDuration: { value: 3600, unit: "s" } } }, {}] },
    ]);
    expect(drainSkipped(FEED)).toEqual({});
  });

  test("elements that price different things need no condition", () => {
    const status = [
      file("dynamic", (locations) => {
        const [evse] = evsesAt(locations, "GR-JLT-S350");
        evse!.connectors[0]!._openapiTariffs![0]!.elements = [
          { price_components: [{ type: "ENERGY", price: "0.5", vat: "6" }] },
          { price_components: [{ type: "FLAT", price: "1", vat: "6" }] },
        ];
      }),
    ];
    expect(offersOf(parse({ status }), HALFMAN)).toMatchObject([
      { elements: [{ components: [{ type: "energy" }] }, { components: [{ type: "flat" }] }] },
    ]);
  });

  test("a region, floor, position or direction the register garbles is left out", () => {
    const main = [
      file("static", (locations) => {
        const [first, second] = evsesAt(locations, "GR-WAV-S26182") as unknown as {
          floor_level: string;
        }[];
        first!.floor_level = "Char";
        second!.floor_level = "-1";
      }),
    ];
    const out = parse({ main });
    for (const site of out.features) {
      expect((site["location"] as { address: object }).address).not.toHaveProperty("region");
      expect(JSON.stringify(site)).not.toContain('"text":"-"');
    }
    const floors = evsesOf(siteOf(out, AKRATA_AC)).map(
      (c) => (c as { floorLevel?: string }).floorLevel,
    );
    expect(floors).toEqual([undefined, "-1"]);
    // At 0, 0 in the file; the other's is in Akrata.
    expect(evsesOf(siteOf(out, MAKRAION))[0]).not.toHaveProperty("position");
    expect(evsesOf(siteOf(out, AKRATA_DC))[0]).toHaveProperty("position");
  });

  test("status alone reads what the full parse reads", () => {
    const full = parse();
    const alone = format().parseStatus!(
      catalogFeed(FEED),
      { status: [file("dynamic")] },
      parseContext(FETCHED),
      full.statusIndex!,
    );
    const ids = (list: ParseOutput["observations"]) => list.map((o) => o["id"]).sort();
    expect(alone.observations.length).toBeGreaterThan(0);
    expect(ids(alone.observations)).toEqual(ids(full.observations));
  });

  test("a file without a location is refused, not read as every charger gone", () => {
    const empty = file("static", (locations) => {
      locations.length = 0;
    });
    expect(() => parse({ main: [empty] })).toThrow("lists no locations");
    expect(() =>
      format().parseStatus!(
        catalogFeed(FEED),
        { status: [empty] },
        parseContext(FETCHED),
        new Map(),
      ),
    ).toThrow("lists no locations");
    expect(() => parse({ main: [Buffer.from('{"status":"error"}')] })).toThrow("Locations");
  });

  test("a status file without a state or a price is refused, not read as every one gone", () => {
    const damaged = Buffer.from(JSON.stringify({ Locations: [{}] }));
    expect(() => parse({ status: [damaged] })).toThrow("gives no states");
    expect(() =>
      format().parseStatus!(
        catalogFeed(FEED),
        { status: [damaged] },
        parseContext(FETCHED),
        new Map(),
      ),
    ).toThrow("gives no states");
    // The locations file in its place has states, but no prices.
    expect(() => parse({ status: [file("static")] })).toThrow("gives no prices");
  });
});
