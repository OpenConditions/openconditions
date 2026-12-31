import type { RecordClass } from "@openconditions/model";
import type postgres from "postgres";
import {
  type CurrentPage,
  type CurrentRequest,
  type Evidence,
  type Interval,
  PAGE_MAX_BODY_BYTES,
  REPAIR_UNIT_ROWS,
} from "../contract/messages.js";
import { projectRecord } from "../contract/project.js";
import { classesOf, PROTOCOL_VERSION } from "../contract/selection.js";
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
  type GrantRow,
  type PublishedSource,
  type PublisherContext,
  refusal,
} from "./grants.js";
import { loadRows, provenApart, readFence, type Scan, type ScannedRow, scanRows } from "./rows.js";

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
  /** Bytes of record bodies. */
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

/** A record too large for any page, left out and to be reported by the caller. */
export interface OversizeRecord {
  recordClass: string;
  recordId: string;
  bytes: number;
}

export interface CurrentRead {
  page: CurrentPage;
  withheld: OversizeRecord[];
  examined: number;
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** What the source's polls prove at this snapshot of what it holds. */
const evidenceOf = (source: PublishedSource): Evidence => ({
  polledAt: source.polledAt,
  confirmed: source.confirmed.map(({ scope, version, polledAt }) => ({ scope, version, polledAt })),
});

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
  const evidence = evidenceOf(source);
  return {
    base,
    start: {
      version: source.version,
      fence,
      at,
      polledAt: evidence.polledAt,
      confirmed: evidence.confirmed.map((c) => [c.scope, c.version, c.polledAt]),
    },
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
  return answerUnder(ctx, audience, request, async (tx, { grant, source }) => {
    const at = ctx.now();
    const invalid = () => ({
      ok: false as const,
      refusal: refusal(ctx, audience, grant.id, { status: "invalid", reason: "token" }),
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
    return { ok: true, value: await buildPage(ctx, tx, grant, source, request, walk, at, budget) };
  });
}

async function buildPage(
  ctx: PublisherContext,
  tx: postgres.TransactionSql,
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
  const bodies = await namedBodies(tx, grant, source, request, spent);
  const full = () =>
    spent.rows >= budget.rows ||
    spent.items >= budget.items ||
    spent.bytes >= budget.bytes ||
    performance.now() >= deadline;

  const classes = classesOf(selection);
  let index = classes.indexOf(walk.cls);
  let after = walk.after;
  let { boundary, empty } = walk;
  while (index < classes.length) {
    const cls = classes[index] as RecordClass;
    const fence = walk.start.fence[cls] ?? 0;
    if (after === 0 && (walk.base?.empty ?? true) && (await provenApart(tx, cls, selection))) {
      intervals.push({ class: cls, after: 0, through: fence, mode: "whole", items: [] });
      index += 1;
      continue;
    }
    const scan = await scanRows(tx, {
      cls,
      selection,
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
      { cls, grant, source, scan, from: after, held },
      spent,
      budget,
      deadline,
    );
    withheld.push(...stated.withheld);
    intervals.push(...stated.intervals);
    if (stated.intervals.some((i) => i.items.length > 0 || i.renewals !== undefined)) empty = false;
    after = stated.through;
    if (after >= fence) {
      index += 1;
      after = 0;
    }
    if (full()) break;
  }
  // Told as changes, silence about a row says it is as it was: a grant that held some still may.
  if (since !== null && !since.empty) empty = false;

  const cls = classes[index];
  const page: CurrentPage = {
    type: "CurrentPage",
    protocol: PROTOCOL_VERSION,
    origin: ctx.origin,
    audience: grant.audience,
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
    ...(bodies === undefined ? {} : { bodies }),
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
            evidence: {
              polledAt: walk.start.polledAt,
              confirmed: walk.start.confirmed.map(([scope, version, polledAt]) => ({
                scope: scope as Evidence["confirmed"][number]["scope"],
                version,
                polledAt,
              })),
            },
          },
        }
      : {
          next: sealToken(ctx.key, "next", bindingOf(grant), {
            walk: request.walk,
            page: request.page + 1,
            base: walk.base,
            start: walk.start,
            class: cls,
            after,
            boundary,
            empty,
          }),
        }),
  };
  return { page, withheld, examined: spent.rows };
}

/** The records asked for by position that are in the grant now. */
async function namedBodies(
  tx: postgres.TransactionSql,
  grant: GrantRow,
  source: PublishedSource,
  request: CurrentRequest,
  spent: { items: number; bytes: number },
): Promise<CurrentPage["bodies"]> {
  if (request.bodies === undefined) return undefined;
  const bodies: NonNullable<CurrentPage["bodies"]> = [];
  for (const { class: cls, at } of request.bodies) {
    if (grant.selection.coverage[cls] === undefined) continue;
    const rows = await loadRows(tx, cls, source.id, at);
    for (const [position, { version, record }] of rows) {
      const shown = projectRecord(record, grant.selection, {
        federateExtras: source.extrasFederate,
      });
      if (shown === undefined) continue;
      const size = bytesOf(shown);
      if (spent.bytes + size > PAGE_MAX_BODY_BYTES) continue;
      spent.bytes += size;
      spent.items += 1;
      bodies.push({ class: cls, at: position, version, record: shown as never });
    }
  }
  return bodies;
}

interface Stated {
  intervals: Interval[];
  /** Everything up to here is stated. */
  through: number;
  withheld: OversizeRecord[];
}

/**
 * Turns a scan into intervals, reading the records it needs a few at a time
 * until the page is full. An interval then ends just before the first record
 * left out, so nothing between is skipped and nothing is read twice.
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
  }: {
    cls: RecordClass;
    grant: GrantRow;
    source: PublishedSource;
    scan: Scan;
    /** The position the scan began after. */
    from: number;
    /** The last position the subscriber can have been told of. */
    held: number;
  },
  spent: { items: number; bytes: number },
  budget: PageBudget,
  deadline: number,
): Promise<Stated> {
  const withheld: OversizeRecord[] = [];
  const items = new Map<number, Interval["items"][number]>();
  /** Rows the scan took for members whose record, read whole, is not: their positions ended. */
  const refused = new Set<number>();
  const wanted = scan.rows.filter((row) => row.say === "body");
  let through = scan.through;
  cut: for (let i = 0; i < wanted.length; i += LOAD_ROWS) {
    const batch = wanted.slice(i, i + LOAD_ROWS);
    if (i > 0 && performance.now() >= deadline) {
      through = (batch[0] as ScannedRow).at - 1;
      break;
    }
    const rows = await loadRows(
      tx,
      cls,
      source.id,
      batch.map((row) => row.at),
    );
    for (const { at } of batch) {
      const row = rows.get(at);
      const shown =
        row === undefined
          ? undefined
          : projectRecord(row.record, grant.selection, { federateExtras: source.extrasFederate });
      if (row === undefined || shown === undefined) {
        refused.add(at);
        continue;
      }
      const size = bytesOf(shown);
      if (size > budget.bytes) {
        withheld.push({ recordClass: cls, recordId: shown.id, bytes: size });
        refused.add(at);
        continue;
      }
      if (spent.items >= budget.items || spent.bytes + size > budget.bytes) {
        through = at - 1;
        break cut;
      }
      spent.items += 1;
      spent.bytes += size;
      items.set(at, { at, version: row.version, record: shown as never });
    }
  }

  const intervals: Interval[] = [];
  let after = from;
  const units =
    scan.units.length > 0 ? scan.units : [{ unit: 0, through: scan.through, whole: true }];
  for (const [i, unit] of units.entries()) {
    if (after >= through) break;
    const last = i === units.length - 1 ? scan.through : unit.through;
    const end = Math.min(last, through);
    const open = intervals.at(-1);
    const mode = unit.whole ? "whole" : "changes";
    if (open?.mode === mode) open.through = end;
    else intervals.push({ class: cls, after, through: end, mode, items: [] });
    after = end;
  }
  let current = 0;
  const intervalOf = (at: number): Interval | undefined => {
    while ((intervals[current]?.through ?? at) < at) current += 1;
    return intervals[current];
  };
  for (const row of scan.rows) {
    if (row.at > through) break;
    const interval = intervalOf(row.at);
    if (interval === undefined) break;
    const item = items.get(row.at);
    if (item !== undefined) interval.items.push(item);
    else if (interval.mode === "whole") continue;
    else if (row.say === "end" || refused.has(row.at)) {
      if (row.at > held) continue;
      interval.ends ??= [];
      interval.ends.push(row.at);
    } else if (row.say === "renewal") {
      interval.renewals ??= [];
      const group = interval.renewals.find((g) => g.expiresAt === row.expiresAt);
      if (group === undefined) interval.renewals.push({ expiresAt: row.expiresAt, at: [row.at] });
      else group.at.push(row.at);
    }
  }
  return { intervals, through: Math.max(through, from), withheld };
}
