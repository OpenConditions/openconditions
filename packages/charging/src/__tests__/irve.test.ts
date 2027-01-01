import { drainSkipped, type ParseOutput } from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { readDelimited } from "../formats/delimited.js";
import { catalogFeed, fixture, parseContext } from "./helpers/charging-feed.js";
import { chargingParser } from "./helpers/charging-parser.js";
import { components, evsesOf, siteFor } from "./helpers/components.js";
import { byReadingId, fullAndStatus } from "./helpers/status-only.js";

const FETCHED = "2026-10-06T02:45:56Z";
const FEED_ID = "fr-irve-charging";

beforeEach(() => {
  drainSkipped(FEED_ID);
});

const STATUS_HEADER =
  "id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage,etat_prise_type_2,etat_prise_type_combo_ccs,etat_prise_type_chademo,etat_prise_type_ef";

const parse = chargingParser("irve", FEED_ID, FETCHED);

const site = siteFor(FEED_ID);
const readings = (out: ParseOutput) =>
  out.observations.map((o) => ({
    key: (o["subject"] as { componentKey: string }).componentKey,
    value: (o["result"] as { value: string }).value,
    at: (o["phenomenonTime"] as { instant: string }).instant,
  }));

const both = () =>
  parse({ main: [fixture("irve-static.csv")], status: [fixture("irve-dynamic.csv")] });

function nearbyStations() {
  const lines = fixture("irve-static.csv").toString("utf8").split("\n");
  // The second PDC under a station of its own, 4 m east: one station per charger.
  const second = lines[2]!
    .replace(",FRBFCPVDIUF,", ",FRBFCPVDIUG,")
    .replace('"[4.33545, 47.49023]"', '"[4.3355, 47.49023]"');
  expect(second).toContain(",FRBFCPVDIUG,");
  expect(second).toContain('"[4.3355, 47.49023]"');
  expect(second).toContain(",FRBFCEVDIUF2,");
  lines[2] = second;
  return Buffer.from(lines.join("\n"));
}

describe("irve", () => {
  test("IRVE: two PDCs of one station are two EVSEs; 'occupe' is occupied, read at its horodatage", () => {
    const out = both();
    const station = site(out, "FRBFCPVDIUF");
    expect(evsesOf(station).map((e) => e.key)).toEqual(["FRBFCEVDIUF1", "FRBFCEVDIUF2"]);
    expect(evsesOf(station)[0]).toMatchObject({
      externalIds: [{ scheme: "emi3:evse", id: "FRBFCEVDIUF1" }],
      details: { evseId: "FRBFCEVDIUF1" },
    });
    // The PDC's nominal power is the Type 2 plug's; the domestic socket on the
    // same PDC is not rated by it, and a cable the source does not state is left open.
    const plugs = components(station).filter((c) => c.parentKey === "FRBFCEVDIUF2");
    expect(plugs.map((c) => c.details)).toEqual([
      { kind: "connector", v: 1, standard: "IEC_62196_T2", current: "ac", maxPowerKw: 22 },
      { kind: "connector", v: 1, standard: "DOMESTIC_E", format: "socket", current: "ac" },
    ]);
    expect(plugs.map((c) => c.key)).toEqual(["FRBFCEVDIUF2/2", "FRBFCEVDIUF2/ef"]);
    expect(station).toMatchObject({
      name: [{ lang: "fr", text: "SICECO - SEMUR-EN-AUXOIS - Park. Rue Jean Jacques Collenot" }],
      operator: {
        name: [{ lang: "fr", text: "Citeos Mobilité Electrique Paris - Cogelum IDF" }],
        // "tel:+33-9-72-76-22-10"
        phone: "+33-9-72-76-22-10",
      },
      location: { geometry: { type: "Point", coordinates: [4.33545, 47.49023] } },
      openingHours: { osm: "24/7" },
      access: { audience: "public" },
    });
    expect(readings(out).filter((r) => r.key.startsWith("FRBFCEVDIUF"))).toEqual([
      // The reading is as of the status time the source gives it.
      { key: "FRBFCEVDIUF1", value: "out_of_order", at: "2026-10-05T16:55:37.034Z" },
      { key: "FRBFCEVDIUF2", value: "occupied", at: "2026-10-06T02:01:51.861Z" },
    ]);
  });

  test("IRVE: one operator's stations within 15 m are one site", () => {
    const out = parse({
      main: [nearbyStations()],
      status: [fixture("irve-dynamic.csv")],
    });
    expect(site(out, "FRBFCPVDIUG")).toBeUndefined();
    const station = site(out, "FRBFCPVDIUF");
    expect(evsesOf(station).map((e) => e.key)).toEqual(["FRBFCEVDIUF1", "FRBFCEVDIUF2"]);
    expect(readings(out).filter((r) => r.key.startsWith("FRBFCEVDIUF"))).toHaveLength(2);
  });

  test("IRVE: the tarification is the site's tariff text, the horaires OSM hours when they parse", () => {
    const out = both();
    expect(site(out, "FRBFCPVDIUF")?.["details"]).toMatchObject({
      tariffText: [
        {
          lang: "fr",
          text: "par défaut :  prix de départ 1.25€, 0.33334€ par kwh de charge, 0.25€ par heure de charge, 0.25€ par heure d'occupation hors charge",
        },
      ],
    });
    const acelec = site(out, "FR073P777022");
    expect(acelec).toMatchObject({ openingHours: { osm: "Mo-Fr 08:00-19:00" } });
    expect(acelec?.["details"]).toMatchObject({
      tariffText: [{ lang: "fr", text: "0.27€/kWh+0.10€/min pour les non abonnées" }],
    });
    // "08:00-08:00" is no span the grammar can read: the publisher's text stays.
    const unclear = site(out, "FR073PCAMAIEUFR");
    expect(unclear?.["openingHours"]).toBeUndefined();
    expect(unclear?.["details"]).toMatchObject({
      openingHoursText: [{ lang: "fr", text: "Mo-Su 08:00-08:00" }],
    });
    expect(out.offers).toEqual([]);
  });

  test("IRVE: stations without an id are grouped by position; the other statuses map as written", () => {
    const out = both();
    const grouped = out.features.find((f) =>
      components(f).some((c) => c.key === "FRGFXED2240A001A01"),
    );
    expect(grouped?.["id"]).toBe("oc:feature:fr-irve-charging:44.72637,4.59740");
    expect(evsesOf(grouped).map((e) => e.key)).toEqual([
      "FRGFXED2240A001A01",
      "FRGFXED2240A001A02",
    ]);
    expect(readings(out).filter((r) => r.key.startsWith("ATHTBE"))).toEqual([
      { key: "ATHTBE1012062", value: "out_of_order", at: "2026-10-05T13:09:46Z" },
      { key: "ATHTBE1012063", value: "available", at: "2026-10-05T13:09:46Z" },
    ]);

    const status = (rows: string) =>
      readings(
        parse({
          main: [fixture("irve-static.csv")],
          status: [Buffer.from(`id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage\n${rows}\n`)],
        }),
      );
    expect(
      status(
        [
          "FRBFCEVDIUF1,en_service,reserve,2026-10-05T10:00:00Z",
          "FRBFCEVDIUF2,en_service,inconnu,2026-10-05T10:00:00Z",
          "ATHTBE1012062,inconnu,libre,2026-10-05T10:00:00Z",
          "UNLISTED,en_service,libre,2026-10-05T10:00:00Z",
        ].join("\n"),
      ).map((r) => [r.key, r.value]),
    ).toEqual([
      ["FRBFCEVDIUF1", "reserved"],
      ["FRBFCEVDIUF2", "unknown"],
      // Free, but of a point nobody knows to be working.
      ["ATHTBE1012062", "unknown"],
    ]);
  });

  test("IRVE: a repeated PDC row is no rejection and a repeated status is one reading of the newest", () => {
    const lines = fixture("irve-static.csv").toString("utf8").split("\n");
    const doubled = Buffer.from([...lines, lines[1]].join("\n"));
    const out = parse({
      main: [doubled],
      status: [
        Buffer.from(
          [
            "id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage",
            "FRBFCEVDIUF1,en_service,libre,2026-10-05T10:00:00Z",
            "FRBFCEVDIUF1,en_service,occupe,2026-10-05T12:00:00Z",
            "FRBFCEVDIUF1,hors_service,inconnu,2026-10-05T11:00:00Z",
          ].join("\n"),
        ),
      ],
    });
    expect(drainSkipped(FEED_ID)).toEqual({});
    expect(evsesOf(site(out, "FRBFCPVDIUF")).map((e) => e.key)).toEqual([
      "FRBFCEVDIUF1",
      "FRBFCEVDIUF2",
    ]);
    expect(readings(out)).toEqual([
      { key: "FRBFCEVDIUF1", value: "occupied", at: "2026-10-05T12:00:00Z" },
    ]);
  });

  test("IRVE: a PDC two stations claim stands at the lower id, with neither status nor tariff", () => {
    const [header, first] = fixture("irve-static.csv").toString("utf8").split("\n");
    const conflict = first!.replace(",FRBFCPVDIUF,", ",FRBFCPVDIUG,");
    const tariff = JSON.stringify({
      country_code: "FR",
      party_id: "ABC",
      id: "T1",
      currency: "EUR",
      elements: [{ price_components: [{ type: "ENERGY", price: 0.4, step_size: 1 }] }],
    }).replaceAll('"', '""');
    const tariffs = [
      Buffer.from(
        `raw,start,end,id_pdc_itinerance\n"${tariff}",2026-10-01T00:00:00Z,,"[""FRBFCEVDIUF1""]"\n`,
      ),
    ];
    const status = [fixture("irve-dynamic.csv")];
    const alone = parse({ main: [Buffer.from([header, first].join("\n"))], status, tariffs });
    expect([alone.observations.length, alone.offers.length]).toEqual([1, 1]);
    drainSkipped(FEED_ID);
    for (const rows of [
      [first, conflict, conflict],
      [conflict, first, conflict],
      [conflict, conflict, first],
    ]) {
      const out = parse({ main: [Buffer.from([header, ...rows].join("\n"))], status, tariffs });
      expect(drainSkipped(FEED_ID)).toEqual({ malformed: 1 });
      expect(evsesOf(site(out, "FRBFCPVDIUF")).map((e) => e.key)).toEqual(["FRBFCEVDIUF1"]);
      expect(site(out, "FRBFCPVDIUG")).toBeUndefined();
      expect(out.observations).toEqual([]);
      expect(out.offers).toEqual([]);
    }
  });

  test("IRVE: the order of the rows decides nothing", () => {
    const [header, ...rows] = fixture("irve-static.csv").toString("utf8").trimEnd().split("\n");
    // A station's points disagree on its name, and one point has an older row and a tied one.
    rows[1] = rows[1]!.replace("Park. Rue Jean Jacques Collenot", "Parking");
    rows.push(
      rows[0]!.replace(",2025-09-26,", ",2024-09-26,").replace(",22.0,", ",7.4,"),
      rows[2]!.replace(",22.0,", ",11.0,"),
    );
    const parsed = (order: readonly string[]) => {
      const out = parse({
        main: [Buffer.from([header, ...order].join("\n"))],
        status: [fixture("irve-dynamic.csv")],
      });
      const byId = (a: Record<string, unknown>, b: Record<string, unknown>) =>
        String(a["id"]) < String(b["id"]) ? -1 : 1;
      return { sites: out.features.toSorted(byId), readings: out.observations.toSorted(byId) };
    };
    const out = parsed(rows);
    expect(parsed(rows.toReversed())).toEqual(out);
    const semur = out.sites.find((s) => String(s["id"]).endsWith(":FRBFCPVDIUF"));
    expect(semur?.["name"]).toEqual([
      { lang: "fr", text: "SICECO - SEMUR-EN-AUXOIS - Park. Rue Jean Jacques Collenot" },
    ]);
    // The older row of the first point does not rate it.
    const plugs = components(semur).filter((c) => c.key === "FRBFCEVDIUF1/2");
    expect(plugs.map((c) => c.details["maxPowerKw"])).toEqual([22]);
  });

  /** One Semur point per position, all of its station; an empty one is no position. */
  const semurAt = (...positions: string[]) => {
    const [header, first] = fixture("irve-static.csv").toString("utf8").split("\n");
    const rows = positions.map((position, i) =>
      first!
        .replace(",FRBFCEVDIUF1,", `,FRBFCEVDIUF${i + 1},`)
        .replace("Park. Rue Jean Jacques Collenot", `Place ${i + 1}`)
        .replace('"[4.33545, 47.49023]"', position === "" ? "" : `"[${position}]"`)
        .replace(",4.33545,47.49023,", position === "" ? ",,," : `,${position.replace(" ", "")},`),
    );
    return parse({
      main: [Buffer.from([header, ...rows].join("\n"))],
      status: [fixture("irve-dynamic.csv")],
    });
  };
  const placed = (out: ParseOutput) =>
    out.features.map((f) => [
      String(f["id"]).replace(/^oc:feature:fr-irve-charging:/, ""),
      (f["location"] as { geometry: { coordinates: number[] } }).geometry.coordinates,
      evsesOf(f).map((e) => e.key),
    ]);

  test("IRVE: a station id written on places over a kilometre apart is a site per place", () => {
    const out = semurAt("4.33545, 47.49023", "4.36, 47.49023", "4.34, 47.49023", "4.361, 47.49023");
    const [own, other] = out.features;
    expect(placed(out)).toEqual([
      ["FRBFCPVDIUF", [4.33545, 47.49023], ["FRBFCEVDIUF1", "FRBFCEVDIUF3"]],
      [expect.stringContaining("FRBFCEVDIUF2"), [4.36, 47.49023], ["FRBFCEVDIUF2", "FRBFCEVDIUF4"]],
    ]);
    // Each place is described by its own rows, and its points' statuses stand on it.
    const name = (f: typeof own) => (f?.["name"] as { text: string }[] | undefined)?.[0]?.text;
    expect([name(own), name(other)]).toEqual([
      "SICECO - SEMUR-EN-AUXOIS - Place 1",
      "SICECO - SEMUR-EN-AUXOIS - Place 2",
    ]);
    expect(out.observations.map((o) => (o["subject"] as { featureId: string }).featureId)).toEqual([
      own?.["id"],
      other?.["id"],
    ]);
    expect(drainSkipped(FEED_ID)).toEqual({});
  });

  test("IRVE: a position that cannot be the point's own is not published", () => {
    const point = ["FRBFCEVDIUF1", "FRBFCEVDIUF2"];
    // Written twice, off the globe, at sea, with the axes swapped, or absent.
    for (const wrong of ["47.49, 47.49", "4.33, 97.4", "4.33, 3.49", "47.49023, 4.33545", ""]) {
      // The point stands with the other of its station…
      expect(placed(semurAt(wrong, "4.33545, 47.49023"))).toEqual([
        ["FRBFCPVDIUF", [4.33545, 47.49023], point],
      ]);
      expect(drainSkipped(FEED_ID)).toEqual({});
      // …and nowhere without one, or where the station is several places.
      const reason = wrong === "" ? "no_geometry" : "malformed";
      expect(semurAt(wrong).features).toEqual([]);
      expect(drainSkipped(FEED_ID)).toEqual({ [reason]: 1 });
      expect(placed(semurAt("4.33545, 47.49023", "4.4, 47.49023", wrong))).toHaveLength(2);
      expect(drainSkipped(FEED_ID)).toEqual({ [reason]: 1 });
    }
  });

  test("IRVE: only a mainland commune holds its points to the mainland", () => {
    const [header, first] = fixture("irve-static.csv").toString("utf8").split("\n");
    const reunion = first!
      .replace('"[4.33545, 47.49023]"', '"[55.45, -20.88]"')
      .replace(",4.33545,47.49023,", ",55.45,-20.88,");
    for (const insee of ["97411", ""]) {
      const row = reunion.replace(",21603,", `,${insee},`);
      const out = parse({ main: [Buffer.from([header, row].join("\n"))] });
      expect(placed(out)).toEqual([["FRBFCPVDIUF", [55.45, -20.88], ["FRBFCEVDIUF1"]]]);
    }
  });

  /** A static file of the first Semur row, once per entry, with its columns changed. */
  const semurRows = (...changes: Record<string, string>[]) => {
    const body = fixture("irve-static.csv");
    const header = body.toString("utf8").split("\n", 1)[0]!.split(",");
    const rows: Record<string, string>[] = [];
    readDelimited(body, { delimiter: ",", columns: header }, (row) => rows.push(row));
    const cell = (value: string) => `"${value.replaceAll('"', '""')}"`;
    const lines = changes.map((change) => {
      const row: Record<string, string> = { ...rows[0], ...change };
      return header.map((column) => cell(row[column] ?? "")).join(",");
    });
    return [header.join(","), ...lines];
  };
  const at = (position: string) => {
    const [lon = "", lat = ""] = position.split(", ");
    return {
      coordonneesXY: `[${position}]`,
      consolidated_longitude: lon,
      consolidated_latitude: lat,
    };
  };
  /** The parse of the rows, the same whatever their order. */
  const inAnyOrder = (changes: Record<string, string>[], status = STATUS_HEADER) => {
    const [header, ...rows] = semurRows(...changes);
    const [first, ...others] = [rows, rows.toReversed(), [...rows.slice(1), rows[0]]].map(
      (order) => {
        drainSkipped(FEED_ID);
        const out = parse({
          main: [Buffer.from([header, ...order].join("\n"))],
          status: [Buffer.from(status)],
        });
        return { out, skipped: drainSkipped(FEED_ID) };
      },
    );
    for (const other of others) expect(other).toEqual(first);
    return first!;
  };

  test("IRVE: a row that does not stand for its point describes no site", () => {
    const details = (name: string) => ({
      nom_station: name,
      nom_operateur: `Operator of ${name}`,
      tarification: `Tariff of ${name}`,
      paiement_cb: String(name === "B"),
    });
    const described = (out: ParseOutput) =>
      out.features.map((f) => [
        (f["name"] as { text: string }[])[0]?.text,
        (f["operator"] as { name: { text: string }[] }).name[0]?.text,
        (f["details"] as { tariffText: { text: string }[] }).tariffText[0]?.text,
        ((f["access"] as { payment?: string[] }).payment ?? []).includes("credit_card"),
      ]);
    const of = (name: string) => [name, `Operator of ${name}`, `Tariff of ${name}`, name === "B"];
    // Station B's claim of the first point lost, and with it what that row says.
    const claimed = inAnyOrder([
      { id_station_itinerance: "FRA", id_pdc_itinerance: "FRAAAE1", ...details("A") },
      { id_station_itinerance: "FRB", id_pdc_itinerance: "FRAAAE1", ...details("A2") },
      { id_station_itinerance: "FRB", id_pdc_itinerance: "FRAAAE2", ...details("B") },
    ]);
    expect(described(claimed.out)).toEqual([of("A"), of("B")]);
    // An older row of the leading point, at the position of the other one.
    const older = inAnyOrder([
      { id_pdc_itinerance: "FRAAAE1", date_maj: "2020-01-01", ...details("Old") },
      { id_pdc_itinerance: "FRAAAE1", ...at("4.336, 47.49023"), ...details("New") },
      { id_pdc_itinerance: "FRAAAE2", ...details("B") },
    ]);
    expect(described(older.out)).toEqual([of("New")]);
  });

  test("IRVE: one row alone says what a point and its site are", () => {
    // Two rows of one date and point: the site takes the name and the power of the same one.
    const { out } = inAnyOrder([
      { nom_station: "A", puissance_nominale: "7.4" },
      { nom_station: "B", puissance_nominale: "22" },
    ]);
    const [only] = out.features;
    const power = components(only).find((c) => c.key === "FRBFCEVDIUF1/2")?.details["maxPowerKw"];
    expect([
      ["A", 7.4],
      ["B", 22],
    ]).toContainEqual([
      (only as { name?: { text: string }[] } | undefined)?.name?.[0]?.text,
      power,
    ]);
  });

  test("IRVE: a bay reserved for both disabled drivers and two-wheelers is read as neither", () => {
    const bay = (accessibilite_pmr: string, station_deux_roues: string) => {
      const { out } = inAnyOrder([
        {
          accessibilite_pmr,
          station_deux_roues,
          implantation_station: "Parking privé réservé à la clientèle",
        },
      ]);
      const { parkingRestrictions, wheelchairAccessible } = evsesOf(out.features[0])[0]!.details;
      return [parkingRestrictions, wheelchairAccessible];
    };
    // The contradiction takes the accessibility with it, and nothing else.
    expect(bay("Réservé PMR", "true")).toEqual([["customers"], undefined]);
    expect(bay("Réservé PMR", "false")).toEqual([["customers", "disabled"], true]);
    expect(bay("Accessible mais non réservé PMR", "true")).toEqual([
      ["customers", "motorcycles"],
      true,
    ]);
  });

  test("IRVE: a point outside roaming never takes the key of a roaming one", () => {
    const status = `${STATUS_HEADER}\nFRAAAE1,en_service,libre,2026-10-05T10:00:00Z,,fonctionnel,,`;
    const { out, skipped } = inAnyOrder(
      [
        {
          id_pdc_itinerance: "FRAAAE1",
          id_pdc_local: "",
          prise_type_ef: "false",
          prise_type_2: "false",
          prise_type_combo_ccs: "true",
        },
        {
          id_pdc_itinerance: "",
          id_pdc_local: "FRAAAE1",
          prise_type_ef: "false",
          prise_type_2: "true",
          ...at("4.336, 47.49023"),
        },
      ],
      status,
    );
    expect(skipped).toEqual({});
    const [only] = out.features;
    expect(only).toMatchObject({ location: { geometry: { coordinates: [4.33545, 47.49023] } } });
    expect(components(only).map((c) => c.key)).toEqual([
      "FRAAAE1",
      "FRAAAE1/combo_ccs",
      "FRAAAE1:2",
      "FRAAAE1:2/2",
    ]);
    expect(evsesOf(only).map((e) => e.externalIds?.length ?? 0)).toEqual([1, 0]);
    expect(readings(out).map((r) => r.key)).toEqual(["FRAAAE1", "FRAAAE1/combo_ccs"]);
    // Two ids the model writes alike are two points, each with its own status.
    const alike = inAnyOrder(
      [{ id_pdc_itinerance: "A/1" }, { id_pdc_itinerance: "A_1" }],
      `${STATUS_HEADER}\nA/1,en_service,libre,2026-10-05T10:00:00Z,,,,\nA_1,en_service,occupe,2026-10-05T10:00:00Z,,,,`,
    ).out;
    expect(evsesOf(alike.features[0]).map((e) => e.key)).toEqual(["A_1", "A_1:2"]);
    expect(readings(alike).map((r) => [r.key, r.value])).toEqual(
      expect.arrayContaining([
        ["A_1", expect.any(String)],
        ["A_1:2", expect.any(String)],
      ]),
    );
  });

  test("IRVE: no two points of one place are over a kilometre apart", () => {
    // 0.9 km either side of the first point.
    const { out } = inAnyOrder([
      { id_pdc_itinerance: "FRAAAE1", ...at("4.33545, 47.49023") },
      { id_pdc_itinerance: "FRAAAE2", ...at("4.33545, 47.49823") },
      { id_pdc_itinerance: "FRAAAE3", ...at("4.33545, 47.48223") },
    ]);
    expect(placed(out).map(([id, , points]) => [id, points])).toEqual([
      ["FRBFCPVDIUF", ["FRAAAE1", "FRAAAE2"]],
      ["FRBFCPVDIUF:FRAAAE3", ["FRAAAE3"]],
    ]);
  });

  test("IRVE: the id of a further place is never another station's", () => {
    const far = at("4.36, 47.49023");
    const other = at("4.4, 47.49023");
    const { out } = inAnyOrder([
      { id_station_itinerance: "FRA", id_pdc_itinerance: "FRAAAE1" },
      { id_station_itinerance: "FRA", id_pdc_itinerance: "FRAAAE2", ...far },
      { id_station_itinerance: "FRA:FRAAAE2", id_pdc_itinerance: "FRAAAE3", ...other },
    ]);
    expect(new Set(placed(out).map(([id, , points]) => `${id} ${points}`))).toEqual(
      new Set(["FRA FRAAAE1", "FRA:FRAAAE2:2 FRAAAE2", "FRA:FRAAAE2 FRAAAE3"]),
    );
  });

  test("IRVE: a long run of digits costs no more than its length", () => {
    const started = performance.now();
    const { out } = inAnyOrder([{ ...at("4.33545, 47.49023"), coordonneesXY: "9".repeat(64_000) }]);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(out.features).toHaveLength(1);
  });

  test("IRVE: an update date that is none loses to one that is", () => {
    for (const date_maj of ["inconnue", "2026-02-30", "2099", ""]) {
      const { out } = inAnyOrder([
        { nom_station: "Dated", date_maj: "2025-09-26" },
        { nom_station: "Undated", date_maj },
      ]);
      expect(out.features[0]?.["name"]).toEqual([{ lang: "fr", text: "Dated" }]);
    }
  });

  test("IRVE: a placeholder is no local id", () => {
    const { out, skipped } = inAnyOrder([
      { id_pdc_itinerance: "FRAAAE1", id_pdc_local: "N/A" },
      { id_pdc_itinerance: "Non concerné", id_pdc_local: "N/A" },
    ]);
    expect(skipped).toEqual({ malformed: 1 });
    expect(evsesOf(out.features[0]).map((e) => [e.key, e.details["uid"]])).toEqual([
      ["FRAAAE1", undefined],
    ]);
  });

  test("IRVE: a status the source last changed over thirty days ago is no live reading", () => {
    const out = parse({
      main: [fixture("irve-static.csv")],
      status: [
        Buffer.from(
          [
            "id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage",
            "FRBFCEVDIUF1,en_service,libre,2026-07-30 10:31:30.264000+00:00",
            "FRBFCEVDIUF2,en_service,libre,2026-10-05 10:31:30.264000+00:00",
          ].join("\n"),
        ),
      ],
    });
    expect(readings(out)).toEqual([
      { key: "FRBFCEVDIUF2", value: "available", at: "2026-10-05T10:31:30.264Z" },
    ]);
  });

  test("IRVE: status alone, through the full parse's index, gives the full parse's readings", () => {
    const { full, status } = fullAndStatus(
      "irve",
      catalogFeed("fr-irve-charging"),
      { main: [fixture("irve-static.csv")], status: [fixture("irve-dynamic.csv")] },
      parseContext(FETCHED),
    );
    expect(full.observations.length).toBeGreaterThan(0);
    expect(byReadingId(status.observations)).toEqual(byReadingId(full.observations));
  });

  test("IRVE: status alone lands on the site a merged station joined; an unknown PDC is rejected", () => {
    const rows = [
      "id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage",
      "FRBFCEVDIUF1,en_service,libre,2026-10-05T10:00:00Z",
      "FRBFCEVDIUF2,en_service,occupe,2026-10-05T10:00:00Z",
      "UNLISTED,en_service,libre,2026-10-05T10:00:00Z",
      "FRBFCEVDIUF2,en_service,libre,2026-10-05T10:00:00Z",
    ].join("\n");
    const { full, status } = fullAndStatus(
      "irve",
      catalogFeed("fr-irve-charging"),
      { main: [nearbyStations()], status: [Buffer.from(rows)] },
      parseContext(FETCHED),
    );
    expect(byReadingId(status.observations)).toEqual(byReadingId(full.observations));
    expect(status.observations.map((o) => o["subject"])).toEqual([
      {
        kind: "feature",
        featureId: "oc:feature:fr-irve-charging:FRBFCPVDIUF",
        componentKey: "FRBFCEVDIUF1",
      },
      {
        kind: "feature",
        featureId: "oc:feature:fr-irve-charging:FRBFCPVDIUF",
        componentKey: "FRBFCEVDIUF2",
      },
    ]);
    expect(status.rejected).toBe(1);
  });

  test("IRVE: the aménageur is the owner, the observations the description, the local id the uid", () => {
    const out = both();
    const acelec = site(out, "FR073P777022");
    expect(acelec).toMatchObject({
      owner: { name: [{ lang: "fr", text: "Acelec" }] },
      description: [
        {
          lang: "fr",
          text: "Recharge uniquement pendent les heures d'ouverture. Recharge pas QRcode, RFID....",
        },
      ],
    });
    expect(evsesOf(acelec)[0]?.details).toMatchObject({
      evseId: "FR073ERJ5G5279",
      uid: "FR073E77700221",
    });
    // "Parking privé à usage public" is a car park; "Voirie" the street.
    expect(acelec?.["details"]).toMatchObject({ parkingType: "parking_lot" });
    expect(site(out, "FRBFCPVDIUF")?.["details"]).toMatchObject({ parkingType: "on_street" });
  });

  test("IRVE: the postcode and commune are read from the end of the address", () => {
    const [header, , , acelec] = fixture("irve-static.csv").toString("utf8").split("\n");
    const addressOf = (written: string, insee = "") => {
      const row = acelec!.replace(
        '"3 avenue irene joliot curie, 77700 Bailly-romainvilliers",77018,',
        `"${written}",${insee},`,
      );
      expect(row).toContain(`"${written}",${insee},`);
      const out = parse({ main: [Buffer.from([header, row].join("\n"))] });
      const location = site(out, "FR073P777022")?.["location"] as { address: object };
      return location.address;
    };
    const read = (text: string, parts: object) => ({ text, country: "FR", ...parts });

    const schema = "3 avenue irene joliot curie, 77700 Bailly-romainvilliers";
    expect(addressOf(schema, "77018")).toEqual(
      read(schema, { postalCode: "77700", city: "Bailly-romainvilliers" }),
    );
    const france = "287 Avenue Bel Air 06270 Villeneuve-Loubet, France";
    expect(addressOf(france)).toEqual(
      read(france, { postalCode: "06270", city: "Villeneuve-Loubet" }),
    );
    const swapped = "276 Rue Centrale, Mesquer 44420 France";
    expect(addressOf(swapped)).toEqual(read(swapped, { postalCode: "44420", city: "Mesquer" }));
    const corsica = "1 Cours Napoléon 20000 Ajaccio";
    expect(addressOf(corsica, "2A004")).toEqual(
      read(corsica, { postalCode: "20000", city: "Ajaccio" }),
    );
    // The INSEE code in the postcode's place is no postcode.
    const code = "16 Rue Jean Jacques Collenot 21603 SEMUR-EN-AUXOIS";
    expect(addressOf(code, "21603")).toEqual(read(code, { city: "SEMUR-EN-AUXOIS" }));
    // Another département than the row's commune, no commune, a house number, no code.
    for (const [text, insee] of [
      ["28 Rue des Mourettes, 26000 Valence", "83119"],
      ["12 Rue Denis Papin 37300", ""],
      ["10350 Route de Lyon", ""],
      ["250, Rte de Rives", ""],
    ] as const) {
      expect(addressOf(text, insee)).toEqual(read(text, {}));
    }
  });

  test("IRVE: the captured files leave nothing unread", () => {
    both();
    expect(drainSkipped(FEED_ID)).toEqual({});
  });

  test("IRVE: a point outside roaming is keyed by its operator's id; one with neither id is malformed", () => {
    const lines = fixture("irve-static.csv").toString("utf8").split("\n");
    const acelec = lines[3]!;
    const local = acelec.replace(",FR073ERJ5G5279,", ",Non concerné,");
    const neither = acelec.replace(",FR073ERJ5G5279,FR073E77700221,", ",Non concerné,,");
    const out = parse({ main: [Buffer.from([lines[0], local, local, neither].join("\n"))] });
    const evses = evsesOf(site(out, "FR073P777022"));
    expect(evses.map((e) => e.key)).toEqual(["FR073E77700221"]);
    expect(evses[0]).not.toHaveProperty("externalIds");
    expect(out.statusIndex?.has("FR073E77700221")).toBe(false);
    expect(out.rejected ?? 0).toBe(0);
    expect(drainSkipped(FEED_ID)).toEqual({ malformed: 1 });
  });

  test("IRVE: dropped rows and unread values are counted by reason", () => {
    const lines = fixture("irve-static.csv").toString("utf8").split("\n");
    const [header, semur1, , acelec1, acelec2] = lines as [string, string, string, string, string];
    const rows = [
      header,
      semur1,
      // No position: neither coordonneesXY nor the consolidated columns.
      semur1
        .replace(",FRBFCPVDIUF,", ",FRBFCPVDIUG,")
        .replace(",FRBFCEVDIUF1,", ",FRBFCEVDIUG1,")
        .replace('"[4.33545, 47.49023]"', "")
        .replace(",4.33545,47.49023,", ",,,"),
      // The second Acelec point, and again under another station: a conflict.
      acelec2,
      acelec2.replace(",FR073P777022,", ",FR073P777023,"),
      // A plug flag that is no Table Schema boolean, and a location the schema does not list.
      acelec1
        .replace(",22.0,false,true,", ",22.0,false,oui,")
        .replace(",Parking privé à usage public,", ",Parking souterrain,"),
    ];
    const status = [
      "id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage,etat_prise_type_2,etat_prise_type_combo_ccs,etat_prise_type_chademo,etat_prise_type_ef",
      "FRBFCEVDIUF1,en_panne,libre,2026-10-05T10:00:00Z,,,,",
      "FR073ERJ5G5279,en_service,disponible,2026-10-05T10:00:00Z,ok,,,",
      ",en_service,libre,2026-10-05T10:00:00Z,,,,",
      "UNLISTED,en_service,libre,2026-10-05T10:00:00Z,,,,",
    ];
    const out = parse({
      main: [Buffer.from(rows.join("\n"))],
      status: [Buffer.from(status.join("\n"))],
    });
    expect(drainSkipped(FEED_ID)).toEqual({ no_geometry: 1, malformed: 2, unknown_value: 5 });
    // The pipeline counts dropped rows among the rejected from the skips; the parse adds none.
    expect(out.rejected ?? 0).toBe(0);
    // A plug flag that does not read is no plug; an unlisted state or occupancy reads as unknown.
    const acelec = site(out, "FR073P777022");
    expect(components(acelec).filter((c) => c.parentKey === "FR073ERJ5G5279")).toEqual([]);
    expect(acelec?.["details"]).not.toHaveProperty("parkingType");
    expect(readings(out).map((r) => [r.key, r.value])).toEqual([
      ["FRBFCEVDIUF1", "unknown"],
      ["FR073ERJ5G5279", "unknown"],
    ]);
  });

  test.each([
    "",
    "<!doctype html><body>Sign in</body>",
    "Unavailable, try again later",
    "station;bogus\nxxx;bbb\n",
    "id_pdc_itinerance,horodatage",
    `${STATUS_HEADER},etat_pdc`,
    `${STATUS_HEADER}\n"unterminated`,
    `${STATUS_HEADER}\ntruncated,record`,
    `ignored,${STATUS_HEADER}\nunavailable`,
    `${STATUS_HEADER}\n"bad"id,en_service,libre,${FETCHED},,,,`,
    `${STATUS_HEADER}\nba"d,en_service,libre,${FETCHED},,,,`,
  ])("IRVE: an invalid dynamic export cannot state absence (%s)", (body) => {
    const main = [fixture("irve-static.csv")];
    const status = [Buffer.from(body)];
    expect(() => parse({ main, status })).toThrow();
    expect(() =>
      fullAndStatus("irve", catalogFeed(FEED_ID), { main }, parseContext(FETCHED), { status }),
    ).toThrow();
  });

  test("IRVE: only a recognized header with no records states an empty list", () => {
    const main = [fixture("irve-static.csv")];
    const from = (status: Buffer[]) =>
      fullAndStatus("irve", catalogFeed(FEED_ID), { main }, parseContext(FETCHED), { status });
    const header = Buffer.from(`\ufeff${STATUS_HEADER}\r\n`);
    expect(from([header]).status.observations).toEqual([]);
    for (const status of [
      [],
      [Buffer.from(`${STATUS_HEADER}\n,,,,,,,`)],
      [Buffer.from(`${STATUS_HEADER}\nUNKNOWN,en_service,libre,${FETCHED},,,,`)],
      [Buffer.from(`${STATUS_HEADER}\nFRBFCEVDIUF1,en_service,libre,invalid,,,,`)],
    ]) {
      expect(parse({ main, status }).publication?.statesComplete).toBe(false);
      expect(() => from(status)).toThrow(/usable/);
    }
  });

  test("IRVE: status alone counts a row without a PDC id as malformed and rejects an unknown one", () => {
    const rows = [
      "id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage",
      ",en_service,libre,2026-10-05T10:00:00Z",
      "UNLISTED,en_service,libre,2026-10-05T10:00:00Z",
      "FRBFCEVDIUF2,en_service,libre,2026-10-05T10:00:00Z",
    ].join("\n");
    const { status } = fullAndStatus(
      "irve",
      catalogFeed(FEED_ID),
      { main: [fixture("irve-static.csv")], status: [Buffer.from(rows)] },
      parseContext(FETCHED),
    );
    expect(status.rejected).toBe(1);
    // The full parse and the status-only one each count the row.
    expect(drainSkipped(FEED_ID)).toEqual({ malformed: 2 });
  });

  test("IRVE: each plug's state is a connector reading, through the full parse and status alone", () => {
    const rows = [
      "id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage,etat_prise_type_2,etat_prise_type_combo_ccs,etat_prise_type_chademo,etat_prise_type_ef",
      "FRBFCEVDIUF2,en_service,libre,2026-10-05T10:00:00Z,hors_service,,,fonctionnel",
    ].join("\n");
    const { full, status } = fullAndStatus(
      "irve",
      catalogFeed(FEED_ID),
      { main: [fixture("irve-static.csv")], status: [Buffer.from(rows)] },
      parseContext(FETCHED),
    );
    expect(byReadingId(status.observations)).toEqual(byReadingId(full.observations));
    expect(
      full.observations.map((o) => [
        o["property"],
        (o["subject"] as { componentKey: string }).componentKey,
        (o["result"] as { value: string }).value,
      ]),
    ).toEqual([
      ["charging.evse_status", "FRBFCEVDIUF2", "available"],
      ["charging.connector_status", "FRBFCEVDIUF2/ef", "available"],
      ["charging.connector_status", "FRBFCEVDIUF2/2", "out_of_order"],
    ]);
  });

  const DYNAMIC =
    "id_pdc_itinerance,etat_pdc,occupation_pdc,horodatage,etat_prise_type_2,etat_prise_type_combo_ccs,etat_prise_type_chademo,etat_prise_type_ef,origin";
  /** The readings of `rows`, the same in either order of the rows and in a poll of the statuses alone. */
  const reported = (...rows: string[]) => {
    const parsed = (order: readonly string[]) =>
      fullAndStatus(
        "irve",
        catalogFeed(FEED_ID),
        {
          main: [fixture("irve-static.csv")],
          status: [Buffer.from(`${[DYNAMIC, ...order].join("\n")}\n`)],
        },
        parseContext(FETCHED),
      );
    const { full, status } = parsed(rows);
    const reversed = parsed(rows.toReversed()).full;
    expect(byReadingId(status.observations)).toEqual(byReadingId(full.observations));
    expect(byReadingId(reversed.observations)).toEqual(byReadingId(full.observations));
    return Object.fromEntries(readings(full).map((r) => [r.key, [r.value, r.at]]));
  };
  const free = (at: string, origin: string) => `FRBFCEVDIUF1,en_service,libre,${at},,,,,${origin}`;
  const busy = (at: string, origin: string) => `FRBFCEVDIUF1,en_service,occupe,${at},,,,,${origin}`;
  const lost = (at: string, origin: string) => `FRBFCEVDIUF1,inconnu,inconnu,${at},,,,,${origin}`;

  test("IRVE: aggregators that agree give one reading, as of the newest", () => {
    expect(
      reported(free("2026-10-05 12:00:00", "gireve"), free("2026-10-05T11:00:00Z", "qualicharge")),
    ).toEqual({
      // The offset-less time is Paris time, 10:00 UTC.
      FRBFCEVDIUF1: ["available", "2026-10-05T11:00:00Z"],
    });
  });

  test("IRVE: the newest status stands, unless another aggregator contradicts it within two hours", () => {
    const value = (...others: string[]) =>
      reported(free("2026-10-05T12:00:00Z", "gireve"), ...others)["FRBFCEVDIUF1"];
    const at = "2026-10-05T12:00:00Z";
    for (const older of [at, "2026-10-05T11:59:00Z", "2026-10-05T10:00:00Z"]) {
      expect(value(busy(older, "qualicharge"))).toEqual(["unknown", at]);
    }
    for (const older of ["2026-10-05T09:59:59Z", "2026-09-20T12:00:00Z", "2026-08-20T12:00:00Z"]) {
      expect(value(busy(older, "qualicharge"))).toEqual(["available", at]);
    }
    // One that agrees neither settles a contradiction nor hides it.
    const agreeing = free("2026-10-05T11:30:00Z", "eco-movement");
    expect(value(agreeing, busy("2026-10-05T11:00:00Z", "qualicharge"))).toEqual(["unknown", at]);
    expect(value(agreeing, busy("2026-10-05T09:00:00Z", "qualicharge"))).toEqual(["available", at]);
  });

  test("IRVE: an aggregator's newer row replaces its own, two of one time that differ are unknown", () => {
    expect(
      reported(
        busy("2026-10-05T11:00:00Z", "gireve"),
        free("2026-10-05T12:00:00Z", "gireve"),
        free("2026-10-05T10:00:00Z", "qualicharge"),
      ),
    ).toEqual({ FRBFCEVDIUF1: ["available", "2026-10-05T12:00:00Z"] });
    expect(
      reported(busy("2026-10-05T12:00:00Z", "gireve"), free("2026-10-05T12:00:00Z", "gireve")),
    ).toEqual({ FRBFCEVDIUF1: ["unknown", "2026-10-05T12:00:00Z"] });
  });

  test("IRVE: an unknown status hides a known one only when it is newer", () => {
    const known = free("2026-10-05T12:00:00Z", "qualicharge");
    const value = (at: string) => reported(known, lost(at, "gireve"))["FRBFCEVDIUF1"];
    expect(value("2026-10-05T11:00:00Z")).toEqual(["available", "2026-10-05T12:00:00Z"]);
    expect(value("2026-10-05T12:00:00Z")).toEqual(["available", "2026-10-05T12:00:00Z"]);
    expect(value("2026-10-05T13:00:00Z")).toEqual(["unknown", "2026-10-05T13:00:00Z"]);
  });

  test("IRVE: a working plug of a contradicted point is unknown, a plug they all report broken is not", () => {
    const row = (occupancy: string, ef: string, origin: string) =>
      `FRBFCEVDIUF2,en_service,${occupancy},2026-10-05T12:00:00Z,hors_service,,,${ef},${origin}`;
    const at = "2026-10-05T12:00:00Z";
    expect(
      reported(row("libre", "fonctionnel", "gireve"), row("occupe", "", "qualicharge")),
    ).toEqual({
      FRBFCEVDIUF2: ["unknown", at],
      "FRBFCEVDIUF2/2": ["out_of_order", at],
      "FRBFCEVDIUF2/ef": ["unknown", at],
    });
    // The point is free, but one of them says its domestic socket is broken.
    expect(
      reported(row("libre", "fonctionnel", "gireve"), row("libre", "hors_service", "qualicharge")),
    ).toEqual({
      FRBFCEVDIUF2: ["available", at],
      "FRBFCEVDIUF2/2": ["out_of_order", at],
      "FRBFCEVDIUF2/ef": ["unknown", at],
    });
  });

  test("IRVE: a plug does what its point does, as of the older of the two statements", () => {
    const row = (occupancy: string, at: string, ef: string, origin: string) =>
      `FRBFCEVDIUF2,en_service,${occupancy},${at},,,,${ef},${origin}`;
    const [old, now] = ["2026-10-02T12:00:00Z", "2026-10-05T12:00:00Z"];
    const plug = (ef: string, point = row("libre", now, "", "qualicharge")) =>
      reported(row("occupe", old, ef, "gireve"), point);
    // The point is free now; that its plug works was last said three days before.
    expect(plug("fonctionnel")).toEqual({
      FRBFCEVDIUF2: ["available", now],
      "FRBFCEVDIUF2/ef": ["available", old],
    });
    expect(plug("hors_service")["FRBFCEVDIUF2/ef"]).toEqual(["out_of_order", old]);
    // The newest word on the plug counts, not the newest row of the point.
    const later = "2026-10-04T12:00:00Z";
    expect(
      reported(
        row("occupe", old, "hors_service", "gireve"),
        row("occupe", later, "fonctionnel", "eco-movement"),
        row("libre", now, "", "qualicharge"),
      ),
    ).toEqual({
      FRBFCEVDIUF2: ["available", now],
      "FRBFCEVDIUF2/ef": ["available", later],
    });
  });

  test("IRVE: a time on no day of the calendar states no status", () => {
    const fetched = "2026-03-05T12:00:00Z";
    const at = (time: string) => {
      drainSkipped(FEED_ID);
      const out = chargingParser(
        "irve",
        FEED_ID,
        fetched,
      )({
        main: [fixture("irve-static.csv")],
        status: [Buffer.from(`${DYNAMIC}\n${free(time, "gireve")}\n`)],
      });
      return [readings(out).map((r) => r.at), drainSkipped(FEED_ID)];
    };
    for (const time of ["2026-02-30T12:00:00Z", "2026-02-30 12:00:00", "2026-02-29T12:00:00Z"]) {
      expect(at(time)).toEqual([[], { malformed: 1 }]);
    }
    expect(at("2026-02-28T12:00:00Z")).toEqual([["2026-02-28T12:00:00Z"], {}]);
  });

  test("IRVE: Paris time in the hour the clocks repeat is its first pass, in the one they skip unmoved", () => {
    const at = (time: string, fetched: string) =>
      readings(
        chargingParser(
          "irve",
          FEED_ID,
          fetched,
        )({
          main: [fixture("irve-static.csv")],
          status: [Buffer.from(`${DYNAMIC}\n${free(time, "gireve")}\n`)],
        }),
      ).map((r) => r.at);
    // During the first pass its second would be still to come; after it, it would read as too fresh.
    for (const fetched of ["2026-10-25T00:35:00Z", "2026-10-25T03:00:00Z"]) {
      expect(at("2026-10-25 02:30:00", fetched)).toEqual(["2026-10-25T00:30:00Z"]);
    }
    const after = "2026-10-25T03:00:00Z";
    expect(at("2026-10-25 01:59:59", after)).toEqual(["2026-10-24T23:59:59Z"]);
    expect(at("2026-10-25 03:00:00", after)).toEqual(["2026-10-25T02:00:00Z"]);
    // An offset says which of the two it is.
    expect(at("2026-10-25T02:30:00+01:00", after)).toEqual(["2026-10-25T01:30:00Z"]);
    expect(at("2026-10-25T01:30:00Z", after)).toEqual(["2026-10-25T01:30:00Z"]);
    expect(at("2026-03-29 02:30:00", "2026-03-29T03:00:00Z")).toEqual(["2026-03-29T01:30:00Z"]);
  });

  test("IRVE: many rows of one point and time cost no more than their number", () => {
    const at = "2026-10-05T12:00:00Z";
    const rows = Array.from({ length: 4_000 }, (_, i) =>
      (i === 7 ? busy : free)(at, "qualicharge"),
    );
    const started = performance.now();
    const out = parse({
      main: [fixture("irve-static.csv")],
      status: [Buffer.from([DYNAMIC, ...rows].join("\n"))],
    });
    expect(performance.now() - started).toBeLessThan(500);
    expect(readings(out)).toEqual([{ key: "FRBFCEVDIUF1", value: "unknown", at }]);
  });

  test("IRVE: a row whose time does not read, or is still to come, states no status", () => {
    for (const at of ["", "hier", "2026-10-06T02:52:00Z"]) {
      drainSkipped(FEED_ID);
      const out = parse({
        main: [fixture("irve-static.csv")],
        status: [Buffer.from(`${DYNAMIC}\n${free(at, "gireve")}\n`)],
      });
      expect(out.observations).toEqual([]);
      expect(drainSkipped(FEED_ID)).toEqual({ malformed: 1 });
    }
    // Clocks differ by less: the status is as of the fetch.
    expect(reported(free("2026-10-06T02:47:00Z", "gireve"))).toEqual({
      FRBFCEVDIUF1: ["available", FETCHED],
    });
  });
});
