import {
  boundedJson,
  type CatalogFeed,
  createFetchState,
  type DecodedRecords,
  decodeLayout,
  type FetchFn,
  fetchEndpoint,
  type RecordDraft,
  type SkipCounts,
} from "@openconditions/ingest-framework";
import { z } from "zod";
import { loadCheckoutCatalog, slotOf } from "../domains.js";
import { type Compiled, decode } from "../importers/decode.js";
import { importers } from "../importers/installed.js";
import { plainPayloads } from "../pipeline/facts.js";

const IRVE_FEED = "fr-irve-charging";
/** The aggregators' own state, beside the dynamic consolidation. */
const HEALTH_URL =
  "https://proxy.transport.data.gouv.fr/resource/consolidation-nationale-irve-dynamique?status=1";
/** A count this much below the baseline's is a loss to explain before going on. */
const MAX_LOSS = 0.1;

type Rec = Record<string, unknown>;

const rec = (value: unknown): Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : {};
const list = (value: unknown): Rec[] => (Array.isArray(value) ? value.map(rec) : []);

const subjectKey = (o: RecordDraft): string => {
  const { featureId, componentKey } = rec(o["subject"]);
  return `${String(featureId)} ${String(componentKey)}`;
};
const pointStatuses = (observations: readonly RecordDraft[]) =>
  observations
    .filter((o) => o["property"] === "charging.evse_status")
    .map((o) => ({
      key: subjectKey(o),
      value: String(rec(o["result"])["value"]),
      at: String(rec(o["phenomenonTime"])["instant"]),
    }));

/**
 * What a consumer of charging sites relies on, OpenMapX's provider first,
 * broken by these records: one site per id and per EVSE id, a position, each
 * connector under a charge point of its site, each reading on a component of
 * its site, and each tariff a connector names among the site's offers. One
 * line per kind of breach, with its count and an example.
 */
export function breaches(
  output: Pick<DecodedRecords, "features" | "observations" | "offers">,
): string[] {
  const found = new Map<string, { count: number; example: string }>();
  const breach = (what: string, example: string) => {
    const held = found.get(what);
    if (held === undefined) found.set(what, { count: 1, example });
    else held.count++;
  };
  /** The kind of each component, by its site's id and its key. */
  const components = new Map<string, unknown>();
  const sites = new Set<string>();
  const evseSite = new Map<string, string>();
  const offers = new Set(output.offers.map((o) => `${rec(o["subject"])["id"]} ${o["id"]}`));
  for (const site of output.features) {
    const id = String(site["id"]);
    if (sites.has(id)) breach("two sites of one id", id);
    sites.add(id);
    const point = rec(rec(site["location"])["geometry"])["coordinates"];
    const [lon, lat] = (Array.isArray(point) ? point : []).map(Number);
    // A longitude equal to the latitude is one of them written twice.
    if (!(Math.abs(lon ?? 181) <= 180 && Math.abs(lat ?? 91) <= 90) || lon === lat) {
      breach("a site without a usable position", id);
    }
    const parts = list(site["components"]);
    if (!parts.some((c) => c["kind"] === "evse")) breach("a site without a charge point", id);
    for (const c of parts) {
      const at = `${id} ${c["key"]}`;
      if (components.has(at)) breach("two components of one key", at);
      components.set(at, c["kind"]);
      const evseId = rec(c["details"])["evseId"];
      if (typeof evseId !== "string") continue;
      const other = evseSite.get(evseId);
      if (other !== undefined) breach("an EVSE id on two charge points", `${evseId} ${other}`);
      evseSite.set(evseId, id);
    }
    for (const c of parts) {
      if (c["kind"] !== "connector") continue;
      if (components.get(`${id} ${c["parentKey"]}`) !== "evse") {
        breach("a connector without its charge point", `${id} ${c["key"]}`);
      }
      for (const ref of (rec(c["details"])["tariffRefs"] ?? []) as string[]) {
        if (!offers.has(`${id} ${ref}`)) {
          breach("a connector naming a tariff its site does not offer", `${id} ${ref}`);
        }
      }
    }
  }
  const seen = new Set<string>();
  for (const o of output.observations) {
    const at = subjectKey(o);
    const kind = o["property"] === "charging.evse_status" ? "evse" : "connector";
    if (components.get(at) !== kind) breach("a status without its component", at);
    if (seen.has(`${kind} ${at}`)) breach("two statuses of one component", at);
    seen.add(`${kind} ${at}`);
  }
  return [...found].map(([what, { count, example }]) => `${what}: ${count}, e.g. ${example}`);
}

/** The counts of one qualification, compared with a later one's. */
interface IrveCounts {
  sites: number;
  evses: number;
  /** Charge points with a live status, unknown included. */
  statuses: number;
  offers: number;
}

/** The counts that fell by more than a tenth since the baseline. */
export function losses(counts: IrveCounts, baseline: IrveCounts): string[] {
  return (["sites", "evses", "statuses", "offers"] as const).flatMap((name) => {
    const [now, before] = [counts[name], baseline[name]];
    if (!Number.isFinite(before)) throw Error(`the baseline does not count its ${name}`);
    return now < before * (1 - MAX_LOSS) ? [`${name} fell from ${before} to ${now}`] : [];
  });
}

const HEALTH = z.object({
  feeds: z
    .array(
      z.object({
        slug: z.string().min(1),
        status: z.string(),
        row_count: z.int().nonnegative(),
        last_updated_at: z.string().nullish(),
      }),
    )
    .min(1),
});

/** The aggregators of the proxy's `?status=1` answer; throws on another shape. */
export const healthOf = (body: unknown) => HEALTH.parse(body).feeds;

/** What is wrong with the aggregators: one not reported `OK`, or `OK` with rows and absent from the file. */
export function healthProblems(
  health: ReturnType<typeof healthOf>,
  aggregators: Readonly<Record<string, unknown>>,
): string[] {
  return health.flatMap(({ slug, status, row_count, last_updated_at }) => {
    if (status !== "OK") {
      return [
        `the publisher reports aggregator ${slug} as ${status}, last read ${last_updated_at ?? "at no stated time"}`,
      ];
    }
    return row_count > 0 && !Object.hasOwn(aggregators, slug)
      ? [`aggregator ${slug} has no row in the file`]
      : [];
  });
}

/** What one aggregator's rows of the dynamic file say, read without the others'. */
interface AggregatorCounts {
  rows: number;
  /** Of `rows`, those of a charge point the static base does not hold, or not with a position. */
  unplaced: number;
  /** Its newest status of a charge point the base holds; absent without a live one. */
  newestAt?: string;
}

/** The rows of the dynamic file as a file per aggregator; a row that names none is `unnamed`'s. */
function filesByAggregator(bodies: readonly Buffer[]): Map<string, string[]> {
  const files = new Map<string, string[]>();
  for (const body of bodies) {
    for (const { fields } of decodeLayout("csv", body, {})) {
      const columns = Object.keys(fields);
      const name = String(fields["origin"] || "unnamed");
      const lines = files.get(name) ?? [columns.join(",")];
      files.set(name, lines);
      lines.push(
        columns.map((c) => `"${String(fields[c] ?? "").replaceAll('"', '""')}"`).join(","),
      );
    }
  }
  return files;
}

/**
 * What each aggregator states, read alone by the service's own parser, and
 * the charge points it publishes as unknown because two of them differ: those
 * whose newest status is known, yet not the one published.
 */
async function aggregatorsOf(
  feed: CatalogFeed,
  bodies: readonly Buffer[],
  facts: { fetchedAt: string; cadenceSec: number },
  output: DecodedRecords,
  statusIndex: Compiled | undefined,
): Promise<{ aggregators: Record<string, AggregatorCounts>; contradicted: number }> {
  if (statusIndex === undefined) throw Error("no status index");
  const unknown = new Map(
    pointStatuses(output.observations).flatMap(({ key, value, at }) =>
      value === "unknown" ? [[key, at] as const] : [],
    ),
  );
  const contradicted = new Set<string>();
  const aggregators: [string, AggregatorCounts][] = [];
  for (const [name, lines] of filesByAggregator(bodies)) {
    const file = Buffer.from(lines.join("\n"));
    const { output: alone } = await decode(importers(), {
      feed,
      mode: "status",
      facts,
      payloads: plainPayloads({ status: [file] }),
      statusIndex,
    });
    let newest = Number.NEGATIVE_INFINITY;
    for (const { key, value, at } of pointStatuses(alone.observations)) {
      newest = Math.max(newest, Date.parse(at));
      if (value !== "unknown" && unknown.get(key) === at) contradicted.add(key);
    }
    aggregators.push([
      name,
      {
        rows: lines.length - 1,
        unplaced: alone.rejected ?? 0,
        ...(Number.isFinite(newest) ? { newestAt: new Date(newest).toISOString() } : {}),
      },
    ]);
  }
  return { aggregators: Object.fromEntries(aggregators), contradicted: contradicted.size };
}

export interface IrveReport {
  at: string;
  counts: IrveCounts;
  /** Of `counts.statuses`, by value. */
  byStatus: Record<string, number>;
  /** Of `byStatus.unknown`, the charge points two aggregators state differently. */
  contradicted: number;
  /** Rows of the dynamic file whose charge point is not on a site read from the static base. */
  rejected: number;
  /** Records and values left unread, by reason. */
  skipped: SkipCounts;
  aggregators: Record<string, AggregatorCounts>;
  health: ReturnType<typeof healthOf>;
  problems: string[];
}

/** The feed the check is of, as the catalogue has it. */
export function irveFeed(): CatalogFeed {
  const catalog = loadCheckoutCatalog();
  const feed = [...catalog.feeds, ...catalog.disabled].find((f) => f.id === IRVE_FEED);
  if (feed === undefined) throw Error(`${IRVE_FEED} is not in the catalogue`);
  return feed;
}

/**
 * Downloads the French feed's files and its aggregators' health, parses the
 * files as the service does, checks the result and compares its counts with
 * an earlier report's. Publishes nothing.
 */
export async function qualifyIrve(
  fetchFn: FetchFn,
  baseline?: Pick<IrveReport, "counts">,
): Promise<IrveReport> {
  const feed = irveFeed();
  const answer = await fetchFn(HEALTH_URL);
  if (!answer.ok) {
    void answer.body?.cancel().catch(() => {});
    throw Error(`aggregator health answered ${answer.status}`);
  }
  const health = healthOf(await boundedJson(answer));
  const state = createFetchState();
  const payloads: Record<string, readonly Buffer[]> = {};
  for (const role of Object.keys(feed.endpoints)) {
    const file = await fetchEndpoint(feed, role, fetchFn, {
      state,
      slot: slotOf(feed),
    });
    if (file.status !== "fetched") throw Error(`${role} was not downloaded: ${file.status}`);
    payloads[role] = file.buffers;
  }
  const at = new Date().toISOString();
  const facts = { fetchedAt: at, cadenceSec: feed.cadenceSec };
  const { output, skipped, statusIndex } = await decode(importers(), {
    feed,
    mode: "full",
    facts,
    payloads: plainPayloads(payloads),
  });
  // The aggregators' rows are read a second time, and what that skips is not counted again.
  const { aggregators, contradicted } = await aggregatorsOf(
    feed,
    payloads["status"] ?? [],
    facts,
    output,
    statusIndex,
  );
  const byStatus: Record<string, number> = {};
  const statuses = pointStatuses(output.observations);
  for (const { value } of statuses) byStatus[value] = (byStatus[value] ?? 0) + 1;
  const counts: IrveCounts = {
    sites: output.features.length,
    evses: output.features.flatMap((f) => list(f["components"])).filter((c) => c["kind"] === "evse")
      .length,
    statuses: statuses.length,
    offers: output.offers.length,
  };
  return {
    at,
    counts,
    byStatus,
    contradicted,
    rejected: Object.values(aggregators).reduce((sum, a) => sum + a.unplaced, 0),
    skipped,
    aggregators,
    health,
    problems: [
      ...(counts.sites === 0 ? ["no site"] : []),
      ...(counts.statuses === 0 ? ["no live status"] : []),
      ...breaches(output),
      ...healthProblems(health, aggregators),
      ...(baseline === undefined ? [] : losses(counts, baseline.counts)),
    ],
  };
}
