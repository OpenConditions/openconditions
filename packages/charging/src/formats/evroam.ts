import {
  countSkipped,
  emptyParseOutput,
  type FeedPayloads,
  type ParseContext,
  type ParseOutput,
  readList,
  recordSkipped,
  recordUnread,
} from "@openconditions/ingest-framework/importer";
import type { ChargingReaderFeed } from "../feed-schema.js";
import { own, siteId } from "../records.js";
import { type EvseInput, type Lifecycle, parsePowerKw, siteDraft } from "../site.js";
import { isRecord, placeFromText, positiveInteger, type Raw, text, unplacedReason } from "./raw.js";

interface Plug {
  standard: string;
  format?: "socket" | "cable";
}

/**
 * The plug a group names. A CCS or CHAdeMO plug is always on its cable; a
 * Type 1 or Type 2 says whether it is socketed or tethered.
 */
function plugOf(name: string): Plug {
  const n = name.toLowerCase();
  if (/chademo/.test(n)) return { standard: "CHADEMO", format: "cable" };
  if (/type\s*1\s*ccs/.test(n)) return { standard: "IEC_62196_T1_COMBO", format: "cable" };
  if (/type\s*2\s*ccs/.test(n)) return { standard: "IEC_62196_T2_COMBO", format: "cable" };
  const format = /socketed/.test(n) ? "socket" : /tethered/.test(n) ? "cable" : undefined;
  const standard = /type\s*1/.test(n)
    ? "IEC_62196_T1"
    : /type\s*2/.test(n)
      ? "IEC_62196_T2"
      : "UNKNOWN";
  return { standard, ...(format === undefined ? {} : { format }) };
}

/** A group's operative state: inoperative is closed for now; operative and unknown say no more. */
const LIFECYCLES: Readonly<Record<string, Lifecycle | null>> = {
  inoperative: "temporarily_closed",
  operative: null,
  unknown: null,
};

interface Group {
  current?: "ac" | "dc";
  kw?: number;
  plug: Plug;
  status?: string;
  count?: number;
}

/**
 * `connectorsList`: `{AC, 32 kW, Type 2 Socketed, Status: Operative, Count:9},…`,
 * one group of identical charge points per brace.
 */
function groupsOf(list: string | undefined, malformed: () => void, unread: () => void): Group[] {
  const value = list ?? "";
  const bodies: string[] = [];
  let from = 0;
  for (let open = value.indexOf("{"); open !== -1; open = value.indexOf("{", from)) {
    const close = value.indexOf("}", open + 1);
    if (close === -1) break;
    bodies.push(value.slice(open + 1, close));
    from = close + 1;
  }
  return bodies.flatMap((inner) => {
    const parts = inner.split(",").map((p) => p.trim());
    const [current, power, type] = parts;
    if (type === undefined) {
      malformed();
      return [];
    }
    const status = parts.find((p) => /^status\s*:/i.test(p))?.replace(/^status\s*:\s*/i, "");
    if (status !== undefined && !Object.hasOwn(LIFECYCLES, status.toLowerCase())) unread();
    const count = positiveInteger(
      parts.find((p) => /^count\s*:/i.test(p))?.replace(/^count\s*:\s*/i, ""),
    );
    const c = current?.toLowerCase();
    if (c !== "ac" && c !== "dc") unread();
    const kw = parsePowerKw(power?.replace(/\s+/g, " "));
    return [
      {
        ...(c === "ac" || c === "dc" ? { current: c } : {}),
        ...(kw === undefined ? {} : { kw }),
        plug: plugOf(type),
        ...(status === undefined ? {} : { status: status.toLowerCase() }),
        ...(count === undefined ? {} : { count }),
      },
    ];
  });
}

/** Lower case, accents dropped, every run of other characters one hyphen. */
const normalised = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** A coordinate to four decimals (about 11 m), without trailing zeros. */
const rounded = (degrees: number) => String(Number(degrees.toFixed(4)));

/** The layer's yes and no: `True`/`False` as written, or its coded domain's `1`/`0`. */
const isTrue = (value: unknown) => ["true", "1"].includes(text(value)?.toLowerCase() ?? "");
const isFalse = (value: unknown) => ["false", "0"].includes(text(value)?.toLowerCase() ?? "");

function siteLifecycle(groups: Group[]): Lifecycle {
  if (groups.some((g) => g.status === "operative")) return "operational";
  if (groups.length > 0 && groups.every((g) => g.status === "inoperative")) {
    return "temporarily_closed";
  }
  return "unknown";
}

/**
 * The groups that may be the plugs of one dual-head unit: DC groups of
 * different plugs at one power, one `Count` and one state
 * (`{CCS, 75 kW, Count:2},{CHAdeMO, 75 kW, Count:2}`). Any other group is its own.
 */
function pairsOf(groups: readonly Group[]): Group[][] {
  const units: Group[][] = [];
  for (const g of groups) {
    const unit =
      g.current === "dc"
        ? units.find(
            (u) =>
              u[0]?.current === "dc" &&
              u[0].kw === g.kw &&
              u[0].count === g.count &&
              u[0].status === g.status &&
              u.every((other) => other.plug.standard !== g.plug.standard),
          )
        : undefined;
    if (unit === undefined) units.push([g]);
    else unit.push(g);
  }
  return units;
}

/**
 * The charge points the groups describe, each with its plugs. Groups that may
 * share a unit do where the site has no more car parks than it then has units
 * (one car park beside a CCS and a CHAdeMO plug). Where it has more, or does
 * not say, they may as well be charge points of their own: each is then
 * published for its plug, with `uncounted` for the number of charge points.
 */
function unitsOf(
  groups: readonly Group[],
  carParks: number | undefined,
): { plugs: Group[]; uncounted: boolean }[] {
  const pairs = pairsOf(groups);
  const units = pairs.reduce((n, [g]) => n + (g?.count ?? 1), 0);
  const shared = carParks !== undefined && carParks <= units;
  return pairs.flatMap((plugs) => {
    const uncounted = !shared && plugs.length > 1;
    return (uncounted ? plugs.map((g) => [g]) : [plugs]).map((of) => ({ plugs: of, uncounted }));
  });
}

/**
 * Waka Kotahi's EVRoam layer as GeoJSON: a feature per site, its
 * `connectorsList` groups of identical charge points, each unit one EVSE
 * standing for its `Count`. A site whose number of charge points its plugs and
 * car parks leave open counts once as an unknown value. A group's state is the publisher's daily operative flag, a
 * lifecycle and never a reading. `GlobalID` and `OBJECTID` are regenerated on
 * every reload, so the site is keyed by its rounded coordinates and its
 * normalised name, and neither upstream id is kept. A feature without a name,
 * or keyed again by its position and name, is malformed; one without a
 * position, or with one that places nothing, is counted as such. A plug the
 * layer names outside Type 1, Type 2, CCS and CHAdeMO is left unread and
 * counted.
 */
export function parseEvroam(
  feed: ChargingReaderFeed,
  payloads: FeedPayloads,
  ctx: ParseContext,
): ParseOutput {
  const out = emptyParseOutput();
  const seen = new Set<string>();
  for (const body of payloads["main"] ?? []) {
    for (const feature of readList(body, "the EVRoam layer", "features")) {
      if (!isRecord(feature)) {
        recordSkipped(feed.id, "malformed");
        continue;
      }
      const props: Raw = isRecord(feature["properties"]) ? feature["properties"] : {};
      const geometry = isRecord(feature["geometry"]) ? feature["geometry"] : {};
      const [lon, lat] = Array.isArray(geometry["coordinates"]) ? geometry["coordinates"] : [];
      const point = placeFromText(lat, lon);
      const name = text(props["name"]);
      const slug = name === undefined ? "" : normalised(name);
      if (slug === "") {
        recordSkipped(feed.id, "malformed");
        continue;
      }
      if (point === undefined) {
        recordSkipped(feed.id, unplacedReason(lat, lon));
        continue;
      }
      const stationId = `${rounded(point[1])},${rounded(point[0])},${slug}`;
      if (seen.has(stationId)) {
        recordUnread(feed.id, "malformed", siteId(feed, stationId));
        continue;
      }
      seen.add(stationId);

      const groups = groupsOf(
        text(props["connectorsList"]),
        () => countSkipped(feed.id, "malformed"),
        () => recordSkipped(feed.id, "unknown_value"),
      );
      for (const g of groups) {
        if (g.plug.standard === "UNKNOWN") recordSkipped(feed.id, "unknown_value");
      }
      // Each bay takes the car park's limit in minutes. "Unlimited", "no limit" and "none" give none.
      const limit = positiveInteger(props["maxTimeLimit"]);
      const units = unitsOf(groups, positiveInteger(props["carParkCount"]));
      if (units.some(({ uncounted }) => uncounted)) recordSkipped(feed.id, "unknown_value");
      const evses: EvseInput[] = units.map(({ plugs, uncounted }, i) => {
        const [g] = plugs;
        const lifecycle = own(LIFECYCLES, g?.status) ?? undefined;
        return {
          key: String(i + 1),
          ...(uncounted || g?.count === undefined ? {} : { quantity: g.count }),
          ...(lifecycle === undefined ? {} : { lifecycle }),
          ...(limit === undefined ? {} : { bays: [{ key: "1" }] }),
          connectors: plugs.map((plug, k) => ({
            id: String(k + 1),
            ...plug.plug,
            ...(plug.current === undefined ? {} : { current: plug.current }),
            ...(plug.kw === undefined ? {} : { maxPowerKw: plug.kw }),
          })),
        };
      });
      const operator = text(props["operator"]);
      const owner = text(props["owner"]);
      out.features.push(
        siteDraft(
          feed,
          {
            stationId,
            point,
            name,
            lang: "en",
            ...(operator === undefined ? {} : { operator: { name: operator } }),
            ...(owner === undefined ? {} : { owner: { name: owner } }),
            address: { text: text(props["address"]) },
            ...(isTrue(props["is24Hours"]) ? { twentyFourSeven: true } : {}),
            // No charging cost is free charging; a cost has no price here.
            ...(isFalse(props["hasChargingCost"]) ? { payment: ["free" as const] } : {}),
            lifecycle: siteLifecycle(groups),
            evses,
            ...(limit === undefined
              ? {}
              : { bays: [{ key: "1", details: { timeLimit: { value: limit, unit: "min" } } }] }),
          },
          ctx.fetchedAt,
        ),
      );
    }
  }
  return out;
}
