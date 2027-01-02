import {
  type AnsweredRequest,
  countSkipped,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  type PlanContext,
  type PlanDecision,
} from "@openconditions/ingest-framework/importer";
import type { HazardsReaderFeed } from "../feed-schema.js";
import {
  type GeonetLine,
  type GeonetSolution,
  geonetAddSolution,
  geonetDraft,
  geonetFeatures,
  geonetLines,
  geonetRecent,
  geonetRevision,
  geonetSameReport,
  geonetSolutions,
} from "../formats/geonet.js";
import { isRecord } from "../records.js";
import {
  GEONET_COVERAGE_MS,
  GEONET_MAX_EVENTS,
  GEONET_MAX_READS,
  GEONET_OVERLAP_MS,
  GEONET_READ_BYTES,
  GEONET_ROOM,
} from "./operations.js";

/** The representation of {@link Held} this reader writes and reads. */
export const GEONET_STATE_VERSION = 1;

type Rec = Record<string, unknown>;

/** The newest GeoNet said of one event, which no older answer may undo. */
interface Revision {
  feature?: Rec;
  solution?: GeonetSolution;
  /** The line the catalogue's list had of it when it was asked for. */
  line?: string;
  /** From when it is asked for though no list tells of a change. */
  again?: string;
}

/** What one poll leaves to the next. */
interface Held {
  /** The revision of each event followed. */
  events: Record<string, Revision>;
  /** The magnitude below which earthquakes are left out, while there are too many. */
  floor?: number;
}

/** What the lists of one poll say, by event. */
interface Lists {
  recent: Record<string, Rec>;
  lines: Record<string, GeonetLine>;
  /** Those changed since the last poll. */
  updated: string[];
  /** Whether the lines are those of the whole coverage, so that one missing tells something. */
  covered?: true;
  /** Whether the catalogue answered with something that is no list. */
  unreadable?: true;
}

const DAY_MS = 24 * 3600_000;
/**
 * The events whose three answers are asked for together: the answers of one
 * event are compared, so they may not lie far apart.
 */
const GROUP = 8;
/** How long an event is left alone that the lists do not settle. */
const AGAIN_MS = 3600_000;

/**
 * The unsettled events a poll puts up with whatever else it reads. GeoNet has a new revision
 * in one of its systems some minutes before the other, and then the answers of one event do
 * not fit together. Where most do not, something else is wrong.
 */
const UNSETTLED = 2;

/** Where a plan stands. */
interface Progress {
  lists: Lists;
  /** The events still to ask for, the next one first. */
  pending: string[];
  /** The details of the group under way, by event. */
  group: Record<string, Rec>;
  /** The events of the group without one. */
  without: string[];
  /** The bytes read of events so far. */
  bytes: number;
  lacks?: string;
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

const heldOf = ({ state }: ParseContext): Held =>
  state === undefined
    ? { events: {} }
    : (JSON.parse(Buffer.from(state.data).toString("utf8")) as Held);

const noLists = (): Lists => ({ recent: {}, lines: {}, updated: [] });

/** Adds what the recent list or one of the catalogue's says. An empty one is no news. */
function note(lists: Lists, answer: AnsweredRequest): void {
  if (answer.status === 204 && answer.operation === "window") return;
  if (answer.status !== 200) throw new Error("GeoNet discovery did not answer");
  if (answer.operation === "recent") {
    for (const feature of geonetRecent(bodyOf(answer)))
      lists.recent[String(properties(feature)["publicID"])] = feature;
    return;
  }
  const lines = geonetLines(bodyOf(answer));
  if (lines === undefined) lists.unreadable = true;
  if (lines?.length && answer.arguments["updated"] === undefined) lists.covered = true;
  for (const line of lines ?? []) {
    lists.lines[line.id] = line;
    if (answer.arguments["updated"] !== undefined) lists.updated.push(line.id);
  }
}

/** Whether an event was deleted or is no earthquake. */
const isOver = ({ feature, solution }: Revision): boolean =>
  properties(feature)["quality"] === "deleted" ||
  (solution !== undefined && solution.type !== "earthquake");

const magnitudeOf = ({ feature, solution }: Revision): unknown =>
  solution?.magnitude?.value ?? properties(feature)["magnitude"];

/** The earthquakes of a list. One without a type may be one. */
const isQuake = ({ type = "earthquake" }: GeonetLine): boolean => type === "earthquake";

/**
 * The magnitude below which earthquakes are left out. It rises once too many
 * are listed above it, and falls only as far as there is clear room: an event
 * left out does not come and go with every poll.
 */
function floorOf(floor: number | undefined, lines: readonly GeonetLine[]): number | undefined {
  const strongest = lines
    .filter(isQuake)
    .flatMap(({ magnitude }) => (magnitude === undefined ? [] : [magnitude]))
    .sort((a, b) => b - a);
  /** The lowest floor that leaves no more than `most`. */
  const leaving = (most: number) => {
    const next = strongest[most];
    return next === undefined ? undefined : Math.round(next * 10 + 1) / 10;
  };
  const [least, roomy] = [leaving(GEONET_MAX_EVENTS), leaving(GEONET_ROOM)];
  if (least !== undefined && (floor === undefined || least > floor)) return least;
  if (floor === undefined || (roomy !== undefined && roomy >= floor)) return floor;
  return roomy;
}

/** What a poll makes of its lists and the state before it. */
interface Survey {
  /** The events followed. */
  events: string[];
  /** Those of them to be asked for themselves. */
  due: Set<string>;
  floor: number | undefined;
  /** What is left out on purpose, for the status. */
  lacks: string | undefined;
}

function survey(ctx: ParseContext, lists: Lists): Survey {
  const { events: held, floor: before } = heldOf(ctx);
  const inForce = new Set(ctx.retained);
  const until = Date.parse(ctx.fetchedAt);
  const { covered = false } = lists;
  const lines = Object.values(lists.lines);
  const floor = covered ? floorOf(before, lines) : before;
  const shown = (time: unknown) =>
    time === undefined || Date.parse(String(time)) + GEONET_COVERAGE_MS > until;
  /** Weaker than the floor by all that is known of it, and nothing says that it ended. */
  const isLeftOut = (id: string): boolean => {
    const [line, prior] = [lists.lines[id], held[id]];
    const listed = line ? line.magnitude : properties(lists.recent[id])["magnitude"];
    const isWeak = (magnitude: unknown) =>
      floor !== undefined && typeof magnitude === "number" && magnitude < floor;
    if (!isWeak(listed) || (prior && !isWeak(magnitudeOf(prior)))) return false;
    return line ? isQuake(line) : !prior && !(covered && inForce.has(id));
  };
  const isDue = (id: string): boolean => {
    const [line, prior, header] = [lists.lines[id], held[id], lists.recent[id]];
    // Of a record in force alone, no answer at all tells nothing.
    if (prior === undefined) return covered || line !== undefined || header !== undefined;
    const isMissing = covered && line === undefined && !isOver(prior);
    return (
      lists.updated.includes(id) ||
      (header !== undefined &&
        prior.feature !== undefined &&
        !geonetSameReport(header, prior.feature)) ||
      (line !== undefined && line.text !== prior.line) ||
      // Once it was asked for, its line is forgotten, and then it waits for its time.
      (isMissing && (prior.line !== undefined || prior.again === undefined)) ||
      (prior.again !== undefined && Date.parse(prior.again) <= until)
    );
  };
  const followed = Object.entries(held).flatMap(([id, { feature, solution }]) =>
    inForce.has(id) || shown(solution?.time ?? properties(feature)["time"]) ? [id] : [],
  );
  const listed = [
    ...Object.entries(lists.recent).map(([id, f]) => ({ id, time: properties(f)["time"] })),
    ...lines,
  ].flatMap(({ id, time }) => (shown(time) ? [id] : []));
  const all = [...new Set([...inForce, ...followed, ...listed])].sort();
  const events = all.filter((id) => !isLeftOut(id));
  const quakes = lines.filter(({ time }) => shown(time)).filter(isQuake);
  const left = quakes.filter(({ id }) => isLeftOut(id)).length;
  const lacks: string[] = [];
  if (floor !== undefined && (left > 0 || !covered)) {
    const which = covered ? `${left} of ${quakes.length}` : "some";
    lacks.push(
      `${which} earthquakes of the last 72 hours are left out, all below magnitude ` +
        `${floor.toFixed(1)}, for there are too many to follow`,
    );
  }
  if (lists.unreadable) lacks.push("the catalogue's list of the last 72 hours could not be read");
  return {
    events,
    due: new Set(events.filter(isDue)),
    floor,
    lacks: lacks.join("; ") || undefined,
  };
}

/**
 * The events a poll asks for: the newest and strongest, a day counting as much
 * as one magnitude, and last what the catalogue has as something else. Up to
 * half of them are what changed of the records in force, which would otherwise
 * wait behind all that nobody has read yet.
 */
function readsOf(ctx: ParseContext, lists: Lists, due: ReadonlySet<string>): string[] {
  const { events: held } = heldOf(ctx);
  const rank = (id: string): number => {
    const [line, prior = {}] = [lists.lines[id], held[id]];
    const report = properties(lists.recent[id] ?? prior.feature);
    const time = line?.time ?? report["time"];
    if (time === undefined) return Number.MAX_VALUE;
    const magnitude = Number(line?.magnitude ?? report["magnitude"] ?? 0);
    const last = line !== undefined && !isQuake(line) ? 100 : 0;
    return magnitude + Date.parse(String(time)) / DAY_MS - last;
  };
  const ranked = [...due]
    .map((id) => ({ id, rank: rank(id) }))
    .sort((a, b) => b.rank - a.rank)
    .map(({ id }) => id);
  const inForce = new Set(ctx.retained);
  const changed = ranked.filter((id) => inForce.has(id)).slice(0, GEONET_MAX_READS / 2);
  return [...new Set([...changed, ...ranked])].slice(0, GEONET_MAX_READS);
}

/** The catalogue's list of the whole coverage, and of what changed in it since the last poll. */
function windowsOf(ctx: ParseContext) {
  const until = Date.parse(ctx.fetchedAt);
  if (!Number.isFinite(until)) throw new Error("Invalid GeoNet acquisition time");
  const coverage = {
    start: new Date(until - GEONET_COVERAGE_MS - GEONET_OVERLAP_MS).toISOString(),
    end: new Date(until).toISOString(),
  };
  const since = ctx.state && Date.parse(ctx.state.asOf) - GEONET_OVERLAP_MS;
  return [
    coverage,
    ...(since === undefined ? [] : [{ ...coverage, updated: new Date(since).toISOString() }]),
  ].map((args) => ({ operation: "window", arguments: args }));
}

/** Whether the catalogue's list has what its own answer about an event says, as far as it is rounded. */
function fits(
  { time, magnitude, type }: GeonetLine,
  solution: GeonetSolution | undefined,
): boolean {
  if (solution === undefined) return type !== "earthquake";
  const near = (a: number | undefined, b: number | undefined, by: number) =>
    a === undefined || b === undefined || Math.abs(a - b) <= by;
  return (
    near(time === undefined ? undefined : Date.parse(time), Date.parse(solution.time), 1000) &&
    near(magnitude, solution.magnitude?.value, 0.1 + 1e-9) &&
    (type === undefined || (type === "earthquake") === (solution.type === "earthquake"))
  );
}

/** What `read` gives, or why it gives nothing. */
function attempted<T>(read: () => T): { value?: T; error?: Error } {
  try {
    return { value: read() };
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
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
 * The list of recent events and the catalogue's, then each event these show to
 * be new or changed: its detail, the revisions before it, and its solution.
 * What is over the most one poll asks for is left to the next.
 */
export function planGeonet(
  _feed: HazardsReaderFeed,
  answers: readonly AnsweredRequest[],
  ctx: PlanContext,
): PlanDecision {
  const progress = ctx.progress as Progress | undefined;
  if (progress === undefined) {
    return {
      operations: [{ operation: "recent", arguments: {} }, ...windowsOf(ctx)],
      progress: {
        lists: noLists(),
        pending: [],
        group: {},
        without: [],
        bytes: 0,
      } satisfies Progress,
    };
  }
  const asked = answers[0]?.operation;
  const each = (operation: string, items: readonly string[]): PlanDecision => ({
    operations: items.map((item) => ({ operation, arguments: { item } })),
    progress,
  });
  if (asked === "recent") {
    for (const answer of answers) note(progress.lists, answer);
    const { due, lacks } = survey(ctx, progress.lists);
    progress.pending = readsOf(ctx, progress.lists, due);
    progress.lists = noLists();
    if (lacks !== undefined) progress.lacks = lacks;
  } else {
    progress.bytes += answers.reduce((sum, { body }) => sum + (body?.length ?? 0), 0);
    if (asked === "detail") {
      progress.group = {};
      progress.without = [];
      // One that cannot be read is asked for no further: the parser leaves it to the next poll.
      for (const answer of answers) {
        const id = itemOf(answer);
        const read = attempted(() => (answer.status === 204 ? undefined : detailOf(answer)));
        if (read.error !== undefined) continue;
        if (read.value === undefined) progress.without.push(id);
        else progress.group[id] = read.value;
      }
      const found = Object.keys(progress.group);
      if (found.length > 0) return each("history", found);
      if (progress.without.length > 0) return each("solution", progress.without);
    }
    if (asked === "history") {
      const { events: held } = heldOf(ctx);
      const standing = answers.flatMap((answer) => {
        const id = itemOf(answer);
        const detail = progress.group[id];
        if (detail === undefined) throw new Error("GeoNet history of no detail");
        const { value: current } = attempted(() =>
          currentOf(detail, answer, held[id]?.feature, answer.fetchedAt, "pending"),
        );
        return !current || properties(current)["quality"] === "deleted" ? [] : [id];
      });
      const items = [...standing, ...progress.without];
      if (items.length > 0) return each("solution", items);
    }
  }
  if (progress.pending.length === 0 || progress.bytes > GEONET_READ_BYTES)
    return { finish: true, ...(progress.lacks === undefined ? {} : { lacks: progress.lacks }) };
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
  const lists = noLists();
  for (const answer of answers)
    if (["recent", "window"].includes(answer.operation)) note(lists, answer);
  const { events, due, floor } = survey(ctx, lists);
  const { events: previous } = heldOf(ctx);
  const details = byItem("detail");
  const histories = byItem("history");
  const exact = byItem("solution");
  const later = new Date(until + AGAIN_MS).toISOString();
  const out = emptyParseOutput();
  const ended: string[] = [];
  const held: Held = { events: {}, ...(floor === undefined ? {} : { floor }) };
  const state = (id: string, feature: Rec, solution: GeonetSolution | undefined) => {
    const draft = geonetDraft(feed, feature, solution, at);
    if (!draft) ended.push(id);
    else if (
      retained.has(id) ||
      Date.parse(String((draft["freshness"] as Rec)["expiresAt"])) > until
    )
      out.situations.push(draft);
  };
  const settle = (
    id: string,
    answer: AnsweredRequest,
    prior: Revision | undefined,
    line: GeonetLine | undefined,
  ): void => {
    const found = exact.get(id);
    const preferred = found && solutionOf(found);
    // An answer's own instant: a poll asks for minutes, and what is revised meanwhile is no error.
    const candidates = new Map<string, GeonetSolution[]>();
    let solution = prior?.solution && geonetAddSolution(candidates, prior.solution, at);
    if (found && preferred) solution = geonetAddSolution(candidates, preferred, found.fetchedAt);
    const detail = answer.status === 200 ? detailOf(answer) : undefined;
    const read = {
      ...(solution ? { solution } : {}),
      ...(line ? { line: line.text } : {}),
    };
    if (detail === undefined) {
      if (preferred && solution && isOver({ solution })) {
        ended.push(id);
        held.events[id] = { ...(prior?.feature ? { feature: prior.feature } : {}), ...read };
      } else if (prior) {
        // A solution without its report would be half of another revision.
        const { line: _, ...known } = prior;
        held.events[id] = line ? { ...prior, again: at } : { ...known, again: later };
      }
      return;
    }
    const history = histories.get(id);
    if (history === undefined) throw new Error("GeoNet history incomplete");
    const feature = currentOf(detail, history, prior?.feature, history.fetchedAt, preferred);
    if (found === undefined && properties(feature)["quality"] !== "deleted")
      throw new Error("GeoNet exact-event incomplete");
    const now = { feature, ...read };
    const fitting = isOver(now) || (line ? fits(line, solution) : !lists.covered);
    held.events[id] = fitting ? now : { ...now, again: later };
    state(id, feature, solution);
  };
  const unsettled: Error[] = [];
  for (const id of new Set([...events, ...details.keys()])) {
    const prior = previous[id];
    const line = lists.lines[id];
    const answer = details.get(id);
    if (answer === undefined) {
      if (prior === undefined) continue;
      held.events[id] = due.has(id) ? { ...prior, again: at } : prior;
      // Said again only where a list of this very poll has it as it was read.
      if (!due.has(id) && line && prior.feature && !isOver(prior))
        state(id, prior.feature, prior.solution);
      continue;
    }
    const { error } = attempted(() => settle(id, answer, prior, line));
    if (error === undefined) continue;
    unsettled.push(error);
    // What is known of it stands, and the next poll asks again.
    delete held.events[id];
    if (prior) held.events[id] = { ...prior, again: at };
  }
  countSkipped(feed.id, "malformed", unsettled.length);
  if (unsettled.length > UNSETTLED && unsettled.length * 2 > details.size) {
    const [first] = unsettled;
    throw new Error(
      `GeoNet: ${unsettled.length} of ${details.size} events cannot be read: ${first?.message}`,
      { cause: first },
    );
  }
  return {
    ...out,
    ended,
    situationsComplete: false,
    state: { version: GEONET_STATE_VERSION, data: Buffer.from(JSON.stringify(held)) },
  };
}
