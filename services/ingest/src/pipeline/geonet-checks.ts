import { GEONET_COVERAGE_MS, GEONET_EVENT } from "@openconditions/hazards/descriptor";
import { assertClock, latestInstant } from "../importers/clocks.js";
import type { Checkpoint } from "./checkpoint.js";
import type { TrustedChecks } from "./session.js";

/** The published events one poll may follow. */
const MAX_RETAINED = 512;

/**
 * What GeoNet's polls are held to besides what every session is: an event is
 * published only with its detail and ended only by an answer that says so, and
 * the proposed state forgets no event that could come back older.
 */
export const geonetChecks: TrustedChecks = {
  before({ attempt, held, retained }) {
    if (held && Date.parse(attempt.at) <= Date.parse(held.asOf)) {
      throw new Error("GeoNet stale acquisition time");
    }
    if (retained.length > MAX_RETAINED) throw new Error("GeoNet retained-event budget exhausted");
  },
  check({ attempt: { at }, held, retained }, { state, output }, { answers, operations }) {
    checkRevisions(held, state, { at, retained });
    const answered = new Map(
      answers.flatMap(({ request, status }) =>
        request.operation === "detail" ? [[String(request.arguments["item"]), status]] : [],
      ),
    );
    for (const draft of output.situations) {
      const { recordId } = draft["provenance"] as { recordId?: unknown };
      if (answered.get(String(recordId)) !== 200)
        throw new Error(`GeoNet ${recordId} is published without its detail`);
    }
    for (const id of output.ended ?? []) {
      const stated =
        answered.get(id) === 200 || operations.occurs(id, GEONET_EVENT, ["window", "state"]);
      if (!answered.has(id) || !stated)
        throw new Error(`GeoNet ${id} is ended without an answer that says so`);
    }
    const from = new Date(Date.parse(at) - GEONET_COVERAGE_MS).toISOString();
    return { coverage: { from, until: at } };
  },
};

type Revisions = Record<
  string,
  { feature?: { properties?: Record<string, unknown> }; solution?: { time?: unknown } }
>;
const readRevisions = ({ data }: { data: Uint8Array }): Revisions =>
  JSON.parse(Buffer.from(data).toString("utf8")) as Revisions;

/**
 * Refuses a state that would let an older answer pass for the newest one: no
 * event's clock runs back or lies ahead, which none could follow, and none is
 * forgotten while it is published or lies in the coverage.
 */
function checkRevisions(
  held: Checkpoint | undefined,
  next: { data: Uint8Array },
  { at, retained }: { at: string; retained: readonly string[] },
): void {
  const now = readRevisions(next);
  const written = (r: Revisions[string] | undefined) =>
    r?.feature?.properties?.["modificationTime"];
  const clockOf = (r: Revisions[string] | undefined) => Date.parse(String(written(r)));
  for (const [id, kept] of Object.entries(now)) {
    const clock = written(kept);
    if (clock !== undefined)
      assertClock(`GeoNet: the clock of ${id}`, String(clock), latestInstant(at));
  }
  if (held === undefined) return;
  const published = new Set(retained);
  for (const [id, prior] of Object.entries(readRevisions(held))) {
    const kept = now[id];
    if (kept === undefined) {
      const origin = Date.parse(
        String(prior.solution?.time ?? prior.feature?.properties?.["time"]),
      );
      if (published.has(id) || origin + GEONET_COVERAGE_MS > Date.parse(at))
        throw new Error(`GeoNet proposed state forgets ${id}`);
    } else if (clockOf(kept) < clockOf(prior)) {
      throw new Error(`GeoNet proposed state takes ${id} back to an older revision`);
    }
  }
}
