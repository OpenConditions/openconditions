import {
  accountFor,
  emptyParseOutput,
  type FeedPayloads,
  jsonOf,
  keptUntil,
  type ParseContext,
  type ParseOutput,
} from "@openconditions/ingest-framework/importer";
import { type Issue, localDateInZone, localTimeInZone } from "@openconditions/model";
import { z } from "zod";
import { skipEvent } from "./event-skips.js";
import { feedOrigin } from "./feed-origin.js";
import type { RoadReaderFeed } from "./feed-schema.js";
import { feedToSourceDescriptor } from "./feeds.js";
import type { RoadEvent, RoadRef, SituationHints } from "./model.js";
import { situationDrafts } from "./situation/assemble.js";
import {
  canonicalSnapshotValue,
  endSaidOver,
  type RoadSnapshotReport,
  readableOf,
  reconcileRoadSnapshots,
} from "./snapshot.js";
import { roadSnapshotAccounting } from "./snapshot-accounting.js";
import type { SourceDescriptor } from "./types.js";

// https://cwwp2.dot.ca.gov/documentation/lcs/lcs-field-description.html
// The codes are strings, including the booleans. Never coerce "false" to true.
const flag = z.enum(["true", "false"]).transform((v) => v === "true");
const epoch = z
  .string()
  .regex(/^[1-9]\d{8,10}$/)
  .transform((v) => Number(v) * 1000);
const label = z.string().trim().nullish();
const record = z.object({
  index: z
    .string()
    .min(1)
    .max(35)
    .regex(/[a-zA-Z0-9]/)
    .regex(/^[a-zA-Z0-9 ._:-]+$/),
  recordTimestamp: z.object({ recordEpoch: epoch }),
  location: z.object({
    travelFlowDirection: label,
    begin: z.object({
      beginDistrict: z.string(),
      beginDirection: label,
      beginLongitude: label,
      beginLatitude: label,
      beginRoute: label,
      beginRouteSuffix: label,
      beginLocationName: label,
    }),
    end: z.object({
      endDistrict: z.string(),
      endDirection: label,
      endLongitude: label,
      endLatitude: label,
      endRoute: label,
      endRouteSuffix: label,
      endLocationName: label,
    }),
  }),
  closure: z.object({
    facility: z.string().trim().min(1),
    typeOfClosure: z.string().trim().min(1),
    typeOfWork: label,
    durationOfClosure: z.string().trim().min(1),
    lanesClosed: label,
    totalExistingLanes: label,
    closureTimestamp: z.object({
      closureStartEpoch: epoch,
      closureEndEpoch: epoch,
      isClosureEndIndefinite: flag,
    }),
    code1097: z.object({
      isCode1097: flag,
      code1097Timestamp: z.object({ code1097Epoch: z.string() }).optional(),
    }),
    code1098: z.object({ isCode1098: flag }),
    code1022: z.object({ isCode1022: flag }),
  }),
});
type Row = z.output<typeof record>;
const ZONE = "America/Los_Angeles";
const INDEFINITE = 32503708740000;

function coordinate(
  lon: string | null | undefined,
  lat: string | null | undefined,
): [number, number] | undefined {
  if (!lon || !lat || !/^-\d+(?:\.\d+)?$/.test(lon) || !/^\d+(?:\.\d+)?$/.test(lat)) return;
  const x = Number(lon),
    y = Number(lat);
  // California and its state border crossings. Exclude zeroes and swapped axes.
  if (x >= -125 && x <= -114 && y >= 32 && y <= 42.1) return [x, y];
}

function route(ref: string | null | undefined, suffix: string | null | undefined) {
  // California state highways use CA on the segment spine.
  return ref ? ref.replace(/^SR-/, "CA-") + (suffix ?? "") : undefined;
}

function carriageway(facility: string): RoadRef["carriageway"] {
  switch (facility) {
    case "On Ramp":
      return "entry";
    case "Off Ramp":
      return "exit";
    case "Connector":
      return "connector";
    default:
      return undefined;
  }
}

// "Full" means all of this particular facility. An HOV ramp, rest area or
// surface street at a freeway postmile cannot close the adjacent freeway.
function fullScope(facility: string, both: boolean): SituationHints["closureScope"] {
  switch (facility) {
    case "Mainline":
    case "Conventional Hwy":
      return both ? undefined : "carriageway";
    case "Toll Bridge":
      return "bridge";
    case "Tunnels/Tubes":
      return "tunnel";
    case "Rest Area":
      return "rest_area";
    case "On Ramp":
    case "Off Ramp":
    case "Connector":
      return undefined; // the ramp subtype supplies its scope
    default:
      return "facility";
  }
}

// Standard windows can repeat daily. A single overnight window is one
// occurrence, including on clock-change nights. Never fill gaps between days.
function singleWindow(start: number, end: number): boolean {
  const local = (ms: number) => {
    const d = new Date(ms);
    return Date.parse(`${localDateInZone(d, ZONE)}T${localTimeInZone(d, ZONE)}Z`);
  };
  return local(end) - local(start) <= 86_400_000;
}

function impact(
  c: Row["closure"],
  issues: Issue[],
): Pick<RoadEvent, "type" | "roadState" | "lanesAffected"> {
  if (c.typeOfClosure === "Full") {
    if (c.lanesClosed !== "All")
      issues.push({ code: "unresolved_lane", sourcePath: "closure.lanesClosed" });
    return { type: "road_closure", roadState: "closed" };
  }
  const total = /^[1-9]\d?$/.test(c.totalExistingLanes ?? "") ? Number(c.totalExistingLanes) : 0;
  const lanesAffected: NonNullable<RoadEvent["lanesAffected"]> = {};
  if (total > 0) lanesAffected.total = total;
  if (c.typeOfClosure === "One-Way Traffic" || c.typeOfClosure === "One-way")
    return { type: "lane_closure", roadState: "single_lane_alternating", lanesAffected };

  // Lane numbers are identifiers. Shoulder, median and special-use lane tokens
  // are not counts of general traffic lanes. Only Full can close a roadway.
  const numbers = c.lanesClosed?.split(",").map((s) => s.trim()) ?? [];
  if (
    c.typeOfClosure === "Lane" &&
    numbers.length &&
    numbers.every((n) => /^[1-9]\d?$/.test(n) && Number(n) <= total) &&
    new Set(numbers).size === numbers.length &&
    numbers.length < total
  ) {
    lanesAffected.closed = numbers.length;
    return { type: "lane_closure", roadState: "some_lanes_closed", lanesAffected };
  }
  issues.push({
    code: "unresolved_lane",
    sourcePath: "closure.lanesClosed",
    sourceTokens: { lanesClosed: c.lanesClosed ?? null, typeOfClosure: c.typeOfClosure },
  });
  return { type: "lane_closure", lanesAffected };
}

/** The closure a row states; undefined where what it says of its time contradicts itself. */
function eventOf(
  row: Row,
  src: SourceDescriptor,
  fetchedAt: string,
  expiresAt: string,
): RoadEvent | "terminal" | "unlocatable" | undefined {
  const {
    closure: c,
    location: { begin: b, end: e, travelFlowDirection: flow },
  } = row;
  const published = row.recordTimestamp.recordEpoch;
  const {
    closureStartEpoch: start,
    closureEndEpoch: end,
    isClosureEndIndefinite: indefinite,
  } = c.closureTimestamp;
  if (
    indefinite !== (end === INDEFINITE) ||
    (indefinite && c.durationOfClosure !== "Long Term") ||
    end <= start
  )
    return undefined;
  if (end <= published) return "terminal";
  const started = c.code1097.isCode1097;
  const actual = started
    ? epoch.safeParse(c.code1097.code1097Timestamp?.code1097Epoch).data
    : undefined;
  if (started && (actual === undefined || actual > published)) return undefined;

  const from = coordinate(b.beginLongitude, b.beginLatitude);
  const to = coordinate(e.endLongitude, e.endLatitude);
  if (!from || !to) return "unlocatable";
  const point = from[0] === to[0] && from[1] === to[1];
  const ref = route(b.beginRoute, b.beginRouteSuffix);
  const ramp = carriageway(c.facility);
  const both = flow === "North / South" || flow === "East / West";
  const directed = flow === "North" || flow === "East" || flow === "South" || flow === "West";
  const full = c.typeOfClosure === "Full";
  const scope = fullScope(c.facility, both);
  const issues: Issue[] = [];
  if (!ref || ref !== route(e.endRoute, e.endRouteSuffix) || (!both && !directed))
    issues.push({ code: "invalid_value", sourcePath: "location" });
  // At the street end, traffic can turn away from the highway direction.
  const highwayFlow = ramp === "entry" ? e.endDirection : b.beginDirection;
  if (ramp && highwayFlow && highwayFlow !== flow)
    issues.push({ code: "invalid_value", sourcePath: "location.travelFlowDirection" });
  if (
    scope === "facility" ||
    scope === "rest_area" ||
    // The end route repeats the originating highway, even for a connector
    // to a different highway. We cannot verify the destination of that link.
    (ramp && (!full || !directed || ramp === "connector"))
  )
    issues.push({
      code: "unsupported_type",
      sourcePath: "closure.facility",
      sourceText: c.facility,
    });
  if (
    c.durationOfClosure !== "Long Term" &&
    (c.durationOfClosure !== "Standard" || !singleWindow(start, end))
  )
    issues.push({
      code: "unsupported_schedule",
      sourcePath: "closure.durationOfClosure",
      sourceText: c.durationOfClosure,
    });

  const effect = impact(c, issues);
  const impactText = full
    ? "full closure"
    : c.typeOfClosure === "Lane"
      ? "lane closure"
      : c.typeOfClosure;
  const headline = [b.beginRoute, flow !== "N/A" && flow, c.facility, impactText]
    .filter(Boolean)
    .join(" ");
  const description = [
    c.typeOfWork,
    c.durationOfClosure,
    ramp &&
      b.beginDirection &&
      b.beginLocationName &&
      `From ${b.beginLocationName} (${b.beginDirection})`,
    ramp && e.endDirection && e.endLocationName && `To ${e.endLocationName} (${e.endDirection})`,
    !full && c.lanesClosed && `Affected lanes ${c.lanesClosed}`,
  ]
    .filter(Boolean)
    .join(". ");
  return {
    id: `${src.id}:${row.index}`,
    source: src.id,
    sourceFormat: "caltrans-lcs",
    domain: "roads",
    kind: "event",
    category: "planned",
    isPlanned: true,
    ...effect,
    situation: {
      ...(full && ramp
        ? { classification: { kind: "closure", type: "closure", subtype: "ramp" } }
        : {}),
      ...(full && scope ? { closureScope: scope } : {}),
      headline: [{ lang: "en", text: headline }],
      description: [{ lang: "en", text: description }],
      validityStatus: started ? "active" : "planned",
      actionStatus: started ? "implemented" : "approved",
      startVerified: started,
      endVerified: false,
      effectIssues: issues,
    },
    status: "active",
    validFrom: new Date(actual ?? start).toISOString(),
    ...(indefinite ? {} : { validTo: new Date(end).toISOString() }),
    geometry: point
      ? { type: "Point", coordinates: from }
      : { type: "MultiPoint", coordinates: [from, to] },
    roads: [
      {
        ref,
        carriageway: ramp,
        from: b.beginLocationName || undefined,
        to: e.endLocationName || undefined,
      },
    ],
    ...(both
      ? { directionRef: { value: "both", basis: "text", text: flow } }
      : directed
        ? { direction: flow }
        : {}),
    severity: "unknown",
    severitySource: "derived",
    headline,
    description,
    origin: feedOrigin(src),
    dataUpdatedAt: new Date(published).toISOString(),
    fetchedAt,
    expiresAt,
    isStale: false,
  };
}

/** A member of a row, where nothing on the way to it has another form. */
const at = (row: unknown, ...path: readonly string[]): unknown =>
  path.reduce<unknown>(
    (value, key) =>
      value !== null && typeof value === "object"
        ? (value as Record<string, unknown>)[key]
        : undefined,
    row,
  );

/** Whether a row says that its closure was called off (10-22) or is done (10-98). */
const isOver = (row: unknown): boolean =>
  ["1022", "1098"].some((code) => at(row, "closure", `code${code}`, `isCode${code}`) === "true");

/** A file covers one district. Its record clock advances on unchanged rows,
 * so use it for freshness and ordering, never as a content revision. A row of
 * another district, or one whose clock is not that of the file, refuses the whole
 * file; one that cannot be read leaves the others. */
export function parseCaltransLcs(
  feed: RoadReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const [body, ...extra] = payloads["main"] ?? [];
  const district = feed.caltransDistrict;
  if (!district || !body || extra.length)
    throw new Error("caltrans-lcs: expected one district file");
  const doc = jsonOf(body, "caltrans-lcs: the district file") as {
    data?: ({ lcs?: unknown } | null)[];
    error?: unknown;
  } | null;
  if (!Array.isArray(doc?.data) || doc.error)
    throw new Error("caltrans-lcs: invalid district envelope");
  accountFor(body);
  const out = emptyParseOutput();
  // No timestamp on an empty array: let the previous generation expire.
  out.situationsComplete = doc.data.length > 0 && feed.snapshot?.completeness === "complete";
  const source = feedToSourceDescriptor(feed, new Date(ctx.fetchedAt));
  const report: RoadSnapshotReport = { inputCount: doc.data.length, records: [], errors: [] };
  const fetched = Date.parse(ctx.fetchedAt);
  let oldest = Infinity,
    latest = -Infinity;
  const window = feed.freshnessWindowSec * 1000;
  for (const [i, item] of doc.data.entries()) {
    const raw = item?.lcs;
    for (const [end, name] of [
      ["begin", "beginDistrict"],
      ["end", "endDistrict"],
    ] as const) {
      const stated = at(raw, "location", end, name);
      if (typeof stated === "string" && stated !== String(district))
        throw new Error("caltrans-lcs: wrong district");
    }
    const timestamp = epoch.safeParse(at(raw, "recordTimestamp", "recordEpoch")).data;
    if (timestamp !== undefined) {
      oldest = Math.min(oldest, timestamp);
      latest = Math.max(latest, timestamp);
      if (
        !Number.isFinite(fetched) ||
        timestamp > fetched + 60_000 ||
        timestamp + window <= fetched ||
        latest - oldest > 60_000
      )
        throw new Error("caltrans-lcs: stale, future or mixed generation");
    }
    const index = record.shape.index.safeParse(at(raw, "index")).data;
    const id = index === undefined ? null : `${feed.id}:${index}`;
    const row = record.safeParse(raw).data;
    const event =
      id !== null && isOver(raw)
        ? "terminal"
        : row &&
          eventOf(
            row,
            source,
            ctx.fetchedAt,
            new Date(row.recordTimestamp.recordEpoch + window).toISOString(),
          );
    if (id === null || event === undefined) {
      report.errors.push({ code: "malformed_record", id, sourcePath: `data[${i}].lcs` });
      continue;
    }
    if (event === "unlocatable") skipEvent(feed.id, "no_geometry", id);
    report.records.push({
      id,
      version: null,
      versionTime: null,
      fingerprint: canonicalSnapshotValue(row ?? raw),
      ...(typeof event === "string" ? { disposition: event } : { disposition: "accepted", event }),
    });
  }
  if (doc.data.length > 0 && latest === -Infinity)
    throw new Error("caltrans-lcs: no row gives the time of the file");
  const read = readableOf(report, source.id);
  const snapshot = reconcileRoadSnapshots([read]);
  endSaidOver(source.id, [read], snapshot.records);
  const members = new Map<string, string[]>();
  out.situations = situationDrafts(snapshot.observations, {
    source,
    records: snapshot.records,
    members,
    fetchedAt: ctx.fetchedAt,
  });
  out.records = roadSnapshotAccounting(snapshot, members);
  if (Number.isFinite(latest)) {
    out.situationsPublishedAt = new Date(latest).toISOString();
    keptUntil(feed.id, new Date(latest + feed.freshnessWindowSec * 1000).toISOString());
  }
  return out;
}
