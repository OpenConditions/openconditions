import {
  type AggregatorReports,
  createFetchState,
  drainSkipped,
  type FetchFn,
  fetchEndpoint,
  type ParseOutput,
  type SkipCounts,
} from "@openconditions/ingest-framework";
import { formatOf, loadIngestCatalog } from "../domains.js";

const IRVE_FEED = "fr-irve-charging";
/** The aggregators' own state, beside the dynamic consolidation. */
const HEALTH_URL =
  "https://proxy.transport.data.gouv.fr/resource/consolidation-nationale-irve-dynamique?status=1";
/** A count this much below the baseline's is a loss to explain before going on. */
const MAX_LOSS = 0.1;
/** Boxes of an instance's answer to read, dense and overseas alike: `[west, south, east, north]`. */
const SAMPLE_BOXES: readonly (readonly [number, number, number, number])[] = [
  [4.83, 45.74, 4.87, 45.77],
  [2.33, 48.85, 2.36, 48.87],
  [55.44, -20.9, 55.47, -20.87],
];
/** Pages of one box to read at most; the boxes hold far fewer sites. */
const MAX_PAGES = 20;
const PAGE = 400;

type Rec = Record<string, unknown>;

const rec = (value: unknown): Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : {};
const list = (value: unknown): Rec[] => (Array.isArray(value) ? value.map(rec) : []);

/** The statuses OpenMapX's charging provider reads; it ignores any other. */
const STATUSES = new Set([
  "available",
  "charging",
  "occupied",
  "reserved",
  "blocked",
  "out_of_order",
  "inoperative",
  "planned",
  "removed",
  "unknown",
]);

export interface Reading {
  featureId: string;
  componentKey: string;
  property: string;
  value: unknown;
}

/**
 * What a consumer of charging sites relies on, OpenMapX's provider first,
 * broken by these records: one site per id and per EVSE id, a position, each
 * connector under a charge point of its site, each reading on a component of
 * its site with a status it knows, and each tariff a connector names among the
 * site's offers. One line per kind of breach, with its count and an example.
 */
export function breaches(
  sites: readonly Rec[],
  readings: readonly Reading[],
  offers: readonly { id: unknown; featureId: unknown }[],
): string[] {
  const found = new Map<string, { count: number; example: string }>();
  const breach = (what: string, example: string) => {
    const held = found.get(what);
    if (held === undefined) found.set(what, { count: 1, example });
    else held.count++;
  };
  const components = new Map<string, Map<string, unknown>>();
  const evseSite = new Map<string, string>();
  const offerIds = new Set(offers.map((o) => JSON.stringify([o.featureId, o.id])));
  for (const site of sites) {
    const id = String(site["id"]);
    if (components.has(id)) breach("two sites of one id", id);
    const point = rec(rec(site["location"])["geometry"])["coordinates"];
    const [lon, lat] = Array.isArray(point) ? (point as unknown[]) : [];
    if (
      typeof lon !== "number" ||
      typeof lat !== "number" ||
      Math.abs(lon) > 180 ||
      Math.abs(lat) > 90 ||
      lon === lat
    ) {
      breach("a site without a usable position", id);
    }
    const keys = new Map<string, unknown>();
    components.set(id, keys);
    const parts = list(site["components"]);
    if (!parts.some((c) => c["kind"] === "evse")) breach("a site without a charge point", id);
    for (const c of parts) {
      const key = String(c["key"]);
      if (keys.has(key)) breach("two components of one key", `${id} ${key}`);
      keys.set(key, c["kind"]);
      const evseId = rec(c["details"])["evseId"];
      if (c["kind"] !== "evse" || typeof evseId !== "string") continue;
      const other = evseSite.get(evseId);
      if (other !== undefined)
        breach("an EVSE id on two charge points", `${evseId} ${other} ${id}`);
      evseSite.set(evseId, id);
    }
    for (const c of parts) {
      if (c["kind"] !== "connector") continue;
      if (keys.get(String(c["parentKey"])) !== "evse") {
        breach("a connector without its charge point", `${id} ${String(c["key"])}`);
      }
      const refs = rec(c["details"])["tariffRefs"];
      for (const ref of Array.isArray(refs) ? refs : []) {
        if (!offerIds.has(JSON.stringify([id, ref]))) {
          breach("a connector naming a tariff its site does not offer", `${id} ${String(ref)}`);
        }
      }
    }
  }
  const seen = new Set<string>();
  for (const r of readings) {
    const at = `${r.featureId} ${r.componentKey}`;
    const kind = r.property === "charging.evse_status" ? "evse" : "connector";
    if (components.get(r.featureId)?.get(r.componentKey) !== kind) {
      breach("a status without its component", at);
    }
    if (!STATUSES.has(String(r.value))) breach("a status OpenMapX does not know", String(r.value));
    const series = `${r.property} ${at}`;
    if (seen.has(series)) breach("two statuses of one component", at);
    seen.add(series);
  }
  return [...found].map(([what, { count, example }]) => `${what}: ${count}, e.g. ${example}`);
}

/** The counts of one qualification, compared with a later one's. */
export interface IrveCounts {
  sites: number;
  evses: number;
  /** Charge points with a live status, unknown included. */
  statuses: number;
  /** Of `statuses`, by value. */
  byStatus: Record<string, number>;
  offers: number;
}

function countsOf(output: ParseOutput): IrveCounts {
  const byStatus: Record<string, number> = {};
  let statuses = 0;
  for (const o of output.observations) {
    if (o["property"] !== "charging.evse_status") continue;
    const value = String(rec(o["result"])["value"]);
    byStatus[value] = (byStatus[value] ?? 0) + 1;
    statuses++;
  }
  return {
    sites: output.features.length,
    evses: output.features.reduce(
      (sum, f) => sum + list(f["components"]).filter((c) => c["kind"] === "evse").length,
      0,
    ),
    statuses,
    byStatus,
    offers: output.offers.length,
  };
}

/** The counts that fell by more than a tenth since the baseline. */
export function losses(counts: IrveCounts, baseline: IrveCounts): string[] {
  return (["sites", "evses", "statuses", "offers"] as const).flatMap((name) => {
    const [now, before] = [counts[name], baseline[name]];
    return now < before * (1 - MAX_LOSS) ? [`${name} fell from ${before} to ${now}`] : [];
  });
}

export interface AggregatorHealth {
  slug: string;
  ok: boolean;
  lastUpdatedAt?: string;
  rows?: number;
}

/** The aggregators of the proxy's `?status=1` answer; throws on another shape. */
export function healthOf(body: unknown): AggregatorHealth[] {
  const feeds = rec(body)["feeds"];
  if (!Array.isArray(feeds) || feeds.length === 0) throw Error("aggregator health: no feeds");
  return feeds.map(rec).map((f) => ({
    slug: String(f["slug"]),
    ok: f["status"] === "OK",
    ...(typeof f["last_updated_at"] === "string" ? { lastUpdatedAt: f["last_updated_at"] } : {}),
    ...(typeof f["row_count"] === "number" ? { rows: f["row_count"] } : {}),
  }));
}

/** What is wrong with the aggregators: one reported down, or healthy and absent from the file. */
export function healthProblems(
  health: readonly AggregatorHealth[],
  reports: AggregatorReports,
): string[] {
  return health.flatMap(({ slug, ok, lastUpdatedAt, rows }) => {
    if (!ok) return [`aggregator ${slug} is down since ${lastUpdatedAt ?? "an unknown time"}`];
    const read = Object.hasOwn(reports, slug) ? (reports[slug]?.records ?? 0) : 0;
    return read === 0 && rows !== 0 ? [`aggregator ${slug} has no row in the file`] : [];
  });
}

/** Reads an instance's public answer as OpenMapX's charging provider asks for it, and checks it. */
export async function checkInstance(
  instance: string,
  fetchFn: FetchFn,
  boxes: readonly (readonly [number, number, number, number])[] = SAMPLE_BOXES,
): Promise<{ sites: number; problems: string[] }> {
  const base = instance.replace(/\/+$/, "");
  const get = async (path: string): Promise<Rec> => {
    const res = await fetchFn(`${base}${path}`);
    if (!res.ok) throw Error(`${path.split("?")[0]} answered ${res.status}`);
    return rec(await res.json());
  };
  const records = new Map<string, Rec>();
  const readings: Reading[] = [];
  const offers: { id: unknown; featureId: unknown }[] = [];
  const problems: string[] = [];
  for (const box of boxes) {
    let found = 0;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({
        kind: "charging_site",
        bbox: box.join(","),
        source: IRVE_FEED,
        expand: "components,latest,offers",
        limit: String(PAGE),
        ...(cursor === undefined ? {} : { cursor }),
      });
      const answer = await get(`/features?${query}`);
      for (const site of list(answer["records"])) {
        const id = String(site["id"]);
        if (records.has(id)) continue;
        records.set(id, site);
        found++;
        for (const r of list(rec(answer["latest"])[id])) {
          const property = String(r["property"]);
          // A fused reading restates a source's own.
          if (r["source"] !== IRVE_FEED || !property.startsWith("charging.")) continue;
          readings.push({
            featureId: id,
            componentKey: String(r["componentKey"]),
            property,
            value: rec(r["result"])["value"],
          });
        }
        for (const o of list(rec(answer["offers"])[id]))
          offers.push({ id: o["id"], featureId: id });
      }
      cursor = typeof answer["next"] === "string" ? answer["next"] : undefined;
      if (cursor === undefined) break;
    }
    if (found === 0) problems.push(`no site of ${IRVE_FEED} in ${box.join(",")}`);
  }
  if (records.size > 0 && readings.length === 0) problems.push("no site has a live status");
  return {
    sites: records.size,
    problems: [...problems, ...breaches([...records.values()], readings, offers)],
  };
}

export interface IrveReport {
  at: string;
  counts: IrveCounts;
  skipped: SkipCounts;
  aggregators: AggregatorReports;
  health: AggregatorHealth[];
  problems: string[];
}

export interface QualifyOptions {
  fetch: FetchFn;
  /** An earlier report to compare the counts with. */
  baseline?: Pick<IrveReport, "counts">;
  /** The base URL of an instance whose public answer to check too. */
  instance?: string;
}

/**
 * Downloads the French feed's files and its aggregators' health, parses the
 * files as the service does and checks the result. Publishes nothing.
 */
export async function qualifyIrve(options: QualifyOptions): Promise<IrveReport> {
  const catalog = await loadIngestCatalog({});
  const feed = [...catalog.feeds, ...catalog.disabled].find((f) => f.id === IRVE_FEED);
  if (feed === undefined) throw Error(`${IRVE_FEED} is not in the catalogue`);
  const state = createFetchState();
  const payloads: Record<string, readonly Buffer[]> = {};
  for (const role of Object.keys(feed.endpoints)) {
    const answer = await fetchEndpoint(feed, role, options.fetch, { state, env: {} });
    if (answer.status !== "fetched") throw Error(`${role} was not downloaded: ${answer.status}`);
    payloads[role] = answer.buffers;
  }
  const answer = await options.fetch(HEALTH_URL);
  if (!answer.ok) throw Error(`aggregator health answered ${answer.status}`);
  const health = healthOf(await answer.json());
  const at = new Date().toISOString();
  drainSkipped(feed.id);
  const output = formatOf(feed).parse(feed, payloads, {
    fetchedAt: at,
    cadenceSec: feed.cadenceSec,
    reference: {},
  });
  const skipped = drainSkipped(feed.id);
  const counts = countsOf(output);
  const aggregators = output.aggregators ?? {};
  const readings = output.observations.map((o) => ({
    featureId: String(rec(o["subject"])["featureId"]),
    componentKey: String(rec(o["subject"])["componentKey"]),
    property: String(o["property"]),
    value: rec(o["result"])["value"],
  }));
  const offers = output.offers.map((o) => ({ id: o["id"], featureId: rec(o["subject"])["id"] }));
  const problems = [
    ...(counts.sites === 0 ? ["no site"] : []),
    ...(counts.statuses === 0 ? ["no live status"] : []),
    ...breaches(output.features, readings, offers),
    ...healthProblems(health, aggregators),
    ...(options.baseline === undefined ? [] : losses(counts, options.baseline.counts)),
  ];
  if (options.instance !== undefined) {
    const served = await checkInstance(options.instance, options.fetch);
    problems.push(...served.problems.map((p) => `instance: ${p}`));
  }
  return { at, counts, skipped, aggregators, health, problems };
}
