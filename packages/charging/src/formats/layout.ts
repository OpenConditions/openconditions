import {
  decodeLayout,
  emptyParseOutput,
  type FeedPayloads,
  type FieldRef,
  fieldId,
  type LayoutRow,
  type ParseContext,
  type ParseOutput,
  type RecordSkipReason,
  recordSkipped,
  cachedRegex as regex,
  scalarText,
  fieldText as text,
} from "@openconditions/ingest-framework";
import { chargingCrosswalk } from "@openconditions/model-charging";
import { colocateSites } from "../colocate.js";
import type { ChargingCatalogFeed, ChargingMapping } from "../feed-schema.js";
import { reserveKey } from "../records.js";
import {
  type ConnectorInput,
  type EvseInput,
  evseKey,
  type ParkingType,
  type PowerType,
  parsePowerKw,
  type SiteInput,
  siteDraft,
} from "../site.js";

/** The generic layouts a charging feed may be written in. */
export const CHARGING_LAYOUT_FORMATS = ["geojson", "json", "csv"] as const;

export type ChargingLayoutFormat = (typeof CHARGING_LAYOUT_FORMATS)[number];

/** Called for each enumerated value a record holds that its mapping does not name. */
type OnUnknown = () => void;

/**
 * A field's value through a mapping's map: undefined for an empty field, or
 * one the map does not name, which is counted unless the mapping ignores it.
 */
function lookup<T>(
  fields: Record<string, unknown>,
  rule: { field: FieldRef; map: Record<string, T>; ignore?: string[] } | undefined,
  unknown: OnUnknown,
): T | undefined {
  if (rule === undefined) return undefined;
  const key = text(fields, rule.field);
  if (key === undefined) return undefined;
  if (Object.hasOwn(rule.map, key)) return rule.map[key];
  if (!(rule.ignore ?? []).includes(key)) unknown();
  return undefined;
}

/**
 * The parking restrictions a record names: the field's value, or each item
 * of the JSON list it holds; an item neither mapped nor ignored is counted.
 */
function restrictionsOf(
  fields: Record<string, unknown>,
  rule: NonNullable<NonNullable<ChargingMapping["evse"]>["parkingRestrictions"]>,
  unknown: OnUnknown,
): string[] {
  const value = text(fields, rule.field);
  if (value === undefined) return [];
  let items: string[] = [value];
  if (rule.json === true) {
    try {
      const parsed = JSON.parse(value) as unknown;
      items = Array.isArray(parsed) ? parsed.flatMap((item) => scalarText(item) ?? []) : [];
    } catch {
      unknown();
      return [];
    }
  }
  return items.flatMap((item) => {
    const mapped = Object.hasOwn(rule.map, item) ? rule.map[item] : undefined;
    if (mapped !== undefined) return [mapped];
    if (!(rule.ignore ?? []).includes(item)) unknown();
    return [];
  });
}

/** A whole number of zero or more; undefined for anything else. */
function countOf(fields: Record<string, unknown>, ref: FieldRef | undefined): number | undefined {
  const t = text(fields, ref);
  if (t === undefined || !/^\d+$/.test(t)) return undefined;
  return Number(t);
}

function kept(fields: Record<string, unknown>, mapping: ChargingMapping): boolean {
  return (mapping.filter ?? []).every((f) => {
    const value = text(fields, f.field);
    const among = (list: readonly (string | number)[]) =>
      value !== undefined && list.some((v) => String(v) === value);
    if (f.include !== undefined && !among(f.include)) return false;
    return !(f.exclude !== undefined && among(f.exclude));
  });
}

/** The site id: one field, or the parts of a composite id joined with `,`. */
function stationIdOf(fields: Record<string, unknown>, mapping: ChargingMapping) {
  if (!Array.isArray(mapping.id)) return fieldId(fields, mapping.id);
  const parts = mapping.id.map((ref) => fieldId(fields, ref));
  return parts.every((p) => p !== undefined) ? parts.join(",") : undefined;
}

/** One group of identical charge points a record names, with the connector each has. */
interface Entry {
  count?: number;
  connector: Omit<ConnectorInput, "id">;
}

/** Drops the keys whose value is undefined, so optional fields stay absent. */
function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

function rowEntry(
  fields: Record<string, unknown>,
  row: Extract<ChargingMapping["connectors"], { row: unknown }>["row"],
  unknown: OnUnknown,
): Entry {
  const code = row.standard && text(fields, row.standard.field);
  const standard =
    code === undefined
      ? undefined
      : row.standard?.map === undefined
        ? chargingCrosswalk.value("connector_standard", "ocpi", code)
        : Object.hasOwn(row.standard.map, code)
          ? row.standard.map[code]
          : undefined;
  if (code !== undefined && standard === undefined) unknown();
  const power = row.powerKw;
  const powerText =
    power === undefined
      ? undefined
      : text(fields, power.pattern === undefined ? power.field : power);
  return {
    count: countOf(fields, row.count),
    connector: defined({
      standard: standard ?? "UNKNOWN",
      format: typeof row.format === "string" ? row.format : lookup(fields, row.format, unknown),
      current: lookup(fields, row.current, unknown),
      powerType: lookup(fields, row.powerType, unknown) as PowerType | undefined,
      maxPowerKw: power && parsePowerKw(powerText, power.unit),
    }),
  };
}

function columnEntries(
  fields: Record<string, unknown>,
  columns: Extract<ChargingMapping["connectors"], { columns: unknown }>["columns"],
): [string, Entry][] {
  return columns.flatMap((column): [string, Entry][] => {
    const count = countOf(fields, column.count);
    if (count === undefined || count === 0) return [];
    const key = typeof column.count === "string" ? column.count : column.count.field;
    return [
      [
        key,
        {
          count,
          connector: defined({
            standard: column.standard,
            current: column.current,
            format: column.format,
            maxPowerKw: column.powerKw,
          }),
        },
      ],
    ];
  });
}

type ListMapping = Extract<ChargingMapping["connectors"], { list: unknown }>["list"];

/** The named groups of each part of a list text that matches the list's pattern. */
function listParts(
  fields: Record<string, unknown>,
  list: { field: FieldRef; separator: string; pattern: string },
): Record<string, string | undefined>[] {
  const value = text(fields, list.field);
  if (value === undefined) return [];
  const pattern = regex(list.pattern);
  return value
    .split(regex(list.separator))
    .map((part) => part.trim())
    .flatMap((part) => {
      const m = part === "" ? null : part.match(pattern);
      return m === null ? [] : [m.groups ?? {}];
    });
}

function countIn(groups: Record<string, string | undefined>): number | undefined {
  const count = scalarText(groups["count"]);
  return count !== undefined && /^\d+$/.test(count) ? Number(count) : undefined;
}

/**
 * The connectors a record's list names. A type the list's map does not name
 * is a connector of unknown standard.
 */
function listEntries(
  fields: Record<string, unknown>,
  list: ListMapping,
  unknown: OnUnknown,
): Entry[] {
  const current = lookup(fields, list.current, unknown);
  return listParts(fields, list).map((groups) => {
    const type = scalarText(groups["type"]);
    const mapped =
      type !== undefined && list.map !== undefined && Object.hasOwn(list.map, type)
        ? list.map[type]
        : undefined;
    if (type !== undefined && list.map !== undefined && mapped === undefined) unknown();
    return {
      count: countIn(groups),
      connector: defined({
        standard: mapped?.standard ?? "UNKNOWN",
        current: mapped?.current ?? current,
        format: mapped?.format,
        maxPowerKw: parsePowerKw(scalarText(groups["power"])),
      }),
    };
  });
}

/**
 * The charge points of a record whose list names connector types: one per
 * charger group (its count the quantity, its power each connector's), each
 * with every listed connector, or a connector it does not name when the list
 * is empty. Without groups, the listed connectors are one charge point's.
 * Keys are set by the caller.
 */
function chargerGroups(
  fields: Record<string, unknown>,
  list: ListMapping,
  unknown: OnUnknown,
): EvseInput[] {
  const plugs = listEntries(fields, list, unknown).map((entry) => entry.connector);
  const groups = list.groups === undefined ? [] : listParts(fields, list.groups);
  const numbered = (connectors: Omit<ConnectorInput, "id">[]) =>
    connectors.map((c, i) => ({ id: String(i + 1), ...c }));
  if (groups.length === 0) {
    return plugs.length === 0 ? [] : [{ key: "", connectors: numbered(plugs) }];
  }
  return groups.flatMap((group): EvseInput[] => {
    const count = countIn(group);
    if (count === 0) return [];
    const power = parsePowerKw(scalarText(group["power"]));
    const types = plugs.length === 0 ? [{ standard: "UNKNOWN" }] : plugs;
    return [
      {
        key: "",
        ...(count !== undefined && count > 1 ? { quantity: count } : {}),
        connectors: numbered(
          types.map((c) => defined({ ...c, maxPowerKw: power ?? c.maxPowerKw })),
        ),
      },
    ];
  });
}

/** A charge point group; none for a count of zero, `quantity` for a count above one. */
function evseOf(key: string, entry: Entry): EvseInput | undefined {
  if (entry.count === 0) return undefined;
  return {
    key,
    ...(entry.count !== undefined && entry.count > 1 ? { quantity: entry.count } : {}),
    connectors: [{ id: "1", ...entry.connector }],
  };
}

/** The charge points of one site's records, in the order the records name them. */
function evsesOf(
  rows: readonly LayoutRow[],
  mapping: ChargingMapping,
  unknown: OnUnknown,
): EvseInput[] {
  const connectors = mapping.connectors;
  if ("columns" in connectors) {
    return rows.flatMap((row, i) =>
      columnEntries(row.fields, connectors.columns).flatMap(([key, entry]) => {
        const evse = evseOf(rows.length > 1 ? `${i + 1}.${key}` : key, entry);
        return evse === undefined ? [] : [evse];
      }),
    );
  }
  if ("list" in connectors) {
    const list = connectors.list;
    if (list.as === "connectors") {
      return rows
        .flatMap((row) => chargerGroups(row.fields, list, unknown))
        .map((evse, i) => ({ ...evse, key: String(i + 1) }));
    }
    const entries = rows.flatMap((row) => listEntries(row.fields, list, unknown));
    return entries.flatMap((entry, i) => {
      const evse = evseOf(String(i + 1), entry);
      return evse === undefined ? [] : [evse];
    });
  }
  // One connector per record: records sharing an EVSE key are one charge point;
  // a record without one is its own, keyed apart from every source key.
  const sourceKeys = rows.map((row) => text(row.fields, mapping.evse?.key));
  const reserved = new Set(sourceKeys.flatMap((key) => (key === undefined ? [] : [evseKey(key)])));
  const byKey = new Map<string, EvseInput>();
  const firstRow = new Map<string, LayoutRow>();
  rows.forEach((row, i) => {
    const entry = rowEntry(row.fields, connectors.row, unknown);
    const source = sourceKeys[i];
    const key = source ?? reserveKey(reserved, `row-${i + 1}`);
    if (!firstRow.has(key)) firstRow.set(key, row);
    const known = byKey.get(key);
    if (known !== undefined) {
      if (entry.count !== 0) {
        known.connectors.push({ id: String(known.connectors.length + 1), ...entry.connector });
      }
      return;
    }
    const evse = evseOf(key, entry);
    if (evse === undefined) return;
    const evseId = source === undefined ? undefined : text(row.fields, mapping.evse?.evseId);
    byKey.set(key, evseId === undefined ? evse : { ...evse, evseId });
  });
  const restrictions = mapping.evse?.parkingRestrictions;
  if (restrictions !== undefined) {
    // The first record of each charge point says who may park there.
    for (const [key, evse] of byKey) {
      const row = firstRow.get(key);
      const read = row === undefined ? [] : restrictionsOf(row.fields, restrictions, unknown);
      if (read.length > 0) evse.parkingRestrictions = [...new Set(read)];
    }
  }
  return [...byKey.values()];
}

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

const isoDate = (year: number, month: number, day: number) =>
  `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

/**
 * The day a completion text names, `YYYY-MM-DD`: `31/07/2023` day first,
 * `30 November 2023`, or `November 2023` as the month's last day. Undefined
 * for any other text or a day the month lacks.
 */
function completionDay(value: string): string | undefined {
  const t = value.trim().toLowerCase();
  const numeric = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  const named = t.match(/^(?:(\d{1,2})\s+)?([a-z]+)\s+(\d{4})$/);
  let year: number;
  let month: number;
  let day: number | undefined;
  if (numeric !== null) {
    [day, month, year] = [Number(numeric[1]), Number(numeric[2]), Number(numeric[3])];
  } else if (named?.[2] !== undefined && MONTHS.includes(named[2])) {
    month = MONTHS.indexOf(named[2]) + 1;
    year = Number(named[3]);
    day = named[1] === undefined ? undefined : Number(named[1]);
  } else return undefined;
  if (month < 1 || month > 12) return undefined;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day !== undefined && (day < 1 || day > last)) return undefined;
  return isoDate(year, month, day ?? last);
}

function siteInput(
  stationId: string,
  point: [number, number],
  rows: readonly [LayoutRow, ...LayoutRow[]],
  mapping: ChargingMapping,
  fetchedAt: string,
  unknown: OnUnknown,
): SiteInput {
  const f = rows[0].fields;
  const completion = text(f, mapping.completion);
  const completes = completion === undefined ? undefined : completionDay(completion);
  const unbuilt = completes !== undefined && completes > fetchedAt.slice(0, 10);
  const name =
    mapping.names === undefined
      ? (mapping.name ?? []).map((ref) => text(f, ref)).find((n) => n !== undefined)
      : mapping.names.flatMap((n) => {
          const t = text(f, n.field);
          return t === undefined ? [] : [{ lang: n.lang, text: t }];
        });
  const hours = mapping.openingHours && text(f, mapping.openingHours.field);
  const operator = text(f, mapping.operator);
  const address = mapping.address && {
    street: text(f, mapping.address.street),
    houseNumber: text(f, mapping.address.houseNumber),
    postalCode: text(f, mapping.address.postalCode),
    city: text(f, mapping.address.city),
    region: text(f, mapping.address.region),
    text: text(f, mapping.address.text),
  };
  const roundTheClock = mapping.twentyFourSeven;
  const allDay = roundTheClock?.values.includes(text(f, roundTheClock?.field) ?? "\u0000") === true;
  return defined({
    stationId,
    point,
    ...(rows[0].pointDerived ? { geometryOrigin: "derived" as const } : {}),
    name,
    lang: mapping.lang,
    operator: operator === undefined ? undefined : { name: operator },
    website: text(f, mapping.website),
    address,
    ...(hours === undefined
      ? {}
      : mapping.openingHours?.syntax === "osm"
        ? { openingHoursOsm: hours }
        : { openingHoursText: hours }),
    ...(allDay ? { twentyFourSeven: true } : {}),
    audience: lookup(f, mapping.audience, unknown),
    lifecycle: unbuilt ? "planned" : lookup(f, mapping.lifecycle, unknown),
    parkingType: lookup(f, mapping.parkingType, unknown) as ParkingType | undefined,
    tariffText: text(f, mapping.tariffText),
    notes: text(f, mapping.notes),
    evses: evsesOf(rows, mapping, unknown),
  });
}

/**
 * A feed in a generic layout (`geojson`, `json`, `csv`): its `layout` block
 * cuts the payloads into records, and its `charging` mapping makes the
 * records sharing an id one site, with the charge points and connectors they
 * name; one operator's sites within 15 m are then one site. A record without
 * a point is skipped as malformed when its position cannot be read, else as
 * having no geometry; a placed record without an id, or an item that is no
 * object, as malformed. A value a map does not name counts as unknown. The pages of a
 * paginated feed are read as one list, so a site may span them.
 */
export function parseLayout(
  feed: ChargingCatalogFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const bodies = payloads["main"] ?? [];
  if (bodies.length === 0) return out;
  const mapping = feed.charging;
  if (mapping === undefined) throw new Error(`feed ${feed.id} has no charging mapping`);
  const kind = feed.format as ChargingLayoutFormat;
  const sites = new Map<string, { point: [number, number]; rows: [LayoutRow, ...LayoutRow[]] }>();
  const skip = (reason: RecordSkipReason) => recordSkipped(feed.id, reason);
  for (const body of bodies) {
    for (const row of decodeLayout(kind, body, feed.layout ?? {}, skip)) {
      if (!kept(row.fields, mapping)) continue;
      // A composite id may be built of the position, so the position is checked first.
      if (row.point === undefined) {
        skip(row.unplaced ?? "no_geometry");
        continue;
      }
      const stationId = stationIdOf(row.fields, mapping);
      if (stationId === undefined) {
        skip("malformed");
        continue;
      }
      const known = sites.get(stationId);
      if (known === undefined) sites.set(stationId, { point: row.point, rows: [row] });
      else known.rows.push(row);
    }
  }
  for (const [stationId, { point, rows }] of sites) {
    const input = siteInput(stationId, point, rows, mapping, ctx.fetchedAt, () =>
      recordSkipped(feed.id, "unknown_value"),
    );
    out.features.push(siteDraft(feed, input, ctx.fetchedAt));
  }
  return colocateSites(out);
}
