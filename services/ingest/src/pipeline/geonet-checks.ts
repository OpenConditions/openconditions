import { GEONET_COVERAGE_MS, GEONET_EVENT, GEONET_ROOM } from "@openconditions/hazards/descriptor";
import { instantMs } from "@openconditions/importer-contract";
import { jsonOf } from "@openconditions/ingest-framework";
import { z } from "zod";
import { assertClock, latestInstant } from "../importers/clocks.js";
import type { Answered } from "../importers/operations.js";
import { childOf, childrenOf, readXml, type XmlElement } from "./publisher-xml.js";
import type { TrustedChecks } from "./session.js";

/**
 * What GeoNet's polls are held to besides what every session is: the state holds
 * nothing of an event but what GeoNet said of it, forgets none that could come
 * back older, and takes none back to an older revision. An event is published
 * only with its detail, or as the poll before left it where a list of this one
 * has the very line it was read under. It is ended only where the state has it
 * deleted or as something other than an earthquake.
 */
export const geonetChecks: TrustedChecks = {
  before({ attempt, held }) {
    if (held && Date.parse(attempt.at) <= Date.parse(held.asOf)) {
      throw new Error("GeoNet stale acquisition time");
    }
  },
  check({ attempt: { at }, held, retained }, { state, output }, { answers }) {
    const { events: next, floor } = readState(state.data);
    const before: Kept = held === undefined ? { events: new Map() } : readState(held.data);
    const said = sayingsOf(answers);
    if (floor !== undefined && floor !== before.floor && said.lines.size <= GEONET_ROOM)
      throw new Error("GeoNet leaves out events though there are few");
    checkRevisions(before.events, next, { at: Date.parse(at), retained, said, floor });
    const detailed = new Set(
      answers.flatMap(({ request, status }) =>
        request.operation === "detail" && status === 200 ? [String(request.arguments["item"])] : [],
      ),
    );
    for (const draft of output.situations) {
      const id = String((draft["provenance"] as { recordId?: unknown }).recordId);
      const revision = next.get(id);
      const stands = () =>
        revision?.line !== undefined &&
        said.lines.has(revision.line) &&
        isSame(before.events.get(id), revision);
      if (revision?.feature === undefined || !(detailed.has(id) || stands()))
        throw new Error(`GeoNet ${id} is published without its detail`);
      if (isOver(revision)) throw new Error(`GeoNet ${id} is published though it has ended`);
    }
    for (const id of output.ended ?? []) {
      const revision = next.get(id);
      if (revision === undefined || !isOver(revision))
        throw new Error(`GeoNet ${id} is ended though nothing says so`);
    }
    const from = new Date(Date.parse(at) - GEONET_COVERAGE_MS).toISOString();
    return { coverage: { from, until: at, ...(floor === undefined ? {} : { above: floor }) } };
  },
};

const clock = z
  .string()
  .regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/)
  .refine((text) => instantMs(text) !== undefined);
const creation = z.strictObject({ created: clock.optional(), modified: clock.optional() });
const revisionSchema = z
  .strictObject({
    feature: z
      .looseObject({
        properties: z.looseObject({
          publicID: z.string(),
          quality: z.enum(["best", "automatic", "preliminary", "deleted"]),
          time: clock,
          modificationTime: clock.optional(),
          magnitude: z.number().nullish(),
        }),
      })
      .optional(),
    solution: z
      .looseObject({
        id: z.string(),
        type: z.string().min(1),
        time: clock,
        preferredOrigin: z.string().min(1),
        magnitude: z.looseObject({ value: z.number() }).optional(),
        clocks: z.strictObject({ event: creation, origin: creation, magnitude: creation }),
      })
      .optional(),
    line: z.string().optional(),
    again: clock.optional(),
  })
  .refine(({ feature, solution }) => feature !== undefined || solution !== undefined);
const stateSchema = z.strictObject({
  events: z.record(z.string().regex(new RegExp(`^(?:${GEONET_EVENT})$`)), z.unknown()),
  floor: z.number().optional(),
});

/**
 * The newest GeoNet said of one event: its GeoJSON, its preferred solution, or
 * both, the line its list had of it then, and from when it is asked for again.
 */
type Revision = z.infer<typeof revisionSchema>;
type Solution = NonNullable<Revision["solution"]>;
type Revisions = ReadonlyMap<string, Revision>;
/** What a state has of each event, and below which magnitude it leaves them out. */
interface Kept {
  events: Revisions;
  floor?: number | undefined;
}

/** A state as it is written, its shape checked. */
function readState(data: Uint8Array): Kept {
  const { events, floor } = stateSchema.parse(JSON.parse(Buffer.from(data).toString("utf8")));
  for (const [id, written] of Object.entries(events)) {
    const { feature, solution } = revisionSchema.parse(written);
    if ((feature?.properties.publicID ?? id) !== id || (solution?.id ?? id) !== id)
      throw new Error(`GeoNet state files another event as ${id}`);
  }
  return { events: new Map(Object.entries(events as Record<string, Revision>)), floor };
}

const isSame = (a: Revision | undefined, b: Revision): boolean =>
  JSON.stringify([a?.feature, a?.solution, a?.line]) ===
  JSON.stringify([b.feature, b.solution, b.line]);

const isOver = ({ feature, solution }: Revision): boolean =>
  feature?.properties.quality === "deleted" ||
  (solution !== undefined && solution.type !== "earthquake");

/** An instant as text that sorts, to the nanosecond. */
function ticks(text: string | undefined): string | undefined {
  const [whole = "", fraction = ""] = text?.slice(0, -1).split(".") ?? [];
  return text === undefined ? undefined : `${whole}.${fraction.padEnd(9, "0")}`;
}

/** Each clock of a revision: when GeoNet last touched its report, event, origin and magnitude. */
function clocksOf({ feature, solution }: Revision): Record<string, string | undefined> {
  const { event, origin, magnitude } = solution?.clocks ?? {};
  return {
    report: ticks(feature?.properties.modificationTime),
    event: ticks(event?.modified ?? event?.created),
    origin: ticks(origin?.modified ?? origin?.created),
    magnitude: ticks(magnitude?.modified ?? magnitude?.created),
  };
}

function checkRevisions(
  held: Revisions,
  next: Revisions,
  {
    at,
    retained,
    said,
    floor,
  }: {
    at: number;
    retained: readonly string[];
    said: ReturnType<typeof sayingsOf>;
    floor: number | undefined;
  },
): void {
  const latest = latestInstant(new Date(at).toISOString());
  for (const [id, now] of next) {
    const written = [
      now.feature?.properties.modificationTime,
      ...Object.values(now.solution?.clocks ?? {}).flatMap(({ created, modified }) => [
        created,
        modified,
      ]),
    ];
    for (const clock of written) {
      if (clock !== undefined) assertClock(`GeoNet: the clock of ${id}`, clock, latest);
    }
    const prior = held.get(id);
    if (now.line !== undefined && now.line !== prior?.line && !said.lines.has(now.line))
      throw new Error(`GeoNet proposed state has a line of ${id} that was not received`);
    for (const part of ["feature", "solution"] as const) {
      const known = JSON.stringify(prior?.[part]);
      if (now[part] === undefined) {
        if (known !== undefined)
          throw new Error(`GeoNet proposed state loses the ${part} of ${id}`);
      } else if (JSON.stringify(now[part]) !== known && !said[part](id, now)) {
        throw new Error(`GeoNet proposed state has a ${part} of ${id} that was not received`);
      }
    }
    if (prior === undefined) continue;
    const clocks = clocksOf(now);
    for (const [which, was] of Object.entries(clocksOf(prior))) {
      if (was !== undefined && (clocks[which] ?? "") < was)
        throw new Error(`GeoNet proposed state takes ${id} back to an older revision`);
    }
  }
  const published = new Set(retained);
  for (const [id, { feature, solution }] of held) {
    if (next.has(id)) continue;
    const magnitude = solution?.magnitude?.value ?? feature?.properties.magnitude;
    if (floor !== undefined && typeof magnitude === "number" && magnitude < floor) continue;
    const origin = Date.parse(solution?.time ?? feature?.properties.time ?? "");
    if (published.has(id) || !(origin + GEONET_COVERAGE_MS <= at))
      throw new Error(`GeoNet proposed state forgets ${id}`);
  }
}

const BED = "http://quakeml.org/xmlns/bed/1.2";

/** What tells one preferred solution from another: what it is of, and when GeoNet touched each part. */
const solutionKey = ({ id, type, time, preferredOrigin, clocks }: Solution): string =>
  JSON.stringify([
    [id, type, time, preferredOrigin],
    ...[clocks.event, clocks.origin, clocks.magnitude].map((c) => [c.created, c.modified]),
  ]);

/** The events of a QuakeML document, each by {@link solutionKey}. */
function solutionsIn(body: Uint8Array): Set<string> {
  const textOf = (parent: XmlElement | undefined, name: string) =>
    childOf(parent, name, BED)?.text.trim() || undefined;
  const preferred = (event: XmlElement, name: string, id: string | undefined) =>
    childrenOf(event, name, BED).find(({ attributes }) => attributes["publicID"] === id);
  const clocks = (of: XmlElement | undefined) => {
    // GeoNet writes the second clock in the namespace of the software it runs.
    const stated = (name: string) =>
      childOf(of, "creationInfo", BED)
        ?.children.find((child) => child.name === name)
        ?.text.trim();
    return { created: stated("creationTime"), modified: stated("modificationTime") };
  };
  const events = childrenOf(childOf(readXml(body), "eventParameters", BED), "event", BED);
  return new Set(
    events.map((event) => {
      const preferredOrigin = textOf(event, "preferredOriginID") ?? "";
      const origin = preferred(event, "origin", preferredOrigin);
      const magnitude = textOf(event, "preferredMagnitudeID");
      return solutionKey({
        id: (event.attributes["publicID"] ?? "").replace("smi:nz.org.geonet/", ""),
        type: textOf(event, "type") ?? "",
        time: textOf(childOf(origin, "time", BED), "value") ?? "",
        preferredOrigin,
        clocks: {
          event: clocks(event),
          origin: clocks(origin),
          magnitude: clocks(
            magnitude === undefined ? undefined : preferred(event, "magnitude", magnitude),
          ),
        },
      });
    }),
  );
}

/** Whether an answer of the poll holds what a revision says, each read only where it is asked for. */
function sayingsOf(answers: readonly Answered[]) {
  const read = new Map<Answered, ReadonlySet<string>>();
  const holds = (
    operations: readonly string[],
    wanted: string,
    of: (body: Uint8Array) => ReadonlySet<string>,
    item: string,
  ) =>
    answers.some((answer) => {
      const { request, status, body } = answer;
      if (status !== 200 || body === undefined || !operations.includes(request.operation))
        return false;
      if (request.arguments["item"] !== item) return false;
      const values = read.get(answer) ?? of(body);
      read.set(answer, values);
      return values.has(wanted);
    });
  const lists = answers.filter(({ request }) => request.operation === "window");
  return {
    /** Every line of the catalogue's lists. */
    lines: new Set(lists.flatMap(({ body }) => (body ? linesIn(body) : []))),
    feature: (id: string, { feature }: Revision) =>
      holds(["detail", "history"], JSON.stringify(feature), featuresIn, id),
    solution: (id: string, { solution }: Revision) =>
      solution !== undefined && holds(["solution"], solutionKey(solution), solutionsIn, id),
  };
}

function featuresIn(body: Uint8Array): Set<string> {
  const { features } = jsonOf(Buffer.from(body), "the GeoNet answer") as { features?: unknown };
  return new Set(Array.isArray(features) ? features.map((feature) => JSON.stringify(feature)) : []);
}

const linesIn = (body: Uint8Array): string[] =>
  Buffer.from(body).toString("utf8").split(/\r?\n/).slice(1);
