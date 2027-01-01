import { artifactByteLimit } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import type { WorkAuthority } from "../authority/lease.js";
import type { OsmRegion } from "../pipeline/osm-import.js";
import { type Capacity, reserveOf } from "./limits.js";
import { type Allocation, NoRoom } from "./reservations.js";
import { MIB, maintenanceOf, workingSet } from "./sizing.js";

// Include the rows replaced or retired, their indexes and the inputs that can
// produce new rows. New graph imports have no relation size until after the swap.
const relations = {
  graph: [
    "osm_road",
    "road_segment",
    "record_binding",
    "record_segment",
    "binding_queue",
    "situation",
    "sensor_segment",
    "sensor_match_failure",
    "observation_latest",
    "segment_observation",
    "segment_speed",
    "segment_profile",
  ],
  profiles: [
    "segment_profile",
    "sensor_segment",
    "observation_rollup_hourly",
    "observation_latest",
  ],
  baselines: ["sensor_baseline", "observation_latest", "observation_rollup_hourly"],
  speeds: [
    "sensor_segment",
    "segment_speed",
    "segment_observation",
    "observation_latest",
    "travel_time_speed",
    "travel_time_binding",
  ],
  routes: ["feature", "travel_time_binding", "road_segment"],
};
export type StorageJob = keyof typeof relations;

export async function jobBytes(sql: postgres.Sql, job: StorageJob, incoming = 0) {
  const names = relations[job].map((name) => `conditions.${name}`);
  const [row] = await sql<
    { bytes: string }[]
  >`SELECT sum(pg_total_relation_size(name::regclass)) AS bytes
    FROM unnest(${names}::text[]) AS names(name)`;
  return workingSet(Math.max(16 * MIB, Number(row?.bytes) + incoming)).total;
}

// Extracts run sequentially. Filtered, clipped, exported and staged files
// already on disk count against statfs. Keep another window ahead of the writer.
const WINDOW = 16 * MIB;
export const scratchBytes = (regions: readonly OsmRegion[]) =>
  regions.some((region) => region.pbfUrls?.length) ? artifactByteLimit() + WINDOW : WINDOW;

export function scratchWriter(claim: Allocation, signal: AbortSignal) {
  let left = 0;
  let until = 0;
  return async (bytes: number) => {
    signal.throwIfAborted();
    if (left < bytes || performance.now() >= until) {
      const window = Math.max(bytes, WINDOW);
      await claim.resize(window);
      signal.throwIfAborted();
      left = window;
      until = performance.now() + 5000;
    }
    left -= bytes;
  };
}

export type BeforeBatch = (tx: postgres.TransactionSql) => Promise<void>;

/** Pin once per transaction, after any snapshot-free derivation locks.
 * A repeatable-read writer must ask outside its snapshot for current capacity
 * and lease state, including renewals while it was working. */
export function jobCheckpoint(claim: Allocation, authority: WorkAuthority): BeforeBatch {
  const pinned = new WeakSet<postgres.TransactionSql>();
  return async (tx) => {
    authority.signal.throwIfAborted();
    if (!pinned.has(tx)) {
      await claim.hold(tx);
      pinned.add(tx);
    }
    const { role, holder, incarnation } = authority.owner;
    const [row] = await authority.store<{ capacity: Capacity; used: string }[]>`
      SELECT capacity, pg_database_size(current_database()) +
        (SELECT coalesce(sum(bytes),0) FROM conditions.storage_reservation WHERE volume='database') AS used
      FROM conditions.instance_state WHERE EXISTS (
        SELECT 1 FROM conditions.ingest_role_lease WHERE role=${role} AND incarnation=${incarnation}
          AND holder=${holder} AND released_at IS NULL AND expires_at>clock_timestamp())`;
    const capacity = row?.capacity;
    if (
      !authority.assured ||
      !capacity?.databaseBytes ||
      !(Number(row?.used) + maintenanceOf(capacity) + reserveOf(capacity) <= capacity.databaseBytes)
    )
      throw new NoRoom("held: the job lost its database room or its role");
  };
}
