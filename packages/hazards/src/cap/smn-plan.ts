import type {
  AnsweredRequest,
  PlanContext,
  PlanDecision,
  ReadAnswer,
} from "@openconditions/ingest-framework/importer";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { HazardsReaderFeed } from "../feed-schema.js";
import { isSmnPlan, SMN_MESSAGE_ROOT, type SmnPlan } from "./smn-operations.js";
import { readCapXml } from "./xml.js";

const parser = new XMLParser({
  ignoreAttributes: false,
  parseTagValue: false,
  isArray: (name) => name === "item",
});

/** The messages one of SMN's two reviewed RSS indexes lists, by their names; none of another directory. */
export function smnMessageNames(body: Buffer, kind: SmnPlan, at: number): string[] {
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
    return [];
  if (kind === "acp") throw new Error("SMN: active ACP payloads require qualification");
  const names = new Set<string>();
  for (const { link } of items) {
    if (typeof link !== "string") throw new Error("SMN: missing CAP link");
    const name = link.startsWith(SMN_MESSAGE_ROOT) ? link.slice(SMN_MESSAGE_ROOT.length) : "";
    if (!/^CAP_[A-Za-z0-9_]+\.xml$/.test(name)) throw new Error("SMN: unreviewed CAP link");
    names.add(name.slice(0, -".xml".length));
  }
  return [...names];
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
  if (first.operation === "message") return { finish: true, read: answers.map(messageOf) };
  if (first.body === undefined) throw new Error("SMN: missing RSS body");
  const names = smnMessageNames(first.body, kind, Date.parse(ctx.fetchedAt));
  return names.length === 0
    ? { finish: true }
    : { operations: names.map((name) => ({ operation: "message", arguments: { name } })) };
}
