import {
  accountForTable,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  type RecordDraft,
  type RecordSkipReason,
  readList,
  recordSkipped,
  setAside,
} from "@openconditions/ingest-framework/importer";
import type { HazardsReaderFeed } from "../feed-schema.js";
import { pointLocation, provenance, utcInstant, withObservationId } from "../records.js";
import {
  dayNight,
  pixelCollector,
  pixelFreshness,
  pixelNumber,
  pixelPosition,
} from "./fire-pixels.js";

/** The columns every row needs. */
const REQUIRED = ["lat", "lon", "day", "time", "FRP", "satellite"];

/** The product's confidence classes, `confidence_class(lower=0;nominal=1;higher=2)`, in FIRMS's VIIRS words. */
const CONFIDENCE_CLASSES = ["low", "nominal", "high"] as const;

/**
 * A column's name without the unit or legend the product writes after it:
 * `FRP(MW)` is `FRP`, `confidence_class(lower=0;nominal=1;higher=2)` is
 * `confidence_class`.
 */
function columnName(header: string): string {
  const name = header.trim();
  if (!name.endsWith(")")) return name;
  // A legend cannot cross a line separator; it extends to the final close.
  const from =
    Math.max(
      name.lastIndexOf("\n"),
      name.lastIndexOf("\r"),
      name.lastIndexOf("\u2028"),
      name.lastIndexOf("\u2029"),
    ) + 1;
  const open = name.indexOf("(", from);
  return open === -1 ? name : name.slice(0, open);
}

/**
 * The column index of the product's header row, the first line that is no
 * `#` metadata; undefined for a body that is no SLSTR FRP file.
 */
function readHeader(
  lines: readonly string[],
): { at: number; index: Map<string, number> } | undefined {
  const at = lines.findIndex((line) => line.trim() !== "" && !line.startsWith("#"));
  if (at < 0) return undefined;
  const index = new Map(
    (lines[at] as string).split(",").map((name, i) => [columnName(name), i] as const),
  );
  return REQUIRED.every((name) => index.has(name)) ? { at, index } : undefined;
}

/** A `#name = value` line of the granule's metadata; undefined when absent or empty. */
function metadata(lines: readonly string[], name: string): string | undefined {
  for (const line of lines) {
    const m = /^#\s*([\w.]+)\s*=\s*(.*)$/.exec(line.trim());
    if (m?.[1] === name) return m[2]?.trim() || undefined;
  }
  return undefined;
}

/** `day` (`YYYY-MM-DD`) and `time` (`HH:MM:SS`) as a UTC instant, or undefined when either is no time. */
function acquiredAt(day: string, time: string): Date | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}:\d{2}$/.test(time)) return undefined;
  const at = new Date(`${day}T${time}Z`);
  // A date or time that rolls over (February 30th, 24:00:00) parses to another one.
  return Number.isNaN(at.getTime()) || utcInstant(at) !== `${day}T${time}Z` ? undefined : at;
}

/**
 * The product's class as the supplier's code and its percentage as a
 * fraction; either may be missing. A class the product does not define is
 * left out (`unknown_value`).
 */
function qualityOf(
  classCell: string,
  percentCell: string,
  feed: HazardsReaderFeed,
): Record<string, unknown> | undefined {
  const code = /^[012]$/.test(classCell) ? CONFIDENCE_CLASSES[Number(classCell)] : undefined;
  if (classCell !== "" && code === undefined) recordSkipped(feed.id, "unknown_value");
  const percent = pixelNumber(percentCell);
  // The product writes a tenth of a percent, which a plain division blurs (78.3 / 100).
  const fraction =
    percent !== undefined && percent >= 0 && percent <= 100
      ? Number((percent / 100).toFixed(4))
      : undefined;
  if (code === undefined && fraction === undefined) return undefined;
  return {
    ...(code === undefined ? {} : { supplierCode: code }),
    ...(fraction === undefined ? {} : { confidence: fraction }),
  };
}

/**
 * A row's reading, or why it has none: `no_geometry` when it gives no
 * position at all, `malformed` when its position is unreadable or out of
 * range, or its time, radiated power or satellite is.
 */
function readRow(
  cells: readonly string[],
  index: ReadonlyMap<string, number>,
  version: string | undefined,
  feed: HazardsReaderFeed,
  fetchedAt: string,
): RecordDraft | RecordSkipReason {
  const cell = (name: string): string => cells[index.get(name) ?? -1]?.trim() ?? "";
  const position = pixelPosition(cell("lat"), cell("lon"));
  if (typeof position === "string") return position;
  const at = acquiredAt(cell("day"), cell("time"));
  const frp = pixelNumber(cell("FRP"));
  const satellite = cell("satellite");
  if (at === undefined || frp === undefined || frp < 0 || satellite === "") return "malformed";

  const brightness = pixelNumber(cell("MWIR_BT"));
  const uncertainty = pixelNumber(cell("FRPerr"));
  const scan = pixelNumber(cell("actrack"));
  const track = pixelNumber(cell("altrack"));
  const daynight = dayNight(cell("D/N"), feed.id);
  const channel = cell("used_channel");
  const quality = qualityOf(cell("confidence_class"), cell("confidence"), feed);
  const draft = {
    class: "observation",
    kind: "observation",
    property: "fire.frp",
    temporality: "live",
    location: pointLocation(position, "low_res"),
    provenance: provenance(
      feed,
      `${satellite}:${cell("lat")},${cell("lon")}:${cell("day")}T${cell("time")}`,
    ),
    freshness: pixelFreshness(fetchedAt, at),
    subject: { kind: "location" },
    // The product's FRP uncertainty is the reading's accuracy, in its unit.
    result: {
      type: "quantity",
      value: frp,
      unit: "MW",
      ...(uncertainty === undefined || uncertainty < 0 ? {} : { accuracy: uncertainty }),
    },
    phenomenonTime: { instant: utcInstant(at) },
    aggregation: "instantaneous",
    ...(quality === undefined ? {} : { quality }),
    extras: {
      instrument: "slstr",
      satellite,
      ...(brightness === undefined ? {} : { brightnessK: brightness }),
      ...(daynight === undefined ? {} : { daynight }),
      ...(scan === undefined ? {} : { scan }),
      ...(track === undefined ? {} : { track }),
      ...(channel === "" ? {} : { channel }),
      ...(version === undefined ? {} : { version }),
    },
  };
  return withObservationId(feed, draft);
}

/**
 * The `slstr-frp` format: EUMETSAT's near-real-time Sentinel-3 SLSTR fire
 * radiative power, one `fire.frp` reading per detected pixel, located at the
 * pixel centre, like a FIRMS one. Each payload of the `fires` role is one
 * granule's `FRP_MWIR1km_standard.csv` (three minutes of one satellite's
 * swath): `#` metadata lines, then a header row and a row per fire. The
 * `granules` role is the listing the granules were read from and holds no
 * fire. The product's confidence class is the reading's `supplierCode` (low,
 * nominal, high, as FIRMS writes VIIRS's), its percentage the `confidence`;
 * the class decides, and a percentage may be high in the lowest class (a
 * gas flare). The FRP uncertainty is the reading's accuracy and the
 * granule's processing baseline its `version`; a confidence class or
 * day/night flag the product does not define is left out (`unknown_value`).
 * A pixel two polls restate has the same id and is written once.
 * A row with no position is skipped as `no_geometry`, one with a bad
 * position, time or radiated power as `malformed`, and so is a granule that
 * holds no FRP file (its fires cannot be told apart, so it counts once),
 * never the poll, unless no granule does.
 */
export function parseSlstrFrp(
  feed: HazardsReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const collect = pixelCollector(feed.id, out.observations);
  const bodies = payloads["fires"] ?? [];
  // The host followed the listing to the granules; only that it is one counts here.
  for (const body of payloads["granules"] ?? []) readList(body, "the granule listing", "features");
  let unreadable = 0;
  for (const body of bodies) {
    const text = body.toString("utf8");
    const lines = text.split(/\r?\n/);
    const header = readHeader(lines);
    if (header === undefined) {
      unreadable++;
      setAside(feed.id, body);
      continue;
    }
    const version = metadata(lines.slice(0, header.at), "processing_baseline");
    const rows = lines
      .slice(header.at + 1)
      .filter((line) => line.trim() !== "" && !line.startsWith("#"))
      .map((line) => line.split(","));
    accountForTable(body, text, header.index.size, rows);
    for (const row of rows) collect(readRow(row, header.index, version, feed, ctx.fetchedAt));
  }
  if (bodies.length > 0 && unreadable === bodies.length) {
    throw new Error(`none of the ${bodies.length} granules is an SLSTR FRP file`);
  }
  return out;
}
