import {
  type DirectionRef,
  type Effect,
  type Issue,
  Schedule,
  type Validity,
  type VehicleApplicability,
  type VehicleSelector,
} from "@openconditions/model";
import type {
  RestrictionIssue,
  RoadRestrictionDetailsV1,
  RoadRestrictionFact,
} from "./restriction-types.js";

/**
 * The effect a restricted record imposes on the vehicles its facts select —
 * what the record's nature says it does (a closure, an access ban). The
 * situation parser derives it from the situation type; the restriction facts
 * only narrow who it applies to.
 */
export type BaseEffect =
  | { kind: "closure"; scope: "road" | "carriageway" | "ramp" | "bridge" | "tunnel" }
  | { kind: "access"; mode: "prohibited" | "local_access_only" | "permit_only" };

export interface PlacedEffect {
  /** null = the situation's own effects; else the roadworks phase the effect belongs to. */
  phaseId: string | null;
  effect: Effect;
}

const ACTION_STATUS: Record<string, NonNullable<Effect["actionStatus"]>> = {
  requested: "requested",
  approved: "approved",
  beingImplemented: "being_implemented",
  implemented: "implemented",
  rejected: "rejected",
  terminationRequested: "termination_requested",
  beingTerminated: "being_terminated",
};

type Scope = RoadRestrictionFact["scope"];

function scopeKey(scope: Scope): string {
  return `${scope.kind}|${scope.phaseId ?? ""}`;
}

function direction(fact: RoadRestrictionFact): DirectionRef {
  return {
    value: fact.direction.value,
    basis: fact.direction.basis,
    ...(fact.direction.description !== null ? { text: fact.direction.description } : {}),
  };
}

/**
 * The lifecycle a DATEX `validityStatus` declares: `active` and
 * `definedByValidityTimeSpec` leave the time specification to decide, as the
 * kernel's `active` does; `planned` and `suspended` are their own; anything
 * else establishes nothing.
 */
const VALIDITY_STATUS: Readonly<Record<string, Validity["status"]>> = {
  active: "active",
  definedByValidityTimeSpec: "active",
  planned: "planned",
  suspended: "suspended",
};

const periodsSchema = Schedule.array();

function validity(fact: RoadRestrictionFact, periods: Validity["periods"]): Validity {
  const declared = fact.context.validityStatus;
  const status =
    declared !== null && Object.hasOwn(VALIDITY_STATUS, declared)
      ? VALIDITY_STATUS[declared]
      : undefined;
  return {
    status: status ?? "unknown",
    ...(fact.validFrom !== null ? { start: fact.validFrom } : {}),
    ...(fact.validTo !== null ? { end: fact.validTo } : {}),
    ...(periods?.length ? { periods } : {}),
  };
}

function issueOf(issue: RestrictionIssue): Issue {
  return {
    code: issue.code,
    sourcePath: issue.sourcePath,
    ...(issue.sourceText !== undefined ? { sourceText: issue.sourceText } : {}),
    ...(issue.sourceTokens !== undefined ? { sourceTokens: issue.sourceTokens } : {}),
    ...(issue.truncated ? { truncated: true as const } : {}),
  };
}

/** One selector holding every event_applies_when condition of a scope (AND). */
function selectorOf(facts: RoadRestrictionFact[]): VehicleSelector {
  const selector: VehicleSelector = {};
  for (const fact of facts) {
    if (fact.kind === "vehicle_class") selector.class = fact.value;
    else if (fact.kind === "vehicle_usage") selector.usage = fact.value;
    else {
      selector.when = [
        ...(selector.when ?? []),
        {
          dimension: fact.dimension,
          operator: fact.operator,
          value: { value: fact.value, unit: fact.unit },
        },
      ];
    }
  }
  return selector;
}

/**
 * Maps a restriction-contract envelope onto kernel effects, one scope
 * (event road, roadworks phase, detour) at a time:
 *
 * - `event_applies_when` facts become the applicability of the record's base
 *   effect: all conditions of a scope in one selector (DATEX
 *   `forVehiclesWithCharacteristicsOf` group semantics; compound groups are
 *   already flagged `compound_condition` by the parser).
 * - `maximum_permitted` dimension facts become `dimension_limit` effects;
 *   a comparator other than lt/lte cannot be a maximum and becomes an
 *   `unsupported` effect.
 * - An envelope with no usable fact (vehicleScope "unknown") becomes one
 *   `unsupported` effect carrying the issues — presence is evidence.
 *
 * Issues stay with their fact's effect. A null id or a reference to a fact
 * that failed normalization makes the issue evidence for the whole record.
 * Effect ids are `<recordId>/<kind>[:<n>]`, numbered per kind in
 * source order only when the record yields several of that kind.
 */
export function restrictionEffects(
  details: RoadRestrictionDetailsV1,
  base: BaseEffect,
): PlacedEffect[] {
  const recordId = details.source.recordId;
  const issuesByFact = new Map<string, Issue[]>(details.facts.map(({ id }) => [id, []]));
  const recordIssues: Issue[] = [];
  for (const issue of details.issues) {
    const matched = issue.factId === null ? undefined : issuesByFact.get(issue.factId);
    (matched ?? recordIssues).push(issueOf(issue));
  }
  const partial = details.completeness === "partial";
  const drafts: { phaseId: string | null; fields: Record<string, unknown>; kind: string }[] = [];

  const place = (
    group: RoadRestrictionFact[],
    fields: { kind: Effect["kind"]; applicability: VehicleApplicability; [key: string]: unknown },
    extraIssues: Issue[] = [],
  ) => {
    const fact = group[0];
    if (fact === undefined) return;
    const issues = [
      ...extraIssues,
      ...group.flatMap((f) => issuesByFact.get(f.id) ?? []),
      ...recordIssues,
    ];
    // Persisted facts can predate validation against the kernel Schedule. A
    // broken period in any part of an AND selector invalidates that selector.
    let periods: Validity["periods"];
    for (const member of group) {
      if (member.schedule === undefined) continue;
      const parsed = periodsSchema.safeParse(member.schedule);
      if (!parsed.success) {
        issues.push({
          code: "unsupported_schedule",
          sourcePath: `${String(member.sourceTokens["sourcePath"] ?? member.id)}.schedule`,
        });
        fields = { kind: "unsupported", applicability: { kind: "unknown" } };
      } else if (member === fact) {
        periods = parsed.data;
      }
    }
    const declared = fact.context.operatorActionStatus;
    const actionStatus =
      declared === null || !Object.hasOwn(ACTION_STATUS, declared)
        ? undefined
        : ACTION_STATUS[declared];
    drafts.push({
      phaseId: fact.scope.phaseId,
      kind: fields.kind,
      fields: {
        ...fields,
        direction: direction(fact),
        validity: validity(fact, periods),
        compliance: fact.context.compliance,
        normalization:
          fields.kind === "unsupported"
            ? "unsupported"
            : partial || issues.length > 0
              ? "partial"
              : "complete",
        ...(actionStatus !== undefined ? { actionStatus } : {}),
        ...(issues.length > 0 ? { issues } : {}),
        ...(fact.scope.locationDescription !== null
          ? {
              location: {
                areaDescription: [{ lang: "und", text: fact.scope.locationDescription }],
              },
            }
          : {}),
        source: {
          path: String(fact.sourceTokens["sourcePath"] ?? fact.id),
          tokens: { ...fact.sourceTokens, locationRefs: fact.scope.sourceLocationRefs },
        },
      },
    });
  };

  const scopes = new Map<string, RoadRestrictionFact[]>();
  for (const fact of details.facts) {
    const key = scopeKey(fact.scope);
    scopes.set(key, [...(scopes.get(key) ?? []), fact]);
  }

  for (const facts of scopes.values()) {
    const conditions = facts.filter((f) => f.meaning === "event_applies_when");
    if (conditions.length > 0) {
      const applicability: VehicleApplicability = {
        kind: "classes",
        include: [selectorOf(conditions)],
      };
      place(conditions, { ...base, applicability });
    }
    for (const fact of facts) {
      if (fact.meaning !== "maximum_permitted" || fact.kind !== "dimension") continue;
      const all: VehicleApplicability = { kind: "all" };
      if (fact.operator === "lt" || fact.operator === "lte") {
        place([fact], {
          kind: "dimension_limit",
          dimension: fact.dimension,
          value: { value: fact.value, unit: fact.unit },
          operator: fact.operator,
          meaning: "maximum_permitted",
          applicability: all,
        });
      } else {
        const issue: Issue = {
          code: "unsupported_operator",
          sourcePath: String(fact.sourceTokens["sourcePath"] ?? fact.id),
          sourceText: fact.operator,
        };
        place([fact], { kind: "unsupported", applicability: all }, [issue]);
      }
    }
  }

  if (drafts.length === 0) {
    const issues = details.issues.map(issueOf);
    drafts.push({
      phaseId: null,
      kind: "unsupported",
      fields: {
        kind: "unsupported",
        applicability: { kind: "unknown" },
        compliance: "unknown",
        normalization: "unsupported",
        ...(issues.length > 0
          ? { issues }
          : { issues: [{ code: "unsupported_type", sourcePath: "restrictionDetails" }] }),
        source: { path: "restrictionDetails" },
      },
    });
  }

  const perKind = new Map<string, number>();
  for (const d of drafts) perKind.set(d.kind, (perKind.get(d.kind) ?? 0) + 1);
  const seen = new Map<string, number>();
  return drafts.map((d) => {
    const n = (seen.get(d.kind) ?? 0) + 1;
    seen.set(d.kind, n);
    const id =
      (perKind.get(d.kind) ?? 0) > 1 ? `${recordId}/${d.kind}:${n}` : `${recordId}/${d.kind}`;
    return { phaseId: d.phaseId, effect: { id, v: 1, ...d.fields } as Effect };
  });
}
