/**
 * Polls of one measured flow feed with lanes, levels of service and a queue, for
 * the suites on what is kept of a feed. The reader is a stub; the slot is the
 * real one. Test-only.
 */
import {
  type CatalogFeed,
  emptyParseOutput,
  recordSkipped,
} from "@openconditions/ingest-framework";
import { observationId } from "@openconditions/model";
import { roadsDomain } from "@openconditions/roads/descriptor";
import type postgres from "postgres";
import type { StorageGuard } from "../../capacity/guard.js";
import { createRoleState } from "../../pipeline/run.js";
import type { RawArchive } from "../../raw/archive.js";
import { runSource } from "./authority.js";
import { testFeed } from "./catalog.js";
import { type StubDomain, stubImporters } from "./stub-importers.js";

export const FLOW = "nl-test-flow";
export const MODEL_INSTANCE = "flow.example.org";

interface Lane {
  key: string;
  speed: number;
  count: number;
}
export interface Site {
  measuredAt?: string;
  /** It states the speed of all its lanes together, and nothing else. */
  speedOnly?: boolean;
  id: string;
  line: [number, number][];
  lanes: Lane[];
  los?: string;
}

const mean = (lanes: Lane[]) => {
  const count = lanes.reduce((sum, lane) => sum + lane.count, 0);
  return { count, speed: lanes.reduce((sum, l) => sum + l.speed * l.count, 0) / count };
};

/** What a reader makes of a document of sites: the station's values weighted over its lanes. */
function parsed(sites: readonly Site[], fetchedAt: string) {
  const out = emptyParseOutput();
  // A lane without a place is left unread, whatever is kept of the rest.
  recordSkipped(FLOW, "no_geometry");
  for (const site of sites) {
    const featureId = `oc:feature:${FLOW}:${site.id}`;
    const point = site.line.length === 1;
    const location = {
      geometry: point
        ? { type: "Point", coordinates: site.line[0] }
        : { type: "LineString", coordinates: site.line },
      extent: point ? "point" : "linear",
      geometryOrigin: "site_table",
      fuzziness: "exact",
    };
    const common = (recordId: string) => ({
      location,
      provenance: {
        origin: "feed",
        sourceId: FLOW,
        sourceFormat: "datex2-elaborated",
        accessMode: "bulk",
        recordId,
        attribution: { provider: "Test", license: "CC0-1.0" },
        privacy: { class: "authoritative" },
      },
      freshness: { fetchedAt },
    });
    out.features.push({
      id: featureId,
      class: "feature",
      kind: "measurement_site",
      type: "traffic",
      temporality: "static",
      lifecycle: "operational",
      ...common(site.id),
      components: site.lanes.flatMap(({ key }, index) =>
        ["speed", "volume"].map((what) => ({
          key: `${key}-${what}`,
          kind: "sensor_channel",
          details: {
            kind: "sensor_channel",
            v: 1,
            lane: { index: index + 1 },
            property: `traffic.${what}`,
          },
        })),
      ),
      details: {
        kind: "measurement_site",
        v: 1,
        measuredProperties: ["traffic.speed", "traffic.volume", "traffic.los"],
      },
    });
    const add = (property: string, result: object, count?: number, componentKey?: string) => {
      const draft = {
        class: "observation",
        kind: "observation",
        temporality: "live",
        property,
        subject: { kind: "feature", featureId, ...(componentKey ? { componentKey } : {}) },
        result,
        phenomenonTime: { instant: site.measuredAt ?? fetchedAt },
        aggregation: property === "traffic.los" ? "instantaneous" : "mean",
        ...common(componentKey ? `${site.id}/${componentKey}` : site.id),
        ...(count === undefined ? {} : { quality: { sampleCount: count } }),
      };
      out.observations.push({ id: observationId(FLOW, draft as never), ...draft });
    };
    const { speed, count } = mean(site.lanes);
    add("traffic.speed", { type: "quantity", value: speed, unit: "km/h" }, count);
    if (site.speedOnly) continue;
    add("traffic.volume", { type: "quantity", value: count * 60, unit: "1/h" });
    if (site.los) add("traffic.los", { type: "category", value: site.los, vocabulary: "los" });
    for (const lane of site.lanes) {
      const rate = { type: "quantity", value: lane.count * 60, unit: "1/h" };
      const kph = { type: "quantity", value: lane.speed, unit: "km/h" };
      add("traffic.speed", kph, lane.count, `${lane.key}-speed`);
      add("traffic.volume", rate, undefined, `${lane.key}-volume`);
    }
  }
  return out;
}

/** What one poll may fetch where a suite is about less than a trial's default allowance. */
export const SMALL_POLL = { requests: 10, bytes: 64 * 1024, deadlineSec: 60 };

export const flowFeed = (
  outputs?: readonly string[],
  acquisitionLimits?: CatalogFeed["acquisitionLimits"],
) =>
  testFeed({
    id: FLOW,
    region: "nl",
    country: "NL",
    product: "flow",
    format: "datex2-elaborated",
    cadenceSec: 60,
    endpoints: { main: { url: "https://flow.example.test/sites", cadenceSec: 60 } },
    ...(outputs ? { outputs } : {}),
    ...(acquisitionLimits ? { acquisitionLimits } : {}),
  });

/** One process polling the feed; each poll answers with the sites it is given. */
export function flowPoller(
  sql: postgres.Sql,
  outputs?: readonly string[],
  raw?: RawArchive,
  {
    storage,
    limits,
    whole,
  }: {
    storage?: StorageGuard;
    limits?: CatalogFeed["acquisitionLimits"];
    /** Each document lists every station there is. */
    whole?: boolean;
  } = {},
) {
  const roles = createRoleState();
  const domain = {
    ...roadsDomain,
    formats: {
      "datex2-elaborated": {
        kind: "measurements",
        products: ["flow"],
        roles: {},
        parse: (_feed, payloads, ctx) =>
          Object.assign(
            parsed(JSON.parse(String(payloads["main"]?.[0])) as Site[], ctx.fetchedAt),
            whole === undefined ? {} : { featuresComplete: whole },
          ),
      },
    },
  } satisfies StubDomain;
  const importers = stubImporters(domain);
  return (at: string, sites: readonly Site[], kept: readonly string[] | undefined = outputs) =>
    runSource(flowFeed(kept, limits), {
      sql,
      roles,
      ...(storage ? { storage } : {}),
      importers,
      ...(raw ? { raw } : {}),
      fetch: (async () =>
        new Response(JSON.stringify(sites), {
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      now: () => at,
      model: { instanceId: MODEL_INSTANCE },
    });
}

/** What a reader sees of the stations, without the ids a database gives in its own order. */
export async function stationResults(sql: postgres.Sql) {
  const rows = await sql<Record<string, unknown>[]>`
    SELECT subject_key, property, qualifier_key, value_num, value_text, effective_from, since_at,
           effective_until, expires_at, los_confirmed_at, template_hash, contributor_receipt_id,
           retention_days, reading #- '{provenance,rawRef}' AS reading, template
      FROM conditions.observation_latest
     WHERE source_id = ${FLOW} AND component_key IS NULL
       AND property IN ('traffic.speed', 'traffic.los')
     ORDER BY subject_key, property`;
  const history = await sql<Record<string, unknown>[]>`
    SELECT l.subject_key, o.phenomenon_start, o.value_num, o.quality, o.baseline
      FROM conditions.observation o JOIN conditions.observation_latest l USING (series_id)
     WHERE l.component_key IS NULL ORDER BY 1, 2`;
  return { rows, history };
}
