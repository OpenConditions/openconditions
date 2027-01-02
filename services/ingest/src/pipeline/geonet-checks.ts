import { GEONET_COVERAGE_MS, GEONET_EVENT } from "@openconditions/hazards/descriptor";
import { instantMs } from "@openconditions/importer-contract";
import { jsonOf } from "@openconditions/ingest-framework";
import { z } from "zod";
import { assertClock, latestInstant } from "../importers/clocks.js";
import type { Answered } from "../importers/operations.js";
import { childOf, childrenOf, readXml, type XmlElement } from "./publisher-xml.js";
import type { TrustedChecks } from "./session.js";

/** The published events one poll may follow. */
const MAX_RETAINED = 512;

/**
 * What GeoNet's polls are held to besides what every session is: the state holds
 * nothing of an event but what GeoNet said of it, forgets none that could come
 * back older, and takes none back to an older revision. An event is published
 * only with its detail, and ended only where the state has it deleted or as
 * something other than an earthquake.
 */
export const geonetChecks: TrustedChecks = {
  before({ attempt, held, retained }) {
    if (held && Date.parse(attempt.at) <= Date.parse(held.asOf)) {
      throw new Error("GeoNet stale acquisition time");
    }
    if (retained.length > MAX_RETAINED) throw new Error("GeoNet retained-event budget exhausted");
  },
  check({ attempt: { at }, held, retained }, { state, output }, { answers }) {
    const next = readRevisions(state.data);
    checkRevisions(held === undefined ? new Map() : readRevisions(held.data), next, {
      at: Date.parse(at),
      retained,
      answers,
    });
    const detailed = new Set(
      answers.flatMap(({ request, status }) =>
        request.operation === "detail" && status === 200 ? [String(request.arguments["item"])] : [],
      ),
    );
    for (const draft of output.situations) {
      const id = String((draft["provenance"] as { recordId?: unknown }).recordId);
      const revision = next.get(id);
      if (!detailed.has(id) || revision?.feature === undefined)
        throw new Error(`GeoNet ${id} is published without its detail`);
      if (isOver(revision)) throw new Error(`GeoNet ${id} is published though it has ended`);
    }
    for (const id of output.ended ?? []) {
      const revision = next.get(id);
      if (revision === undefined || !isOver(revision))
        throw new Error(`GeoNet ${id} is ended though nothing says so`);
    }
    const from = new Date(Date.parse(at) - GEONET_COVERAGE_MS).toISOString();
    return { coverage: { from, until: at } };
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
        }),
      })
      .optional(),
    solution: z
      .looseObject({
        id: z.string(),
        type: z.string().min(1),
        time: clock,
        preferredOrigin: z.string().min(1),
        clocks: z.strictObject({ event: creation, origin: creation, magnitude: creation }),
      })
      .optional(),
  })
  .refine(({ feature, solution }) => feature !== undefined || solution !== undefined);
const revisionsSchema = z.record(
  z.string().regex(new RegExp(`^(?:${GEONET_EVENT})$`)),
  z.unknown(),
);

/** The newest GeoNet said of one event: its GeoJSON, its preferred solution, or both. */
type Revision = z.infer<typeof revisionSchema>;
type Solution = NonNullable<Revision["solution"]>;
type Revisions = ReadonlyMap<string, Revision>;

/** A state's revisions as they are written, their shape checked. */
function readRevisions(data: Uint8Array): Revisions {
  const stored = revisionsSchema.parse(JSON.parse(Buffer.from(data).toString("utf8")));
  for (const [id, written] of Object.entries(stored)) {
    const { feature, solution } = revisionSchema.parse(written);
    if ((feature?.properties.publicID ?? id) !== id || (solution?.id ?? id) !== id)
      throw new Error(`GeoNet state files another event as ${id}`);
  }
  return new Map(Object.entries(stored as Record<string, Revision>));
}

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
    answers,
  }: { at: number; retained: readonly string[]; answers: readonly Answered[] },
): void {
  const said = sayingsOf(answers);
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
    item?: string,
  ) =>
    answers.some((answer) => {
      const { request, status, body } = answer;
      if (status !== 200 || body === undefined || !operations.includes(request.operation))
        return false;
      if (item !== undefined && request.arguments["item"] !== item) return false;
      const values = read.get(answer) ?? of(body);
      read.set(answer, values);
      return values.has(wanted);
    });
  return {
    feature: (id: string, { feature }: Revision) =>
      holds(["detail", "history"], JSON.stringify(feature), featuresIn, id),
    solution: (id: string, { solution }: Revision) => {
      if (solution === undefined) return false;
      const key = solutionKey(solution);
      return holds(["solution"], key, solutionsIn, id) || holds(["window"], key, solutionsIn);
    },
  };
}

function featuresIn(body: Uint8Array): Set<string> {
  const { features } = jsonOf(Buffer.from(body), "the GeoNet answer") as { features?: unknown };
  return new Set(Array.isArray(features) ? features.map((feature) => JSON.stringify(feature)) : []);
}
