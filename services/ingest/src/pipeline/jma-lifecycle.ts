import { createHash } from "node:crypto";
import { JMA_CHANNELS, JMA_GAP_MS, JMA_QUAKE_HORIZON_MS } from "@openconditions/hazards/descriptor";
import { instantMs } from "@openconditions/importer-contract";
import { z } from "zod";
import type { Answered } from "../importers/operations.js";
import { childOf, childrenOf, readXml, type XmlElement } from "./publisher-xml.js";

const instant = z.string().refine((text) => instantMs(text) !== undefined);

/** What the service reads of a stored JMA state: the clocks and ends of its units. */
const reportSchema = z.looseObject({
  family: z.string(),
  eventId: z.string(),
  editorialOffice: z.string(),
  controlAt: instant,
  validAt: instant.optional(),
  operational: z.boolean(),
  cancelled: z.boolean(),
  nativeXml: z.string(),
  messageUrl: z.string(),
  acquiredAt: instant,
});
const warningSchema = z.looseObject({
  product: z.string(),
  system: z.string(),
  area: z.string(),
  code: z.string(),
  status: z.string(),
});
const stateSchema = z.strictObject({
  withheld: z.record(z.string(), z.strictObject({ controlAt: instant, hash: z.string() })),
  reports: z.record(z.string(), reportSchema),
  products: z.record(z.string(), z.string()),
  areas: z.record(
    z.string(),
    z.strictObject({ report: z.string(), warning: warningSchema, ended: z.boolean() }),
  ),
});

type Report = z.infer<typeof reportSchema>;
type Warning = z.infer<typeof warningSchema>;
interface Area {
  report: Report;
  warning: Warning;
  ended: boolean;
}

interface Lifecycle {
  products: ReadonlyMap<string, Report>;
  areas: ReadonlyMap<string, Area>;
  withheld: ReadonlyMap<string, { controlAt: string; hash: string }>;
}

const clock = (at: string) => instantMs(at) ?? refuse(`has a clock that is none: ${at}`);
const isQuake = ({ family }: Pick<Report, "family">) => family.startsWith("VXSE");
const refuse: (what: string) => never = (what) => {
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
const unitOf = (r: Pick<Report, "family" | "eventId" | "editorialOffice">) =>
  JSON.stringify([r.family, r.eventId, isQuake(r) ? "" : r.editorialOffice]);

const JMX = "http://xml.kishou.go.jp/jmaxml1/";

/** What of a report decides over its unit, as JMA's own document has it. */
type Statement = Pick<
  Report,
  "family" | "eventId" | "editorialOffice" | "controlAt" | "validAt" | "operational" | "cancelled"
>;
const DECISIVE = [
  "family",
  "eventId",
  "editorialOffice",
  "controlAt",
  "validAt",
  "operational",
  "cancelled",
] as const satisfies readonly (keyof Statement)[];

interface Document extends Statement {
  /** What it says of each area, as {@link sayingOf} writes it. */
  sayings: ReadonlySet<string>;
}

/** One area's warning in the words that decide whether it stands. Only volcanoes name their area system. */
const sayingOf = (family: string, w: Omit<Warning, "name" | "wording">): string =>
  JSON.stringify([w.product, family === "VFVO50" ? w.system : "", w.area, w.code, w.status]);

const NO_WARNING = "発表警報・注意報はなし";
const RELEASED = "解除";

/** Whether JMA's words take a warning back: a release, or a volcano back at its lowest level. */
const isReleased = (family: string, { system, code, status }: Warning): boolean =>
  status === RELEASED ||
  status === NO_WARNING ||
  code === "00" ||
  (family === "VFVO50" && system === "火山名" && code === "11");

function readDocument(url: string, xml: string): Document {
  const family = /_([A-Z]{4}\d{2})_\d{6}\.xml$/.exec(url)?.[1] ?? refuse(`names no family: ${url}`);
  const report = readXml(Buffer.from(xml));
  const textOf = (parent: XmlElement | undefined, name: string) => childOf(parent, name)?.text;
  const control = childOf(report, "Control", JMX);
  const head = childOf(report, "Head", `${JMX}informationBasis1/`);
  const sayings = new Set<string>();
  const body = report.children.find(({ name }) => name === "Body");
  for (const warning of childrenOf(body, family === "VFVO50" ? "VolcanoInfo" : "Warning")) {
    const product = warning.attributes["type"] ?? "";
    for (const item of childrenOf(warning, "Item")) {
      const areas = childOf(item, "Areas");
      const system = areas?.attributes["codeType"] ?? "";
      for (const kind of childrenOf(item, "Kind")) {
        const status = textOf(kind, "Status") ?? textOf(kind, "Condition") ?? "";
        const code = status === NO_WARNING ? "" : (textOf(kind, "Code") ?? "");
        for (const at of childrenOf(areas ?? item, "Area")) {
          const area = textOf(at, "Code") ?? "";
          sayings.add(sayingOf(family, { product, system, area, code, status }));
        }
      }
    }
  }
  return {
    family,
    eventId: textOf(head, "EventID") ?? "",
    editorialOffice: textOf(control, "EditorialOffice") ?? "",
    controlAt: textOf(control, "DateTime") ?? "",
    validAt: textOf(head, "ValidDateTime") || undefined,
    operational: textOf(control, "Status") === "通常",
    cancelled: textOf(head, "InfoType") === "取消",
    sayings,
  };
}

/** The reports a poll received, each read at most once and only where something rests on it. */
function receivedIn(answers: readonly Answered[]) {
  const texts = new Map(
    answers.flatMap(({ request, body, fetchedAt }) =>
      request.operation === "report" && body
        ? [[request.url, { xml: new TextDecoder("utf-8").decode(body), fetchedAt }] as const]
        : [],
    ),
  );
  const read = new Map<string, Document>();
  const documentOf = (url: string, xml: string): Document => {
    const document = read.get(url) ?? readDocument(url, xml);
    read.set(url, document);
    return document;
  };
  return { texts, documentOf };
}

/**
 * Holds the state a reader proposes against the one before it and against the
 * documents the poll received. No unit's clock runs back, none is forgotten
 * but an earthquake past the horizon, nothing changes without a newer
 * report, and every new report is one the poll was sent, byte for byte. What
 * such a report is said to decide is what its document says: its clocks, its
 * cancellation, and of every area whether its warning stands.
 */
export function checkLifecycle(
  previous: Lifecycle | undefined,
  next: Lifecycle,
  { at, answers }: { at: number; answers: readonly Answered[] },
): void {
  const { texts, documentOf } = receivedIn(answers);
  const known = new Set(
    [...(previous?.products.values() ?? []), ...areaReports(previous)].map((r) =>
      JSON.stringify(r),
    ),
  );
  for (const report of new Set([...next.products.values(), ...areaReports(next)])) {
    if (known.has(JSON.stringify(report))) continue;
    const received = texts.get(report.messageUrl);
    if (received?.fetchedAt !== report.acquiredAt || received.xml !== report.nativeXml) {
      refuse(`holds a report that was not received: ${report.messageUrl}`);
    }
    const document = documentOf(report.messageUrl, received.xml);
    const altered = DECISIVE.find((field) => report[field] !== document[field]);
    if (altered !== undefined) refuse(`alters the ${altered} of ${report.messageUrl}`);
    if (!report.operational) refuse(`holds a drill: ${report.messageUrl}`);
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
  for (const [key, area] of next.areas) {
    const { report, warning, ended } = area;
    if (JSON.stringify(area) === JSON.stringify(previous?.areas.get(key))) continue;
    const { family, eventId, editorialOffice } = report;
    const unit = [family, eventId, editorialOffice, warning.system, warning.product, warning.area];
    if (key !== JSON.stringify(unit)) refuse(`files a warning under another area: ${key}`);
    const { sayings } = documentOf(report.messageUrl, report.nativeXml);
    if (!sayings.has(sayingOf(family, warning))) refuse(`alters what is said of ${key}`);
    if (ended !== isReleased(family, warning))
      refuse(`${ended ? "ends" : "keeps"} ${key} against what its report says`);
  }
  for (const [key, floor] of next.withheld) {
    if (JSON.stringify(floor) === JSON.stringify(previous?.withheld.get(key))) continue;
    const isOf = ([url, { xml }]: readonly [string, { xml: string }]) => {
      if (createHash("sha256").update(xml).digest("hex") !== floor.hash) return false;
      const document = documentOf(url, xml);
      return unitOf(document) === key && document.controlAt === floor.controlAt;
    };
    if (![...texts].some(isOf)) refuse(`withholds ${key} for a report that was not received`);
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
