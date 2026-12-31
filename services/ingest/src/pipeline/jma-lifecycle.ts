import { JMA_CHANNELS, JMA_GAP_MS, JMA_QUAKE_HORIZON_MS } from "@openconditions/hazards/descriptor";
import { z } from "zod";
import type { Answered } from "../importers/operations.js";

/** What the service reads of a stored JMA state: the clocks and ends of its units. */
const reportSchema = z.looseObject({
  family: z.string(),
  eventId: z.string(),
  editorialOffice: z.string(),
  controlAt: z.string(),
  validAt: z.string().optional(),
  operational: z.boolean(),
  cancelled: z.boolean(),
  nativeXml: z.string(),
  messageUrl: z.string(),
  acquiredAt: z.string(),
});
const stateSchema = z.strictObject({
  withheld: z.record(z.string(), z.strictObject({ controlAt: z.string(), hash: z.string() })),
  reports: z.record(z.string(), reportSchema),
  products: z.record(z.string(), z.string()),
  areas: z.record(
    z.string(),
    z.strictObject({ report: z.string(), warning: z.unknown(), ended: z.boolean() }),
  ),
});

type Report = z.infer<typeof reportSchema>;

interface Lifecycle {
  products: ReadonlyMap<string, Report>;
  areas: ReadonlyMap<string, { report: Report; warning: unknown; ended: boolean }>;
  withheld: ReadonlyMap<string, { controlAt: string; hash: string }>;
}

const clock = (at: string) => Date.parse(at);
const isQuake = ({ family }: Pick<Report, "family">) => family.startsWith("VXSE");
const refuse = (what: string): never => {
  throw new Error(`JMA: the proposed state ${what}; nothing of the poll was stored`);
};

/** The one representation this service can check; it takes no other from a reader. */
const CHECKED_VERSION = 1;

export function readLifecycle(state: { version: number; data: Uint8Array }): Lifecycle {
  if (state.version !== CHECKED_VERSION) {
    refuse(`is in version ${state.version}, which this service cannot check`);
  }
  const stored = stateSchema.parse(JSON.parse(Buffer.from(state.data).toString("utf8")));
  const report = (id: string): Report => stored.reports[id] ?? refuse(`lacks report ${id}`);
  return {
    products: new Map(Object.entries(stored.products).map(([key, id]) => [key, report(id)])),
    areas: new Map(
      Object.entries(stored.areas).map(([key, area]) => [
        key,
        { ...area, report: report(area.report) },
      ]),
    ),
    withheld: new Map(Object.entries(stored.withheld)),
  };
}

/** A unit as JMA's manual numbers it: earthquakes across offices, warnings by the office that issued them. */
const unitOf = (r: Report) =>
  JSON.stringify([r.family, r.eventId, isQuake(r) ? "" : r.editorialOffice]);

/**
 * Holds the state a reader proposes against the one before it and against the
 * documents the poll received. No unit's clock runs back, none is forgotten
 * but an earthquake past the horizon, nothing changes without a newer
 * report, and every new report is one the poll was sent, byte for byte.
 */
export function checkLifecycle(
  previous: Lifecycle | undefined,
  next: Lifecycle,
  { at, answers }: { at: number; answers: readonly Answered[] },
): void {
  const received = new Map(
    answers.flatMap(({ request, body, fetchedAt }) =>
      request.operation === "report" && body ? [[request.url, { body, fetchedAt }] as const] : [],
    ),
  );
  const known = new Set(
    [...(previous?.products.values() ?? []), ...areaReports(previous)].map((r) =>
      JSON.stringify(r),
    ),
  );
  for (const report of new Set([...next.products.values(), ...areaReports(next)])) {
    if (known.has(JSON.stringify(report))) continue;
    const document = received.get(report.messageUrl);
    if (
      document?.fetchedAt !== report.acquiredAt ||
      new TextDecoder("utf-8").decode(document.body) !== report.nativeXml
    ) {
      refuse(`holds a report that was not received: ${report.messageUrl}`);
    }
    if (clock(report.controlAt) > at + 60_000) refuse("holds a report of the future");
  }
  for (const [key, report] of next.products) {
    if (key !== unitOf(report)) refuse(`files a report under another unit: ${key}`);
    if (report.cancelled && !isQuake(report)) refuse(`cancels a warning as a whole: ${key}`);
  }
  const floor = at - JMA_QUAKE_HORIZON_MS;
  for (const [key, held] of previous?.products ?? []) {
    const now = next.products.get(key);
    if (now === undefined) {
      if (!isQuake(held) || clock(held.controlAt) >= floor) refuse(`forgets ${key}`);
      continue;
    }
    advances(key, held, now, held.controlAt, now.controlAt);
  }
  for (const [key, held] of previous?.areas ?? []) {
    const now = next.areas.get(key) ?? refuse(`forgets ${key}`);
    advances(key, held, now, held.report.controlAt, now.report.controlAt);
  }
  for (const [key, held] of previous?.withheld ?? []) {
    const now = next.withheld.get(key) ?? refuse(`forgets that ${key} is withheld`);
    advances(key, held, now, held.controlAt, now.controlAt);
  }
}

const areaReports = (lifecycle: Lifecycle | undefined): Report[] =>
  [...(lifecycle?.areas.values() ?? [])].map(({ report }) => report);

function advances(key: string, held: unknown, now: unknown, was: string, is: string): void {
  if (clock(is) > clock(was)) return;
  if (clock(is) < clock(was)) refuse(`takes ${key} back to ${is}`);
  if (JSON.stringify(now) !== JSON.stringify(held)) refuse(`changes ${key} without a newer report`);
}

/**
 * The records a state keeps in force, by the publisher's id: an earthquake
 * while one family still reports it, a warning until it is released or its
 * publisher's expiry is past. What a rolling index no longer lists is among them.
 */
export function inForce(state: Lifecycle, at: number): Set<string> {
  const ids = new Set<string>();
  for (const report of state.products.values()) {
    if (!isQuake(report) || report.cancelled || !report.operational) continue;
    if (clock(report.controlAt) >= at - JMA_QUAKE_HORIZON_MS) ids.add(report.eventId);
  }
  for (const [key, { report, ended }] of state.areas) {
    if (!ended && !(report.validAt && clock(report.validAt) <= at)) ids.add(key);
  }
  return ids;
}

/** Whether a report may have left the recent index since the last poll. */
export const hasGap = (asOf: string | undefined, at: number): boolean =>
  asOf === undefined || at - clock(asOf) > JMA_GAP_MS;

/** Throws unless the poll read every index its product and a gap before it call for. */
export function assertIndexes(
  product: keyof typeof JMA_CHANNELS,
  gap: boolean,
  answers: readonly Answered[],
): void {
  const read = new Set(
    answers.flatMap(({ request }) =>
      request.operation === "index" ? [String(request.arguments["channel"])] : [],
    ),
  );
  const missing = JMA_CHANNELS[product]
    .flatMap((channel) => (gap ? [`${channel}_l`, channel] : [channel]))
    .find((channel) => !read.has(channel));
  if (missing !== undefined) throw new Error(`JMA: the poll left the index ${missing} unread`);
}
