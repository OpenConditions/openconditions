import { z } from "zod";

/** A SHA-256 digest, lower-case hex. */
export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/** An RFC 3339 instant with its offset. */
export const instantSchema = z.iso.datetime({ offset: true });

/** The domain and the format a slot is keyed by: `charging/irve`. */
export const slotKeySchema = z.string().regex(/^[a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/);

/** An endpoint role of a feed: `main`, `status`. */
export const roleSchema = z.string().min(1).max(64);

const cellSchema = z.strictObject({
  id: z.string().min(1).max(128),
  west: z.number(),
  south: z.number(),
  east: z.number(),
  north: z.number(),
});

/** Which response a payload is: its URL without credentials and the digest of its decoded body. */
export const payloadDigestSchema = z.strictObject({
  url: z.string(),
  sha256: sha256Schema,
  bytes: z.int().nonnegative(),
});

export type PayloadDigest = z.infer<typeof payloadDigestSchema>;

/**
 * The public facts of one invocation. A reader is given `fetchedAt` always, a
 * cell read its `cell`, and beyond those only what its slot declares.
 */
export const factsSchema = z.strictObject({
  /** When the host fetched the payloads: dates what the source leaves undated. */
  fetchedAt: instantSchema,
  /** The seconds between the feed's polls. */
  cadenceSec: z.int().positive().optional(),
  /** The latest instant the acquisition itself allows the payloads to be shown at. */
  publicationExpiresAt: instantSchema.optional(),
  /** The grid cell the payloads were fetched for. */
  cell: cellSchema.optional(),
  /** Each payload's request and body, by role, in payload order. */
  payloadEvidence: z.record(roleSchema, z.array(payloadDigestSchema)).optional(),
  /** The publisher's ids of the records of the source still in force. */
  retained: z.array(z.string().min(1).max(256)).max(65_536).optional(),
  /** Each role's URL as the catalogue writes it, its placeholders unfilled. */
  endpointUrls: z.record(roleSchema, z.string()).optional(),
});

export type Facts = z.infer<typeof factsSchema>;

/** A fact a slot declares; the others are the host's to add. */
export type FactName = Exclude<keyof Facts, "fetchedAt" | "cell">;
