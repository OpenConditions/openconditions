import { recordWithheld } from "@openconditions/core";
import type { RecordClass, TOMBSTONE_REASONS } from "@openconditions/model";
import type postgres from "postgres";
import {
  type EventGap,
  type EventPosition,
  type EventsPage,
  type EventsRequest,
  LAST_ORDINAL,
  PAGE_MAX_BODY_BYTES,
  type PeerEvent,
} from "../contract/messages.js";
import { type PublishedRecord, projectRecord } from "../contract/project.js";
import { eventClassesOf, PROTOCOL_VERSION } from "../contract/selection.js";
import { factsStanding, type RecordFacts } from "./controls.js";
import {
  type Answered,
  answerUnder,
  eventWindowOf,
  type GrantRow,
  type PublishedSource,
  type PublisherContext,
} from "./grants.js";

/**
 * The ordered events of one source, for one grant. Within a source they come
 * in the order its changes were committed in. A page first reads what each
 * event says of who could see the record, without the record, and only then
 * the records of those that may concern the holder, so a page never reads
 * what it cannot send. What an event carried is judged again by today's
 * rights. Where the holder's history has a hole, the page says so. An erasure
 * is no event: it is told as a control, to those it concerns only.
 */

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
  operation: "create" | "update" | "delete";
  record_class: RecordClass;
  record_id: string;
  revision: number;
  tombstone_reason: (typeof TOMBSTONE_REASONS)[number] | null;
  before: RecordFacts | null;
  after: RecordFacts | null;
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
  if (after.version < source.eventFloor) {
    gaps.push({
      reason: "retention",
      after,
      through: { version: source.eventFloor, ordinal: LAST_ORDINAL },
    });
  }
  const [old] = await tx<{ version: string; ordinal: number }[]>`
    SELECT o.version::text AS version, o.ordinal FROM conditions.federation_outbox o
     WHERE o.source_id = ${source.id} AND o.created_at < ${floor}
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
    const since = source.eventsSince[cls as keyof PublishedSource["eventsSince"]];
    // Journalled from `since` on: a change before it was never written down.
    const through = since === undefined ? source.version : since - 1;
    if (through > after.version) {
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
  return answerUnder(ctx, audience, request, async (tx, { grant, source }) => {
    const deadline = performance.now() + budget.ms;
    const floor = new Date(
      Date.parse(ctx.now()) - eventWindowOf(ctx, audience) * 1000,
    ).toISOString();
    const after = request.after ?? START;
    const classes = eventClassesOf(grant.selection);
    const gaps = classes.length === 0 ? [] : await knownGaps(tx, source, classes, after, floor);
    const rows = await tx<EventRow[]>`
      SELECT o.seq::text AS seq, o.version::text AS version, o.ordinal, o.operation, o.record_class,
             o.record_id, o.revision, o.tombstone_reason, o.before, o.after, o.created_at
        FROM conditions.federation_outbox o
       WHERE o.source_id = ${source.id} AND o.created_at >= ${floor}
         AND o.tombstone_reason IS DISTINCT FROM 'rights_revoked'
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
      if (events.length >= budget.events || performance.now() >= deadline) {
        through = before(at);
        more = true;
        break;
      }
      const told = await tell(row, meaning, records, grant, source);
      if (told === undefined) continue;
      if (told === "unproven") {
        gaps.push({ reason: "unproven", after: before(at), through: at });
        continue;
      }
      const size = Buffer.byteLength(JSON.stringify(told), "utf8");
      if (size > budget.bytes) {
        gaps.push({ reason: "oversize", after: before(at), through: at });
        continue;
      }
      if (bytes + size > budget.bytes) {
        through = before(at);
        more = true;
        break;
      }
      bytes += size;
      events.push(told);
    }
    const page: EventsPage = {
      type: "EventsPage",
      protocol: PROTOCOL_VERSION,
      origin: ctx.origin,
      audience,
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
  async previous(row: EventRow): Promise<PublishedRecord | undefined> {
    const [found] = await this.tx<{ snapshot: PublishedRecord | null }[]>`
      SELECT snapshot FROM conditions.federation_outbox
       WHERE record_class = ${row.record_class} AND record_id = ${row.record_id}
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
    class: row.record_class,
    id: row.record_id,
    revision: row.revision,
    journalledAt: row.created_at.toISOString(),
  };
  const shown = (record: PublishedRecord | null | undefined) =>
    record == null || recordWithheld(source.withheld, record.provenance.origin, "copy")
      ? undefined
      : projectRecord(record, grant.selection, { federateExtras: source.extrasFederate });
  if (meaning === "state") {
    const record = shown(await records.of(row));
    const was = factsStanding(row.record_class, row.before, grant.selection);
    if (record !== undefined) {
      const operation = row.operation === "create" || was === "out" ? "create" : "update";
      return { ...head, operation, record: record as never };
    }
    // Its box meets the area and it does not, or its terms are not public any more.
    if (was === "out") return undefined;
    if (was === "in") return { ...head, operation: "exit" };
  }
  if (meaning !== "left") {
    const previous = await records.previous(row);
    if (previous === undefined) return "unproven";
    if (shown(previous) === undefined) return undefined;
  }
  return row.operation === "delete"
    ? { ...head, operation: "delete", reason: row.tombstone_reason ?? "withdrawn" }
    : { ...head, operation: "exit" };
}
