import type {
  AnsweredRequest,
  PlanContext,
  PlanDecision,
  ReadAnswer,
} from "@openconditions/ingest-framework/importer";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { HazardsReaderFeed } from "../feed-schema.js";
import { isSmnPlan, SMN_MESSAGE_ROOT, SMN_UNREAD, type SmnPlan } from "./smn-operations.js";
import { readCapXml } from "./xml.js";

const parser = new XMLParser({
  ignoreAttributes: false,
  parseTagValue: false,
  isArray: (name) => name === "item",
});

/** What an index lists: the messages to ask for, by name, and what it has besides. */
export interface SmnIndex {
  names: string[];
  /** How many of the listed warnings are left out, and which; absent, none. */
  lacks?: string;
}

/** How many unreviewed directories are named one by one, and how long each name may be. */
const NAMED = 3;
const NAME_CHARS = 120;

/** Where an unreviewed link leads, as an operator may read it: never its query or its user. */
function placeOf(link: string): string {
  const url = URL.parse(link);
  if (url === null || !/^https?:$/.test(url.protocol)) return "at no web address";
  return `under ${url.host}${url.pathname.replace(/\/[^/]*$/, "")}`.slice(0, NAME_CHARS);
}

/** Tells an operator what is left out: each kind that is known, then the unreviewed links by place. */
function leftOut(links: readonly string[], listed: number): string {
  const counts = new Map<string, number>(SMN_UNREAD.map(({ what }) => [what, 0]));
  const places = new Map<string, number>();
  for (const link of links) {
    const kind = SMN_UNREAD.find((known) => known.link.test(link))?.what;
    const [tally, key] = kind === undefined ? [places, placeOf(link)] : [counts, kind];
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  const unreviewed = [...places];
  const rest = unreviewed.slice(NAMED).reduce((sum, [, count]) => sum + count, 0);
  return `${links.length} of ${listed} listed warnings are left out: ${[
    ...[...counts].flatMap(([what, count]) => (count > 0 ? [`${count} ${what}`] : [])),
    ...unreviewed.slice(0, NAMED).map(([place, count]) => `${count} unreviewed ${place}`),
    ...(rest > 0 ? [`${rest} unreviewed elsewhere`] : []),
  ].join(", ")}`;
}

/**
 * Reads one of SMN's two reviewed RSS indexes. A link to anything but a message
 * in the reviewed directory is never followed: it is left out and named, and the
 * others stand. Throws where that leaves nothing and the links are not ones known
 * to be left out, for then SMN has moved its messages.
 */
export function smnIndex(body: Buffer, kind: SmnPlan, at: number): SmnIndex {
  const text = body.toString("utf8");
  if (
    body.length > 1024 * 1024 ||
    /<!DOCTYPE|<!ENTITY/i.test(text) ||
    XMLValidator.validate(text) !== true
  )
    throw new Error("SMN: invalid RSS XML");
  const root = parser.parse(text);
  const channel = root.rss?.channel;
  if (root.rss?.["@_version"] !== "2.0" || !channel || root.rss["@_xmlns"])
    throw new Error("SMN: expected unnamespaced RSS 2.0");
  const built = Date.parse(channel.lastBuildDate ?? "");
  // SMN regenerates both indexes regularly. A frozen response/304 is not fresh issuance evidence.
  if (!Number.isFinite(built) || built > at + 300000 || at - built > 36 * 3600000)
    throw new Error("SMN: stale RSS index");
  if (!String(channel.copyright).includes("Licencia CC BY 4.0"))
    throw new Error("SMN: RSS rights notice changed");
  const items = channel.item;
  if (!Array.isArray(items) || items.length === 0 || items.length > 256)
    throw new Error("SMN: missing or excessive RSS items");
  if (
    kind === "acp" &&
    items.length === 1 &&
    items[0].link === "https://www.smn.gob.ar/rss" &&
    items[0].description ===
      "No se han emitido Avisos Meteorologicos a corto plazo en la REPUBLICA ARGENTINA"
  )
    return { names: [] };
  if (kind === "acp") throw new Error("SMN: active ACP payloads require qualification");
  const names = new Set<string>();
  const others: string[] = [];
  for (const { link } of items) {
    if (typeof link !== "string") throw new Error("SMN: missing CAP link");
    const name = link.startsWith(SMN_MESSAGE_ROOT) ? link.slice(SMN_MESSAGE_ROOT.length) : "";
    if (/^CAP_[A-Za-z0-9_]+\.xml$/.test(name)) names.add(name.slice(0, -".xml".length));
    else others.push(link);
  }
  if (others.length === 0) return { names: [...names] };
  const lacks = leftOut(others, items.length);
  if (names.size === 0 && others.some((link) => !SMN_UNREAD.some((known) => known.link.test(link))))
    throw new Error(`SMN: unreviewed CAP link: ${lacks}`);
  return { names: [...names], lacks };
}

/** A message's identity and clocks, which decide how long the host keeps it. */
function messageOf({ body }: AnsweredRequest, receipt: number): ReadAnswer {
  if (body === undefined) throw new Error("SMN: missing CAP body");
  const alert = readCapXml(body, true);
  const sent = Date.parse(alert.sent);
  if (!Number.isFinite(sent)) throw new Error("SMN: invalid CAP sent");
  const ends = (alert.info ?? []).map((info) => {
    const end = Date.parse(info.expires ?? "");
    if (!Number.isFinite(end))
      throw new Error("SMN: CAP expiry outside qualified retention window");
    return end;
  });
  return {
    receipt,
    id: alert.identifier,
    publishedAt: new Date(sent).toISOString(),
    ...(ends.length > 0 ? { expiresAt: new Date(Math.max(...ends)).toISOString() } : {}),
  };
}

/** The index of a feed's rolling bulletin, then every message it lists. */
export function planSmn(
  feed: HazardsReaderFeed,
  answers: readonly AnsweredRequest[],
  ctx: PlanContext,
): PlanDecision {
  const kind = feed.endpoints["alerts"]?.plan;
  if (!isSmnPlan(kind)) throw new Error("SMN: the feed names no RSS index");
  const [first] = answers;
  if (first === undefined) return { operations: [{ operation: "index", arguments: {} }] };
  if (first.operation === "message") {
    const lacks = typeof ctx.progress === "string" ? { lacks: ctx.progress } : {};
    return { finish: true, read: answers.map(messageOf), ...lacks };
  }
  if (first.body === undefined) throw new Error("SMN: missing RSS body");
  const { names, lacks } = smnIndex(first.body, kind, Date.parse(ctx.fetchedAt));
  if (names.length === 0) return { finish: true, ...(lacks === undefined ? {} : { lacks }) };
  return {
    operations: names.map((name) => ({ operation: "message", arguments: { name } })),
    ...(lacks === undefined ? {} : { progress: lacks }),
  };
}
