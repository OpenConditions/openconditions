import { coreLog, type Scope } from "@openconditions/core";
import {
  type Catalog,
  type CatalogFeed,
  cellCount,
  cellsCovering,
} from "@openconditions/ingest-framework";
import type { KindClass, Registry } from "@openconditions/model";
import { readSourceStandings } from "@openconditions/storage";
import type postgres from "postgres";
import { isPermitted } from "../acquisition/permit.js";
import type { CredentialGap } from "../credentials/source.js";
import { slotOf } from "../domains.js";
import type { InFlight } from "../shutdown.js";
import { type DemandBudget, SearchBudget } from "./budget.js";
import { type CellInterest, type CellOutcome, type FetchCellDeps, wantCell } from "./fetch-cell.js";
import { cellState, readLedger } from "./ledger.js";

type BBox = [number, number, number, number];

/**
 * Why an on-demand source did not answer a read in full: the area has more cells
 * than one read may ask for (a smaller one helps), a request limit of it, of the
 * caller or of the instance is spent (time helps), its fetch `failed`, the read did not wait long enough
 * (`deadline`), this process may not ask the publisher now (`unavailable`), a
 * credential is missing (`missing_configuration`), or its answer itself falls
 * short, now and on every read until it expires: the publisher cut it
 * (`capped`) or some of its records could not be used (`partial`).
 */
type OnDemandShortfall =
  | "too_many_cells"
  | "limited"
  | "failed"
  | "deadline"
  | "unavailable"
  | "missing_configuration"
  | "capped"
  | "partial";

/**
 * What would help a shortfall, where anything a reader can do does: ask for a
 * `smaller_area`, `wait` before asking again, just `retry`, or have the `operator`
 * set up what is missing. An answer its publisher cut, or wrote partly unusable,
 * is the same however it is asked for.
 */
type ReaderAction = "smaller_area" | "wait" | "retry" | "operator";

const ACTIONS: Readonly<Partial<Record<OnDemandShortfall, ReaderAction>>> = {
  too_many_cells: "smaller_area",
  limited: "wait",
  failed: "wait",
  unavailable: "wait",
  deadline: "retry",
  missing_configuration: "operator",
};

interface SourceCoverage {
  id: string;
  complete: boolean;
  reason?: OnDemandShortfall;
  action?: ReaderAction;
  /** The seconds to wait, where they are known. */
  retryAfterSec?: number;
  /** The publisher answered, and has nothing in the read's area. */
  empty?: true;
  /** What the source answered for part of the area before has expired and was not renewed. */
  stale?: true;
}

/** Which on-demand sources a read's area was complete for. */
export interface OnDemandCoverage {
  /**
   * True when any source that could answer was not complete; a source missing
   * its configuration is listed in `sources` with its reason but never makes
   * the read partial.
   */
  partial: boolean;
  sources: SourceCoverage[];
}

/** What a read asks for: the area, the class it lists, and the kinds, properties or domain it filters by. */
export interface ReadThroughQuery {
  bbox: BBox;
  /** The class of the records the read lists. */
  class: "feature" | "offer" | "observation";
  kinds?: readonly string[];
  properties?: readonly string[];
  domain?: string;
  /** Only these sources, when the read names any. */
  sources?: readonly string[];
  /** The instant the read is for; one in the past reads storage only. */
  at?: Date;
  /** Who the read is for: a public read never fetches a restricted source. */
  scope: Scope;
}

export interface ReadThroughDeps extends FetchCellDeps {
  /** Why sources, by id, have no credentials to go by now. */
  readonly unprovided?: ReadonlyMap<string, CredentialGap>;
  /** How long the read waits for its fetches before it answers from storage. */
  deadlineMs: number;
  /** The most requests the whole read may cause; default {@link MAX_REQUESTS_PER_READ}. */
  maxRequests?: number;
  /** What every read of the process shares, and who this one is for; absent, each read is alone. */
  demand?: { budget: DemandBudget; caller?: string };
  /** Tracks each cell fetch, so shutdown waits for one the read left running. */
  inFlight?: Pick<InFlight, "track">;
}

/** The default of `OPENCONDITIONS_ON_DEMAND_DEADLINE_MS`. */
const DEFAULT_DEADLINE_MS = 3000;

/** `OPENCONDITIONS_ON_DEMAND_DEADLINE_MS`, a positive integer; unset, blank or invalid is the default. */
export function onDemandDeadlineMsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["OPENCONDITIONS_ON_DEMAND_DEADLINE_MS"];
  if (raw == null || raw.trim() === "") return DEFAULT_DEADLINE_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_DEADLINE_MS;
}

/** Whether the query's interval `[a0, a1]` meets the source's `[b0, b1]`: overlaps it, or a point query lies on it. */
function meets(a0: number, a1: number, b0: number, b1: number): boolean {
  return a0 === a1 ? a0 >= b0 && a0 <= b1 : a0 < b1 && a1 > b0;
}

/** The part of the query's area inside the source's coverage, or undefined when they do not meet. */
function clip(query: BBox, coverage: BBox): BBox | undefined {
  const [w, s, e, n] = query;
  const [cw, cs, ce, cn] = coverage;
  if (!meets(w, e, cw, ce) || !meets(s, n, cs, cn)) return undefined;
  return [Math.max(w, cw), Math.max(s, cs), Math.min(e, ce), Math.min(n, cn)];
}

/** The registry classes of the kinds a read of each class lists. */
const LISTED_KIND_CLASSES = {
  feature: ["feature", "component"],
  offer: ["offer"],
  observation: [],
} as const satisfies Record<ReadThroughQuery["class"], readonly KindClass[]>;

/**
 * Whether an on-demand source answers what a read filters by. Only what the
 * source's format produces of the read's class counts: the kinds of the
 * records it lists (feature and component kinds for a feature read, offer
 * kinds for an offer read) and, for a reading read, the properties. Every
 * filter the read names must match, as the reader applies them all: one of
 * its kinds or properties is one of those, and its domain is the registry
 * domain of one of them. A read naming none of them fetches nothing.
 */
function answers(feed: CatalogFeed, q: ReadThroughQuery, registry: Registry): boolean {
  const produces = slotOf(feed).produces;
  if (produces === undefined) return false;
  if (q.kinds === undefined && q.properties === undefined && q.domain === undefined) return false;
  const listed = LISTED_KIND_CLASSES[q.class].flatMap((cls) => registry.kinds(cls));
  const kinds = listed.filter((e) => produces.kinds.includes(e.code));
  const properties = q.class === "observation" ? produces.properties : [];
  if (q.kinds !== undefined && !q.kinds.some((k) => kinds.some((e) => e.code === k))) return false;
  if (q.properties !== undefined && !q.properties.some((p) => properties.includes(p))) {
    return false;
  }
  if (q.domain !== undefined) {
    const inDomain =
      kinds.some((e) => e.domain === q.domain) ||
      properties.some((p) => registry.property(p)?.domain === q.domain);
    if (!inDomain) return false;
  }
  return true;
}

/** One cell of a read: what is stored for it, or the fetch the read waits for. */
interface CellRead {
  outcome?: CellOutcome;
  /** It was answered before, and that answer no longer holds. */
  answeredBefore: boolean;
  waitSec?: number;
  interest?: CellInterest;
}

/** What one source's part of a read came to: its report now, or its cells. */
type Plan = { id: string; report: OnDemandShortfall } | { id: string; cells: CellRead[] };

/**
 * Brings the on-demand sources a bbox read touches up to date before it is
 * answered from storage. A source takes part when the operator approved it, it
 * is visible in
 * the read's scope (a public read leaves a restricted source out, even one
 * it names: the reader withholds its records, so fetching them would spend
 * its quota for nothing and coverage would name it), among the read's
 * `sources` if it names any, its `coverage.bbox` meets the read's area and
 * it produces records of the read's class that the read asks for (see
 * `answers`); with none, or for a
 * read of a past instant, the answer is undefined and nothing is fetched.
 * For each:
 * - a source whose credentials are missing is not fetched
 *   (`missing_configuration`); it is listed with that reason but does not make
 *   the read `partial`, since waiting or a smaller area never helps it;
 * - an area inside its coverage of more grid cells than
 *   `onDemand.maxCellsPerRead` fetches none (`too_many_cells`), counted
 *   before any cell is built or the ledger read;
 * - otherwise the cells are read from the ledger, and every stale cell not
 *   backing off from a failure is wanted (`wantCell`), in id order. The read
 *   has one budget of requests for all its sources: the cells past it are
 *   `too_many_cells` as well, and past the source's own tokens `limited`.
 * The read waits up to `deadlineMs`. A fetch whose request is under way then goes
 * on and writes when it lands; one that has not begun is dropped unless another
 * read waits for it. Its source is reported `deadline`, as is a source
 * whose cell another process is fetching. What a stored answer lacks is
 * reported with it for as long as it is served. No upstream or
 * fetch error fails the read: each is logged and reported here.
 */
export async function readThrough(
  sql: postgres.Sql,
  catalog: Pick<Catalog, "feeds">,
  q: ReadThroughQuery,
  deps: ReadThroughDeps,
): Promise<OnDemandCoverage | undefined> {
  const now = deps.now();
  // What a source said in the past is not fetched now.
  if (q.at !== undefined && q.at < now) return undefined;
  const candidates = catalog.feeds.flatMap((feed) => {
    if (feed.accessMode !== "on_demand" || feed.onDemand === undefined || feed.disabled) return [];
    if (!isPermitted(feed)) return [];
    if (q.sources !== undefined && !q.sources.includes(feed.id)) return [];
    const bbox = feed.coverage.bbox;
    const area = bbox && clip(q.bbox, bbox);
    if (!bbox || area === undefined || !answers(feed, q, deps.registry)) return [];
    return [{ feed, area, within: bbox, onDemand: feed.onDemand }];
  });
  if (candidates.length === 0) return undefined;

  // One deadline for planning and fetching. A late ledger must not start new
  // work after the response, but already-started fetches can still publish.
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), deps.deadlineMs);
    timer.unref();
  });
  const track = <T>(work: Promise<T>) => deps.inFlight?.track(work) ?? work;
  const budget =
    deps.demand?.budget.forRead(deps.demand.caller, deps.maxRequests) ??
    new SearchBudget(deps.maxRequests);
  let plans: Plan[];
  try {
    const sources =
      q.scope === "operator"
        ? candidates
        : await publicSources(sql, candidates, (work) => Promise.race([track(work), deadline]));
    if (sources.length === 0) return undefined;
    plans = await Promise.all(
      sources.map(async ({ feed, area, within, onDemand }): Promise<Plan> => {
        const id = feed.id;
        if (deps.unprovided?.has(id)) return { id, report: "missing_configuration" };
        if (cellCount(area, onDemand.cellDeg, within) > onDemand.maxCellsPerRead) {
          return { id, report: "too_many_cells" };
        }
        try {
          const cells = cellsCovering(area, onDemand.cellDeg, within).sort((a, b) =>
            a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
          );
          const reading = readLedger(
            sql,
            id,
            cells.map((c) => c.id),
          );
          const ledger = await Promise.race([track(reading), deadline]);
          if (!ledger) return { id, report: "deadline" };
          return {
            id,
            cells: cells.map((cell): CellRead => {
              const entry = ledger.get(cell.id);
              const state = cellState(entry, now);
              if (state === "fresh" && entry?.answer) {
                return { outcome: entry.answer, answeredBefore: false };
              }
              const read: CellRead = { answeredBefore: entry?.answer != null };
              if (state === "backoff") {
                const waitMs = (entry?.retryAt?.getTime() ?? 0) - now.getTime();
                return { ...read, outcome: "failed", waitSec: Math.ceil(waitMs / 1000) };
              }
              const interest = wantCell(sql, feed, cell, deps, budget);
              read.interest = interest;
              if (interest.waitSec !== undefined) read.waitSec = interest.waitSec;
              void track(
                interest.outcome.then(
                  (outcome) => {
                    read.outcome = outcome;
                  },
                  (err: unknown) => {
                    coreLog.error(`[on-demand] ${id}: a cell's fetch failed`, err);
                    read.outcome = "failed";
                  },
                ),
              );
              return read;
            }),
          };
        } catch (err) {
          coreLog.error(`[on-demand] ${id}: read-through failed`, err);
          return { id, report: "failed" };
        }
      }),
    );

    const interests = plans.flatMap((p) =>
      "cells" in p ? p.cells.flatMap((c) => c.interest ?? []) : [],
    );
    const landed = Promise.allSettled(interests.map((i) => i.outcome));
    if (interests.length > 0) await Promise.race([landed, deadline]);
    // What has not begun by now is only fetched for a read that still waits.
    for (const interest of interests) interest.leave();
  } finally {
    clearTimeout(timer);
  }

  const reports = plans.map(
    (plan): SourceCoverage =>
      "report" in plan
        ? { id: plan.id, complete: false, ...shortfall(plan.report) }
        : coverageOf(plan.id, plan.cells),
  );
  // A source that cannot run for want of configuration will not answer however
  // long the client waits or far it zooms in, so it is listed but is no gap.
  const partial = reports.some((r) => !r.complete && r.reason !== "missing_configuration");
  return { partial, sources: reports };
}

/**
 * The sources a public read may ask: none the instance withholds from the public
 * now, which an operator can decide while the service runs. None at all when
 * that cannot be read in time.
 */
async function publicSources<T extends { feed: CatalogFeed }>(
  sql: postgres.Sql,
  sources: readonly T[],
  inTime: <R>(work: Promise<R>) => Promise<R | undefined>,
): Promise<T[]> {
  const open = sources.filter(({ feed }) => !feed.restricted);
  if (open.length === 0) return [];
  const standings = await inTime(
    readSourceStandings(
      sql,
      open.map(({ feed }) => feed.id),
    ),
  );
  if (standings === undefined) return [];
  return open.filter(({ feed }) => !standings.get(feed.id)?.withheld.includes("share"));
}

/** What a source's cells came to, the shortfall a reader can do most about first. */
const SHORTFALLS: readonly [OnDemandShortfall, (cell: CellRead) => boolean][] = [
  ["too_many_cells", (c) => c.outcome === "over_budget"],
  ["limited", (c) => c.outcome === "limited"],
  ["failed", (c) => c.outcome === "failed"],
  ["unavailable", (c) => c.outcome === "unavailable"],
  // Still running at the deadline, here or in another process.
  ["deadline", (c) => c.outcome === undefined || c.outcome === "busy"],
  ["capped", (c) => c.outcome === "capped"],
  ["partial", (c) => c.outcome === "partial"],
];

const shortfall = (reason: OnDemandShortfall): Pick<SourceCoverage, "reason" | "action"> => {
  const action = ACTIONS[reason];
  return { reason, ...(action === undefined ? {} : { action }) };
};

const ANSWERS: ReadonlySet<unknown> = new Set(["complete", "empty", "capped", "partial"]);

function coverageOf(id: string, cells: readonly CellRead[]): SourceCoverage {
  const reason = SHORTFALLS.find(([, falls]) => cells.some(falls))?.[0];
  const stale = cells.some((c) => c.answeredBefore && !ANSWERS.has(c.outcome));
  if (reason === undefined) {
    const empty = cells.length > 0 && cells.every((c) => c.outcome === "empty");
    return { id, complete: true, ...(empty ? { empty } : {}) };
  }
  const waits = cells.flatMap(({ waitSec }) => waitSec ?? []);
  return {
    id,
    complete: false,
    ...shortfall(reason),
    ...(ACTIONS[reason] === "wait" && waits.length > 0
      ? { retryAfterSec: Math.max(1, ...waits) }
      : {}),
    ...(stale ? { stale } : {}),
  };
}
