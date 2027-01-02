import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { OsmWay } from "@openconditions/road-network";
import { OSM_EXTRACT_WAYS } from "@openconditions/roads/descriptor";
import { runAuxiliary } from "../importers/auxiliary.js";
import { importers } from "../importers/installed.js";
import type { ImporterRunner } from "../importers/runner.js";
import { loadHighwayClasses, osmiumHighwayFilter } from "./highway-classes.js";

const DEFAULT_OSMIUM_TIMEOUT_MS = 20 * 60_000; // 20 min per invocation

export interface OsmiumDeps {
  /** osmium binary (default "osmium"; on PATH in the ingest image). */
  osmiumBin?: string;
  beforeWrite?: (bytes: number) => Promise<void>;
  signal?: AbortSignal;
  /** Per-invocation hard timeout (ms). */
  timeoutMs?: number;
  /** Test seam: run one osmium invocation. Production shells out. */
  runOsmium?: (args: string[]) => Promise<void>;
  /** Reads the exported geojsonseq file; the service's own by default. */
  importers?: ImporterRunner;
  /** Override global highway classes for an explicit region preset. */
  highwayClasses?: string[];
}

/**
 * Runs one osmium invocation with child-process hygiene: a hard timeout that
 * SIGKILLs the child, bounded stderr capture, and termination-by-signal
 * detection (an OOM shows up as a signal, not an exit code) surfaced as a
 * distinct, non-retryable error.
 */
async function defaultRunOsmium(
  bin: string,
  args: string[],
  timeoutMs: number,
  deps: OsmiumDeps,
): Promise<void> {
  const path = args.at(-1);
  if (!path || args.at(-2) !== "-o") throw new Error("osmium output path missing");
  // Pipe output through the same scratch allowance as the download. Osmium
  // needs an explicit format for stdout. The export already names geojsonseq.
  const command = [...args.slice(0, -2), ...(args.includes("-f") ? [] : ["-f", "pbf"]), "-o", "-"];
  deps.signal?.throwIfAborted();
  const child = spawn(bin, command, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => {
    if (stderr.length < 8192) stderr += d.toString();
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const closed = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal) {
        reject(
          new Error(
            `osmium ${args[0]} killed by ${signal} (OOM or timeout — do not retry this run): ${stderr.trim()}`,
          ),
        );
      } else if (code !== 0) {
        reject(new Error(`osmium ${args[0]} exited ${code}: ${stderr.trim()}`));
      } else resolve();
    });
  });
  const writing = pipeline(
    child.stdout,
    async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        await deps.beforeWrite?.(chunk.length);
        yield chunk;
      }
    },
    createWriteStream(path, { flags: "wx" }),
    { signal: deps.signal },
  );
  try {
    await Promise.all([closed, writing]);
  } catch (error) {
    child.kill("SIGKILL");
    await Promise.allSettled([closed, writing]);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** A file read as its reader takes it, opened with the first read. */
async function* contents(path: string): AsyncGenerator<Buffer> {
  yield* createReadStream(path, { highWaterMark: 1024 * 1024 });
}

/**
 * Extracts major-road ways from one downloaded `.osm.pbf`, clipped to `bbox`,
 * as resolved {@link OsmWay} records. Intermediates are written into `workDir`
 * (the caller owns its cleanup): filter major roads (keeping referenced nodes)
 * → clip to bbox with complete ways → geojsonseq export, which an importer reads.
 */
export async function pbfToWays(
  pbfPath: string,
  bbox: [number, number, number, number],
  workDir: string,
  deps: OsmiumDeps = {},
): Promise<OsmWay[]> {
  const bin = deps.osmiumBin ?? "osmium";
  const timeoutMs = deps.timeoutMs ?? DEFAULT_OSMIUM_TIMEOUT_MS;
  const run = deps.runOsmium ?? ((args: string[]) => defaultRunOsmium(bin, args, timeoutMs, deps));

  const filtered = join(workDir, "filtered.osm.pbf");
  const clipped = join(workDir, "clipped.osm.pbf");
  const geojson = join(workDir, "roads.geojsonl");
  const [w, s, e, n] = bbox;

  // NO -R: osmium's `-R` means --omit-referenced. The default already KEEPS the
  // nodes referenced by matched ways, so `filtered` is self-contained and the
  // bbox `extract` can resolve geometry. (Omitting nodes yields empty output.)
  // Same major-road set as the Overpass query, in osmium tags-filter syntax.
  await run([
    "tags-filter",
    "-O",
    pbfPath,
    osmiumHighwayFilter(deps.highwayClasses ?? loadHighwayClasses()),
    "-o",
    filtered,
  ]);
  await run([
    "extract",
    "-O",
    "--strategy=complete_ways",
    "--bbox",
    `${w},${s},${e},${n}`,
    filtered,
    "-o",
    clipped,
  ]);
  await run([
    "export",
    "-O",
    clipped,
    "-f",
    "geojsonseq",
    "--add-unique-id=type_id",
    "--geometry-types=linestring",
    "-o",
    geojson,
  ]);

  return runAuxiliary(deps.importers ?? importers(), OSM_EXTRACT_WAYS, {
    body: contents(geojson),
    bytes: (await stat(geojson)).size,
  });
}
