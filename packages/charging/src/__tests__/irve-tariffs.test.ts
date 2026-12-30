import { drainSkipped, type ParseOutput } from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { catalogFeed, fixture, parseContext } from "./helpers/charging-feed.js";
import { chargingParser } from "./helpers/charging-parser.js";
import { connectorsOf, siteFor } from "./helpers/components.js";
import { sealFailures } from "./helpers/seal.js";
import { byReadingId, fullAndStatus } from "./helpers/status-only.js";

const FETCHED = "2026-12-28T10:32:48Z";
const FEED_ID = "fr-irve-charging";
const SEMUR = "FRBFCPVDIUF";

const parse = chargingParser("irve", FEED_ID, FETCHED);
const site = siteFor(FEED_ID);

beforeEach(() => {
  drainSkipped(FEED_ID);
});

interface Version {
  raw?: Record<string, unknown>;
  start?: string;
  end?: string;
  pdcs?: readonly string[];
}

const priced = (price: number, restrictions?: Record<string, unknown>) => ({
  price_components: [{ type: "ENERGY", price, step_size: 1 }],
  ...(restrictions === undefined ? {} : { restrictions }),
});

const row = ({ raw = {}, start = "2026-12-01 00:00:00+00:00", end = "", pdcs }: Version) =>
  [
    JSON.stringify({
      country_code: "FR",
      party_id: "ABC",
      id: "T1",
      currency: "EUR",
      elements: [priced(0.4)],
      ...raw,
    }),
    start,
    end,
    JSON.stringify(pdcs ?? ["FRBFCEVDIUF1"]),
  ]
    .map((cell) => `"${cell.replaceAll('"', '""')}"`)
    .join(",");

const table = (rows: readonly string[]) =>
  Buffer.from(`${["raw,start,end,id_pdc_itinerance", ...rows].join("\n")}\n`);

const withTariffs = (...versions: Version[]) =>
  parse({ main: [fixture("irve-static.csv")], tariffs: [table(versions.map(row))] });

/** The energy price of each offer, in the order written. */
const prices = (out: ParseOutput) =>
  out.offers.map(
    (o) =>
      (o["elements"] as { components: { price: { amount: string } }[] }[])[0]!.components[0]!.price
        .amount,
  );

const refs = (out: ParseOutput, evse: string) =>
  connectorsOf(site(out, SEMUR), evse).map((c) => c.details["tariffRefs"]);

describe("irve tariffs", () => {
  test("duplicate versions respect the earliest end in either order", () => {
    for (const end of ["2026-12-27 00:00:00+00:00", "unreadable"]) {
      expect(withTariffs({ end }, {}).offers).toEqual([]);
      expect(withTariffs({}, { end }).offers).toEqual([]);
    }
    const first = { end: "2027-01-01 00:00:00+00:00" };
    const last = { end: "2027-02-01 00:00:00+00:00" };
    for (const rows of [
      [first, last],
      [last, first],
    ]) {
      expect(withTariffs(...rows).offers[0]?.["validity"]).toMatchObject({
        end: "2027-01-01T00:00:00Z",
      });
    }
  });

  test("the captured tariff is one offer of the station, on every plug of the points it names", () => {
    const out = parse({
      main: [fixture("irve-static.csv")],
      tariffs: [fixture("irve-tariffs.csv")],
    });
    // The other captured tariff's charge points are not in the static capture.
    expect(out.offers).toHaveLength(1);
    const offer = out.offers[0]!;
    expect(offer).toMatchObject({
      kind: "energy_tariff",
      subject: { class: "feature", id: `oc:feature:${FEED_ID}:${SEMUR}` },
      currency: "EUR",
      tariffType: "ad_hoc",
      elements: [
        {
          components: [
            { type: "parking_time", price: { amount: "0.25", currency: "EUR" }, vatPct: 20 },
            { type: "flat", price: { amount: "1.25", currency: "EUR" }, vatPct: 20 },
            { type: "energy", price: { amount: "0.33334", currency: "EUR" }, vatPct: 20 },
            { type: "time", price: { amount: "0.25", currency: "EUR" }, vatPct: 20 },
          ],
        },
      ],
      maxPrice: { amount: "28.3334", currency: "EUR" },
      provenance: { upstream: [{ publisher: "QualiCharge", license: "etalab-2.0" }] },
    });
    // OCPI 2.2 has no `tax_included`: a price with a `vat` is before tax.
    expect(offer).toMatchObject({ priceIncludesVat: false });
    const [first, second] = [refs(out, "FRBFCEVDIUF1"), refs(out, "FRBFCEVDIUF2")];
    expect(first.length + second.length).toBeGreaterThan(2);
    for (const ref of [...first, ...second]) expect(ref).toEqual([offer["id"]]);
    expect(drainSkipped(FEED_ID)).toEqual({});
  });

  test("the latest version that has started applies, whatever the order of the rows", () => {
    const out = withTariffs(
      { raw: { elements: [priced(0.5)] }, start: "2026-12-20 00:00:00.5+00:00" },
      { raw: { elements: [priced(0.4)] }, start: "2026-12-01 00:00:00+00:00" },
      { raw: { elements: [priced(0.9)] }, start: "2026-12-29 00:00:00+00:00" },
    );
    expect(prices(out)).toEqual(["0.5"]);
    expect(drainSkipped(FEED_ID)).toEqual({});
  });

  test.each(["2026-12-21T00:00:00Z", "2026-12-21T01:00:00+01:00", undefined])(
    "a later fractional update wins over %s for the same start",
    (previous) => {
      const a = { raw: { last_updated: previous, elements: [priced(0.9)] } };
      const b = { raw: { last_updated: "2026-12-21T00:00:00.500Z", elements: [priced(0.4)] } };
      expect(prices(withTariffs(a, b))).toEqual(["0.4"]);
      expect(prices(withTariffs(b, a))).toEqual(["0.4"]);
    },
  );

  test("versions of one start: the last updated applies, and the same one in any order of the rows", () => {
    const at = (price: number, start: string, lastUpdated: string): Version => ({
      raw: { elements: [priced(price)], last_updated: lastUpdated },
      start,
    });
    const day = "2026-12-20 00:00:00";
    const early = "2026-12-20T00:00:00Z";
    const cases: [Version, Version, string[] | undefined][] = [
      // Microseconds apart, within one millisecond.
      [at(0.5, `${day}.000900+00:00`, early), at(0.6, `${day}.000100+00:00`, early), ["0.5"]],
      // Local times on opposite sides of a millisecond boundary.
      [at(0.5, day, `${day}.001000`), at(0.6, day, `${day}.000900`), ["0.5"]],
      [at(0.5, `${day}+00:00`, "2026-12-21T00:00:00Z"), at(0.6, `${day}+00:00`, early), ["0.5"]],
      // Nothing says which is the later: either, but always the same.
      [at(0.5, `${day}+00:00`, early), at(0.6, `${day}+00:00`, early), undefined],
    ];
    for (const [a, b, expected] of cases) {
      const read = prices(withTariffs(a, b));
      expect(read).toHaveLength(1);
      expect(prices(withTariffs(b, a))).toEqual(read);
      if (expected !== undefined) expect(read).toEqual(expected);
    }
  });

  test("a tariff whose latest version has ended prices nothing; one still to end says when", () => {
    const ended = withTariffs(
      { start: "2026-11-01 00:00:00+00:00" },
      { start: "2026-12-01 00:00:00+00:00", end: "2026-12-28 00:00:00+00:00" },
    );
    expect(ended.offers).toEqual([]);
    expect(refs(ended, "FRBFCEVDIUF1")).not.toContainEqual(expect.anything());
    const ending = withTariffs({ end: "2027-01-01 00:00:00+00:00" });
    expect(ending.offers[0]?.["validity"]).toEqual({
      status: "active",
      end: "2027-01-01T00:00:00Z",
    });
  });

  test("the earlier of the row's end and the tariff's own applies, whichever it is", () => {
    const january = { row: "2027-01-01 00:00:00+00:00", ocpi: "2027-01-01T00:00:00Z" };
    const past = { row: "2026-12-27 00:00:00+00:00", ocpi: "2026-12-27T00:00:00Z" };
    const february = { row: "2027-02-01 00:00:00+00:00", ocpi: "2027-02-01T00:00:00Z" };
    const ending = (row: { row: string }, ocpi: { ocpi: string }) =>
      withTariffs({ end: row.row, raw: { end_date_time: ocpi.ocpi } }).offers.map(
        (o) => (o["validity"] as { end?: string }).end,
      );
    expect(ending(january, past)).toEqual([]);
    expect(ending(past, january)).toEqual([]);
    expect(ending(january, february)).toEqual([january.ocpi]);
    expect(ending(february, january)).toEqual([january.ocpi]);
    expect(drainSkipped(FEED_ID)).toEqual({});
  });

  test("a version whose own start is still to come leaves the one before it in force", () => {
    const later = {
      raw: { elements: [priced(0.9)], start_date_time: "2026-12-29T00:00:00Z" },
      start: "2026-12-20 00:00:00+00:00",
    };
    expect(withTariffs(later).offers).toEqual([]);
    expect(prices(withTariffs(later, { raw: { elements: [priced(0.4)] } }))).toEqual(["0.4"]);
    expect(drainSkipped(FEED_ID)).toEqual({});
  });

  test("a date that cannot be read drops the tariff: no open-ended price, no older version", () => {
    const older = { start: "2026-11-01 00:00:00+00:00" };
    const unreadable: Version[] = [
      { end: "soon" },
      { raw: { end_date_time: "2026-13-45T00:00:00Z" } },
      { raw: { end_date_time: 20270101 } },
      { raw: { start_date_time: "yesterday" } },
      // One readable end does not vouch for the other.
      { end: "2027-01-01 00:00:00+00:00", raw: { end_date_time: "never" } },
    ];
    for (const version of unreadable) {
      expect(withTariffs(older, version).offers, JSON.stringify(version)).toEqual([]);
      expect(drainSkipped(FEED_ID)).toEqual({ malformed: 1 });
    }
  });

  test("a start that cannot be read withholds the tariff, whatever the order of the rows, and no other", () => {
    const current: Version = { raw: { elements: [priced(0.31)] } };
    const later = { elements: [priced(0.99)], last_updated: "2026-12-27T00:00:00Z" };
    const other: Version = { raw: { id: "T2", elements: [priced(0.5)] } };
    const undated: Version[] = [
      { raw: later, start: "soon" },
      { raw: later, start: "" },
      { raw: { ...later, start_date_time: "soon" }, start: "2026-11-01 00:00:00+00:00" },
    ];
    for (const version of undated) {
      for (const rows of [
        [current, version, other],
        [other, version, current],
      ]) {
        expect(prices(withTariffs(...rows)), JSON.stringify(rows)).toEqual(["0.5"]);
        expect(drainSkipped(FEED_ID)).toEqual({ malformed: 1 });
      }
    }
  });

  test("a body that is not the export fails the parse; the export without a row prices nothing", () => {
    const read = (body: string) =>
      parse({ main: [fixture("irve-static.csv")], tariffs: [Buffer.from(body)] });
    for (const body of ["", "<html><body>Maintenance</body></html>", "raw,start,end\n"]) {
      expect(() => read(body), body).toThrow("not QualiCharge's export");
    }
    expect(read("raw,start,end,id_pdc_itinerance\n").offers).toEqual([]);
  });

  test("a version sent again unchanged is the same offer", () => {
    const raw = { start_date_time: "2026-11-01T00:00:00Z" };
    const offerOf = (start: string) => withTariffs({ raw, start }).offers[0];
    expect(offerOf("2026-12-28 00:40:42+00:00")).toEqual(offerOf("2026-12-27 00:42:53+00:00"));
    expect(offerOf("2026-12-28 00:40:42+00:00")?.["validity"]).toEqual({
      status: "active",
      start: "2026-11-01T00:00:00Z",
    });
  });

  test("a point several tariffs name has them all, two parties' under one id included", () => {
    const out = withTariffs(
      { raw: { elements: [priced(0.4)] }, pdcs: ["FRBFCEVDIUF1", "FRBFCEVDIUF2"] },
      { raw: { party_id: "XYZ", elements: [priced(0.6)] }, pdcs: ["FRBFCEVDIUF1"] },
    );
    expect(prices(out)).toEqual(["0.4", "0.6"]);
    const [abc, xyz] = out.offers.map((o) => o["id"]);
    expect(abc).not.toEqual(xyz);
    expect(refs(out, "FRBFCEVDIUF1")[0]).toEqual([abc, xyz]);
    expect(refs(out, "FRBFCEVDIUF2")[0]).toEqual([abc]);
  });

  test("a restriction OCPI does not define drops the tariff, never its restriction or an older version", () => {
    const out = withTariffs(
      { start: "2026-11-01 00:00:00+00:00" },
      { raw: { elements: [priced(0.4), priced(0.1, { min: 60 })] } },
    );
    expect(out.offers).toEqual([]);
    expect(drainSkipped(FEED_ID)).toEqual({ malformed: 1 });
  });

  test("a congestion fee keeps its free minutes, its hourly price and its conditions, in order", () => {
    const congestion = (price: number, restrictions: Record<string, unknown> = {}) => ({
      restrictions: { min_vehicle_soc: 80, min_congestion_threshold: 85, ...restrictions },
      price_components: [{ type: "CONGESTION_TIME", price, step_size: 60 }],
    });
    const out = withTariffs({
      raw: {
        tax_included: "YES",
        elements: [
          congestion(0, { min_duration: 0, max_duration: 300 }),
          congestion(30),
          priced(0.31, { start_time: "00:00", end_time: "08:00" }),
          priced(0.47),
        ],
      },
    });
    expect(sealFailures(out.offers)).toEqual([]);
    expect(out.offers).toHaveLength(1);
    expect(out.offers[0]).toMatchObject({ priceIncludesVat: true });
    const component = (type: string, amount: string, stepSize: number, unit: string) => [
      { type, price: { amount, currency: "EUR" }, stepSize, unit },
    ];
    expect(out.offers[0]?.["elements"]).toEqual([
      {
        components: component("congestion_time", "0", 60, "h"),
        restrictions: {
          minVehicleSocPct: 80,
          minCongestionPct: 85,
          maxDuration: { value: 300, unit: "s" },
        },
      },
      {
        components: component("congestion_time", "30", 60, "h"),
        restrictions: { minVehicleSocPct: 80, minCongestionPct: 85 },
      },
      {
        components: component("energy", "0.31", 1, "kW.h"),
        restrictions: { startTime: "00:00", endTime: "08:00" },
      },
      { components: component("energy", "0.47", 1, "kW.h") },
    ]);
    expect(drainSkipped(FEED_ID)).toEqual({});
  });

  test("a tariff that says nothing of tax makes an offer that says nothing of it", () => {
    const offer = withTariffs({}).offers[0];
    expect(offer).toBeDefined();
    expect(offer).not.toHaveProperty("priceIncludesVat");
    expect(drainSkipped(FEED_ID)).toEqual({});
  });

  test("a row that cannot be read is malformed and leaves the others", () => {
    const out = parse({
      main: [fixture("irve-static.csv")],
      tariffs: [
        table([
          "{not json,2026-12-01 00:00:00+00:00,,[]",
          row({ raw: { id: "T2" }, start: "soon" }),
          row({ raw: { id: "T3", currency: "euros" } }),
          row({ raw: { id: "T4" } }).replace(/"\[[^\]]*\]"$/, "FRBFCEVDIUF1"),
          row({}),
        ]),
      ],
    });
    expect(prices(out)).toEqual(["0.4"]);
    expect(drainSkipped(FEED_ID)).toEqual({ malformed: 4 });
  });

  test("stations merged into one site take their offers along", () => {
    const lines = fixture("irve-static.csv").toString("utf8").split("\n");
    lines[2] = lines[2]!
      .replace(",FRBFCPVDIUF,", ",FRBFCPVDIUG,")
      .replace('"[4.33545, 47.49023]"', '"[4.3355, 47.49023]"');
    const out = parse({
      main: [Buffer.from(lines.join("\n"))],
      tariffs: [table([row({ pdcs: ["FRBFCEVDIUF1", "FRBFCEVDIUF2"] })])],
    });
    expect(site(out, "FRBFCPVDIUG")).toBeUndefined();
    const ids = new Set(out.offers.map((o) => o["id"]));
    for (const offer of out.offers) {
      expect(offer["subject"]).toEqual({ class: "feature", id: `oc:feature:${FEED_ID}:${SEMUR}` });
    }
    for (const evse of ["FRBFCEVDIUF1", "FRBFCEVDIUF2"]) {
      for (const ref of refs(out, evse).flat()) expect(ids).toContain(ref);
      expect(refs(out, evse).flat()).not.toHaveLength(0);
    }
  });

  test("the statuses are read alike with tariffs beside them", () => {
    const { full, status } = fullAndStatus(
      "irve",
      catalogFeed(FEED_ID),
      {
        main: [fixture("irve-static.csv")],
        status: [
          Buffer.from(
            "id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage\nFRBFCEVDIUF1,en_service,libre,2026-12-28T10:00:00Z\n",
          ),
        ],
        tariffs: [fixture("irve-tariffs.csv")],
      },
      parseContext(FETCHED),
    );
    expect(full.observations).toHaveLength(1);
    expect(byReadingId(status.observations)).toEqual(byReadingId(full.observations));
  });
});
