import {
  countSkipped,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
  recordUnread,
  type StatusIndex,
  type StatusOutput,
} from "@openconditions/ingest-framework/importer";
import { type AUDIENCES, haversineMetres, type PAYMENT_METHODS } from "@openconditions/model";
import { colocateSites } from "../colocate.js";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { osmOpeningHours, type WeeklyPeriod } from "../hours.js";
import { compareIds, own, reserveKey, siteId, type Upstream } from "../records.js";
import {
  type ConnectorInput,
  type EvseInput,
  type EvseStatus,
  emi3Of,
  evseKey,
  instantIn,
  type ParkingType,
  parsePowerKw,
  type SiteInput,
  siteDraft,
  statusIsLive,
  utcInstant,
} from "../site.js";
import { indexStatus, type StatusIndexDraft, statusReader, subjectsOf } from "../status.js";
import { tariffDraft } from "../tariff.js";
import { type DelimitedRow, readDelimited } from "./delimited.js";
import { irveTariffs } from "./irve-tariffs.js";
import { placeAt, placeFromText, text, unplacedReason } from "./raw.js";

const ZONE = "Europe/Paris";

/** The columns that describe a site, which the points of one station mostly share. */
const STATION_COLUMNS = [
  "nom_amenageur",
  "siren_amenageur",
  "nom_operateur",
  "telephone_operateur",
  "nom_enseigne",
  "nom_station",
  "implantation_station",
  "adresse_station",
  "code_insee_commune",
  "gratuit",
  "paiement_acte",
  "paiement_cb",
  "paiement_autre",
  "tarification",
  "condition_acces",
  "horaires",
  "observations",
  // Of data.gouv.fr's retired base only: the national access point's has neither.
  "consolidated_code_postal",
  "consolidated_commune",
];

const STATIC_COLUMNS = [
  ...STATION_COLUMNS,
  "id_station_itinerance",
  "coordonneesXY",
  "id_pdc_itinerance",
  "id_pdc_local",
  "puissance_nominale",
  "prise_type_ef",
  "prise_type_2",
  "prise_type_combo_ccs",
  "prise_type_chademo",
  "prise_type_autre",
  "reservation",
  "accessibilite_pmr",
  "station_deux_roues",
  "cable_t2_attache",
  "date_maj",
  "consolidated_longitude",
  "consolidated_latitude",
];

/** The plugs the dynamic schema gives a state of, each by its `etat_prise_type_*` column. */
const PLUG_STATES = ["2", "combo_ccs", "chademo", "ef"] as const;

/** The columns without which a file is not the consolidation. */
const KEY_COLUMNS = ["id_pdc_itinerance", "id_station_itinerance", "coordonneesXY"];

const REQUIRED_STATUS_COLUMNS = [
  "id_pdc_itinerance",
  "etat_pdc",
  "occupation_pdc",
  "horodatage",
] as const;

const STATUS_COLUMNS = [
  ...REQUIRED_STATUS_COLUMNS,
  ...PLUG_STATES.map((plug) => `etat_prise_type_${plug}`),
  // The aggregator a row comes from, which the consolidation adds on request (`include_origin=1`).
  // Without the column every row reads as one aggregator's, whose newest row alone counts.
  "origin",
] as const;

/** Table Schema's boolean values, which the IRVE schema keeps. */
const TRUE_VALUES = new Set(["true", "True", "TRUE", "1"]);
const FALSE_VALUES = new Set(["false", "False", "FALSE", "0"]);

/**
 * A boolean column's value, undefined where the publisher left it empty. A
 * value that is no Table Schema boolean is left unread and counted.
 */
function booleanOf(feedId: string, raw: string | undefined): boolean | undefined {
  const value = raw ?? "";
  if (TRUE_VALUES.has(value)) return true;
  if (FALSE_VALUES.has(value)) return false;
  if (value !== "") recordSkipped(feedId, "unknown_value");
  return undefined;
}

/** A placeholder the publishers write where a station or a point has no id. */
const NO_ID = new Set(["", "non concerné", "non concerne", "n/a"]);
const usable = (value: string | undefined): string | undefined => {
  const t = text(value);
  return t === undefined || NO_ID.has(t.toLowerCase()) ? undefined : t;
};

/** Read from the start of a number only, so that a long run of digits is tried once. */
const WRITTEN_POINT = /(?<![\d.])(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/;

/** The INSEE codes of mainland France and Corsica, whose land lies within `MAINLAND`. */
const MAINLAND_INSEE = /^(?:0[1-9]|[1-8]\d|9[0-5]|2[AB])/;
const MAINLAND = { west: -5.5, south: 41, east: 10, north: 51.5 } as const;

/**
 * Whether a position can be the row's: a longitude equal to the latitude is
 * one of them written twice, and a point of a mainland commune does not lie
 * at sea or on another continent, as one with a mistyped or swapped
 * coordinate does.
 */
function plausible([lon, lat]: [number, number], insee: string | undefined): boolean {
  if (lon === lat) return false;
  if (insee === undefined || !INSEE.test(insee) || !MAINLAND_INSEE.test(insee)) return true;
  return (
    lon >= MAINLAND.west && lon <= MAINLAND.east && lat >= MAINLAND.south && lat <= MAINLAND.north
  );
}

/**
 * `[lon, lat]` from `"[2.36, 49.87]"`, else the consolidated columns; without
 * a usable one, whether the row has no position or one that cannot be its own.
 */
function pointOf(row: DelimitedRow): [number, number] | "no_geometry" | "malformed" {
  const m = (row["coordonneesXY"] ?? "").match(WRITTEN_POINT);
  const [lon, lat] = [row["consolidated_longitude"], row["consolidated_latitude"]];
  const written = m === null ? undefined : placeAt(Number(m[2]), Number(m[1]));
  for (const point of [written, placeFromText(lat, lon)]) {
    if (point !== undefined && plausible(point, text(row["code_insee_commune"]))) return point;
  }
  if (m !== null && unplacedReason(m[2], m[1]) === "malformed") return "malformed";
  return unplacedReason(lat, lon);
}

const DAYS: Readonly<Record<string, number>> = { mo: 1, tu: 2, we: 3, th: 4, fr: 5, sa: 6, su: 7 };
const HOURS_TOKEN =
  /\s*(?:(Mo|Tu|We|Th|Fr|Sa|Su)[a-z]*|(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})|([-,;]))\s*/giy;
const padded = (clock: string) => (clock.length === 4 ? `0${clock}` : clock);

/**
 * `horaires` as OSM hours when it reads as weekdays with time spans (`Mo-Fr
 * 08:00-12:00,Mo-Fr 14:00-18:00`, `Mo 00:00-23:59, Tu …`, English day names);
 * undefined for anything else, including a span that ends where it starts.
 */
function hoursOf(raw: string | undefined): string | undefined {
  const value = text(raw);
  if (value === undefined) return undefined;
  if (value === "24/7") return "24/7";
  const periods: WeeklyPeriod[] = [];
  let days: number[] = [];
  let spans: [string, string][] = [];
  let last: number | undefined;
  let range = false;
  const close = (): boolean => {
    if (days.length === 0 && spans.length === 0) return true;
    if (days.length === 0 || spans.length === 0) return false;
    for (const day of days) {
      for (const [from, to] of spans) periods.push({ day, from, to });
    }
    return true;
  };
  HOURS_TOKEN.lastIndex = 0;
  let consumed = 0;
  while (consumed < value.length) {
    const m = HOURS_TOKEN.exec(value);
    if (m === null || m.index !== consumed) return undefined;
    consumed = HOURS_TOKEN.lastIndex;
    if (m[1] !== undefined) {
      const day = DAYS[m[1].toLowerCase()];
      if (day === undefined) return undefined;
      if (range && last !== undefined) {
        for (let d = last; ; d = (d % 7) + 1) {
          if (!days.includes(d)) days.push(d);
          if (d === day) break;
        }
      } else {
        if (spans.length > 0) {
          if (!close()) return undefined;
          days = [];
          spans = [];
        }
        if (!days.includes(day)) days.push(day);
      }
      last = day;
      range = false;
    } else if (m[2] !== undefined && m[3] !== undefined) {
      const from = padded(m[2]);
      const to = padded(m[3]);
      if (from === to) return undefined;
      spans.push([from, to]);
      range = false;
    } else if (m[4] === "-") {
      if (last === undefined || spans.length > 0) return undefined;
      range = true;
    }
  }
  if (range || !close()) return undefined;
  return osmOpeningHours(periods);
}

/** Whether `day` (`YYYY-MM-DD`) is a day of the calendar: `Date` reads 30 February as 2 March. */
function isCalendarDay(day: string): boolean {
  const at = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day) : Number.NaN;
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(day);
}

const AUDIENCE: Readonly<Record<string, (typeof AUDIENCES)[number]>> = {
  "accès libre": "public",
  "accès réservé": "restricted",
};

/**
 * `implantation_station`. A public car park ("en ouvrage, en enclos") and a
 * private one open to the public are both car parks the schema does not say
 * are built over; a fast-charging station is first a place to charge, not to
 * park.
 */
const PARKING: Readonly<Record<string, ParkingType>> = {
  voirie: "on_street",
  "parking public": "parking_lot",
  "parking privé à usage public": "parking_lot",
  "parking privé réservé à la clientèle": "parking_lot",
  "station dédiée à la recharge rapide": "other",
};

/** A car park "réservé à la clientèle, aux usagers" (a hotel, a shop) holds its bays for customers. */
const CUSTOMERS_ONLY = "parking privé réservé à la clientèle";

/**
 * `accessibilite_pmr`: whether a person of reduced mobility can use the
 * point, and whether its bay is signed and reserved for them. Unknown
 * accessibility says neither.
 */
const ACCESSIBILITY: Readonly<Record<string, { accessible?: boolean; reserved?: true }>> = {
  "réservé pmr": { accessible: true, reserved: true },
  "accessible mais non réservé pmr": { accessible: true },
  "non accessible": { accessible: false },
  "accessibilité inconnue": {},
};

/** The schema's SIREN and INSEE commune code patterns. */
const SIREN = /^\d{9}$/;
const INSEE = /^([013-9]\d|2[AB1-9])\d{3}$/;

/**
 * The postcode and commune an `adresse_station` ends with: the schema has it
 * written `[numéro] [rue] [code postal] [ville]`, and some publishers write
 * `…, [ville] [code postal]`, either with `France` after it. Neither is read
 * from an address of another form, or whose code lies in another département
 * than the row's INSEE commune. A publisher that writes the INSEE code itself
 * in the postcode's place gives the commune only.
 */
function localityOf(
  address: string | undefined,
  insee: string | undefined,
): { postalCode?: string; city?: string } {
  const written = (address ?? "").replace(/[\s,]+France$/i, "");
  const schema = written.match(/[\s,](\d{5})\s+([^\d,]+)$/);
  const swapped = schema === null ? written.match(/,\s*([^\d,]+)\s(\d{5})$/) : null;
  const code = schema?.[1] ?? swapped?.[2];
  const city = text(schema?.[2] ?? swapped?.[1]);
  if (code === undefined || city === undefined) return {};
  if (insee !== undefined && INSEE.test(insee)) {
    if (code === insee) return { city };
    // Corsica's communes are 2A and 2B, its postcodes 20.
    if (code.slice(0, 2) !== insee.slice(0, 2).replace(/^2[AB]$/, "20")) return {};
  }
  return { postalCode: code, city };
}

/** A mapped value of an enumerated column; a value the schema does not list is counted. */
function enumerated<T>(
  feedId: string,
  table: Readonly<Record<string, T>>,
  raw: string | undefined,
): T | undefined {
  const value = (raw ?? "").toLowerCase();
  if (value === "") return undefined;
  if (!Object.hasOwn(table, value)) {
    recordSkipped(feedId, "unknown_value");
    return undefined;
  }
  return table[value];
}

/**
 * Who may use a point's bay: the restrictions its row states (the car park's
 * customers, disabled drivers, two-wheelers) and its wheelchair accessibility.
 * No bay is reserved for disabled drivers and for two-wheelers at once, yet
 * one operator writes both on nearly all its points, fast car chargers among
 * them. Neither column of such a row is believed.
 */
function bayOf(
  feedId: string,
  row: DelimitedRow,
): Pick<EvseInput, "parkingRestrictions" | "wheelchairAccessible"> {
  const access = enumerated(feedId, ACCESSIBILITY, row["accessibilite_pmr"]);
  const twoWheelers = booleanOf(feedId, row["station_deux_roues"]) === true;
  const contradictory = access?.reserved === true && twoWheelers;
  const implantation = (row["implantation_station"] ?? "").toLowerCase();
  const restrictions = [
    ...(implantation === CUSTOMERS_ONLY ? ["customers"] : []),
    ...(access?.reserved === true && !contradictory ? ["disabled"] : []),
    ...(twoWheelers && !contradictory ? ["motorcycles"] : []),
  ];
  return {
    ...(restrictions.length === 0 ? {} : { parkingRestrictions: restrictions }),
    ...(access?.accessible === undefined || contradictory
      ? {}
      : { wheelchairAccessible: access.accessible }),
  };
}

function connectorsOf(feedId: string, row: DelimitedRow): ConnectorInput[] {
  const kw = parsePowerKw(row["puissance_nominale"]);
  const attached = booleanOf(feedId, row["cable_t2_attache"]);
  const cable =
    attached === undefined ? undefined : attached ? ("cable" as const) : ("socket" as const);
  const has = (column: string) => booleanOf(feedId, row[column]) === true;
  const plugs: (ConnectorInput & { on: boolean })[] = [
    {
      on: has("prise_type_ef"),
      id: "ef",
      standard: "DOMESTIC_E",
      format: "socket",
      current: "ac",
    },
    {
      on: has("prise_type_2"),
      id: "2",
      standard: "IEC_62196_T2",
      current: "ac",
      ...(cable === undefined ? {} : { format: cable }),
    },
    {
      on: has("prise_type_combo_ccs"),
      id: "combo_ccs",
      standard: "IEC_62196_T2_COMBO",
      format: "cable",
      powerType: "DC",
    },
    {
      on: has("prise_type_chademo"),
      id: "chademo",
      standard: "CHADEMO",
      format: "cable",
      powerType: "DC",
    },
    { on: has("prise_type_autre"), id: "autre", standard: "UNKNOWN" },
  ];
  const present = plugs.filter((p) => p.on);
  // The point's nominal power is its main plug's: a domestic socket beside
  // other plugs is not rated by it.
  return present.map(({ on: _on, ...plug }) =>
    kw === undefined || (plug.standard === "DOMESTIC_E" && present.length > 1)
      ? plug
      : { ...plug, maxPowerKw: kw },
  );
}

function stationOf(
  feedId: string,
  row: DelimitedRow,
  stationId: string,
  point: [number, number],
): SiteInput {
  const operator = text(row["nom_operateur"]);
  const owner = text(row["nom_amenageur"]);
  const siren = text(row["siren_amenageur"]);
  const insee = text(row["code_insee_commune"]);
  const locality = localityOf(row["adresse_station"], insee);
  const hoursText = text(row["horaires"]);
  const osm = hoursOf(hoursText);
  const payment: (typeof PAYMENT_METHODS)[number][] = [
    ...(booleanOf(feedId, row["gratuit"]) === true ? (["free"] as const) : []),
    ...(booleanOf(feedId, row["paiement_cb"]) === true ? (["credit_card"] as const) : []),
    ...(booleanOf(feedId, row["paiement_autre"]) === true ? (["other"] as const) : []),
  ];
  const audience = enumerated(feedId, AUDIENCE, row["condition_acces"]);
  const parkingType = enumerated(feedId, PARKING, row["implantation_station"]);
  const adHoc = booleanOf(feedId, row["paiement_acte"]);
  return {
    stationId,
    point,
    lang: "fr",
    name: text(row["nom_station"]),
    ...(operator === undefined
      ? {}
      : {
          operator: {
            name: operator,
            // QualiCharge writes the number as a `tel:` address.
            phone: text(text(row["telephone_operateur"])?.replace(/^tel:/i, "")),
          },
        }),
    ...(owner === undefined
      ? {}
      : {
          owner: {
            name: owner,
            ...(siren === undefined || !SIREN.test(siren)
              ? {}
              : { ids: [{ scheme: "siren", id: siren }] }),
          },
        }),
    brand: row["nom_enseigne"],
    address: {
      text: row["adresse_station"],
      postalCode: text(row["consolidated_code_postal"]) ?? locality.postalCode,
      city: text(row["consolidated_commune"]) ?? locality.city,
    },
    ...(insee === undefined || !INSEE.test(insee)
      ? {}
      : { geocodes: [{ scheme: "insee", code: insee }] }),
    ...(adHoc === undefined ? {} : { adHocCharging: adHoc }),
    ...(osm === undefined ? {} : { openingHoursOsm: osm }),
    ...(osm === undefined && hoursText !== undefined ? { openingHoursText: hoursText } : {}),
    tariffText: row["tarification"],
    notes: row["observations"],
    ...(audience === undefined ? {} : { audience }),
    ...(payment.length === 0 ? {} : { payment }),
    ...(parkingType === undefined ? {} : { parkingType }),
    evses: [],
  };
}

/** `occupe` says the point is in use, not that it delivers energy. */
const STATUSES: Readonly<Record<string, EvseStatus>> = {
  libre: "available",
  occupe: "occupied",
  reserve: "reserved",
};

const STATES = new Set(["en_service", "hors_service", "inconnu"]);

/**
 * A point out of service is out of order, and one whose working state is
 * unknown is unknown even where it reads as free: nothing says it charges. One
 * in service is what its occupancy says.
 */
function statusOf(feedId: string, row: DelimitedRow): EvseStatus {
  const state = row["etat_pdc"] ?? "";
  if (state !== "" && !STATES.has(state)) recordSkipped(feedId, "unknown_value");
  if (state === "hors_service") return "out_of_order";
  const occupancy = row["occupation_pdc"] ?? "";
  const status = own(STATUSES, occupancy);
  if (occupancy !== "" && occupancy !== "inconnu" && status === undefined) {
    recordSkipped(feedId, "unknown_value");
  }
  return state === "en_service" ? (status ?? "unknown") : "unknown";
}

const PLUG_VALUES: Readonly<Record<string, EvseStatus>> = {
  fonctionnel: "available",
  hors_service: "out_of_order",
  inconnu: "unknown",
};

/**
 * A plug's own state from its `etat_prise_type_*`, `available` where it
 * works. Undefined where the column is empty, which the schema reserves for a
 * point without that plug.
 */
function plugOf(feedId: string, raw: string | undefined): EvseStatus | undefined {
  const value = raw ?? "";
  const state = own(PLUG_VALUES, value);
  if (value !== "" && state === undefined) recordSkipped(feedId, "unknown_value");
  return state;
}

/**
 * A plug's status: one out of service is out of order; a working one does what
 * its point does, the point charging one vehicle at a time; one whose state is
 * unknown is unknown unless its whole point is out of order.
 */
function plugStatusOf(plug: EvseStatus, point: EvseStatus): EvseStatus {
  if (plug === "available" || point === "out_of_order") return point;
  return plug;
}

const PARIS_CLOCK = new Intl.DateTimeFormat("fr", { timeZone: ZONE, timeStyle: "medium" });

/**
 * When a row's status held, in epoch milliseconds, from its `horodatage`;
 * undefined when unreadable. One without an offset is Paris time, as the one
 * aggregator that writes it so (`gireve`) means it. In the hour the clocks
 * repeat in autumn it is the first pass: the second would read as fresher than
 * the status may be, or as still to come. In the hour they skip in spring it
 * is the time of a clock not yet put forward.
 */
function statedAt(horodatage = ""): number | undefined {
  const instant = isCalendarDay(horodatage.slice(0, 10)) ? instantIn(ZONE, horodatage) : undefined;
  if (instant === undefined) return undefined;
  const at = Date.parse(instant);
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(horodatage)) return at;
  const hourBefore = at - 3_600_000;
  return PARIS_CLOCK.format(hourBefore) === PARIS_CLOCK.format(at) ? hourBefore : at;
}

/** One row on a charge point. */
interface PointReport {
  origin: string;
  /** Epoch milliseconds. */
  at: number;
  row: DelimitedRow;
}

/** A status and when it held, in epoch milliseconds. */
interface Stated {
  status: EvseStatus;
  at: number;
}

/**
 * How much older than the newest status a differing one may be and still
 * contradict it. `gireve` writes its file once an hour and the publisher
 * caches it for up to another, so within about two hours the two may be one
 * change seen on two delays, and which came last is not known. Over a refresh
 * of `gireve` on 2026-12-29, of the older statuses that differed and were then
 * settled, most took the newer one's state: 154 against 12 within two hours,
 * 581 against 72 beyond.
 */
const CONTRADICTION_MS = 2 * 3_600_000;

/**
 * The status several reports give of one thing, `stated` newest first and not
 * empty. The newest stands, unless one that differs lies within
 * `CONTRADICTION_MS` of it: it is then unknown. An unknown status contradicts
 * none and gives way to a known one of the same time, but hides an older one:
 * else a point whose aggregator lost sight of it would go back to what another
 * said before.
 */
function settled(stated: readonly [Stated, ...Stated[]]): Stated {
  const { at } = stated[0];
  const known = stated.filter((s) => s.status !== "unknown" && at - s.at <= CONTRADICTION_MS);
  const [first] = known;
  if (first?.at !== at || known.some((s) => s.status !== first.status)) {
    return { status: "unknown", at };
  }
  return first;
}

/** Who gathers and publishes the tariffs of the `tariffs` role. */
const TARIFF_UPSTREAM: Upstream = [{ publisher: "QualiCharge", license: "etalab-2.0" }];

/** Points of one station id further apart than this are not one place to charge. */
const SAME_STATION_METRES = 1000;

/** A charge point's row, read. */
interface PointRow {
  /** Its itinerance id, undefined for a point outside roaming. */
  pdc: string | undefined;
  stationId: string;
  /** `date_maj`, an ISO date; empty, the oldest, for a text that is none. */
  updated: string;
  point: [number, number] | undefined;
  evse: EvseInput;
  /** Its `STATION_COLUMNS` as JSON, one string for all the rows that write them alike. */
  station: string;
}

const textOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Which of two rows of one charge point stands: the lower station id's, then
 * the last updated, then by content, so that the file's order decides nothing.
 */
const pointRowOrder = (a: PointRow, b: PointRow) =>
  compareIds(a.stationId, b.stationId) ||
  textOrder(b.updated, a.updated) ||
  textOrder(
    JSON.stringify([a.point, a.evse, a.station]),
    JSON.stringify([b.point, b.evse, b.station]),
  );

/**
 * Gives each of a station's points a component key of its own, and sorts them
 * by it. A point outside roaming may have another's roaming id as its local
 * one: the roaming point keeps the key and the other's is numbered.
 */
function keyPoints(points: PointRow[]): void {
  const outside = (p: PointRow) => (p.pdc === undefined ? 1 : 0);
  points.sort((a, b) => outside(a) - outside(b) || compareIds(a.evse.key, b.evse.key));
  const listed = new Set(points.map((p) => evseKey(p.evse.key)));
  const given = new Set<string>();
  for (const { evse } of points) {
    const key = evseKey(evse.key);
    evse.key = given.has(key) ? reserveKey(listed, key) : key;
    given.add(key);
  }
  points.sort((a, b) => compareIds(a.evse.key, b.evse.key));
}

/** One place to charge: a station, or the part of one that lies apart from its rest. */
interface Place {
  /** The placed point of the lowest id, whose row gives the place its position and description. */
  lead: PointRow & { point: [number, number] };
  /** In id order. */
  points: PointRow[];
}

/**
 * The places of one station's charge points, given in id order. Some
 * publishers give one station id to every car park of a commune, or the id of
 * another station by mistake: a point joins the first place whose every point
 * lies within `SAME_STATION_METRES` of it, or opens one. A point without a
 * usable position stands with the others of its station where those are one
 * place, and is nowhere otherwise.
 */
function placesOf(points: PointRow[]): Place[] {
  const places: Place[] = [];
  for (const row of points) {
    const { point } = row;
    if (point === undefined) continue;
    const near = places.find((place) =>
      place.points.every(
        (p) => p.point !== undefined && haversineMetres(p.point, point) <= SAME_STATION_METRES,
      ),
    );
    if (near !== undefined) near.points.push(row);
    else places.push({ lead: { ...row, point }, points: [row] });
  }
  const [only] = places;
  if (only !== undefined && places.length === 1) only.points = points;
  return places;
}

/**
 * France's national IRVE base: the static consolidation, one row per charge
 * point (PDC), the dynamic one, a status per PDC, and QualiCharge's tariffs,
 * each an offer of the sites whose PDCs it names. They name no plug, so a
 * PDC's tariffs stand on every plug it has. The static file is read
 * record by record keeping only the mapped columns, since it is far larger
 * than the rest of the catalogue and its other columns are never used. A
 * station the publisher gave no id ("Non concerné") is grouped by position,
 * a point outside roaming is keyed by its operator's own id within its
 * station, and one operator's stations within 15 m are one site. A station id
 * written on places over a kilometre apart is a site per place: the one of the
 * lowest point id keeps the station's id, a further one adds its own lowest
 * point id. Which row stands for a point, and which point describes a site,
 * follow from the rows' ids, dates and contents, not from their order in the
 * file.
 *
 * A point claimed by several stations stands at the one of the lowest id, a
 * malformed record for each other, and has neither status nor tariff: both are
 * joined by the point's id, which does not say whose they are. A row with
 * neither point id, or with a position that cannot be its own and no other
 * point of its station to stand with, is malformed; one without a position and
 * no such point has no geometry.
 */
export function parseIrve(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const pdcs: StatusIndexDraft = new Map();
  const tariffs = irveTariffs(feed.id, payloads["tariffs"] ?? [], ctx.fetchedAt);
  const offered = new Set<string>();
  /** The ids of a point's tariffs, each made an offer of its place once. */
  const tariffIdsOf = (pdc: string, stationId: string, point: [number, number]): string[] =>
    (tariffs.get(pdc) ?? []).flatMap((tariff) => {
      const offer = tariffDraft(feed, stationId, tariff, {
        fetchedAt: ctx.fetchedAt,
        point,
        upstream: TARIFF_UPSTREAM,
      });
      if (offer === undefined) return [];
      const id = offer["id"] as string;
      if (!offered.has(id)) out.offers.push(offer);
      offered.add(id);
      return [tariff.id];
    });

  /** The row that stands for each charge point: by itinerance id, else by the operator's own within its station. */
  const rows = new Map<string, PointRow>();
  /** The stations that claim an itinerance id, where more than one does. */
  const claims = new Map<string, Set<string>>();
  /** Each text of the station columns once: the points of a station repeat it. */
  const texts = new Map<string, string>();
  /** Why each row without a usable position has none. */
  const unplaced = new Map<PointRow, "no_geometry" | "malformed">();
  for (const body of payloads["main"] ?? []) {
    const table = { delimiter: ",", columns: STATIC_COLUMNS, requiredColumns: KEY_COLUMNS };
    readDelimited(body, table, (row) => {
      const pdc = usable(row["id_pdc_itinerance"]);
      const local = usable(row["id_pdc_local"]);
      const key = pdc ?? local;
      if (key === undefined) {
        // The row of a point that does not say which, of a station that may.
        const station = usable(row["id_station_itinerance"]);
        recordUnread(
          feed.id,
          "malformed",
          station === undefined ? undefined : siteId(feed, station),
        );
        return;
      }
      const place = pointOf(row);
      const point = typeof place === "string" ? undefined : place;
      const stationId =
        usable(row["id_station_itinerance"]) ??
        (point === undefined ? undefined : `${point[1].toFixed(5)},${point[0].toFixed(5)}`);
      if (stationId === undefined) {
        recordSkipped(feed.id, place as "no_geometry" | "malformed");
        return;
      }
      const evseId = emi3Of(pdc);
      const updated = row["date_maj"] ?? "";
      const written = JSON.stringify(row, STATION_COLUMNS);
      const station = texts.get(written) ?? written;
      texts.set(station, station);
      const read: PointRow = {
        pdc,
        stationId,
        updated: isCalendarDay(updated) ? updated : "",
        point,
        station,
        evse: {
          key,
          ...(evseId === undefined ? {} : { evseId }),
          ...(local === undefined ? {} : { uid: local }),
          ...(booleanOf(feed.id, row["reservation"]) === true
            ? { capabilities: ["RESERVABLE"] }
            : {}),
          ...bayOf(feed.id, row),
          connectors: connectorsOf(feed.id, row),
        },
      };
      if (typeof place === "string") unplaced.set(read, place);
      const id = pdc ?? JSON.stringify([stationId, local]);
      const held = rows.get(id);
      if (held !== undefined && held.stationId !== stationId) {
        const claiming = claims.get(id) ?? new Set([held.stationId]);
        claims.set(id, claiming.add(stationId));
      }
      if (held === undefined || pointRowOrder(read, held) < 0) rows.set(id, read);
    });
  }
  for (const claiming of claims.values()) {
    countSkipped(feed.id, "malformed", claiming.size - 1);
  }

  const stations = new Map<string, PointRow[]>();
  for (const row of rows.values()) {
    const held = stations.get(row.stationId);
    if (held === undefined) stations.set(row.stationId, [row]);
    else held.push(row);
  }
  const stationIds = new Set(stations.keys());
  for (const [stationId, points] of [...stations].sort(([a], [b]) => textOrder(a, b))) {
    keyPoints(points);
    const places = placesOf(points);
    const placed = new Set(places.flatMap((p) => p.points));
    for (const row of points) {
      const reason = placed.has(row) ? undefined : unplaced.get(row);
      if (reason !== undefined) recordUnread(feed.id, reason, siteId(feed, stationId));
    }
    for (const [i, { lead, points: members }] of places.entries()) {
      const { point } = lead;
      const id = i === 0 ? stationId : reserveKey(stationIds, `${stationId}:${lead.evse.key}`);
      const station = stationOf(feed.id, JSON.parse(lead.station) as DelimitedRow, id, point);
      for (const { pdc, evse } of members) {
        // The dynamic and tariff files name a point by its itinerance id alone.
        const joined = pdc === undefined || claims.has(pdc) ? undefined : pdc;
        const tariffIds =
          joined === undefined || evse.connectors.length === 0
            ? []
            : tariffIdsOf(joined, id, point);
        station.evses.push(
          tariffIds.length === 0
            ? evse
            : { ...evse, connectors: evse.connectors.map((plug) => ({ ...plug, tariffIds })) },
        );
        if (joined === undefined) continue;
        const subject = { stationId: id, evseKey: evse.key, point };
        indexStatus(pdcs, joined, subject);
        for (const { id: connectorId } of evse.connectors) {
          if ((PLUG_STATES as readonly string[]).includes(connectorId)) {
            indexStatus(pdcs, joined, { ...subject, connectorId });
          }
        }
      }
      out.features.push(siteDraft(feed, station, ctx.fetchedAt));
    }
  }
  out.statusIndex = pdcs;
  colocateSites(out);
  const status = readStatuses(feed, payloads, ctx, pdcs);
  out.observations = status.output.observations;
  if (!status.complete)
    out.publication = { featuresComplete: true, offersComplete: true, statesComplete: false };
  return out;
}

/** How far after the fetch a status may be dated, for clocks that differ. */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * The dynamic consolidation: one reading per indexed PDC, and beside it one
 * per plug a row gives a state of. Several aggregators report the same PDC,
 * each on its own delay: an aggregator's newest rows replace its older ones,
 * and between aggregators the newest status stands unless a recent one differs
 * (`settled`). A row more than 30 days old is no live status and contradicts
 * none.
 *
 * A point's reading is as of its newest row. A plug's state is settled the
 * same way among the rows that give one, which may be older than the point's
 * newest: its reading joins the two, and is as of the older, so a plug last
 * checked days ago never reads as checked now.
 *
 * A row without a PDC id, without a readable `horodatage` or with one still to
 * come is malformed: it cannot say when its status held. A row of a PDC the
 * index does not hold is rejected.
 */
function readStatuses(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
  index: StatusIndex,
): { output: StatusOutput; complete: boolean } {
  const reader = statusReader(feed, ctx);
  const latest = Date.parse(ctx.fetchedAt) + CLOCK_SKEW_MS;
  const reports = new Map<string, PointReport[]>();
  const bodies = payloads["status"] ?? [];
  let rows = 0;
  for (const body of bodies) {
    rows += readDelimited(
      body,
      {
        delimiter: ",",
        columns: STATUS_COLUMNS,
        requiredColumns: REQUIRED_STATUS_COLUMNS,
        strict: true,
      },
      (row) => {
        const id = text(row["id_pdc_itinerance"]);
        const at = statedAt(row["horodatage"]);
        if (id === undefined || at === undefined || at > latest) {
          countSkipped(feed.id, "malformed");
          return;
        }
        if (!index.has(id)) {
          reader.reject();
          return;
        }
        if (!statusIsLive(utcInstant(new Date(at)), ctx.fetchedAt)) return;
        const report = { origin: row["origin"] ?? "", at, row };
        const held = reports.get(id);
        if (held === undefined) reports.set(id, [report]);
        else held.push(report);
      },
    );
  }
  for (const [id, held] of reports) {
    held.sort((a, b) => b.at - a.at);
    // An aggregator's newest rows; two of one time are both its word.
    const newest = new Map<string, number>();
    for (const { origin, at } of held) if (!newest.has(origin)) newest.set(origin, at);
    const last = held.filter(({ origin, at }) => at === newest.get(origin));
    /** What the reports state of one thing, settled; undefined where none does. */
    const settle = (of: (row: DelimitedRow) => EvseStatus | undefined): Stated | undefined => {
      const [first, ...others] = last.flatMap(({ row, at }) => {
        const status = of(row);
        return status === undefined ? [] : [{ status, at }];
      });
      return first === undefined ? undefined : settled([first, ...others]);
    };
    const point = settle((row) => statusOf(feed.id, row));
    if (point === undefined) continue;
    const plugs = new Map<string | undefined, Stated>([[undefined, point]]);
    for (const plug of PLUG_STATES) {
      const state = settle((row) => plugOf(feed.id, row[`etat_prise_type_${plug}`]));
      if (state === undefined) continue;
      plugs.set(plug, {
        status: plugStatusOf(state.status, point.status),
        at: Math.min(state.at, point.at),
      });
    }
    for (const subject of subjectsOf(index, id)) {
      const stated = plugs.get(subject.connectorId);
      if (stated !== undefined)
        reader.read(subject, stated.status, utcInstant(new Date(stated.at)));
    }
  }
  // A header alone explicitly lists no points. No file, or records none of
  // which can be placed and dated, say nothing about the previous readings.
  const output = reader.output();
  return { output, complete: bodies.length > 0 && (rows === 0 || output.observations.length > 0) };
}

/** A status-only poll with nothing usable cannot renew the previous publication. */
export function parseIrveStatus(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
  index: StatusIndex,
): StatusOutput {
  const status = readStatuses(feed, payloads, ctx, index);
  if (!status.complete) throw new Error("no usable IRVE status export");
  return status.output;
}
