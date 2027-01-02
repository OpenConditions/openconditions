import {
  type AnsweredRequest,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  type PlanContext,
  type PlanDecision,
} from "@openconditions/ingest-framework/importer";
import type { HazardsReaderFeed } from "../feed-schema.js";
import {
  type GeonetSolution,
  geonetAddSolution,
  geonetDraft,
  geonetFeatures,
  geonetRevision,
  geonetSolutions,
} from "../formats/geonet.js";
import { isRecord } from "../records.js";
import { GEONET_COVERAGE_MS, GEONET_MAX_EVENTS, GEONET_OVERLAP_MS } from "./operations.js";

/** The representation of {@link Revisions} this reader writes and reads. */
export const GEONET_STATE_VERSION = 1;

type Rec = Record<string, unknown>;

/** The newest revision of each event of the coverage, which no older answer may undo. */
type Revisions = Record<string, { feature?: Rec; solution?: GeonetSolution }>;

const DAY_MS = 24 * 3600_000;
/** The narrowest interval worth halving. */
const LEAST_WINDOW_MS = 60_000;
/**
 * The events whose three answers are asked for together: the answers of one
 * event are compared, so they may not lie far apart.
 */
const GROUP = 8;

interface Window {
  start: number;
  end: number;
  updated?: string;
}

/** Where a plan stands. */
interface Progress {
  events: string[];
  /** The intervals still to read, the next one first. */
  windows: Window[];
  /** The events whose detail is still to read. */
  pending: string[];
  /** The details of the group under way, by event. */
  group: Record<string, Rec>;
}

const properties = (feature: Rec | undefined): Rec => {
  const held = feature?.["properties"];
  return isRecord(held) ? held : {};
};
const itemOf = ({ arguments: asked }: AnsweredRequest): string => String(asked["item"]);
const bodyOf = ({ body }: AnsweredRequest): Buffer => {
  if (body === undefined) throw new Error("GeoNet missing body");
  return body;
};

const revisionsOf = ({ state }: ParseContext): Revisions =>
  state === undefined ? {} : (JSON.parse(Buffer.from(state.data).toString("utf8")) as Revisions);

/** The earlier revisions still to follow: of what is published, and of what the coverage reaches. */
function followed(ctx: ParseContext): Revisions {
  const retained = new Set(ctx.retained);
  const until = Date.parse(ctx.fetchedAt);
  return Object.fromEntries(
    Object.entries(revisionsOf(ctx)).filter(([id, prior]) => {
      const origin = prior.solution?.time ?? properties(prior.feature)["time"];
      return (
        retained.has(id) || (origin && Date.parse(String(origin)) + GEONET_COVERAGE_MS > until)
      );
    }),
  );
}

/** Adds events, up to the most one poll may follow. */
function follow(events: readonly string[], more: Iterable<string>): string[] {
  const all = new Set([...events, ...more]);
  if (all.size > GEONET_MAX_EVENTS) throw new Error("GeoNet event budget exhausted");
  return [...all];
}

/** The whole coverage day by day, and what changed since the last poll wherever it lies. */
function windowsOf(ctx: ParseContext): Window[] {
  const until = Date.parse(ctx.fetchedAt);
  const from = until - GEONET_COVERAGE_MS;
  if (!Number.isFinite(from)) throw new Error("Invalid GeoNet acquisition time");
  const windows: Window[] = [];
  for (let start = from; start < until; start += DAY_MS) {
    windows.push({ start: start - GEONET_OVERLAP_MS, end: Math.min(until, start + DAY_MS) });
  }
  if (ctx.state !== undefined) {
    windows.push({
      start: from - GEONET_OVERLAP_MS,
      end: until,
      updated: new Date(Date.parse(ctx.state.asOf) - GEONET_OVERLAP_MS).toISOString(),
    });
  }
  return windows;
}

/** An interval holding more than one answer may, as two that overlap. */
function halved({ start, end, ...rest }: Window): Window[] {
  if (end - start <= LEAST_WINDOW_MS)
    throw new Error("GeoNet minimum partition still exceeds service cap");
  const middle = Math.floor((start + end) / 2);
  return [
    { start, end: middle, ...rest },
    { start: middle - 1000, end, ...rest },
  ];
}

/** An event's detail; undefined for a collection without one. */
function detailOf(answer: AnsweredRequest): Rec | undefined {
  if (answer.status !== 200) throw new Error("GeoNet detail incomplete");
  const features = geonetFeatures(bodyOf(answer));
  const [feature] = features;
  if (feature === undefined) return undefined;
  if (features.length !== 1 || properties(feature)["publicID"] !== itemOf(answer))
    throw new Error("GeoNet detail identity mismatch");
  return feature;
}

/** The newest of an event's detail, its history and what an earlier poll read. */
function currentOf(
  detail: Rec,
  history: AnsweredRequest,
  prior: Rec | undefined,
  at: string,
  exact: GeonetSolution | "pending" | undefined,
): Rec {
  if (![200, 204].includes(history.status)) throw new Error("GeoNet history incomplete");
  const revisions = history.status === 204 ? [] : geonetFeatures(bodyOf(history));
  if (revisions.some((f) => properties(f)["publicID"] !== itemOf(history)))
    throw new Error("GeoNet history identity mismatch");
  const current = geonetRevision(detail, revisions, at, { prior, exact });
  const clock = properties(detail)["modificationTime"];
  const held = properties(prior)["modificationTime"];
  if (
    clock &&
    held &&
    String(clock) !== String(held) &&
    Date.parse(String(clock)) < Date.parse(String(held))
  )
    throw new Error("Stale GeoNet durable revision");
  return current;
}

/** The one event an exact request names; undefined where the service holds none, or has not classified it. */
function solutionOf(answer: AnsweredRequest): GeonetSolution | undefined {
  if (answer.status === 204) return undefined;
  if (answer.status !== 200) throw new Error("GeoNet exact-event incomplete");
  const selected = geonetSolutions(bodyOf(answer));
  const [solution] = selected;
  if (selected.length !== 1 || solution?.id !== itemOf(answer))
    throw new Error("GeoNet exact-event mismatch");
  return solution.type === undefined ? undefined : solution;
}

/**
 * The list of recent events, then every interval of the coverage, halved where
 * it holds too many, then each event found: its detail, the revisions before
 * it, and its solution.
 */
export function planGeonet(
  _feed: HazardsReaderFeed,
  answers: readonly AnsweredRequest[],
  ctx: PlanContext,
): PlanDecision {
  const progress = ctx.progress as Progress | undefined;
  if (progress === undefined) {
    return {
      operations: [{ operation: "recent", arguments: {} }],
      progress: {
        events: follow(ctx.retained ?? [], Object.keys(followed(ctx))),
        windows: windowsOf(ctx),
        pending: [],
        group: {},
      } satisfies Progress,
    };
  }
  const asked = answers[0]?.operation;
  const each = (operation: string, items: readonly string[]): PlanDecision => ({
    operations: items.map((item) => ({ operation, arguments: { item } })),
    progress,
  });
  if (asked === "recent" || asked === "window") {
    for (const answer of answers) {
      if (asked === "recent") {
        if (answer.status !== 200) throw new Error("GeoNet discovery did not answer");
        progress.events = follow(
          progress.events,
          geonetFeatures(bodyOf(answer)).map((f) => String(properties(f)["publicID"])),
        );
        continue;
      }
      const [read, ...rest] = progress.windows;
      if (read === undefined) throw new Error("GeoNet answered no window it was asked");
      progress.windows = answer.status === 413 ? [...halved(read), ...rest] : rest;
      if (answer.status === 200) {
        progress.events = follow(
          progress.events,
          geonetSolutions(bodyOf(answer)).map((solution) => solution.id),
        );
      } else if (![204, 413].includes(answer.status)) {
        throw new Error("GeoNet incomplete partition");
      }
    }
    const [next] = progress.windows;
    if (next !== undefined) {
      const { start, end, updated } = next;
      return {
        operations: [
          {
            operation: "window",
            arguments: {
              start: new Date(start).toISOString(),
              end: new Date(end).toISOString(),
              ...(updated === undefined ? {} : { updated }),
            },
          },
        ],
        progress,
      };
    }
    progress.pending = [...progress.events].sort();
  } else if (asked === "detail") {
    progress.group = Object.fromEntries(
      answers.flatMap((answer) => {
        const detail = answer.status === 204 ? undefined : detailOf(answer);
        return detail === undefined ? [] : [[itemOf(answer), detail]];
      }),
    );
    const found = Object.keys(progress.group);
    if (found.length > 0) return each("history", found);
  } else if (asked === "history") {
    const previous = revisionsOf(ctx);
    const standing = answers.flatMap((answer) => {
      const id = itemOf(answer);
      const detail = progress.group[id];
      if (detail === undefined) throw new Error("GeoNet history of no detail");
      const current = currentOf(detail, answer, previous[id]?.feature, answer.fetchedAt, "pending");
      return properties(current)["quality"] === "deleted" ? [] : [id];
    });
    if (standing.length > 0) return each("solution", standing);
  } else {
    for (const answer of answers) solutionOf(answer);
  }
  if (progress.pending.length === 0) return { finish: true };
  progress.group = {};
  return each("detail", progress.pending.splice(0, GROUP));
}

/** The answers of a plan, reconciled with the revisions of the polls before it. */
export function parseGeonet(
  feed: HazardsReaderFeed,
  _payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const at = ctx.fetchedAt;
  const until = Date.parse(at);
  const retained = new Set(ctx.retained);
  const { answers } = ctx;
  if (answers === undefined)
    throw new Error("GeoNet requires reconciled acquisition, not recent-list publication");
  const byItem = (operation: string) =>
    new Map(answers.flatMap((a) => (a.operation === operation ? [[itemOf(a), a] as const] : [])));
  const revisions = followed(ctx);
  const candidates = new Map<string, GeonetSolution[]>();
  const solutions = new Map<string, GeonetSolution>();
  // An answer's own instant: a poll asks for minutes, and what is revised meanwhile is no error.
  const add = (solution: GeonetSolution, answeredAt: string) =>
    solutions.set(solution.id, geonetAddSolution(candidates, solution, answeredAt));
  for (const { solution } of Object.values(revisions)) if (solution) add(solution, at);
  const listed = new Set<string>();
  for (const answer of answers) {
    if (answer.operation !== "window" || answer.status !== 200) continue;
    for (const solution of geonetSolutions(bodyOf(answer))) {
      if (solution.type !== undefined) add(solution, answer.fetchedAt);
      listed.add(solution.id);
    }
  }
  const previous = revisionsOf(ctx);
  const histories = byItem("history");
  const exact = byItem("solution");
  const out = emptyParseOutput();
  const ended: string[] = [];
  for (const [id, answer] of byItem("detail")) {
    if (answer.status === 204) {
      const solution = solutions.get(id);
      if (solution) revisions[id] = { ...revisions[id], solution };
      // One only an earlier poll read as something else ended then.
      if (solution && solution.type !== "earthquake" && listed.has(id)) ended.push(id);
      continue;
    }
    const detail = detailOf(answer);
    if (detail === undefined) continue;
    const history = histories.get(id);
    if (history === undefined) throw new Error("GeoNet history incomplete");
    const found = exact.get(id);
    const preferred = found && solutionOf(found);
    const current = currentOf(detail, history, previous[id]?.feature, history.fetchedAt, preferred);
    // Exact-id enrichment also catches revisions whose origin crossed the window boundary.
    if (properties(current)["quality"] !== "deleted") {
      if (found === undefined) throw new Error("GeoNet exact-event incomplete");
      if (preferred) add(preferred, found.fetchedAt);
    }
    const solution = solutions.get(id);
    revisions[id] = { feature: current, ...(solution ? { solution } : {}) };
    const draft = geonetDraft(feed, current, solution, at);
    if (!draft) ended.push(id);
    else if (
      retained.has(id) ||
      Date.parse(String((draft["freshness"] as Rec)["expiresAt"])) > until
    )
      out.situations.push(draft);
  }
  return {
    ...out,
    ended,
    situationsComplete: false,
    state: { version: GEONET_STATE_VERSION, data: Buffer.from(JSON.stringify(revisions)) },
  };
}
