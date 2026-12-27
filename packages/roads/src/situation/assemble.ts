import { toIsoTimestamp, validityBound } from "@openconditions/core";
import {
  type DerivedSeverity,
  type Effect,
  Iso8601,
  localDateInZone,
  localTimeInZone,
  type Schedule,
  situationCode,
  sourceRecordId,
  type Validity,
} from "@openconditions/model";
import {
  natureFromCauses,
  type PlacedEffect,
  ROADS_SITUATION_KINDS,
  type RoadClassification,
  WZDX_RELATIONS,
} from "@openconditions/model-roads";
import type { RoadEvent } from "../model.js";
import type { RoadSnapshotRecord, SnapshotEvent } from "../snapshot.js";
import type { SourceDescriptor } from "../types.js";
import { classificationOf } from "./classes.js";
import { effectsOf } from "./effects.js";
import { entryOf, locationOf, text } from "./location.js";

/**
 * A situation draft: the parser-side record the write seam (`sealRecord`)
 * validates and stamps. Plain data; the registry is its schema.
 */
export type SituationDraft = Record<string, unknown>;

export interface AssembleOptions {
  source: SourceDescriptor;
  /** A snapshot parser's per-record accounting, for record versions. */
  records?: readonly RoadSnapshotRecord[];
  /** Filled with each draft's id and the ids of the events it folds. */
  members?: Map<string, string[]>;
  /** The instant the poll fetched the payloads; default each event's own parse time. */
  fetchedAt?: string;
}

/** Kinds that name what a record does rather than what it is; they fold into the group's nature. */
const EFFECT_ONLY_KINDS = new Set(["closure", "restriction", "winter_operation", "other"]);

const DECLARED_SEVERITY: Record<string, string> = {
  none: "none",
  low: "minor",
  medium: "moderate",
  high: "major",
  critical: "critical",
};

const STATUS: Record<RoadEvent["status"], Validity["status"]> = {
  active: "active",
  inactive: "ended",
  archived: "ended",
  cancelled: "cancelled",
};

const SURFACE: Record<string, string> = {
  icy: "ice",
  snow_covered: "snow",
  slush: "slush",
  wet: "wet",
  dry: "dry",
  frost: "frost",
  standing_water: "standing_water",
};

const LOS: Record<string, string> = {
  queuing: "queuing",
  stationary: "stationary",
  slow: "slow",
  heavy: "heavy",
  stop_and_go: "queuing",
};

const EXTERNAL_ID_SCHEME: Record<string, string> = {
  datex2: "datex:record",
  "datex2-measured": "datex:record",
  wzdx: "wzdx:road_event",
  open511: "open511",
  cifs: "cifs:incident",
};

/**
 * An instant with a zone designator, or undefined when the value is not one.
 * A value the model reads as an instant is kept as written; any other is
 * read in the publisher's `timeZone`, else as UTC, so a time without
 * seconds is completed and one past the clock (hour 25), or past year 9999,
 * is none.
 */
function instant(value: string | null | undefined, timeZone?: string): string | undefined {
  if (!value) return undefined;
  if (Iso8601.safeParse(value).success) return value;
  const read = toIsoTimestamp(value, timeZone);
  return read !== undefined && Iso8601.safeParse(read).success ? read : undefined;
}

/**
 * One bound of a validity as {@link instant} reads it, except that a value
 * naming a day (`2026-11-01`, `01.11.2026`) is that whole day: a start at its
 * first moment, an end at its last, in the publisher's zone. A parser may pass
 * a source's date as written; one already read as an instant is kept.
 */
function boundInstant(
  value: string | null | undefined,
  bound: "start" | "end",
  timeZone?: string,
): string | undefined {
  if (!value || Iso8601.safeParse(value).success) return instant(value, timeZone);
  const read = validityBound(value, bound, timeZone ? { timeZone } : {});
  return read !== undefined && Iso8601.safeParse(read).success ? read : undefined;
}

/** {@link instant} in epoch milliseconds; NaN when the value is not one. */
const instantMs = (value: string, timeZone?: string) => Date.parse(instant(value, timeZone) ?? "");

function localIdOf(event: SnapshotEvent): string {
  const prefix = `${event.source}:`;
  return event.id.startsWith(prefix) ? event.id.slice(prefix.length) : event.id;
}

/** The record id of a source's situation by its local id. */
const situationIdOf = (source: SourceDescriptor, localId: string) =>
  sourceRecordId("situation", source.id, localId);

/** A positive span in milliseconds as an ISO 8601 duration of days, hours, minutes and seconds. */
function isoDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  const [d, h, m, s] = [
    Math.floor(total / 86_400),
    Math.floor((total % 86_400) / 3_600),
    Math.floor((total % 3_600) / 60),
    total % 60,
  ];
  const time = `${h ? `${h}H` : ""}${m ? `${m}M` : ""}${s ? `${s}S` : ""}`;
  return `P${d ? `${d}D` : ""}${time ? `T${time}` : ""}`;
}

/**
 * A parser schedule as a kernel Schedule. DATEX `validPeriod` bounds are
 * instants, the kernel's recurrence bounds are local dates. A period with
 * both bounds and neither a time of day nor a calendar is one window: it
 * becomes one occurrence starting at its exact start and lasting until its
 * exact end. Otherwise an instant bound becomes its local date in the
 * schedule's zone, which is how the evaluator reads a recurrence's bounds.
 */
function kernelSchedule(s: Schedule): Schedule | undefined {
  const start = s.startDate?.includes("T")
    ? instantMs(s.startDate, s.scheduleTimezone)
    : Number.NaN;
  const end = s.endDate?.includes("T") ? instantMs(s.endDate, s.scheduleTimezone) : Number.NaN;
  const oneWindow = s.startTime === undefined && s.byDay === undefined && s.byMonth === undefined;
  if (oneWindow && Number.isFinite(start) && Number.isFinite(end)) {
    if (end <= start) return undefined;
    const day = localDateInZone(new Date(start), s.scheduleTimezone);
    return {
      startDate: day,
      endDate: day,
      startTime: localTimeInZone(new Date(start), s.scheduleTimezone),
      duration: isoDuration(end - start),
      scheduleTimezone: s.scheduleTimezone,
    };
  }
  const out: Schedule = { ...s };
  for (const key of ["startDate", "endDate"] as const) {
    const value = s[key];
    if (value === undefined) continue;
    // A bound that is neither an instant nor a local date cannot be evaluated.
    if (!value.includes("T")) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
      continue;
    }
    const ms = instantMs(value, s.scheduleTimezone);
    if (!Number.isFinite(ms)) return undefined;
    out[key] = localDateInZone(new Date(ms), s.scheduleTimezone);
  }
  return out;
}

function validityOf(event: SnapshotEvent, timeZone: string | undefined): Validity {
  const start = boundInstant(event.validFrom, "start", timeZone);
  let end = boundInstant(event.validTo, "end", timeZone);
  // An inverted window cannot be evaluated; the declared start is kept, the
  // contradictory end is not invented away into a closed interval.
  if (start !== undefined && end !== undefined && Date.parse(end) < Date.parse(start)) {
    end = undefined;
  }
  const schedules = (list: Schedule[] | undefined) =>
    (list ?? [])
      .filter((s): s is Schedule => typeof s.scheduleTimezone === "string")
      .map(kernelSchedule)
      .filter((s): s is Schedule => s !== undefined);
  const periods = schedules(event.schedule);
  const exceptions = schedules(event.scheduleExceptions);
  const hints = event.situation;
  const estimatedEnd = boundInstant(hints?.estimatedEnd, "end", timeZone);
  return {
    status: hints?.validityStatus ?? STATUS[event.status],
    ...(start !== undefined ? { start } : {}),
    ...(end !== undefined ? { end } : {}),
    ...(start !== undefined && hints?.startVerified !== undefined
      ? { startVerified: hints.startVerified }
      : {}),
    ...(end !== undefined && hints?.endVerified !== undefined
      ? { endVerified: hints.endVerified }
      : {}),
    ...(estimatedEnd !== undefined ? { estimatedEnd } : {}),
    ...(periods.length > 0 ? { periods: periods as Validity["periods"] } : {}),
    ...(exceptions.length > 0 ? { exceptions: exceptions as Validity["exceptions"] } : {}),
  };
}

/** The measurement site a derived situation was computed from, as a record ref. */
function derivedFromSiteOf(event: RoadEvent) {
  const site = event.situation?.derivedFromSite;
  return site === undefined
    ? undefined
    : { class: "feature" as const, id: sourceRecordId("feature", event.source, site) };
}

function detailsOf(c: RoadClassification, event: RoadEvent): Record<string, unknown> {
  const base = { kind: c.kind, v: 1 };
  switch (c.kind) {
    case "roadworks": {
      const presence = event.workerPresence;
      const verified = event.positionVerified;
      return {
        ...base,
        ...(event.workZoneType !== undefined
          ? {
              workZoneType:
                event.workZoneType === "area" ? "planned_moving_area" : event.workZoneType,
            }
          : {}),
        ...(event.workersPresent !== undefined ? { workersPresent: event.workersPresent } : {}),
        ...(presence?.confidence !== undefined
          ? { workerPresenceConfidence: presence.confidence }
          : {}),
        ...(presence?.method !== undefined ? { workerPresenceMethod: presence.method } : {}),
        ...(presence?.definition?.length ? { workerPresenceDefinition: presence.definition } : {}),
        ...(presence?.confirmedAt !== undefined
          ? { workerPresenceConfirmedAt: presence.confirmedAt }
          : {}),
        ...(event.typesOfWork?.length ? { typesOfWork: event.typesOfWork } : {}),
        ...(event.locationMethod !== undefined ? { locationMethod: event.locationMethod } : {}),
        ...(verified?.start !== undefined ? { startPositionVerified: verified.start } : {}),
        ...(verified?.end !== undefined ? { endPositionVerified: verified.end } : {}),
        ...event.roadworks,
      };
    }
    case "restriction":
      return { ...base, basis: "temporary" };
    case "road_condition":
      return { ...base, surface: [entryOf(SURFACE, c.subtype) ?? "unknown"] };
    case "congestion": {
      const site = derivedFromSiteOf(event);
      return {
        ...base,
        los: entryOf(LOS, c.subtype) ?? "unknown",
        ...(site !== undefined ? { derivedFrom: site } : {}),
        ...(event.freeFlowSource !== undefined ? { freeFlowSource: event.freeFlowSource } : {}),
      };
    }
    default:
      return base;
  }
}

const FLOOR_SEVERITY: Record<NonNullable<RoadEvent["severityFloor"]>, DerivedSeverity> = {
  low: "minor",
  medium: "moderate",
  high: "major",
  critical: "critical",
};

const DERIVED_RANK: Record<DerivedSeverity, number> = {
  minor: 1,
  moderate: 2,
  major: 3,
  critical: 4,
};

/** The higher of a rule's derivation and a parser's floor, either of which may be absent. */
function atLeast(derived: DerivedSeverity | undefined, floor: DerivedSeverity | undefined) {
  if (derived === undefined || floor === undefined) return derived ?? floor;
  return DERIVED_RANK[derived] >= DERIVED_RANK[floor] ? derived : floor;
}

function severityOf(c: RoadClassification, event: RoadEvent, effects: readonly Effect[]) {
  const declared =
    event.severitySource === "declared" ? DECLARED_SEVERITY[event.severity] : undefined;
  const level = event.severityLevel !== undefined ? { level: event.severityLevel } : {};
  const raw = event.situation?.severityRaw?.trim();
  const token = raw ? { declaredRaw: raw } : {};
  if (declared !== undefined) return { label: declared, source: "declared", ...level, ...token };
  const assessed =
    event.severitySource === "assessed" ? DECLARED_SEVERITY[event.severity] : undefined;
  if (assessed !== undefined) return { label: assessed, source: "derived", ...level, ...token };
  const rule = ROADS_SITUATION_KINDS.find((k) => k.code === c.kind)?.deriveSeverity;
  const derived = atLeast(
    rule?.({ type: c.type, ...(c.subtype ? { subtype: c.subtype } : {}), effects }),
    event.severityFloor !== undefined ? FLOOR_SEVERITY[event.severityFloor] : undefined,
  );
  return derived !== undefined
    ? { label: derived, source: "derived", ...level, ...token }
    : { label: "unknown", ...token };
}

/** Orders record ids as the numbers in them count, so a publisher's order of them does not show. */
const RECORD_ORDER = new Intl.Collator("en", { numeric: true });

/** The links an event states, but none to a situation in `own`: itself, or a record folded into it. */
function relationsOf(event: RoadEvent, source: SourceDescriptor, own: ReadonlySet<string>) {
  const ref = (id: string) => ({ class: "situation", id: situationIdOf(source, id) });
  const typed = (event.relatedEvents ?? []).map((r) => ({
    ref: ref(r.id),
    relation: (r.type ? WZDX_RELATIONS[r.type] : undefined) ?? "related",
  }));
  const seen = new Set(typed.map((r) => r.ref.id));
  const plain = (event.relatedIds ?? [])
    .map((id) => ({ ref: ref(id), relation: "related" }))
    .filter((r) => !seen.has(r.ref.id));
  return [...typed, ...plain]
    .filter((r) => !own.has(r.ref.id))
    .sort((a, b) => RECORD_ORDER.compare(a.ref.id, b.ref.id));
}

type EventLookup = (id: string) => RoadEvent | undefined;

function eventLookup(events: readonly RoadEvent[]): EventLookup {
  const byLocalId = new Map(events.map((e) => [localIdOf(e), e]));
  let byLastPart: Map<string, string[]> | undefined;
  return (id) => {
    const exact = byLocalId.get(id);
    if (exact !== undefined) return exact;

    // Build once on the first miss. Map order keeps the first matching key
    // in place even when a later event replaced its value.
    if (!byLastPart) {
      byLastPart = new Map();
      for (const local of byLocalId.keys()) {
        const colon = local.lastIndexOf(":");
        if (colon < 0) continue;
        const part = local.slice(colon + 1);
        const keys = byLastPart.get(part);
        if (keys) keys.push(local);
        else byLastPart.set(part, [local]);
      }
    }

    // A related id can itself contain colons, so check the whole suffix.
    const candidates = byLastPart.get(id.slice(id.lastIndexOf(":") + 1));
    if (!candidates) return undefined;
    const suffix = `:${id}`;
    for (const local of candidates) {
      if (local.endsWith(suffix)) return byLocalId.get(local);
    }
    return undefined;
  };
}

/**
 * The event a detour serves, when it is in the snapshot: one the detour names
 * (WZDx `related_road_events`), else one that names the detour as its
 * `related-detour`.
 */
function parentOf(
  detour: RoadEvent,
  lookUp: EventLookup,
  namedBy: ReadonlyMap<RoadEvent, RoadEvent>,
): RoadEvent | undefined {
  for (const related of detour.relatedEvents ?? []) {
    const parent = lookUp(related.id);
    if (parent !== undefined && parent !== detour && parent.type !== "detour") return parent;
  }
  return namedBy.get(detour);
}

/** Each detour of the snapshot some other event names as its `related-detour`, with the first that does. */
function detoursNamed(
  events: readonly RoadEvent[],
  lookUp: EventLookup,
): Map<RoadEvent, RoadEvent> {
  const out = new Map<RoadEvent, RoadEvent>();
  for (const e of events) {
    if (e.type === "detour") continue;
    for (const related of e.relatedEvents ?? []) {
      if (related.type !== "related-detour") continue;
      const detour = lookUp(related.id);
      if (detour?.type === "detour" && !out.has(detour)) out.set(detour, e);
    }
  }
  return out;
}

/**
 * Events of one source situation, in the order of their record ids: a
 * publisher that lists a situation's records in another order from one
 * snapshot to the next states the same situation, its first record giving
 * its location and validity. Ungrouped events stand alone, except a detour
 * whose parent is in the snapshot, which joins it.
 */
function groupsOf(
  events: readonly SnapshotEvent[],
): { situationId?: string; events: RoadEvent[] }[] {
  const out: { situationId?: string; events: RoadEvent[] }[] = [];
  const bySituation = new Map<string, RoadEvent[]>();
  const all = events as RoadEvent[];
  const lookUp = eventLookup(all);
  const ownGroup = new Map<RoadEvent, RoadEvent[]>();
  const deferred: [RoadEvent, RoadEvent][] = [];
  const namedBy = detoursNamed(all, lookUp);
  for (const e of all) {
    const parent = e.type === "detour" && !e.situationId ? parentOf(e, lookUp, namedBy) : undefined;
    if (parent !== undefined) {
      deferred.push([e, parent]);
      continue;
    }
    if (!e.situationId) {
      const members = [e];
      ownGroup.set(e, members);
      out.push({ events: members });
      continue;
    }
    const members = bySituation.get(e.situationId);
    if (members) members.push(e);
    else {
      const created = [e];
      bySituation.set(e.situationId, created);
      out.push({ situationId: e.situationId, events: created });
    }
  }
  for (const members of bySituation.values()) {
    members.sort((a, b) => RECORD_ORDER.compare(localIdOf(a), localIdOf(b)));
  }
  for (const [detour, parent] of deferred) {
    const members = ownGroup.get(parent) ?? bySituation.get(parent.situationId ?? "");
    if (members) members.push(detour);
    else out.push({ events: [detour] });
  }
  return out;
}

const natureCode = (c: RoadClassification) => `${c.kind}.${c.type}`;

/** Effect-only kinds, the most restrictive first. */
const RESTRICTIVENESS = ["closure", "restriction", "winter_operation", "other"];

/** The record of a group of effect-only records whose kind restricts most; the first of those. */
function mostRestrictive(events: readonly RoadEvent[]): RoadEvent {
  const rank = (e: RoadEvent) => RESTRICTIVENESS.indexOf(classificationOf(e).kind);
  return events.reduce((best, e) => (rank(e) < rank(best) ? e : best));
}

/**
 * One source group split into situations: records with one nature form one
 * situation; records of different natures (an accident and a fire reported
 * together) become separate situations sharing `groupId`. Records that only
 * say what is done about it (lane, speed, rerouting management) join the
 * first situation as its effects. When no record names a nature, the stated
 * causes decide it (NDW publishes roadworks as management records caused by
 * `roadMaintenance`); without a cause, the class of the most restrictive
 * record stands (a lane closure before the speed limit that comes with it).
 */
function partsOf(
  events: readonly RoadEvent[],
): { primary: RoadEvent; members: RoadEvent[]; nature?: RoadClassification }[] {
  const natures = new Map<string, RoadEvent[]>();
  for (const e of events) {
    const c = classificationOf(e);
    if (EFFECT_ONLY_KINDS.has(c.kind)) continue;
    const key = natureCode(c);
    natures.set(key, [...(natures.get(key) ?? []), e]);
  }
  if (natures.size === 0) {
    const causes = [...new Set(events.flatMap((e) => classificationOf(e).causes ?? []))];
    const nature = natureFromCauses(causes);
    return [
      { primary: mostRestrictive(events), members: [...events], ...(nature ? { nature } : {}) },
    ];
  }
  if (natures.size === 1) {
    const only = [...natures.values()][0];
    if (only?.[0]) return [{ primary: only[0], members: [...events] }];
  }
  const parts = [...natures.values()].flatMap((members) => {
    const first = members[0];
    return first ? [{ primary: first, members }] : [];
  });
  const effectOnly = events.filter((e) => EFFECT_ONLY_KINDS.has(classificationOf(e).kind));
  parts[0]?.members.push(...effectOnly);
  return parts;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The situation drafts of one parsed snapshot of one source. A DATEX
 * situation's records fold into one situation (or split by nature), each
 * record's effects keeping `sourceRecordRef`, its own validity and its own
 * location when they differ from the situation's. Every other event is one
 * situation. A detour whose parent is not in the snapshot becomes the
 * `closure.closure` situation the spec calls for, marked `derived`.
 */
export function situationDrafts(
  events: readonly SnapshotEvent[],
  opts: AssembleOptions,
): SituationDraft[] {
  const { source } = opts;
  const versions = new Map((opts.records ?? []).map((r) => [r.id, r]));
  const drafts: SituationDraft[] = [];

  for (const group of groupsOf(events)) {
    const parts = partsOf(group.events);
    const split = parts.length > 1;
    for (const { primary, members, nature } of parts) {
      const localId =
        group.situationId !== undefined && !split ? group.situationId : localIdOf(primary);
      const id = situationIdOf(source, localId);
      const c = nature ?? classificationOf(primary);
      const location = locationOf(primary, source);
      const validity = validityOf(primary, source.timeZone);
      const grouped = group.situationId !== undefined;
      opts.members?.set(id, [...(opts.members.get(id) ?? []), ...members.map((m) => m.id)]);

      const placed: PlacedEffect[] = members.flatMap((member) => {
        const own = member === primary;
        const memberValidity = validityOf(member, source.timeZone);
        const memberLocation = locationOf(member, source);
        const version = versions.get(member.id)?.version;
        return effectsOf(member, {
          recordId: localIdOf(member),
          ...(grouped
            ? {
                sourceRecordRef:
                  version !== null && version !== undefined
                    ? `${localIdOf(member)}/${version}`
                    : localIdOf(member),
              }
            : {}),
          ...(!own && !sameJson(memberValidity, validity) ? { validity: memberValidity } : {}),
          ...(!own && !sameJson(memberLocation, location)
            ? {
                // Precision and reference provenance are as load-bearing as
                // coordinates, including when two records share a point.
                location: memberLocation,
              }
            : {}),
          ...(memberLocation["direction"] !== undefined
            ? { direction: memberLocation["direction"] as Effect["direction"] }
            : {}),
          closureNature: c.kind === "closure" && member === primary,
          laneClosureNature: situationCode(classificationOf(member)) === "closure.closure.lane",
          rampClosureNature: situationCode(classificationOf(member)) === "closure.closure.ramp",
        });
      });

      const phased = new Map<string, Effect[]>();
      const effects: Effect[] = [];
      for (const p of placed) {
        if (p.phaseId !== null && c.kind === "roadworks") {
          phased.set(p.phaseId, [...(phased.get(p.phaseId) ?? []), p.effect]);
        } else effects.push(p.effect);
      }
      const details = detailsOf(c, primary);
      if (phased.size > 0) {
        details["phases"] = [...phased.entries()].map(([phaseId, phaseEffects]) => {
          const starts = phaseEffects.map((e) => e.validity?.start).filter((s) => s !== undefined);
          const ends = phaseEffects.map((e) => e.validity?.end).filter((s) => s !== undefined);
          return {
            id: phaseId,
            validity: {
              status: "active",
              ...(starts.length > 0 ? { start: starts.sort()[0] } : {}),
              ...(ends.length > 0 ? { end: ends.sort().at(-1) } : {}),
            },
            effects: phaseEffects,
          };
        });
      }

      const causes = [...new Set(members.flatMap((m) => classificationOf(m).causes ?? []))].map(
        (type) => ({ type }),
      );
      const detourOnly = members.every((m) => m.type === "detour");
      const hints = primary.situation;
      const headline =
        hints?.headline ??
        (hints?.headlineFromSource === false ? undefined : text(primary.headline));
      const description = hints?.description ?? text(primary.description);
      const comments = hints?.comments?.filter((c) => c.text.length > 0) ?? [];
      const relations = relationsOf(
        primary,
        source,
        new Set([id, ...members.map((m) => situationIdOf(source, localIdOf(m)))]),
      );
      const scheme = EXTERNAL_ID_SCHEME[primary.sourceFormat];
      const externalIds =
        grouped && primary.sourceFormat === "datex2" && group.situationId !== undefined
          ? [{ scheme: "datex:situation", id: group.situationId }]
          : scheme !== undefined
            ? [{ scheme, id: localIdOf(primary) }]
            : [];
      const version = versions.get(primary.id)?.version;
      const derivedFrom = derivedFromSiteOf(primary as RoadEvent);
      const sourceUpdatedAt = instant(primary.situation?.sourceUpdatedAt, source.timeZone);
      const fetchedAt = opts.fetchedAt ?? primary.fetchedAt;
      const expiresAt = instant(primary.expiresAt, source.timeZone);

      drafts.push({
        id,
        class: "situation",
        kind: c.kind,
        type: c.type,
        ...(c.subtype !== undefined ? { subtype: c.subtype } : {}),
        ...(causes.length > 0 ? { causes } : {}),
        // Planned and not yet started is scheduled; planned works under way are
        // live. A source that declares the record still planned, whatever its
        // window, has it scheduled.
        temporality: primary.isForecast
          ? "forecast"
          : validity.status === "planned" ||
              (primary.isPlanned &&
                validity.start !== undefined &&
                Date.parse(validity.start) > Date.parse(fetchedAt))
            ? "scheduled"
            : "live",
        planned: primary.isPlanned,
        certainty: primary.confidence ?? "unknown",
        severity: severityOf(c, primary, effects),
        ...(headline ? { headline } : {}),
        ...(description ? { description } : {}),
        ...(comments.length > 0 ? { comments } : {}),
        validity,
        effects,
        ...(split ? { groupId: group.situationId } : {}),
        details,
        ...([...externalIds, ...(hints?.externalIds ?? [])].length > 0
          ? { externalIds: [...externalIds, ...(hints?.externalIds ?? [])] }
          : {}),
        location,
        ...(relations.length > 0 ? { relations } : {}),
        provenance: {
          origin: detourOnly || derivedFrom !== undefined ? "derived" : "feed",
          sourceId: source.id,
          sourceFormat: primary.sourceFormat,
          accessMode: source.accessMode ?? "bulk",
          recordId: localId,
          ...(derivedFrom !== undefined
            ? { derivedFrom: { records: [derivedFrom], method: "los_threshold", version: "1" } }
            : {}),
          ...(version !== null && version !== undefined ? { recordVersion: String(version) } : {}),
          ...(sourceUpdatedAt !== undefined ? { sourceUpdatedAt } : {}),
          ...(hints?.informationSource !== undefined
            ? { informationSource: hints.informationSource }
            : {}),
          attribution: {
            provider: source.attribution,
            license: source.license,
            ...(source.licenseUrl ? { licenseUrl: source.licenseUrl } : {}),
          },
          privacy: { class: "authoritative" },
        },
        freshness: {
          fetchedAt: instant(fetchedAt) ?? fetchedAt,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        },
      });
    }
  }
  return drafts;
}
