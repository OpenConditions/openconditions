import { coreLog } from "@openconditions/core/server";
import { type DispatchGate, downloadLargeArtifact } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import type { ImporterRunner } from "../importers/runner.js";
import { activateRoadGraph, beginRoadGraphRebuild } from "./graph-state.js";
import {
  autoOsmSource,
  importOsmRoads,
  loadOsmRegions,
  overpassSource,
  pbfExtractSource,
} from "./osm-import.js";
import { rebindAll } from "./rebind.js";
import { buildSegments } from "./segment-build.js";
import { encodeSegmentOpenlr } from "./segment-openlr.js";
import { matchSensors } from "./sensor-match.js";

type Sql = postgres.Sql;

/**
 * The rebuild stages as bound, sql-only thunks — the seam that lets a test
 * inject a stage that throws to exercise the catch-and-continue resilience.
 * Production never passes these; the defaults in {@link runSegmentRebuild}
 * bind the real pipeline functions to `deps`.
 */
interface SegmentRebuildSteps {
  importOsmRoads: (sql: Sql) => Promise<{
    imported: number;
    succeededRegions?: string[];
    failedRegions?: string[];
  }>;
  buildSegments: (sql: Sql) => Promise<{ built: number }>;
  encodeSegmentOpenlr: (sql: Sql) => Promise<{ encoded: number }>;
  matchSensors: (sql: Sql) => Promise<{ matched: number }>;
  rebindAll: (sql: Sql) => Promise<{ rebound: number; prunedSegments: number }>;
}

export interface RunSegmentRebuildDeps {
  importers?: ImporterRunner;
  /** Recheck a growing graph before each subsequent write stage. */
  recheck?: () => Promise<void>;
  fetch: typeof fetch;
  /** What the extract downloads have to pass, which open a transport of their own. */
  gate?: DispatchGate;
  now: () => string;
  /** Overpass interpreters in fallback order for regions without `pbfUrls`. */
  overpassUrl: readonly string[] | string;
  /** Test-only overrides for individual stages; absent stages use the real pipeline functions. */
  steps?: Partial<SegmentRebuildSteps>;
}

export interface RunSegmentRebuildResult {
  graphReady: boolean;
  imported: number;
  built: number;
  encoded: number;
  matched: number;
  rebound: number;
}

/**
 * Weekly segment-spine rebuild: OSM import into `osm_road` -> directed
 * `road_segment` build (every region, plus the orphan sweep) -> OpenLR
 * encode -> sensor snap into `sensor_segment` -> event rebind, in that order —
 * each stage depends on the previous one's output (segments need fresh
 * `osm_road`, OpenLR needs fresh segments, sensor matching needs both segments
 * and their geometry, and the rebind needs the finished spine because segment
 * ids move when the underlying ways change). A complete import gates the
 * build. Encoding and matching can still run independently on retained data.
 * Activation requires a completed build and successful matching. Only an
 * active graph can be rebound.
 */
export async function runSegmentRebuild(
  sql: Sql,
  deps: RunSegmentRebuildDeps,
): Promise<RunSegmentRebuildResult> {
  // Reject malformed configuration before invalidating a previously usable graph.
  const regions = loadOsmRegions(process.env);
  try {
    await beginRoadGraphRebuild(sql);
  } catch (err) {
    coreLog.error("[ingest] segment-rebuild: could not invalidate active graph:", err);
    return { graphReady: false, imported: 0, built: 0, encoded: 0, matched: 0, rebound: 0 };
  }
  if (regions.length === 0) {
    coreLog.warn(
      "[ingest] segment-rebuild: SEGMENT_REGIONS is empty; graph coverage is not configured",
    );
    return { graphReady: false, imported: 0, built: 0, encoded: 0, matched: 0, rebound: 0 };
  }
  const importStep =
    deps.steps?.importOsmRoads ??
    ((s: Sql) =>
      importOsmRoads(s, {
        // Per-region source selection: regions with `pbfUrls` use the PBF-extract
        // source (deterministic, complete), the rest use Overpass. No fallback.
        source: autoOsmSource(
          overpassSource(deps.fetch, deps.overpassUrl, deps.importers),
          pbfExtractSource({
            ...(deps.importers ? { importers: deps.importers } : {}),
            download: (url) => downloadLargeArtifact(url, deps.gate ? { dispatch: deps.gate } : {}),
            logger: { info: (m) => coreLog.info(m) },
          }),
        ),
        now: deps.now,
        regions,
      }));
  const buildStep = deps.steps?.buildSegments ?? ((s: Sql) => buildSegments(s, deps.now));
  const encodeStep = deps.steps?.encodeSegmentOpenlr ?? ((s: Sql) => encodeSegmentOpenlr(s));
  const matchStep = deps.steps?.matchSensors ?? ((s: Sql) => matchSensors(s, deps.now));
  const rebindStep = deps.steps?.rebindAll ?? ((s: Sql) => rebindAll(s, { now: deps.now }));

  let imported = 0;
  let importComplete = false;
  try {
    const result = await importStep(sql);
    imported = result.imported;
    importComplete = !result.failedRegions || result.failedRegions.length === 0;
  } catch (err) {
    coreLog.error("[ingest] segment-rebuild: osm-import failed:", err);
  }

  await deps.recheck?.();
  let built = 0;
  let buildComplete = false;
  let graphReady = false;
  try {
    if (!importComplete)
      throw new Error("road graph preflight: one or more configured imports failed");
    const result = await buildStep(sql);
    built = result.built;
    buildComplete = true;
  } catch (err) {
    coreLog.error("[ingest] segment-rebuild: segment-build failed:", err);
  }

  await deps.recheck?.();
  let encoded = 0;
  try {
    const result = await encodeStep(sql);
    encoded = result.encoded;
  } catch (err) {
    coreLog.error("[ingest] segment-rebuild: openlr-encode failed:", err);
  }

  await deps.recheck?.();
  let matched = 0;
  try {
    const result = await matchStep(sql);
    matched = result.matched;
    if (!buildComplete) throw new Error("road graph preflight: segment build was not complete");
    await activateRoadGraph(sql, { now: deps.now });
    graphReady = true;
  } catch (err) {
    coreLog.error("[ingest] segment-rebuild: sensor-match failed:", err);
  }

  await deps.recheck?.();
  let rebound = 0;
  try {
    if (!graphReady) throw new Error("active graph generation was not recorded");
    const result = await rebindStep(sql);
    rebound = result.rebound;
  } catch (err) {
    coreLog.error("[ingest] segment-rebuild: rebind failed:", err);
  }

  return { graphReady, imported, built, encoded, matched, rebound };
}
