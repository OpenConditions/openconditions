import { coreLog } from "@openconditions/core";
import { endEvent, skipEvent } from "./event-skips.js";
import type { RoadEvent, UnresolvedRoadEvent } from "./model.js";

/**
 * Per-run source-record accounting for parsers that declare a *complete*
 * snapshot. The point is exhaustiveness: every input record gets an explicit
 * disposition, so "we parsed nothing" can never be mistaken for "the publisher
 * withdrew everything". This is a value returned from one parse call — there is
 * deliberately no global registry, no quarantine service and no cross-source
 * state.
 */

export type SnapshotEvent = RoadEvent | UnresolvedRoadEvent;

/** What happened to exactly one input record. */
export interface RoadSnapshotRecord {
  /** Stable prefixed observation id. Never a counter-based substitute. */
  id: string;
  /** Numeric source version, or null when the source publishes none. */
  version: number | null;
  /** Source version timestamp, used only to break equal/absent versions. */
  versionTime: string | null;
  /** Canonical digest of the record's source/content fields. */
  fingerprint: string;
  disposition: "accepted" | "terminal" | "unlocatable";
  /** The source situation it is a record of, where the source groups them. */
  situationId?: string;
  /** Present for accepted records; terminal/unlocatable ones may carry none. */
  event?: SnapshotEvent;
}

/** An input record that cannot be read, or the body itself, with what it still tells of itself. */
export interface RoadSnapshotError
  extends Partial<Pick<RoadSnapshotRecord, "version" | "versionTime" | "situationId">> {
  code: string;
  id: string | null;
  sourcePath: string;
}

/** One partition's parse result. */
export interface RoadSnapshotReport {
  inputCount: number;
  /** Those of them that broke their format and were left out ({@link readableOf}). */
  unread?: readonly RoadSnapshotError[];
  records: RoadSnapshotRecord[];
  errors: RoadSnapshotError[];
}

/** How one answer is read. */
export interface ReadOptions {
  /** When the poll fetched it; default now. */
  fetchedAt?: string;
  /**
   * Whether every record has to account for itself, as those of a complete snapshot do
   * (the default). One of any other answer is read as far as it can be.
   */
  strict?: boolean;
}

/** The reconciled view across every partition of one source. */
export interface ReconciledRoadSnapshot {
  inputCount: number;
  uniqueCount: number;
  duplicates: number;
  observations: SnapshotEvent[];
  /** The selected version of every record, by id. */
  records: RoadSnapshotRecord[];
  acceptedIds: string[];
  terminalIds: string[];
  unlocatableIds: string[];
}

const MAX_CANONICAL_DEPTH = 24;

/**
 * A deterministic string for a JSON value: object keys sorted, array order
 * retained. Used only to compare two records claiming the same identity and
 * version, so it must never include fetch time, evaluation time or anything
 * else that differs between two otherwise identical polls.
 */
export function canonicalSnapshotValue(value: unknown): string {
  return JSON.stringify(canonicalize(value, 0));
}

function canonicalize(value: unknown, depth: number): unknown {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new Error("snapshot fingerprint input exceeds the supported nesting depth");
  }
  if (value === null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("snapshot fingerprint input contains a nonfinite number");
    }
    return value;
  }
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "undefined") return null;
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry, depth + 1));
  if (typeof value === "object") {
    if (
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    ) {
      throw new Error("snapshot fingerprint input contains a non-plain object");
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key], depth + 1);
    }
    return out;
  }
  throw new Error(`snapshot fingerprint input contains an unsupported ${typeof value} value`);
}

/**
 * The source/content fields that decide whether two records claiming the same
 * identity and version actually say the same thing. Fetch and evaluation
 * timestamps are excluded so the same record served by two endpoints collapses
 * instead of looking like a conflict.
 */
export function snapshotFingerprint(event: SnapshotEvent): string {
  const e = event as SnapshotEvent & Record<string, unknown>;
  return canonicalSnapshotValue({
    id: e.id,
    situation: event.situation ?? null,
    situationId: event.situationId ?? null,
    relatedIds: event.relatedIds ?? null,
    type: e["type"] ?? null,
    subtype: e["subtype"] ?? null,
    category: e["category"] ?? null,
    severity: e["severity"] ?? null,
    status: e["status"] ?? null,
    headline: e["headline"] ?? null,
    description: e["description"] ?? null,
    geometry: e["geometry"] ?? null,
    direction: e["direction"] ?? null,
    // Only where a parser sets it, so records without one keep their fingerprints.
    ...(e["directionRef"] !== undefined ? { directionRef: e["directionRef"] } : {}),
    roads: e["roads"] ?? null,
    roadState: e["roadState"] ?? null,
    lanesAffected: e["lanesAffected"] ?? null,
    speedLimitKph: e["speedLimitKph"] ?? null,
    restrictions: e["restrictions"] ?? null,
    restrictionDetails: e["restrictionDetails"] ?? null,
    restrictionDetailsUnsupported: e["restrictionDetailsUnsupported"] ?? null,
    vehiclesAffected: e["vehiclesAffected"] ?? null,
    detour: e["detour"] ?? null,
    validFrom: e["validFrom"] ?? null,
    validTo: e["validTo"] ?? null,
    schedule: e["schedule"] ?? null,
    scheduleExceptions: event.scheduleExceptions ?? null,
    externalRefs: e["externalRefs"] ?? null,
    // CARS falls back to retrieval time when the publisher states no update.
    dataUpdatedAt:
      event.sourceFormat === "cars"
        ? (event.situation?.sourceUpdatedAt ?? null)
        : (event.dataUpdatedAt ?? null),
  });
}

/** A record's comparable rank: numeric version first, then version timestamp. */
type Versioned = Partial<Pick<RoadSnapshotRecord, "version" | "versionTime">>;
const rank = (r: Versioned): [number, number] => [
  r.version ?? -1,
  r.versionTime == null ? -Infinity : Date.parse(r.versionTime),
];

/**
 * Order two records claiming the same identity: greater numeric version wins,
 * then the later valid version timestamp. 0 means equal-ranked, which callers
 * must treat as a conflict unless the content is identical.
 */
export const compareSnapshotRank = (a: Versioned, b: Versioned): number => {
  const [av, at] = rank(a);
  const [bv, bt] = rank(b);
  return av === bv ? (at === bt ? 0 : at > bt ? 1 : -1) : av > bv ? 1 : -1;
};

function validateRecord(record: RoadSnapshotRecord): void {
  if (typeof record.id !== "string" || record.id.trim() === "") {
    throw new Error("snapshot record has no stable source identity");
  }
  if (record.version !== null) {
    if (!Number.isSafeInteger(record.version) || record.version < 0) {
      throw new Error(`snapshot record ${record.id} has an invalid source version`);
    }
  }
  if (record.versionTime !== null && !Number.isFinite(Date.parse(record.versionTime))) {
    throw new Error(`snapshot record ${record.id} has an invalid source version timestamp`);
  }
}

/** The errors of a body that cannot be read as a whole, beside those of one record. */
const ENVELOPE_ERRORS = new Set([
  "invalid_json",
  "invalid_envelope",
  "invalid_publication_time",
  "missing_records_path",
  "unsupported_version",
]);

/**
 * A report without the records that break their format. Nobody can read those, which is no
 * reason to refuse the others: each is skipped under its id. Throws on a body that cannot
 * be read as a whole, which lists nothing either.
 */
export function readableOf(report: RoadSnapshotReport, sourceId: string): RoadSnapshotReport {
  const { inputCount, records, errors } = report;
  const error = errors.find(({ code }) => ENVELOPE_ERRORS.has(code));
  if (error) throw new Error(`snapshot parse error ${error.code} at ${error.sourcePath}`);
  for (const { code, id, sourcePath, situationId } of errors) {
    coreLog.warn(`[roads] ${sourceId}: ${code} at ${sourcePath}`);
    skipEvent(sourceId, "malformed", id ?? undefined, situationId);
  }
  return { inputCount, records, errors: [], ...(errors.length > 0 ? { unread: errors } : {}) };
}

/** Whether a copy of a record is by its version, or else by its time, older than `other`. */
function isOlder(copy: Versioned, other: Versioned): boolean {
  if (copy.version != null && other.version != null && copy.version !== other.version)
    return copy.version < other.version;
  return (
    copy.versionTime != null &&
    other.versionTime != null &&
    Date.parse(copy.versionTime) < Date.parse(other.versionTime)
  );
}

/**
 * Says which events are over by the publisher's word, whatever else of them cannot be read:
 * those whose selected version says so, and a situation all of whose listed records do. A copy
 * that nobody can read or place outweighs that word unless it is known to be older. `reports`
 * are all of a poll, and `records` holds the selected version of each.
 */
export function endSaidOver(
  sourceId: string,
  reports: readonly Pick<RoadSnapshotReport, "unread" | "records">[],
  records: readonly RoadSnapshotRecord[],
): void {
  const unread = reports.flatMap((report) => report.unread ?? []);
  const unplaced = reports.flatMap((report) =>
    report.records.filter(({ disposition }) => disposition === "unlocatable"),
  );
  const copies = new Map<string | null, Versioned[]>();
  for (const copy of [...unread, ...unplaced])
    copies.set(copy.id, [...(copies.get(copy.id) ?? []), copy]);
  const over = records.filter(
    (record) =>
      record.disposition === "terminal" &&
      (copies.get(record.id) ?? []).every((copy) => isOlder(copy, record)),
  );
  const ids = new Set<string | null>(over.map(({ id }) => id));
  const listed = new Set(
    [...records, ...unread].flatMap(({ id, situationId }) => (ids.has(id) ? [] : [situationId])),
  );
  for (const { id, situationId } of over) endEvent(sourceId, id, situationId, listed);
}

/**
 * Reconcile every partition of one source into a single accounted snapshot.
 *
 * Deduplication is by source identity only: two distinct ids both survive no
 * matter how close, similar or coincident they are. Repeated ids are resolved
 * by the greater numeric version, then the later valid version timestamp;
 * identical duplicates collapse; equal-ranked records whose content differs
 * throw, because silently picking one would publish an arbitrary half of a
 * contradictory feed. An answer that is not `strict` takes the first listed of
 * these. Output order is by id so the result is independent of partition and
 * record order.
 */
export function reconcileRoadSnapshots(
  reports: readonly RoadSnapshotReport[],
  { strict = true }: ReadOptions = {},
): ReconciledRoadSnapshot {
  let inputCount = 0;
  const byId = new Map<string, RoadSnapshotRecord>();
  let duplicates = 0;
  let unread = 0;

  for (const report of reports) {
    const first = report.errors[0];
    if (first) {
      throw new Error(
        `snapshot parse error ${first.code} at ${first.sourcePath}${first.id ? ` for ${first.id}` : ""}`,
      );
    }
    const accounted = report.records.length + (report.unread?.length ?? 0);
    if (report.inputCount !== accounted) {
      throw new Error(
        `snapshot accounting mismatch: ${report.inputCount} input record(s), ${accounted} accounted`,
      );
    }
    inputCount += report.inputCount;
    unread += report.unread?.length ?? 0;
    for (const record of report.records) {
      validateRecord(record);
      const existing = byId.get(record.id);
      if (existing === undefined) {
        byId.set(record.id, record);
        continue;
      }
      duplicates++;
      const order = compareSnapshotRank(record, existing);
      if (order > 0) {
        byId.set(record.id, record);
        continue;
      }
      if (order < 0) continue;
      if (existing.fingerprint !== record.fingerprint) {
        if (!strict) continue;
        throw new Error(
          `snapshot version conflict for ${record.id}: equal-ranked records with different content`,
        );
      }
      // Identical duplicate across partitions: keep the first, but prefer a
      // terminal disposition so an explicit cancellation is never lost.
      if (record.disposition === "terminal" && existing.disposition !== "terminal") {
        byId.set(record.id, record);
      }
    }
  }

  const selected = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const acceptedIds: string[] = [];
  const terminalIds: string[] = [];
  const unlocatableIds: string[] = [];
  const observations: SnapshotEvent[] = [];

  for (const record of selected) {
    switch (record.disposition) {
      case "terminal":
        // Terminal status outranks localization: an explicitly cancelled record
        // withdraws its predecessor whether or not it still carries geometry.
        terminalIds.push(record.id);
        break;
      case "unlocatable":
        unlocatableIds.push(record.id);
        break;
      default:
        acceptedIds.push(record.id);
        if (record.event !== undefined) observations.push(record.event);
        break;
    }
  }

  return {
    inputCount,
    uniqueCount: selected.length + unread,
    duplicates,
    observations,
    records: selected,
    acceptedIds,
    terminalIds,
    unlocatableIds,
  };
}

/**
 * Reads what the bodies of one poll say together: the newest version of every event, in the
 * order they list them (a group's first record leads it), and which events are over. An entry
 * that cannot be read is skipped under its id.
 */
export function readSnapshots(
  sourceId: string,
  bodies: readonly RoadSnapshotReport[],
  options: ReadOptions = {},
): { reconciled: ReconciledRoadSnapshot; events: SnapshotEvent[] } {
  const reports = bodies.map((body) => readableOf(body, sourceId));
  const reconciled = reconcileRoadSnapshots(reports, options);
  const position = new Map<string, number>();
  for (const { id } of reports.flatMap(({ records }) => records))
    if (!position.has(id)) position.set(id, position.size);
  const events = [...reconciled.observations].sort(
    (a, b) => (position.get(a.id) ?? Infinity) - (position.get(b.id) ?? Infinity),
  );
  endSaidOver(sourceId, reports, reconciled.records);
  return { reconciled, events };
}
