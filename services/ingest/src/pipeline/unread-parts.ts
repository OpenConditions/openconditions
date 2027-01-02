import type { RecordDraft } from "@openconditions/ingest-framework";
import {
  contentOf,
  jcs,
  type Registry,
  SEVERITY_LABELS,
  type SeverityRuleInput,
  sourceRecordId,
} from "@openconditions/model";
import { EFFECT_ONLY_KINDS } from "@openconditions/roads/descriptor";
import type { SourcePublication } from "@openconditions/storage";
import type { Unread } from "./unread-records.js";

/**
 * A situation made of several source records some of which nobody can read.
 *
 * What the records say that can be read is written, and beside it stand the stored effects of
 * those that cannot, each with the time and the place it had. What a situation says as a whole
 * (its kind, headline, validity and place) is of one of its records, which its version names.
 * Where that one cannot be read, that stands as well, with what the others do now as its
 * effects. One of them that is an event of another nature is a situation of its own in the
 * same group then, as it is where all of them can be read.
 */

type Effect = Record<string, unknown> & { id: string };

const field = (draft: RecordDraft, name: string) => (draft[name] ?? {}) as RecordDraft;
const nativeId = (draft: RecordDraft) => String(field(draft, "provenance")["recordId"]);
const effectsOf = (draft: RecordDraft) => (draft["effects"] ?? []) as Effect[];

/** The source record an effect is of: its id is that record's with the effect's kind. */
const recordOf = ({ id }: Effect) => id.slice(0, Math.max(0, id.lastIndexOf("/")));

/**
 * The source record that what a situation says as a whole is of. Where the source groups its
 * records the version names it, as `<id>/<version>`; any other version has no slash.
 */
const leadOf = (draft: RecordDraft): string => {
  const version = String(field(draft, "provenance")["recordVersion"] ?? "");
  return version.includes("/") ? version.replace(/\/\d*$/, "") : nativeId(draft);
};

/** The later of a record's own deadline and the one what is kept is given; none where it has none. */
const laterOf = (own: Date | null, given: string | undefined): string | undefined =>
  own !== null && given !== undefined && Date.parse(given) > own.getTime()
    ? given
    : own?.toISOString();

/** An effect of `from` as one of `to`, with the time and the place it took from the former. */
function moved(effect: Effect, from: RecordDraft, to: RecordDraft): Effect {
  const differs = (name: string) => jcs(from[name]) !== jcs(to[name]);
  const place = field(effect, "location");
  return {
    ...effect,
    ...(effect["validity"] === undefined && differs("validity")
      ? { validity: from["validity"] }
      : {}),
    ...(place["geometry"] === undefined && differs("location")
      ? { location: { ...field(from, "location"), ...place } }
      : {}),
  };
}

/**
 * The severity of a situation with the effects it has now, unless its publisher declares it.
 * One that was read `before` is no measure any more; that of a fresh draft is lowered by none.
 */
function severityOf(
  draft: RecordDraft,
  effects: readonly Effect[],
  registry: Registry,
  before: boolean,
) {
  const severity = field(draft, "severity");
  const derived = registry.kind("situation", String(draft["kind"]))?.deriveSeverity?.({
    type: String(draft["type"]),
    ...(draft["subtype"] === undefined ? {} : { subtype: String(draft["subtype"]) }),
    effects: effects as unknown as SeverityRuleInput["effects"],
  });
  if (severity["source"] === "declared") return severity;
  if (derived === undefined) {
    const { source: _, ...stated } = severity;
    return before ? { ...stated, label: "unknown" } : severity;
  }
  const rank = (label: unknown) => (SEVERITY_LABELS as readonly unknown[]).indexOf(label);
  return before || severity["label"] === "unknown" || rank(severity["label"]) < rank(derived)
    ? { ...severity, label: derived, source: "derived" }
    : severity;
}

/**
 * What is left of a situation once its leading record has ended: `effects` of records that
 * nobody can read. It is where and when the first of them is, and the others keep theirs. What
 * the former said of it as a whole, its nature and its words, is of none of them, and only
 * their effects say what they are.
 */
function withoutLead(
  record: RecordDraft,
  effects: readonly Effect[],
  registry: Registry,
): RecordDraft {
  const [first] = effects as [Effect, ...Effect[]];
  const { validity, location } = moved(first, record, {});
  const {
    sourceUpdatedAt: _,
    informationSource: __,
    recordVersion: ___,
    ...provenance
  } = field(contentOf(record), "provenance");
  const scheduled = field({ validity }, "validity")["status"] === "planned";
  const rest: RecordDraft = {
    id: record["id"],
    class: record["class"],
    kind: "other",
    type: "other",
    temporality: scheduled ? "scheduled" : "live",
    planned: scheduled,
    certainty: "unknown",
    severity: { label: "unknown" },
    validity,
    location,
    details: { kind: "other", v: 1 },
    ...(record["groupId"] === undefined ? {} : { groupId: record["groupId"] }),
    ...(record["externalIds"] === undefined ? {} : { externalIds: record["externalIds"] }),
    provenance: { ...provenance, recordVersion: first["sourceRecordRef"] },
  };
  const own = effects.map((effect) => {
    const one = moved(effect, record, rest);
    for (const name of ["validity", "location"])
      if (jcs(one[name]) === jcs(rest[name])) delete one[name];
    return one;
  });
  return { ...rest, effects: own, severity: severityOf(rest, own, registry, true) };
}

const natureOf = (draft: RecordDraft) => `${draft["kind"]}.${draft["type"]}`;

export interface PartlyUnread {
  /** The answer's situations, each with what stands beside it. */
  drafts: readonly RecordDraft[];
  /** The stored situations that stand, or some effect of theirs, for a part that is unread. */
  holding: ReadonlySet<string>;
}

/** Composes the situations of an answer with the stored parts of them that nobody can read. */
export async function besideUnreadParts(
  { tx }: SourcePublication,
  sourceId: string,
  drafts: readonly RecordDraft[],
  {
    unread,
    whole,
    registry,
    at,
  }: { unread: Unread; whole: boolean; registry: Registry; at: number },
): Promise<PartlyUnread> {
  const parts = [...unread.parts];
  const stored = await tx<{ record: RecordDraft; until: Date | null }[]>`
    SELECT s.record, s.expires_at AS until FROM conditions.situation s
     WHERE s.source_id = ${sourceId} AND s.tombstoned_at IS NULL
       AND (s.source_record_id = ANY(${parts}::text[])
         OR s.id = ANY(${[...unread.ids]}::text[])
         OR EXISTS (SELECT 1 FROM conditions.situation_effect e
                     WHERE e.situation_id = s.id
                       AND regexp_replace(e.effect_id, '/[^/]*$', '') = ANY(${parts}::text[])))
     ORDER BY s.id`;
  const idOf = (local: string) => sourceRecordId("situation", sourceId, local);
  const byId = new Map(drafts.map((draft) => [String(draft["id"]), draft]));
  const read = new Set(drafts.flatMap((d) => [leadOf(d), ...effectsOf(d).map(recordOf)]));
  const holding = new Set<string>();

  const standing = stored.flatMap(({ record, until }) => {
    // One past its own end is over, whatever its entry says now.
    if (until !== null && until.getTime() <= at && unread.expiresAt === undefined) return [];
    // All of it could be read but its place.
    if (unread.unplaced?.has(String(record["id"]))) return [];
    // A record without an id may be any of its situation's.
    const nameless = unread.parts.has(nativeId(record));
    const over = (part: string) => read.has(part) || unread.settled.has(idOf(part));
    const stands = (part: string) => !over(part) && (nameless || unread.parts.has(part));
    return [{ record, until, lead: leadOf(record), over, stands }];
  });

  // An event of its own beside one that nobody can read leaves it the situation's name.
  const split = new Set<string>();
  for (const { record, lead, stands } of standing) {
    const draft = byId.get(String(record["id"]));
    if (draft === undefined || !stands(lead) || natureOf(draft) === natureOf(record)) continue;
    if (EFFECT_ONLY_KINDS.has(String(draft["kind"]))) continue;
    const own = leadOf(draft);
    if (byId.has(idOf(own))) continue;
    byId.delete(String(record["id"]));
    split.add(String(record["id"]));
    byId.set(idOf(own), {
      ...draft,
      id: idOf(own),
      groupId: nativeId(record),
      provenance: { ...field(draft, "provenance"), recordId: own },
    });
  }

  for (const { record, until, lead, over, stands } of standing) {
    const id = String(record["id"]);
    const draft = byId.get(id);
    const kept = effectsOf(record).filter((effect) => stands(recordOf(effect)));
    if (kept.length === 0 && !stands(lead)) continue;
    holding.add(id);
    if (draft === undefined) {
      // A part of an answer does not say of what it lacks that it has ended.
      const effects = whole ? kept : effectsOf(record).filter((e) => !over(recordOf(e)));
      const led = whole ? stands(lead) : !over(lead);
      const all = effects.length === effectsOf(record).length;
      if (led && all && !split.has(id)) continue;
      const expiresAt = led ? laterOf(until, unread.expiresAt) : unread.expiresAt;
      byId.set(id, {
        ...(led
          ? {
              ...contentOf(record),
              effects,
              severity: all ? record["severity"] : severityOf(record, effects, registry, true),
            }
          : withoutLead(record, effects, registry)),
        ...(split.has(id) ? { groupId: nativeId(record) } : {}),
        freshness: {
          fetchedAt: field(record, "freshness")["fetchedAt"],
          ...(expiresAt === undefined ? {} : { expiresAt }),
        },
      });
      continue;
    }
    const led = stands(lead);
    // In the order they are stored in, or an effect that only changed its place would be news.
    const all = new Map([
      ...effectsOf(record).map(({ id: one }) => [one, undefined] as const),
      ...effectsOf(draft).map((e) => [e.id, led ? moved(e, draft, record) : e] as const),
      ...kept.map((e) => [e.id, led ? e : moved(e, record, draft)] as const),
    ]);
    const effects = [...all.values()].filter((effect) => effect !== undefined);
    const same = jcs(effects) === jcs(effectsOf(record));
    byId.set(id, {
      ...(led ? { ...contentOf(record), freshness: draft["freshness"] } : draft),
      effects,
      severity:
        led && same ? record["severity"] : severityOf(led ? record : draft, effects, registry, led),
    });
  }
  return { drafts: holding.size === 0 ? drafts : [...byId.values()], holding };
}
