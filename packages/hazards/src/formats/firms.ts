import {
  accountForTable,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  type RecordDraft,
  type RecordSkipReason,
  recordSkipped,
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

type Instrument = "viirs" | "modis";

/** The columns every row needs, whichever instrument wrote the file. */
const REQUIRED = [
  "latitude",
  "longitude",
  "acq_date",
  "acq_time",
  "satellite",
  "confidence",
  "frp",
];

interface Header {
  instrument: Instrument;
  index: ReadonlyMap<string, number>;
}

/**
 * The instrument family a file's header names: VIIRS writes its channel I4
 * brightness as `bright_ti4` and the background as `bright_ti5`, MODIS
 * writes `brightness` and `bright_t31`. A header without the columns every
 * row needs is not a FIRMS active-fire file, which fails the parse.
 */
function readHeader(line: string): Header {
  const index = new Map(line.split(",").map((name, i) => [name.trim(), i] as const));
  const missing = REQUIRED.filter((name) => !index.has(name));
  const instrument = index.has("bright_ti4")
    ? "viirs"
    : index.has("brightness")
      ? "modis"
      : undefined;
  if (missing.length > 0 || instrument === undefined) {
    throw new Error(
      `FIRMS answered no active-fire file: its header lacks ${[...missing, ...(instrument === undefined ? ["bright_ti4|brightness"] : [])].join(", ")}`,
    );
  }
  return { instrument, index };
}

/** `acq_date` and the zero-padded or bare `HHMM` of `acq_time` as a UTC instant, or undefined when either is no time. */
function acquiredAt(date: string, time: string): Date | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{1,4}$/.test(time)) return undefined;
  const hhmm = time.padStart(4, "0");
  const hours = Number(hhmm.slice(0, 2));
  const minutes = Number(hhmm.slice(2));
  if (hours > 23 || minutes > 59) return undefined;
  const at = new Date(`${date}T${hhmm.slice(0, 2)}:${hhmm.slice(2)}:00Z`);
  // A date that rolls over (February 30th) parses to another day.
  return Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== date ? undefined : at;
}

/**
 * VIIRS's confidence classes as the supplier's code: the global files write
 * the words, the area API their initials, which are the same three classes.
 */
const VIIRS_CONFIDENCE: Readonly<Record<string, string>> = {
  low: "low",
  nominal: "nominal",
  high: "high",
  l: "low",
  n: "nominal",
  h: "high",
};

/**
 * The quality a row's confidence gives: VIIRS classes as the supplier's
 * code, MODIS percentages as a fraction. `unknown` when the row states a
 * confidence the instrument does not define.
 */
function qualityOf(instrument: Instrument, raw: string): Record<string, unknown> | "unknown" {
  const value = raw.trim().toLowerCase();
  if (value === "") return {};
  if (instrument === "viirs") {
    return Object.hasOwn(VIIRS_CONFIDENCE, value)
      ? { supplierCode: VIIRS_CONFIDENCE[value] }
      : "unknown";
  }
  const percent = pixelNumber(value);
  return percent !== undefined && percent >= 0 && percent <= 100
    ? { confidence: percent / 100 }
    : "unknown";
}

/**
 * A row's reading, or why it has none: `no_geometry` when it gives no
 * position at all, `malformed` when its position is unreadable or out of
 * range, or its time, radiated power or satellite is.
 */
function readRow(
  cells: readonly string[],
  header: Header,
  feed: HazardsReaderFeed,
  fetchedAt: string,
): RecordDraft | RecordSkipReason {
  const cell = (name: string): string => cells[header.index.get(name) ?? -1]?.trim() ?? "";
  const position = pixelPosition(cell("latitude"), cell("longitude"));
  if (typeof position === "string") return position;
  const [longitude, latitude] = position;
  const at = acquiredAt(cell("acq_date"), cell("acq_time"));
  const frp = pixelNumber(cell("frp"));
  const satellite = cell("satellite");
  if (at === undefined || frp === undefined || frp < 0 || satellite === "") return "malformed";

  const { instrument } = header;
  const brightness = pixelNumber(cell(instrument === "viirs" ? "bright_ti4" : "brightness"));
  const background = pixelNumber(cell(instrument === "viirs" ? "bright_ti5" : "bright_t31"));
  const scan = pixelNumber(cell("scan"));
  const track = pixelNumber(cell("track"));
  const daynight = dayNight(cell("daynight"), feed.id);
  const version = cell("version");
  const read = qualityOf(instrument, cell("confidence"));
  if (read === "unknown") recordSkipped(feed.id, "unknown_value");
  const quality = read === "unknown" || Object.keys(read).length === 0 ? undefined : read;
  const instant = utcInstant(at);
  const draft = {
    class: "observation",
    kind: "observation",
    property: "fire.frp",
    temporality: "live",
    location: pointLocation(position, instrument === "viirs" ? "medium_res" : "low_res"),
    provenance: provenance(
      feed,
      `${satellite}:${latitude},${longitude}:${cell("acq_date")}T${cell("acq_time").padStart(4, "0")}`,
    ),
    freshness: pixelFreshness(fetchedAt, at),
    subject: { kind: "location" },
    result: { type: "quantity", value: frp, unit: "MW" },
    phenomenonTime: { instant },
    aggregation: "instantaneous",
    ...(quality === undefined ? {} : { quality }),
    extras: {
      instrument,
      satellite,
      ...(brightness === undefined ? {} : { brightnessK: brightness }),
      ...(background === undefined ? {} : { backgroundK: background }),
      ...(daynight === undefined ? {} : { daynight }),
      ...(scan === undefined ? {} : { scan }),
      ...(track === undefined ? {} : { track }),
      ...(version === "" ? {} : { version }),
    },
  };
  return withObservationId(feed, draft);
}

/**
 * The `firms` format: NASA FIRMS's keyless active-fire files, one `fire.frp`
 * reading per detected pixel, located at the pixel centre. Each file of the
 * `main` role is one satellite's last 24 hours; a pixel the next hourly file
 * restates has the same id and is written once. A row with no position is
 * skipped as `no_geometry`, one with a bad position, time or radiated power
 * as `malformed`, never the file; a confidence or day/night flag the
 * instrument does not define is left out of a reading that is kept
 * (`unknown_value`). A file
 * with only its header holds no detection; the pipeline refuses such a poll
 * for a global feed, which keeps the last publication. A body that is no
 * active-fire file (an error page) fails the parse.
 */
export function parseFirms(
  feed: HazardsReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const collect = pixelCollector(feed.id, out.observations);
  for (const body of payloads["main"] ?? []) {
    const text = body.toString("utf8");
    const [first = "", ...lines] = text.split(/\r?\n/).filter((line) => line.trim() !== "");
    const header = readHeader(first);
    const cells = (line: string) => line.split(",");
    accountForTable(body, text, cells(first).length, lines.slice(-2).map(cells));
    for (const line of lines) collect(readRow(cells(line), header, feed, ctx.fetchedAt));
  }
  return out;
}
