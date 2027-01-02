import { CLOCK_LEAD_MS, jsonOf, type RecordDraft } from "@openconditions/ingest-framework/importer";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { HazardsReaderFeed } from "../feed-schema.js";
import { pointGeometry } from "../geometry.js";
import { GEONET_COVERAGE_MS, GEONET_EVENT } from "../geonet/operations.js";
import { freshness, isRecord, pointLocation, provenance, situationId } from "../records.js";

export const GEONET_ID = new RegExp(`^(?:${GEONET_EVENT})$`);
type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec => (isRecord(v) ? v : {});
const list = (v: unknown): unknown[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const num = (v: unknown): number | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("Invalid GeoNet number");
  return v;
};
const xmlNum = (v: unknown): number | undefined => {
  if (v === undefined) return undefined;
  if (
    typeof v !== "string" ||
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(v.trim()) ||
    !Number.isFinite(Number(v))
  )
    throw new Error("Invalid GeoNet XML number");
  return Number(v);
};
export const geonetInstant = (v: unknown): string | undefined => {
  if (
    typeof v !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(v) ||
    !Number.isFinite(Date.parse(v))
  )
    return undefined;
  return new Date(v).toISOString().slice(0, 19) === v.slice(0, 19) ? v : undefined;
};
const clock = (v: unknown): string | undefined => {
  if (v === undefined) return undefined;
  const t = geonetInstant(v);
  if (!t) throw new Error("Invalid GeoNet revision clock");
  return t;
};
const ticks = (t: string): bigint =>
  BigInt(Date.parse(t.slice(0, 19) + "Z")) * 1_000_000n +
  BigInt((t.split(".")[1]?.slice(0, -1) ?? "").padEnd(9, "0"));
/** Whether a clock lies further ahead of `at` than a publisher's may. */
const isAhead = (t: string, at: string): boolean =>
  ticks(t) > ticks(at) + BigInt(CLOCK_LEAD_MS) * 1_000_000n;
const creation = (v: unknown): { created?: string; modified?: string } => {
  if (v === undefined) return {};
  if (!isRecord(v)) throw new Error("Invalid GeoNet creationInfo");
  const created = clock(v["creationTime"]),
    modified = clock(v["modificationTime"]);
  if (created && modified && ticks(created) > ticks(modified))
    throw new Error("Reversed GeoNet clocks");
  return { created, modified };
};
type Clocks = ReturnType<typeof creation>;
const latestClock = (c: Clocks): string | undefined => c.modified ?? c.created;

// Resolve namespaces before removing prefixes; an unrelated namesake cannot supply BED data.
function normalizeXml(v: unknown, inherited: Record<string, string> = {}): unknown {
  if (Array.isArray(v)) return v.map((x) => normalizeXml(x, inherited));
  if (!isRecord(v)) return v;
  const ns = { ...inherited };
  for (const [k, value] of Object.entries(v)) {
    if (k === "@_xmlns") ns[""] = String(value);
    else if (k.startsWith("@_xmlns:")) ns[k.slice("@_xmlns:".length)] = String(value);
  }
  const out: Rec = {};
  for (const [k, value] of Object.entries(v)) {
    if (k.startsWith("@_xmlns") || k === "?xml") continue;
    if (k.startsWith("@_") || k === "#text") {
      out[k] = value;
      continue;
    }
    const parts = k.includes(":") ? k.split(":") : ["", k];
    const prefix = parts[0] ?? "";
    const local = parts[1] ?? k;
    const uri = ns[prefix];
    const expected =
      local === "quakeml"
        ? "http://quakeml.org/xmlns/quakeml/1.2"
        : "http://quakeml.org/xmlns/bed/1.2";
    // Prefix declarations can be scoped to the element itself.
    const declaration = prefix ? `@_xmlns:${prefix}` : "@_xmlns";
    for (const element of list(value)) {
      const actual = obj(element)[declaration] ?? uri;
      if (
        actual !== expected &&
        !(
          ["modificationTime", "passedQC"].includes(local) &&
          actual === "http://geofon.gfz-potsdam.de/ns/seiscomp3-schema/0.13"
        )
      )
        throw new Error(`Invalid GeoNet XML namespace: ${k} ${actual}`);
    }
    if (Object.hasOwn(out, local)) throw new Error("Ambiguous GeoNet XML element");
    const normalized = normalizeXml(value, ns);
    out[local] =
      isRecord(normalized) && Object.keys(normalized).length === 1 && "#text" in normalized
        ? normalized["#text"]
        : normalized;
  }
  return out;
}

export interface GeonetSolution {
  id: string;
  /** Absent while the service has not classified the event yet, as in its first minutes. */
  type?: string;
  time: string;
  point: [number, number];
  depth?: number;
  magnitude?: { value: number; scale: string };
  reviewed?: boolean;
  preferredOrigin: string;
  preferredMagnitude?: string;
  clocks: { event: Clocks; origin: Clocks; magnitude: Clocks };
}

/** Exact event and preferred references only; other origins/magnitudes cannot fill a missing preference. */
export function geonetSolutions(body: Buffer): GeonetSolution[] {
  const xml = body.toString("utf8");
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true)
    throw new Error("Invalid GeoNet QuakeML");
  const parsed = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: false,
    parseTagValue: false,
  }).parse(xml);
  const normalized = normalizeXml(parsed);
  const root = obj(obj(normalized)["quakeml"]);
  const parameters = obj(root["eventParameters"]);
  if (!Object.keys(parameters).length) throw new Error("Missing QuakeML eventParameters");
  return list(parameters["event"]).map((raw) => {
    const e = obj(raw);
    const publicId = str(e["@_publicID"]);
    const id = publicId?.match(/^smi:nz\.org\.geonet\/(\d{5,7}|\d{4}p\d{6})$/)?.[1];
    const origins = list(e["origin"])
      .map(obj)
      .filter((o) => o["@_publicID"] === e["preferredOriginID"]);
    const preferredMagnitude = e["preferredMagnitudeID"];
    const magnitudes =
      preferredMagnitude === undefined
        ? []
        : list(e["magnitude"])
            .map(obj)
            .filter((m) => m["@_publicID"] === preferredMagnitude);
    const [o] = origins;
    if (
      !id ||
      !str(e["preferredOriginID"]) ||
      (preferredMagnitude !== undefined && (!str(preferredMagnitude) || magnitudes.length !== 1)) ||
      origins.length !== 1 ||
      o === undefined
    )
      throw new Error("Ambiguous GeoNet preferred solution");
    const time = geonetInstant(obj(o["time"])["value"]);
    const lon = xmlNum(obj(o["longitude"])["value"]);
    const lat = xmlNum(obj(o["latitude"])["value"]);
    const type = str(e["type"]);
    const malformed = (what: string) => new Error(`Malformed GeoNet origin of ${id} (${what})`);
    if (!time) throw malformed("time");
    if (lon === undefined || Math.abs(lon) > 180) throw malformed("longitude");
    if (lat === undefined || Math.abs(lat) > 90) throw malformed("latitude");
    if (e["type"] !== undefined && !type) throw malformed("type");
    const m = magnitudes[0];
    const value = xmlNum(obj(m?.["mag"])["value"]);
    const scale = str(m?.["type"]);
    const depth = xmlNum(obj(o["depth"])["value"]);
    if (
      (o["depth"] !== undefined && depth === undefined) ||
      (m &&
        (value === undefined ||
          (m["type"] !== undefined && !scale) ||
          m["originID"] !== e["preferredOriginID"]))
    )
      throw new Error("Malformed GeoNet measurement/reference");
    if (
      o["evaluationMode"] !== undefined &&
      !["manual", "automatic"].includes(String(o["evaluationMode"]))
    )
      throw new Error("Unknown GeoNet evaluation mode");
    if (
      o["evaluationStatus"] !== undefined &&
      !["preliminary", "confirmed", "reviewed", "final", "rejected"].includes(
        String(o["evaluationStatus"]),
      )
    )
      throw new Error("Unknown GeoNet evaluation status");
    if (
      type !== undefined &&
      ![
        "not existing",
        "not reported",
        "earthquake",
        "anthropogenic event",
        "collapse",
        "cavity collapse",
        "mine collapse",
        "building collapse",
        "explosion",
        "accidental explosion",
        "chemical explosion",
        "controlled explosion",
        "experimental explosion",
        "industrial explosion",
        "mining explosion",
        "quarry blast",
        "road cut",
        "blasting levee",
        "nuclear explosion",
        "induced or triggered event",
        "rock burst",
        "reservoir loading",
        "fluid injection",
        "fluid extraction",
        "crash",
        "plane crash",
        "train crash",
        "boat crash",
        "other event",
        "atmospheric event",
        "sonic boom",
        "sonic blast",
        "acoustic noise",
        "thunder",
        "avalanche",
        "snow avalanche",
        "debris avalanche",
        "hydroacoustic event",
        "ice quake",
        "slide",
        "landslide",
        "rockslide",
        "meteorite",
        "volcanic eruption",
      ].includes(type)
    )
      throw new Error("Unknown GeoNet event type");
    return {
      id,
      preferredOrigin: String(e["preferredOriginID"]),
      preferredMagnitude: str(preferredMagnitude),
      clocks: {
        event: creation(e["creationInfo"]),
        origin: creation(o["creationInfo"]),
        magnitude: creation(m?.["creationInfo"]),
      },
      ...(type === undefined ? {} : { type }),
      time,
      point: [lon, lat],
      ...(depth === undefined ? {} : { depth }),
      ...(value === undefined || scale === undefined ? {} : { magnitude: { value, scale } }),
      ...(o["evaluationMode"] === "manual" ? { reviewed: true } : {}),
    };
  });
}

/** One event as the catalogue's list has it, rounded: to the second and a tenth of a magnitude. */
export interface GeonetLine {
  id: string;
  /** The line as it came. */
  text: string;
  time?: string;
  magnitude?: number;
  type?: string;
}

/**
 * The events of the catalogue's list, each cell found by the header; undefined
 * for a list without one that names the ids. What a line lacks is left out, and
 * a line without an id is no event.
 */
export function geonetLines(body: Buffer): GeonetLine[] | undefined {
  const [header = "", ...rows] = body.toString("utf8").split(/\r?\n/);
  const columns = header
    .replace(/^\uFEFF?#?/, "")
    .split("|")
    .map((name) => name.trim());
  if (!columns.includes("EventID")) return undefined;
  return rows.flatMap((text) => {
    const cells = text.split("|");
    const cell = (name: string) => str(cells[columns.indexOf(name)]);
    const id = cell("EventID");
    if (id === undefined || !GEONET_ID.test(id)) return [];
    const time = geonetInstant(`${cell("Time")?.replace(/Z$/, "")}Z`);
    const magnitude = Number(cell("Magnitude") ?? Number.NaN);
    const type = cell("EventType");
    return [
      {
        id,
        text,
        ...(time ? { time } : {}),
        ...(Number.isFinite(magnitude) ? { magnitude } : {}),
        ...(type ? { type } : {}),
      },
    ];
  });
}

function validateFeature(raw: Rec): void {
  const p = obj(raw["properties"]);
  if (
    raw["type"] !== "Feature" ||
    typeof p["publicID"] !== "string" ||
    !GEONET_ID.test(p["publicID"]) ||
    typeof p["quality"] !== "string" ||
    !["best", "automatic", "preliminary", "deleted"].includes(p["quality"])
  )
    throw new Error("Invalid GeoNet identity/quality");
  if (!geonetInstant(p["time"])) throw new Error("Invalid GeoNet time");
  clock(p["modificationTime"]);
  for (const key of ["depth", "magnitude", "mmi"]) num(p[key]);
  const mmi = num(p["mmi"]);
  if (mmi !== undefined && mmi !== -1 && (mmi < 0 || mmi > 12))
    throw new Error("Invalid GeoNet MMI");
  if (p["locality"] !== undefined && p["locality"] !== null && !str(p["locality"]))
    throw new Error("Invalid GeoNet locality");
  if (!(p["quality"] === "deleted" && raw["geometry"] === null) && !pointGeometry(raw["geometry"]))
    throw new Error("Invalid GeoNet geometry");
}
export function geonetFeatures(body: Buffer): Rec[] {
  const root = obj(jsonOf(body, "the GeoNet answer"));
  if (root["type"] !== "FeatureCollection" || !Array.isArray(root["features"]))
    throw new Error("Invalid GeoNet collection");
  return root["features"].map((raw) => {
    if (!isRecord(raw)) throw new Error("Invalid GeoNet feature");
    validateFeature(raw);
    return raw;
  });
}
/** The readable events of GeoNet's recent list. One of its entries alone costs it no other. */
export function geonetRecent(body: Buffer): Rec[] {
  const root = obj(jsonOf(body, "the GeoNet answer"));
  const rows = root["type"] === "FeatureCollection" ? root["features"] : undefined;
  if (!Array.isArray(rows)) throw new Error("Invalid GeoNet collection");
  const readable = rows.filter((raw): raw is Rec => {
    try {
      validateFeature(obj(raw));
      return true;
    } catch {
      return false;
    }
  });
  if (readable.length * 2 < rows.length)
    throw new Error(
      `GeoNet: ${rows.length - readable.length} of ${rows.length} recent events cannot be read`,
    );
  return readable;
}
// Compare parsed instants at source precision. Detail and history can spell
// the same instant with a different number of trailing fractional zeroes.
function featureDifferences(a: Rec, b: Rec): string[] {
  const x = obj(a["properties"]);
  const y = obj(b["properties"]);
  const fields = ["publicID", "depth", "magnitude", "mmi", "locality", "quality"].filter(
    (k) => (x[k] ?? null) !== (y[k] ?? null),
  );
  if (ticks(String(x["time"])) !== ticks(String(y["time"]))) fields.push("time");
  const point = (f: Rec) => JSON.stringify(pointGeometry(f["geometry"])?.coordinates ?? null);
  if (point(a) !== point(b)) fields.push("geometry");
  return fields;
}
/** Whether two reports of an event say the same of it, whenever each was made. */
export const geonetSameReport = (a: Rec, b: Rec): boolean => featureDifferences(a, b).length === 0;
const millisecondBucket = (t: string) => /\.\d{3}Z$/.test(t);
const MAGNITUDE_TOLERANCE = 1e-6;

/** Multiple magnitude estimates can share the API's millisecond. The undated
 * detail must name one of those rows in full. Planning can then ask for the
 * exact event, whose preferred magnitude must distinguish that row on decode.
 * Never use this to replace an already accepted value under the same clock. */
function resolveMagnitudes(
  detail: Rec,
  tied: Rec[],
  prior: Rec | undefined,
  exact: GeonetSolution | "pending" | undefined,
): Rec | undefined {
  const p = obj(detail["properties"]);
  const value = num(p["magnitude"]);
  if (p["modificationTime"] !== undefined || p["quality"] === "deleted" || value === undefined)
    return undefined;
  const selected = tied.find((f) => f !== prior && featureDifferences(f, detail).length === 0);
  if (!selected) return undefined;
  const preferred = exact === "pending" ? undefined : exact?.magnitude?.value;
  if (exact !== "pending") {
    const update = String(obj(selected["properties"])["modificationTime"]);
    const stamp = exact && solutionUpdate(exact);
    if (
      preferred === undefined ||
      exact?.id !== p["publicID"] ||
      !stamp ||
      !apiClockMatches(update, stamp) ||
      Math.abs(preferred - value) > MAGNITUDE_TOLERANCE
    )
      return undefined;
  }
  for (const f of tied) {
    const row = obj(f["properties"]);
    if (!millisecondBucket(String(row["modificationTime"]))) return undefined;
    const diff = featureDifferences(f, detail);
    if (!diff.length) continue;
    const alternate = num(row["magnitude"]);
    if (
      f === prior ||
      alternate === undefined ||
      !diff.includes("magnitude") ||
      diff.some((k) => k !== "magnitude" && k !== "mmi") ||
      (preferred !== undefined && Math.abs(preferred - alternate) <= MAGNITUDE_TOLERANCE)
    )
      return undefined;
  }
  return selected;
}

/** Undated current detail must match the newest history solution before inheriting its clock. */
export function geonetRevision(
  detail: Rec,
  history: readonly Rec[],
  fetchedAt: string,
  { prior, exact }: { prior?: Rec; exact?: GeonetSolution | "pending" } = {},
): Rec {
  const revisions = prior ? [...history, prior] : history;
  const id = obj(detail["properties"])["publicID"];
  for (const f of [detail, ...revisions]) {
    validateFeature(f);
    const t = clock(obj(f["properties"])["modificationTime"]);
    if (t && isAhead(t, fetchedAt)) throw new Error(`Future GeoNet revision of ${id} (${t})`);
  }
  const applicable = revisions.filter((f) => obj(f["properties"])["publicID"] === id);
  const dated = [detail, ...applicable].filter(
    (f) => obj(f["properties"])["modificationTime"] !== undefined,
  );
  dated.sort((a, b) => {
    const x = String(obj(a["properties"])["modificationTime"]);
    const y = String(obj(b["properties"])["modificationTime"]);
    const delta = ticks(y) - ticks(x);
    if (delta !== 0n) return delta > 0n ? 1 : -1;
    // Exact evidence outranks a truncated millisecond, then keep the finest spelling.
    return Number(millisecondBucket(x)) - Number(millisecondBucket(y)) || y.length - x.length;
  });
  let newest = dated[0];
  if (!newest) {
    if (applicable.some((f) => featureDifferences(f, detail).length > 0))
      throw new Error("Incomparable GeoNet history");
    return detail;
  }
  const t = ticks(String(obj(newest["properties"])["modificationTime"]));
  const sameClock = (f: Rec) => ticks(String(obj(f["properties"])["modificationTime"])) === t;
  for (const f of dated) {
    if (!sameClock(f)) break;
    const differences = featureDifferences(f, newest);
    if (differences.length === 0) continue;
    const selected = resolveMagnitudes(detail, dated.filter(sameClock), prior, exact);
    if (!selected) throw new Error(`Conflicting GeoNet history clock (${differences.join(", ")})`);
    newest = selected;
    break;
  }
  if (
    obj(detail["properties"])["modificationTime"] === undefined &&
    featureDifferences(detail, newest).length > 0
  )
    throw new Error("Current GeoNet detail/history conflict");
  if (
    applicable.some(
      (f) =>
        obj(f["properties"])["modificationTime"] === undefined &&
        featureDifferences(f, newest).length > 0,
    )
  )
    throw new Error("Incomparable GeoNet history");
  return newest;
}

const instantKey = (t: string | undefined) => (t === undefined ? null : ticks(t).toString());
const clockKey = (c: Clocks) => [instantKey(c.created), instantKey(c.modified)];
const magnitudeKey = (s: GeonetSolution) => [s.magnitude?.value, s.magnitude?.scale];
const solutionKey = (s: GeonetSolution) =>
  JSON.stringify([
    s.id,
    s.type,
    instantKey(s.time),
    s.point,
    s.depth,
    magnitudeKey(s),
    s.reviewed,
    s.preferredOrigin,
    s.preferredMagnitude,
    clockKey(s.clocks.event),
    clockKey(s.clocks.origin),
    clockKey(s.clocks.magnitude),
  ]);

/** Componentwise partial order: an unrelated later clock cannot authorize a changed object. */
export function geonetSelect(a: GeonetSolution | undefined, b: GeonetSolution): GeonetSolution {
  if (!a) return b;
  if (solutionKey(a) === solutionKey(b)) return a;
  const follows = (older: GeonetSolution, newer: GeonetSolution): boolean => {
    let advanced = false;
    for (const component of ["event", "origin", "magnitude"] as const) {
      const x = latestClock(older.clocks[component]),
        y = latestClock(newer.clocks[component]);
      if (
        JSON.stringify(clockKey(older.clocks[component])) !==
        JSON.stringify(clockKey(newer.clocks[component]))
      ) {
        // Creation metadata cannot silently change under an equal update clock.
        if (!x || !y || ticks(y) <= ticks(x)) return false;
        advanced = true;
      }
    }
    const changed = {
      event:
        JSON.stringify([older.id, older.type, older.preferredOrigin, older.preferredMagnitude]) !==
        JSON.stringify([newer.id, newer.type, newer.preferredOrigin, newer.preferredMagnitude]),
      origin:
        older.preferredOrigin !== newer.preferredOrigin ||
        JSON.stringify([instantKey(older.time), older.point, older.depth, older.reviewed]) !==
          JSON.stringify([instantKey(newer.time), newer.point, newer.depth, newer.reviewed]),
      magnitude:
        older.preferredMagnitude !== newer.preferredMagnitude ||
        JSON.stringify(magnitudeKey(older)) !== JSON.stringify(magnitudeKey(newer)),
    };
    for (const component of ["event", "origin", "magnitude"] as const) {
      const x = latestClock(older.clocks[component]),
        y = latestClock(newer.clocks[component]);
      if (changed[component] && (!x || !y || ticks(y) <= ticks(x))) return false;
    }
    return advanced;
  };
  if (follows(a, b)) return b;
  if (follows(b, a)) return a;
  throw new Error("Incomparable GeoNet XML revisions");
}

// The API reports modification of the returned information. Only the event and its
// resolved preferred objects participate; clocks of unselected magnitudes never do.
const solutionUpdate = (s: GeonetSolution): string | undefined =>
  Object.values(s.clocks)
    .map(latestClock)
    .filter((t): t is string => t !== undefined)
    .reduce<string | undefined>((a, b) => (!a || ticks(b) > ticks(a) ? b : a), undefined);
const apiClockMatches = (api: string, xml: string): boolean =>
  ticks(api) === ticks(xml) ||
  (millisecondBucket(api) && ticks(api) / 1_000_000n === ticks(xml) / 1_000_000n);

export function geonetAddSolution(
  candidates: Map<string, GeonetSolution[]>,
  solution: GeonetSolution,
  at: string,
): GeonetSolution {
  for (const c of Object.values(solution.clocks))
    for (const t of [c.created, c.modified])
      if (t && isAhead(t, at)) throw new Error(`Future GeoNet XML clock of ${solution.id} (${t})`);
  const prior = candidates.get(solution.id) ?? [];
  // Check every pair, including older conflicting ties, independently of arrival order.
  for (const other of prior) geonetSelect(other, solution);
  prior.push(solution);
  candidates.set(solution.id, prior);
  const [first, ...rest] = prior;
  return rest.reduce<GeonetSolution>(geonetSelect, first ?? solution);
}

export function geonetDraft(
  feed: HazardsReaderFeed,
  feature: Rec,
  solution: GeonetSolution | undefined,
  fetchedAt: string,
): RecordDraft | null {
  validateFeature(feature);
  const p = obj(feature["properties"]);
  const id = String(p["publicID"]);
  const quality = String(p["quality"]);
  if (solution && solution.id !== id) throw new Error("GeoNet enrichment identity mismatch");
  if (solution) {
    const update = clock(p["modificationTime"]),
      event = solutionUpdate(solution);
    // The catalogue may drop what was deleted, and then its last solution stays the older.
    if (quality === "deleted" && update && event && ticks(update) > ticks(event)) return null;
    // API clocks truncate XML submilliseconds; origin/coordinates are rounded on the API.
    if (
      (update &&
        (!latestClock(solution.clocks.event) || !event || !apiClockMatches(update, event))) ||
      !apiClockMatches(String(p["time"]), solution.time)
    )
      throw new Error("GeoNet API/XML revision conflict");
    const geometry = pointGeometry(feature["geometry"]);
    const [lon, lat] = geometry?.coordinates ?? [];
    if (
      lon !== undefined &&
      lat !== undefined &&
      (Math.abs(lon - solution.point[0]) > 1e-8 || Math.abs(lat - solution.point[1]) > 1e-8)
    )
      throw new Error("GeoNet API/XML geometry conflict");
    const depth = num(p["depth"]),
      magnitude = num(p["magnitude"]);
    if (
      (depth !== undefined &&
        solution.depth !== undefined &&
        Math.abs(depth * 1000 - solution.depth) > 0.001) ||
      (magnitude !== undefined &&
        solution.magnitude &&
        Math.abs(magnitude - solution.magnitude.value) > MAGNITUDE_TOLERANCE)
    )
      throw new Error("GeoNet API/XML measurement conflict");
  }
  if (quality === "deleted" || (solution && solution.type !== "earthquake")) return null;
  const geometry = pointGeometry(feature["geometry"]);
  const apiTime = geonetInstant(p["time"]);
  if (!geometry || !apiTime) throw new Error("Invalid GeoNet geometry/time");
  const time = solution?.time ?? apiTime;
  const update = geonetInstant(p["modificationTime"]);
  const locality = str(p["locality"]);
  const mmi = num(p["mmi"]);
  const apiDepth = num(p["depth"]);
  const depth = solution?.depth ?? (apiDepth === undefined ? undefined : apiDepth * 1000);
  if (depth !== undefined && !Number.isFinite(depth)) throw new Error("Invalid GeoNet depth");
  return {
    id: situationId(feed, id),
    class: "situation",
    kind: "natural_hazard",
    type: "earthquake",
    temporality: "live",
    externalIds: [{ scheme: "geonet:event", id }],
    location: pointLocation(solution?.point ?? (geometry.coordinates as [number, number])),
    provenance: provenance(feed, id, update),
    freshness: freshness(fetchedAt, new Date(Date.parse(time) + GEONET_COVERAGE_MS).toISOString()),
    planned: false,
    certainty: "observed",
    severity: { label: "unknown" },
    validity: { status: "ended", start: time, end: time },
    effects: [],
    details: {
      kind: "natural_hazard",
      v: 1,
      detailUrl: `https://www.geonet.org.nz/earthquake/${id}`,
      ...(locality ? { name: [{ lang: "en", text: locality }] } : {}),
      ...(depth === undefined ? {} : { depth: { value: depth, unit: "m" } }),
      ...(solution?.magnitude ? { magnitude: solution.magnitude } : {}),
      ...(solution?.reviewed === undefined ? {} : { reviewed: solution.reviewed }),
    },
    extras: {
      geonetQuality: quality,
      ...(locality ? { geonetLocality: locality } : {}),
      ...(mmi !== undefined && mmi >= 0 && mmi <= 12 ? { geonetLocalityMmi: mmi } : {}),
    },
  };
}
