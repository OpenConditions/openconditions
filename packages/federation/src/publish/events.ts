import { CROWD_SOURCE_ID, recordWithheld } from "@openconditions/core";
import type { RecordClass, TOMBSTONE_REASONS } from "@openconditions/model";
import type { PriorSelectionFacts, SelectionFacts } from "@openconditions/storage";
import type postgres from "postgres";
import { boxStanding } from "../contract/area.js";
import {
  type EventGap,
  type EventPosition,
  type EventsPage,
  type EventsRequest,
  type GapReason,
  LAST_ORDINAL,
  PAGE_MAX_BODY_BYTES,
  type PeerEvent,
} from "../contract/messages.js";
import type { PublishedRecord } from "../contract/project.js";
import { admittedEvidence, eventClassesOf, type Selection } from "../contract/selection.js";
import {
  type Answered,
  answerUnder,
  eventWindowOf,
  type GrantRow,
  mayIdentify,
  type PublishedSource,
  type PublisherContext,
  refusal,
} from "./grants.js";
import { given } from "./rows.js";

/**
 * The ordered events of one source, for one grant. Within a source they come
 * in the order its changes were committed in. A page first reads what each
 * event says of who could see the record, without the record, and only then
 * the records of those that may concern the holder, so a page never reads
 * what it cannot send. What an event carried is judged again by today's
 * rights. Where the holder's history has a hole, the page says so. An erasure
 * is no event, and the events of an erased record are gone with it.
 */

/**
 * Whether a record of the class with these facts was in a selection: `in`,
 * `out`, or `unclear` when only the record itself would tell.
 */
function factsStanding(
  cls: RecordClass,
  facts: SelectionFacts | null,
  selection: Selection,
): "in" | "out" | "unclear" {
  if (facts === null || selection.coverage[cls] === undefined) return "out";
  if (selection.kinds !== undefined && !selection.kinds.includes(facts.kind)) return "out";
  if (
    selection.source === CROWD_SOURCE_ID &&
    !(admittedEvidence(selection) as string[]).includes(facts.evidence ?? "")
  ) {
    return "out";
  }
  const standing = boxStanding(facts.bbox, selection.area);
  return standing === "within" ? "in" : standing === "apart" ? "out" : "unclear";
}

/** Events one page examines, and what it may cost otherwise. */
export interface EventBudget {
  examined: number;
  events: number;
  bytes: number;
  ms: number;
}

export const EVENT_BUDGET: EventBudget = {
  examined: 2000,
  events: 500,
  bytes: PAGE_MAX_BODY_BYTES,
  ms: 2000,
};

/** Records read at once. */
const LOAD_EVENTS = 32;

interface EventRow {
  seq: string;
  version: string;
  ordinal: number;
  position: string;
  operation: "create" | "update" | "delete";
  record_class: Exclude<RecordClass, "observation">;
  record_id: string;
  revision: number;
  tombstone_reason: (typeof TOMBSTONE_REASONS)[number] | null;
  before: PriorSelectionFacts | null;
  after: SelectionFacts | null;
  created_at: Date;
}

const START: EventPosition = { version: 0, ordinal: 0 };

/** The position before `at`: nothing lies between the two. */
const before = (at: EventPosition): EventPosition =>
  at.ordinal > 0
    ? { version: at.version, ordinal: at.ordinal - 1 }
    : { version: at.version - 1, ordinal: LAST_ORDINAL };

const precedes = (a: EventPosition, b: EventPosition) =>
  a.version < b.version || (a.version === b.version && a.ordinal < b.ordinal);

/** The stretches after `after` this source cannot tell the holder of, whatever a page finds. */
async function knownGaps(
  tx: postgres.TransactionSql,
  source: PublishedSource,
  classes: readonly RecordClass[],
  after: EventPosition,
  floor: string,
): Promise<EventGap[]> {
  const gaps: EventGap[] = [];
  if (
    precedes(after, { version: source.eventFloor, ordinal: LAST_ORDINAL }) &&
    source.eventFloor > 0
  ) {
    gaps.push({
      reason: "retention",
      after,
      through: { version: source.eventFloor, ordinal: LAST_ORDINAL },
    });
  }
  const [old] = await tx<{ version: string; ordinal: number }[]>`
    SELECT o.version::text AS version, o.ordinal FROM conditions.federation_outbox o
     WHERE o.source_id = ${source.id} AND o.created_at < ${floor}
       AND o.record_class = ANY(${[...classes]}::text[]) AND o.operation <> 'erase'
       AND (o.version, o.ordinal) > (${after.version}::bigint, ${after.ordinal}::integer)
     ORDER BY o.version DESC, o.ordinal DESC LIMIT 1`;
  if (old !== undefined) {
    gaps.push({
      reason: "window",
      after,
      through: { version: Number(old.version), ordinal: old.ordinal },
    });
  }
  for (const cls of classes) {
    const lost = source.eventFloors[cls];
    if (lost !== undefined && precedes(after, lost)) {
      gaps.push({ reason: "retention", after, through: lost, class: cls });
    }
    const since = source.eventsSince[cls as keyof PublishedSource["eventsSince"]];
    // Journalled from `since` on: a change before it was never written down.
    const through = since === undefined ? source.version : since - 1;
    if (through > 0 && precedes(after, { version: through, ordinal: LAST_ORDINAL })) {
      gaps.push({
        reason: "not_journalled",
        after,
        through: { version: through, ordinal: LAST_ORDINAL },
        class: cls,
      });
    }
  }
  return gaps;
}

/** What an event is to the holder, as far as its facts tell. */
type Meaning = "nothing" | "state" | "left" | "maybe_left";

function meaningOf(row: EventRow, grant: GrantRow): Meaning {
  const { selection } = grant;
  if (selection.coverage[row.record_class] !== "events") return "nothing";
  if (factsStanding(row.record_class, row.after, selection) !== "out") return "state";
  if (row.operation === "delete" && row.before === null) return "maybe_left";
  const was = factsStanding(row.record_class, row.before, selection);
  return was === "in" ? "left" : was === "unclear" ? "maybe_left" : "nothing";
}

/** Reads the events after a position, up to what one page may cost. */
export async function readEvents(
  ctx: PublisherContext,
  audience: string,
  request: EventsRequest,
  budget: EventBudget = EVENT_BUDGET,
): Promise<Answered<EventsPage>> {
  return answerUnder(ctx, audience, request, async (tx, { grant, source, head }) => {
    const deadline = performance.now() + budget.ms;
    const floor = new Date(
      Date.parse(ctx.now()) - eventWindowOf(ctx, audience) * 1000,
    ).toISOString();
    const after = request.after ?? START;
    if (after.version > source.version)
      return {
        ok: false,
        refusal: refusal(head, grant.id, { status: "invalid", reason: "token" }),
      };
    const classes = eventClassesOf(grant.selection);
    const known = classes.length === 0 ? [] : await knownGaps(tx, source, classes, after, floor);
    const gaps: EventGap[] = [];
    const rows = await tx<EventRow[]>`
      SELECT o.seq::text AS seq, o.version::text AS version, o.ordinal,
             o.position::text AS position, o.operation, o.record_class, o.record_id, o.revision,
             o.tombstone_reason, o.before, o.after, o.created_at
        FROM conditions.federation_outbox o
       WHERE o.source_id = ${source.id} AND o.created_at >= ${floor}
         AND o.operation <> 'erase'
         AND (o.version, o.ordinal) > (${after.version}::bigint, ${after.ordinal}::integer)
       ORDER BY o.version, o.ordinal LIMIT ${budget.examined}`;
    const events: PeerEvent[] = [];
    let bytes = 0;
    let through: EventPosition =
      rows.length < budget.examined
        ? { version: source.version, ordinal: LAST_ORDINAL }
        : positionOf(rows.at(-1) as EventRow);
    let more = rows.length === budget.examined;
    const records = new RecordReader(tx, rows, grant);
    for (const row of rows) {
      const meaning = meaningOf(row, grant);
      if (meaning === "nothing") continue;
      const at = positionOf(row);
      if (events.length + gaps.length >= budget.events || performance.now() >= deadline) {
        through = before(at);
        more = true;
        break;
      }
      const told = await tell(row, meaning, records, grant, source);
      if (told === undefined) continue;
      const gap = (reason: GapReason): EventGap => ({
        reason,
        after: before(at),
        through: at,
      });
      const event = told === "unproven" || sizeOf(told) > budget.bytes ? undefined : told;
      const said = event ?? gap(told === "unproven" ? "unproven" : "oversize");
      if (bytes + sizeOf(said) > budget.bytes) {
        through = before(at);
        more = true;
        break;
      }
      bytes += sizeOf(said);
      if (event === undefined) gaps.push(said as EventGap);
      else events.push(event);
    }
    // An acknowledgement covers only this page, including its part of each gap.
    for (const gap of known) {
      if (precedes(gap.after, through))
        gaps.push({ ...gap, through: precedes(through, gap.through) ? through : gap.through });
    }
    const page: EventsPage = {
      type: "EventsPage",
      ...head,
      grant: grant.id,
      generation: grant.generation,
      epoch: grant.epoch,
      source: source.id,
      after: request.after ?? null,
      through: precedes(through, after) ? after : through,
      events,
      gaps,
      more,
    };
    return { ok: true, value: page };
  });
}

/** What an entry adds to a page, with its comma. */
const sizeOf = (entry: PeerEvent | EventGap) =>
  Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;

const positionOf = (row: EventRow): EventPosition => ({
  version: Number(row.version),
  ordinal: row.ordinal,
});

/** Reads the records of the events that may be told, a few ahead of the one asked for. */
class RecordReader {
  readonly #held = new Map<string, PublishedRecord | null>();
  readonly #queue: string[];

  constructor(
    readonly tx: postgres.TransactionSql,
    rows: readonly EventRow[],
    grant: GrantRow,
  ) {
    this.#queue = rows.filter((row) => meaningOf(row, grant) === "state").map((row) => row.seq);
  }

  async of(row: EventRow): Promise<PublishedRecord | null> {
    if (!this.#held.has(row.seq)) {
      this.#held.clear();
      const from = this.#queue.indexOf(row.seq);
      const batch = this.#queue.splice(0, from + LOAD_EVENTS).slice(from);
      const rows = await this.tx<{ seq: string; snapshot: PublishedRecord | null }[]>`
        SELECT seq::text AS seq, snapshot FROM conditions.federation_outbox
         WHERE seq = ANY(${batch}::bigint[])`;
      for (const { seq, snapshot } of rows) this.#held.set(seq, snapshot);
    }
    return this.#held.get(row.seq) ?? null;
  }

  /** The record as the event before `row` stated it; undefined when no event of it is left. */
  async previous(row: EventRow, source: PublishedSource): Promise<PublishedRecord | undefined> {
    const [found] = await this.tx<{ snapshot: PublishedRecord | null }[]>`
      SELECT snapshot FROM conditions.federation_outbox
       WHERE source_id = ${source.id} AND record_class = ${row.record_class}
         AND record_id = ${row.record_id} AND position = ${row.position}::bigint
         AND version >= ${source.eventsSince[row.record_class] ?? 0}::bigint
         AND (version, ordinal) < (${row.version}::bigint, ${row.ordinal}::integer)
       ORDER BY version DESC, ordinal DESC LIMIT 1`;
    return found?.snapshot ?? undefined;
  }
}

/** The event as its holder is told it; undefined for one that is not its to know. */
async function tell(
  row: EventRow,
  meaning: Exclude<Meaning, "nothing">,
  records: RecordReader,
  grant: GrantRow,
  source: PublishedSource,
): Promise<PeerEvent | "unproven" | undefined> {
  const head = {
    at: positionOf(row),
    position: Number(row.position),
    class: row.record_class,
    id: row.record_id,
    revision: row.revision,
    journalledAt: row.created_at.toISOString(),
  };
  const current = meaning === "state" ? await records.of(row) : undefined;
  if (current === null) return "unproven";
  const record = current && given(current, grant.selection, source);
  const prior = row.before;
  if (prior === null && row.operation === "delete") return "unproven";
  let was = factsStanding(row.record_class, prior, grant.selection);
  if (was !== "out" && !mayIdentify(source, prior?.origin)) {
    if (!record) return "unproven";
    was = "out";
  }
  if (was === "unclear") {
    // A box can meet the area while the line that made it goes around it.
    const previous = await records.previous(row, source);
    if (!previous) return "unproven";
    was = given(previous, grant.selection, source) ? "in" : "out";
  }
  if (record) {
    return { ...head, operation: was === "in" ? "update" : "create", record: record as never };
  }
  if (current && recordWithheld(source.withheld, current.provenance.origin, "copy"))
    return "unproven";
  if (was === "out") return undefined;
  return row.operation === "delete"
    ? { ...head, operation: "delete", reason: row.tombstone_reason ?? "withdrawn" }
    : { ...head, operation: "exit" };
}
