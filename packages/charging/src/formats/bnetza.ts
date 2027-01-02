import {
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  recordSkipped,
  recordUnread,
} from "@openconditions/ingest-framework/importer";
import type { AUDIENCES, PAYMENT_METHODS } from "@openconditions/model";
import { colocateSites } from "../colocate.js";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { osmOpeningHours, type WeeklyPeriod } from "../hours.js";
import { own, siteId } from "../records.js";
import {
  type ConnectorInput,
  type EvseInput,
  emi3Of,
  type Lifecycle,
  type PowerType,
  parsePowerKw,
  type SiteInput,
  siteDraft,
} from "../site.js";
import { type DelimitedRow, readDelimited } from "./delimited.js";
import { placeFromText, positiveInteger, text, unplacedReason } from "./raw.js";

/** The register lists up to this many charge points of one device in its own columns. */
const SLOTS = 6;

const HEADER_START = "Ladeeinrichtungs-ID";

const COLUMNS = [
  HEADER_START,
  "Betreiber",
  "Anzeigename (Karte)",
  "Status",
  "Anzahl Ladepunkte",
  "Nennleistung Ladeeinrichtung [kW]",
  "Straße",
  "Hausnummer",
  "Adresszusatz",
  "Postleitzahl",
  "Ort",
  "Bundesland",
  "Breitengrad",
  "Längengrad",
  "Standortbezeichnung",
  "Informationen zum Parkraum",
  "Bezahlsysteme",
  "Öffnungszeiten",
  "Öffnungszeiten: Wochentage",
  "Öffnungszeiten: Tageszeiten",
  ...Array.from({ length: SLOTS }, (_, i) => [
    `Steckertypen${i + 1}`,
    `Nennleistung Stecker${i + 1}`,
    `EVSE-ID${i + 1}`,
  ]).flat(),
];

/** The register's states; it publishes no others today. */
const LIFECYCLES: Readonly<Record<string, Lifecycle>> = {
  "In Betrieb": "operational",
  "In Wartung": "temporarily_closed",
};

interface Plug {
  standard: string;
  format?: "socket" | "cable";
  powerType?: PowerType;
  current?: "ac" | "dc";
}

/**
 * The register's plug names: "Steckdose" is a socket, "Fahrzeugkupplung" a
 * cable with its coupler. Its CEE entries name the pole count but not the
 * amperage, so the plug stays unknown while the phases are kept.
 */
const PLUGS: Readonly<Record<string, Plug>> = {
  "AC Typ 2 Steckdose": { standard: "IEC_62196_T2", format: "socket", current: "ac" },
  "AC Typ 2 Fahrzeugkupplung": { standard: "IEC_62196_T2", format: "cable", current: "ac" },
  "AC Typ 1 Steckdose": { standard: "IEC_62196_T1", format: "socket", current: "ac" },
  "AC Typ 1 Fahrzeugkupplung": { standard: "IEC_62196_T1", format: "cable", current: "ac" },
  "AC Schuko": { standard: "DOMESTIC_F", format: "socket", current: "ac" },
  "AC CEE 5-polig": { standard: "UNKNOWN", format: "socket", powerType: "AC_3_PHASE" },
  "AC CEE 3-polig": { standard: "UNKNOWN", format: "socket", powerType: "AC_1_PHASE" },
  "DC Fahrzeugkupplung Typ Combo 2 (CCS)": {
    standard: "IEC_62196_T2_COMBO",
    format: "cable",
    powerType: "DC",
  },
  "DC Fahrzeugkupplung Typ Combo 1 (CCS)": {
    standard: "IEC_62196_T1_COMBO",
    format: "cable",
    powerType: "DC",
  },
  "DC CHAdeMO": { standard: "CHADEMO", format: "cable", powerType: "DC" },
  "DC Megawatt Charging System (MCS)": { standard: "MCS", format: "cable", powerType: "DC" },
  "DC Tesla Fahrzeugkupplung (Typ 2)": {
    standard: "IEC_62196_T2",
    format: "cable",
    powerType: "DC",
  },
};

type Payment = (typeof PAYMENT_METHODS)[number];

/** Each payment system the register names, with the methods it stands for. */
const PAYMENTS: Readonly<Record<string, readonly Payment[]>> = {
  Onlinezahlungsverfahren: ["app"],
  "RFID-Karte": ["rfid"],
  "Kreditkarte (NFC)": ["credit_card", "contactless"],
  "Debitkarte (NFC)": ["debit_card", "contactless"],
  "Kreditkarte (Lesegerät)": ["credit_card"],
  "Debitkarte (Lesegerät)": ["debit_card"],
  Kostenlos: ["free"],
  "Kostenlos (Registrierung)": ["free"],
  Bargeld: ["cash"],
  Sonstige: ["other"],
  // Plug & Charge is how a driver identifies, read as authentication.
  "Plug & Charge": [],
};

const WEEKDAYS: Readonly<Record<string, number>> = {
  montag: 1,
  dienstag: 2,
  mittwoch: 3,
  donnerstag: 4,
  freitag: 5,
  samstag: 6,
  sonntag: 7,
};

const CLOCK_SPAN = /^(\d{2}:\d{2})-(\d{2}:\d{2})$/;

/** The members of a list cell, in the order written. */
const items = (value: string | undefined): string[] =>
  (value ?? "")
    .split(/[;|]/)
    .map((v) => v.trim())
    .filter((v) => v !== "");

interface Hours {
  osm?: string;
  text?: string;
}

/**
 * "247" is round the clock and "Keine Angabe" says nothing. Otherwise the
 * weekday and time-of-day lists pair up by position (one time span stands for
 * every day) into OSM hours; lists that do not pair stay as written.
 */
function hoursOf(row: DelimitedRow, unread: () => void): Hours {
  const kind = row["Öffnungszeiten"] ?? "";
  if (kind === "247") return { osm: "24/7" };
  // "Eingeschränkt" is restricted hours, which the weekday and time lists give.
  if (kind !== "" && kind !== "Keine Angabe" && kind !== "Eingeschränkt") unread();
  const days = items(row["Öffnungszeiten: Wochentage"]);
  const times = items(row["Öffnungszeiten: Tageszeiten"]);
  if (days.length === 0 || times.length === 0) return {};
  const periods: WeeklyPeriod[] = [];
  days.forEach((name, i) => {
    const day = own(WEEKDAYS, name.toLowerCase());
    const span = (times.length === 1 ? times[0] : times[i])?.match(CLOCK_SPAN);
    if (day !== undefined && span?.[1] !== undefined && span[2] !== undefined) {
      periods.push({ day, from: span[1], to: span[2] });
    }
  });
  const paired = times.length === 1 || times.length === days.length;
  const osm = paired && periods.length === days.length ? osmOpeningHours(periods) : undefined;
  return osm === undefined ? { text: `${days.join(", ")}: ${times.join(", ")}` } : { osm };
}

/** `Informationen zum Parkraum`, as the register writes it in several spellings. */
const AUDIENCE: Readonly<Record<string, (typeof AUDIENCES)[number]>> = {
  "keine beschränkung": "public",
  "nur für kunden/besucher": "customers",
  "nur kunden/besucher": "customers",
  "kunden/besucher": "customers",
};

/**
 * The connectors of one charge point: a plug per list entry, power by
 * position. A plug name the register does not list is left unread and counted.
 */
function connectorsOf(
  feedId: string,
  plugs: string[],
  powers: (number | undefined)[],
): ConnectorInput[] {
  if (plugs.length === 0) {
    return [
      {
        id: "1",
        standard: "UNKNOWN",
        ...(powers[0] === undefined ? {} : { maxPowerKw: powers[0] }),
      },
    ];
  }
  return plugs.map((name, j) => {
    const known = own(PLUGS, name);
    if (known === undefined) recordSkipped(feedId, "unknown_value");
    const kw = powers[j] ?? (powers.length === 1 ? powers[0] : undefined);
    return {
      id: String(j + 1),
      standard: known?.standard ?? "UNKNOWN",
      ...(known?.format === undefined ? {} : { format: known.format }),
      ...(known?.powerType === undefined ? {} : { powerType: known.powerType }),
      ...(known?.current === undefined ? {} : { current: known.current }),
      ...(kw === undefined ? {} : { maxPowerKw: kw }),
    };
  });
}

function evsesOf(feedId: string, stationId: string, row: DelimitedRow): EvseInput[] {
  const count = positiveInteger(row["Anzahl Ladepunkte"]);
  const deviceKw = parsePowerKw(row["Nennleistung Ladeeinrichtung [kW]"]);
  const slot = (i: number) => ({
    plugs: items(row[`Steckertypen${i}`]),
    powers: items(row[`Nennleistung Stecker${i}`]).map((p) => parsePowerKw(p)),
    id: text(row[`EVSE-ID${i}`]),
  });
  const filled = Array.from({ length: SLOTS }, (_, k) => k + 1).filter((i) => {
    const s = slot(i);
    return s.plugs.length > 0 || s.powers.length > 0 || s.id !== undefined;
  });
  const wanted =
    count === undefined
      ? filled.length === 0
        ? [1]
        : filled
      : Array.from({ length: Math.min(count, SLOTS) }, (_, k) => k + 1);
  const evses = wanted.flatMap((i): EvseInput[] => {
    const s = slot(i);
    // A device of one charge point is rated as that point where the plug is not.
    const powers = s.powers.length === 0 && count === 1 ? [deviceKw] : s.powers;
    // A slot naming as many EVSE ids as plugs registers a charge point per plug.
    const ids = (s.id ?? "").split(/[;,]/).flatMap((id) => emi3Of(id.trim()) ?? []);
    if (ids.length > 1 && ids.length === s.plugs.length) {
      return ids.map((evseId, j) => {
        const plug = s.plugs[j];
        return {
          key: evseId,
          evseId,
          connectors: connectorsOf(feedId, plug === undefined ? [] : [plug], [
            powers[j] ?? (powers.length === 1 ? powers[0] : undefined),
          ]),
        };
      });
    }
    const evseId = emi3Of(s.id) ?? ids[0];
    return [
      {
        key: evseId ?? `${stationId}-${i}`,
        ...(evseId === undefined ? {} : { evseId }),
        connectors: connectorsOf(feedId, s.plugs, powers),
      },
    ];
  });
  if (count !== undefined && count > SLOTS) {
    // Points past the sixth have no columns: the register states only how many there are.
    const rest = count - SLOTS;
    evses.push({
      key: rest === 1 ? `${stationId}-${SLOTS + 1}` : `${stationId}-more`,
      ...(rest === 1 ? {} : { quantity: rest }),
      connectors: [{ id: "1", standard: "UNKNOWN" }],
    });
  }
  return evses;
}

/**
 * One device of the register as a site of its own; `colocateSites` makes the
 * devices one operator registered together one site. The register names no
 * site where the map name and the location label are empty: the operator is
 * no name.
 */
function deviceSite(
  feedId: string,
  id: string,
  row: DelimitedRow,
  point: [number, number],
): SiteInput {
  const unread = () => recordSkipped(feedId, "unknown_value");
  const hours = hoursOf(row, unread);
  const status = text(row["Status"]);
  const lifecycle = own(LIFECYCLES, status);
  if (status !== undefined && lifecycle === undefined) unread();
  const payments = [
    ...new Set(
      items(row["Bezahlsysteme"]).flatMap((p) => {
        const methods = own(PAYMENTS, p);
        if (methods === undefined) unread();
        return methods ?? [];
      }),
    ),
  ];
  const parking = text(row["Informationen zum Parkraum"]);
  const audience = own(AUDIENCE, parking?.toLowerCase());
  if (parking !== undefined && audience === undefined) unread();
  const operator = text(row["Betreiber"]);
  const shown = text(row["Anzeigename (Karte)"]);
  const label = text(row["Standortbezeichnung"]);
  const name = shown ?? label;
  // The location label, where the map name names the site, and the address
  // supplement say where on the ground the device stands.
  const directions = [shown === undefined ? undefined : label, text(row["Adresszusatz"])].flatMap(
    (t) => (t === undefined ? [] : [{ lang: "de", text: t }]),
  );
  return {
    stationId: id,
    point,
    lang: "de",
    externalIds: [{ scheme: "bnetza", id }],
    ...(name === undefined ? {} : { name }),
    ...(operator === undefined ? {} : { operator: { name: operator } }),
    address: {
      street: row["Straße"],
      houseNumber: row["Hausnummer"],
      postalCode: row["Postleitzahl"],
      city: row["Ort"],
      region: row["Bundesland"],
    },
    ...(directions.length === 0 ? {} : { directions }),
    lifecycle: lifecycle ?? "unknown",
    ...(hours.osm === undefined ? {} : { openingHoursOsm: hours.osm }),
    ...(hours.text === undefined ? {} : { openingHoursText: hours.text }),
    ...(audience === undefined ? {} : { audience }),
    ...(payments.length === 0 ? {} : { payment: payments }),
    ...(items(row["Bezahlsysteme"]).includes("Plug & Charge")
      ? { authentication: ["plug_and_charge" as const] }
      : {}),
    evses: evsesOf(feedId, id, row),
  };
}

/**
 * The Bundesnetzagentur charge-point register: a semicolon CSV with a ten-line
 * preamble, a byte order mark and decimal commas. A row is one device with the
 * charge points in its numbered column groups, and the devices one operator
 * registered within 15 m of each other (house numbers allowing) are one site,
 * named by its lowest device id, since two of a source's sites never link.
 * One device in service keeps the site in service; a device whose state
 * differs carries it on its own charge points. The commissioning date is no
 * update time. The register states no live status, so "In Betrieb" and
 * "In Wartung" set the lifecycle and no reading is written. A row without a
 * device id is malformed; one without a position, or with one that places
 * nothing, is counted as such.
 */
export function parseBnetza(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const seen = new Set<string>();
  for (const body of payloads["main"] ?? []) {
    readDelimited(
      body,
      {
        delimiter: ";",
        columns: COLUMNS,
        headerStartsWith: HEADER_START,
        requiredColumns: ["Breitengrad", "Längengrad"],
      },
      (row) => {
        const id = text(row[HEADER_START]);
        if (id === undefined) {
          recordSkipped(feed.id, "malformed");
          return;
        }
        const point = placeFromText(row["Breitengrad"], row["Längengrad"]);
        if (point === undefined) {
          // The register numbers its devices, so anything else is no id of one.
          recordUnread(
            feed.id,
            unplacedReason(row["Breitengrad"], row["Längengrad"]),
            /^\d+$/.test(id) ? siteId(feed, id) : undefined,
          );
          return;
        }
        // A device listed twice is the device once, not a malformed row.
        if (seen.has(id)) return;
        seen.add(id);
        out.features.push(siteDraft(feed, deviceSite(feed.id, id, row, point), ctx.fetchedAt));
      },
    );
  }
  return colocateSites(out);
}
