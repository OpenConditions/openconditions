import type { RecordClass } from "@openconditions/model";
import type postgres from "postgres";
import { cappedEvidence } from "../contract/evidence.js";
import {
  type CurrentPage,
  type CurrentRequest,
  type Interval,
  PAGE_MAX_BODY_BYTES,
  type Place,
  REPAIR_UNIT_ROWS,
} from "../contract/messages.js";
import { classesOf } from "../contract/selection.js";
import {
  type Fence,
  openToken,
  sealToken,
  type WalkBase,
  type WalkNext,
} from "../contract/token.js";
import {
  type Answered,
  answerUnder,
  bindingOf,
  type Envelope,
  type GrantRow,
  type PublishedSource,
  type PublisherContext,
  refusal,
} from "./grants.js";
import { loadGiven, provenApart, readFence, type Scan, scanRows } from "./rows.js";

/**
 * What holds now of a source, for one grant, a page at a time. A walk goes
 * through the source's rows in the order they were inserted, up to the last
 * one inserted when it began, so rows arriving meanwhile never keep it from
 * finishing. Each page is one consistent snapshot; two pages are two. What
 * changed behind the walk is told by the next one, which continues from the
 * version this one began at, not the one it ended at.
 */

/** What one page may cost, each counted on its own. */
export interface PageBudget {
  /** Rows examined. */
  rows: number;
  /** Records stated. */
  items: number;
  /** Bytes of all that is said of rows. */
  bytes: number;
  /** Wall-clock milliseconds before the page ends where it is. */
  ms: number;
}

export const PAGE_BUDGET: PageBudget = {
  rows: 8192,
  items: 2000,
  bytes: PAGE_MAX_BODY_BYTES,
  ms: 2000,
};

/** Records read at once: a page that fills up has read at most this many in vain. */
const LOAD_ROWS = 64;

/** What a position costs a page, one with its class, and the first of a deadline's: digits, names and commas. */
const POSITION_BYTES = 17;
const PLACE_BYTES = 52;
const GROUP_BYTES = 72;

/** A record too large for any page, withheld by name and to be reported by the caller. */
export interface OversizeRecord {
  recordClass: RecordClass;
  at: number;
  recordId: string;
  bytes: number;
}

export interface CurrentRead {
  page: CurrentPage;
  withheld: OversizeRecord[];
  examined: number;
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

const earlier = (a: string | null, b: string | null): string | null =>
  a === null || (b !== null && Date.parse(b) < Date.parse(a)) ? b : a;

/** Whether a base says enough for changes to be told since: nothing after it was cleaned away. */
const tellsChanges = (base: WalkBase, source: PublishedSource): boolean =>
  base.version >= source.repairFloor && base.version <= source.version;

/** Where a walk goes on from. */
interface Walk {
  base: WalkBase | null;
  start: WalkNext["start"];
  cls: RecordClass;
  after: number;
  boundary: string | null;
  empty: boolean;
}

async function beginWalk(
  tx: postgres.TransactionSql,
  source: PublishedSource,
  classes: readonly RecordClass[],
  base: WalkBase | null,
  at: string,
): Promise<Walk> {
  const fence: Fence = {};
  for (const cls of classes) fence[cls] = await readFence(tx, cls);
  return {
    base,
    start: { version: source.version, fence, at, evidence: source.evidence },
    cls: classes[0] as RecordClass,
    after: 0,
    boundary: null,
    empty: true,
  };
}

/**
 * Reads one page of a walk under a grant. A request naming a base or a
 * position this grant did not hand out is refused, never answered from the
 * start: a subscriber has to know its base is void.
 */
export async function readCurrentPage(
  ctx: PublisherContext,
  audience: string,
  request: CurrentRequest,
  budget: PageBudget = PAGE_BUDGET,
): Promise<Answered<CurrentRead>> {
  return answerUnder(ctx, audience, request, async (tx, { grant, source, head }) => {
    const at = ctx.now();
    const invalid = () => ({
      ok: false as const,
      refusal: refusal(head, grant.id, { status: "invalid", reason: "token" }),
    });
    const classes = classesOf(grant.selection);
    let walk: Walk;
    if (request.page === 1) {
      const base =
        request.base === undefined
          ? null
          : openToken(ctx.key, "base", bindingOf(grant), request.base);
      if (base === undefined || request.next !== undefined) return invalid();
      walk = await beginWalk(tx, source, classes, base, at);
    } else {
      const next =
        request.next === undefined
          ? undefined
          : openToken(ctx.key, "next", bindingOf(grant), request.next);
      if (next?.walk !== request.walk || next.page !== request.page || request.base !== undefined) {
        return invalid();
      }
      walk = {
        base: next.base,
        start: next.start,
        cls: next.class,
        after: next.after,
        boundary: next.boundary,
        empty: next.empty,
      };
    }
    const page = await buildPage(ctx, tx, head, grant, source, request, walk, at, budget);
    return { ok: true, value: page };
  });
}

async function buildPage(
  ctx: PublisherContext,
  tx: postgres.TransactionSql,
  head: Envelope,
  grant: GrantRow,
  source: PublishedSource,
  request: CurrentRequest,
  walk: Walk,
  at: string,
  budget: PageBudget,
): Promise<CurrentRead> {
  const { selection } = grant;
  const deadline = performance.now() + budget.ms;
  const withheld: OversizeRecord[] = [];
  const intervals: Interval[] = [];
  const spent = { rows: 0, items: 0, bytes: 0 };
  // Below the repair floor nothing says how a row ended, so nothing is told as a change.
  const since = walk.base !== null && tellsChanges(walk.base, source) ? walk.base : null;
  const asked = request.bodies ?? [];
  const named = await answerNamed(tx, { grant, source, asked, at }, spent, budget, deadline);
  withheld.push(...named.withheld);
  // An unanswered name already filled the page. Do not spend the remaining
  // few bytes trying to fit the same body again in an interval.
  const full = () =>
    named.withheld.length > 0 ||
    named.bodies.length + named.gone.length < asked.length ||
    spent.rows >= budget.rows ||
    spent.items >= budget.items ||
    spent.bytes >= budget.bytes ||
    performance.now() >= deadline;

  const classes = classesOf(selection);
  let index = classes.indexOf(walk.cls);
  let after = walk.after;
  let { boundary, empty } = walk;
  while (index < classes.length && !full()) {
    const cls = classes[index] as RecordClass;
    const fence = walk.start.fence[cls] ?? 0;
    if (
      fence === 0 ||
      (after === 0 && (walk.base?.empty ?? true) && (await provenApart(tx, cls, selection)))
    ) {
      intervals.push({ class: cls, after: 0, through: fence, mode: "whole", items: [] });
      index += 1;
      continue;
    }
    const scan = await scanRows(tx, {
      cls,
      selection,
      withheld: source.withheld,
      after,
      fence,
      limit: budget.rows - spent.rows,
      unit: REPAIR_UNIT_ROWS,
      at,
      base:
        since === null
          ? null
          : { version: since.version, fence: since.fence[cls] ?? 0, at: since.at },
    });
    spent.rows += scan.examined;
    boundary = earlier(boundary, scan.boundary);
    const held = since?.fence[cls] ?? 0;
    const stated = await stateRows(
      tx,
      { cls, grant, source, scan, from: after, held, at },
      spent,
      budget,
      deadline,
    );
    withheld.push(...stated.withheld);
    intervals.push(...stated.intervals);
    if (stated.intervals.some((i) => i.items.length > 0 || i.renewals !== undefined)) empty = false;
    const stopped = stated.through < scan.through || stated.through <= after;
    after = stated.through;
    if (stopped) break;
    if (after >= fence) {
      index += 1;
      after = 0;
    }
  }
  // Told as changes, silence about a row says it is as it was: a grant that held some still may.
  if (since !== null && !since.empty) empty = false;

  const cls = classes[index];
  const evidence = cappedEvidence(walk.start.evidence, source.evidence);
  const page: CurrentPage = {
    type: "CurrentPage",
    ...head,
    grant: grant.id,
    generation: grant.generation,
    epoch: grant.epoch,
    source: source.id,
    walk: request.walk,
    page: request.page,
    baseVersion: walk.base?.version ?? null,
    startVersion: walk.start.version,
    version: source.version,
    at,
    intervals,
    evidence,
    ...(asked.length === 0 ? {} : { bodies: named.bodies, gone: named.gone }),
    ...(withheld.length === 0
      ? {}
      : { withheld: withheld.map(({ recordClass, at }) => ({ class: recordClass, at })) }),
    ...(cls === undefined
      ? {
          done: {
            base: sealToken(ctx.key, "base", bindingOf(grant), {
              version: walk.start.version,
              fence: walk.start.fence,
              at: walk.start.at,
              boundary,
              empty,
            }),
            boundary,
          },
        }
      : {
          next: sealToken(ctx.key, "next", bindingOf(grant), {
            walk: request.walk,
            page: request.page + 1,
            base: walk.base,
            start: { ...walk.start, evidence },
            class: cls,
            after,
            boundary,
            empty,
          }),
        }),
  };
  return { page, withheld, examined: spent.rows };
}

/**
 * Answers for the records asked for by position, in the order asked, until the
 * page is full. Each is sent, gone or withheld; the rest is left unanswered,
 * for the requester to ask again. The first always is answered.
 */
async function answerNamed(
  tx: postgres.TransactionSql,
  {
    grant,
    source,
    asked,
    at: now,
  }: { grant: GrantRow; source: PublishedSource; asked: readonly Place[]; at: string },
  spent: { rows: number; items: number; bytes: number },
  budget: PageBudget,
  deadline: number,
) {
  const bodies: NonNullable<CurrentPage["bodies"]> = [];
  const gone: Place[] = [];
  const withheld: OversizeRecord[] = [];
  const answered = { bodies, gone, withheld };
  for (let i = 0; i < asked.length; i += LOAD_ROWS) {
    if (
      i > 0 &&
      (performance.now() >= deadline || spent.rows >= budget.rows || spent.items >= budget.items)
    )
      return answered;
    const batch = asked.slice(i, i + Math.min(LOAD_ROWS, budget.rows - spent.rows));
    spent.rows += batch.length;
    const rows = new Map<RecordClass, Awaited<ReturnType<typeof loadGiven>>>();
    for (const cls of new Set(batch.map((place) => place.class))) {
      const positions = batch.filter((place) => place.class === cls).map((place) => place.at);
      rows.set(
        cls,
        await loadGiven(tx, cls, { selection: grant.selection, source }, positions, now),
      );
    }
    for (const { class: cls, at } of batch) {
      const row = rows.get(cls)?.get(at);
      if (row === undefined) {
        if (spent.bytes + PLACE_BYTES > budget.bytes) return answered;
        spent.bytes += PLACE_BYTES;
        gone.push({ class: cls, at });
        continue;
      }
      const body = { class: cls, at, version: row.version, record: row.record as never };
      const size = bytesOf(body) + 1;
      if (size > budget.bytes) {
        if (spent.bytes + PLACE_BYTES > budget.bytes) return answered;
        spent.bytes += PLACE_BYTES;
        withheld.push({ recordClass: cls, at, recordId: row.record.id, bytes: size });
        continue;
      }
      if (spent.items >= budget.items || spent.bytes + size > budget.bytes) return answered;
      spent.bytes += size;
      spent.items += 1;
      bodies.push(body);
    }
  }
  return answered;
}

interface Stated {
  intervals: Interval[];
  /** Everything up to here is stated. */
  through: number;
  withheld: OversizeRecord[];
}

/**
 * Turns a scan into intervals, row by row in its order, each counted as it
 * will be sent: a page full of positions alone ends where it has to like one
 * full of records. Records are read a few ahead. An interval ends just before
 * the first row left out, so nothing between is skipped and nothing is read
 * twice.
 */
async function stateRows(
  tx: postgres.TransactionSql,
  {
    cls,
    grant,
    source,
    scan,
    from,
    held,
    at: now,
  }: {
    cls: RecordClass;
    grant: GrantRow;
    source: PublishedSource;
    scan: Scan;
    /** The position the scan began after. */
    from: number;
    /** The last position the subscriber can have been told of. */
    held: number;
    /** The instant the page is read at. */
    at: string;
  },
  spent: { items: number; bytes: number },
  budget: PageBudget,
  deadline: number,
): Promise<Stated> {
  const withheld: OversizeRecord[] = [];
  const intervals: Interval[] = [];
  const units =
    scan.units.length > 0 ? scan.units : [{ unit: 0, through: scan.through, whole: true }];
  for (const [i, unit] of units.entries()) {
    const through = i === units.length - 1 ? scan.through : unit.through;
    const mode = unit.whole ? "whole" : "changes";
    const open = intervals.at(-1);
    if (open?.mode === mode) open.through = through;
    else intervals.push({ class: cls, after: open?.through ?? from, through, mode, items: [] });
  }

  const wanted = scan.rows.filter((row) => row.say === "body").map((row) => row.at);
  let bodies: Awaited<ReturnType<typeof loadGiven>> = new Map();
  let loaded = 0;
  /** The record at a position, read with those after it; undefined for one not given after all. */
  const bodyAt = async (at: number) => {
    if (loaded === 0 || at > (wanted[loaded - 1] as number)) {
      const batch = wanted.slice(loaded, loaded + LOAD_ROWS);
      bodies = await loadGiven(tx, cls, { selection: grant.selection, source }, batch, now);
      loaded += batch.length;
    }
    return bodies.get(at);
  };

  let through = scan.through;
  let current = 0;
  for (const row of scan.rows) {
    while ((intervals[current]?.through ?? row.at) < row.at) current += 1;
    const interval = intervals[current];
    if (interval === undefined) break;
    const unread = row.say === "body" && loaded > 0 && row.at > (wanted[loaded - 1] as number);
    if (unread && performance.now() >= deadline) {
      through = row.at - 1;
      break;
    }
    const body = row.say === "body" ? await bodyAt(row.at) : undefined;
    const item = body && { at: row.at, version: body.version, record: body.record as never };
    const size = item === undefined ? 0 : bytesOf(item) + 1;
    const withholds = body !== undefined && size > budget.bytes;
    // A record the scan took for a member and that is none when read whole has ended for its holder.
    const ends = row.say === "end" || (row.say === "body" && body === undefined);
    const group =
      row.say === "renewal"
        ? interval.renewals?.find((g) => g.expiresAt === row.expiresAt)
        : undefined;
    const cost = withholds
      ? PLACE_BYTES
      : item !== undefined
        ? size
        : row.say === "renewal" && group === undefined
          ? GROUP_BYTES
          : POSITION_BYTES;
    if (
      spent.bytes + cost > budget.bytes ||
      (item !== undefined && !withholds && spent.items >= budget.items)
    ) {
      through = row.at - 1;
      break;
    }
    if (body !== undefined && withholds) {
      withheld.push({ recordClass: cls, at: row.at, recordId: body.record.id, bytes: size });
    } else if (item !== undefined) {
      interval.items.push(item);
      spent.items += 1;
    } else if (interval.mode === "whole" || (ends && row.at > held)) {
      continue;
    } else if (ends) {
      interval.ends ??= [];
      interval.ends.push(row.at);
    } else if (group !== undefined) {
      group.at.push(row.at);
    } else {
      interval.renewals ??= [];
      interval.renewals.push({ expiresAt: row.expiresAt, at: [row.at] });
    }
    spent.bytes += cost;
  }

  through = Math.max(through, from);
  const stated = intervals
    .filter((interval) => interval.after < through)
    .map((interval) => ({ ...interval, through: Math.min(interval.through, through) }));
  return { intervals: stated, through, withheld };
}
