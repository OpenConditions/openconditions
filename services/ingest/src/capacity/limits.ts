import { z } from "zod";

/**
 * What an instance may take up, as its operator declares it. The service can
 * look at its own volumes, and at nothing else: neither the room a database has
 * on its host, nor what the device under it writes, can be told from here, so
 * what is not declared is unknown and never guessed.
 */

const bytes = z.int().positive();

export const capacitySchema = z.strictObject({
  /**
   * `[west, south, east, north]` of what the instance is for. Nothing is
   * filtered by it: a preview says by it which feeds fetch more than that.
   */
  area: z
    .tuple([
      z.number().min(-180).max(180),
      z.number().min(-90).max(90),
      z.number().min(-180).max(180),
      z.number().min(-90).max(90),
    ])
    .refine(([w, s, e, n]) => w < e && s < n, { message: "an area is west,south,east,north" })
    .optional(),
  /** Space for the database, overlapping writes, maintenance and the safety reserve. */
  databaseBytes: bytes.optional(),
  /** Outbound bytes to peers per day. */
  peerEgressPerDay: bytes.optional(),
  /** Headroom for vacuum, checkpoint and repair apart from the safety reserve. */
  maintenanceBytes: bytes.optional(),
  /** Peak memory of ingest processes, including their children. */
  peakMemoryBytes: bytes.optional(),
  /** CPU milliseconds per day for the ingest workload. */
  cpuMsPerDay: bytes.optional(),
  /** How much of that stays free for control, withdrawals and repair; default a tenth. */
  reserveBytes: bytes.optional(),
  /** What the database may write in a day, as its write-ahead log counts it. */
  databaseWritesPerDay: bytes.optional(),
  /** What the device may write in a day for everything on it. */
  deviceWritesPerDay: bytes.optional(),
  /** Device bytes for each byte of write-ahead log, as a qualification run measured it here. */
  deviceWriteFactor: z.number().positive().max(1000).optional(),
  /** What may be downloaded in a day. */
  downloadPerDay: bytes.optional(),
});

export type Capacity = z.infer<typeof capacitySchema>;

const { shape } = capacitySchema;
export const capacityChangeSchema = z.strictObject({
  area: shape.area.nullable(),
  databaseBytes: shape.databaseBytes.nullable(),
  peerEgressPerDay: shape.peerEgressPerDay.nullable(),
  maintenanceBytes: shape.maintenanceBytes.nullable(),
  peakMemoryBytes: shape.peakMemoryBytes.nullable(),
  cpuMsPerDay: shape.cpuMsPerDay.nullable(),
  reserveBytes: shape.reserveBytes.nullable(),
  databaseWritesPerDay: shape.databaseWritesPerDay.nullable(),
  deviceWritesPerDay: shape.deviceWritesPerDay.nullable(),
  deviceWriteFactor: shape.deviceWriteFactor.nullable(),
  downloadPerDay: shape.downloadPerDay.nullable(),
}) satisfies z.ZodType<{ [K in keyof Capacity]?: Capacity[K] | null }>;

type CapacityChange = z.infer<typeof capacityChangeSchema>;

export function changedCapacity(current: Capacity, change: CapacityChange | undefined): Capacity {
  return Object.fromEntries(
    Object.entries({ ...current, ...change }).filter(([, limit]) => limit != null),
  ) as Capacity;
}

/** The part of the declared database size that only control, withdrawals and repair may use. */
export const reserveOf = ({ databaseBytes, reserveBytes }: Capacity): number =>
  reserveBytes ?? Math.ceil((databaseBytes ?? 0) / 10);
