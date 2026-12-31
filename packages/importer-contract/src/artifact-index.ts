import { z } from "zod";
import { sha256Schema } from "./facts.js";
import { CAPABILITIES, servedAuxiliarySchema, servedSlotSchema } from "./messages.js";
import { PROTOCOL_VERSION } from "./protocol.js";

/** The domain and the reader package: `roads/datex2`. */
export const familyKeySchema = z.string().regex(/^[a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/);

/**
 * One built reader package. A `node` target is a single ESM file. A `native`
 * one is an executable for the platform it names (`linux-arm64`).
 */
export const importerArtifactSchema = z.strictObject({
  family: familyKeySchema,
  target: z.enum(["node", "native"]),
  platform: z.string().optional(),
  /** Relative to the index, without a directory. */
  file: z.string().regex(/^[a-z0-9][a-z0-9.-]*$/),
  digest: sha256Schema,
  bytes: z.int().positive(),
  capabilities: z.array(z.enum(CAPABILITIES)),
  slots: z.array(servedSlotSchema),
  auxiliary: servedAuxiliarySchema,
  /** The vendored data the file carries, by its path in the repository. */
  data: z.array(
    z.strictObject({ path: z.string(), digest: sha256Schema, bytes: z.int().nonnegative() }),
  ),
});

export type ImporterArtifact = z.infer<typeof importerArtifactSchema>;

/** The built artifacts of one directory: what a host may run from it, and nothing else. */
export const artifactIndexSchema = z.strictObject({
  protocol: z.literal(PROTOCOL_VERSION),
  artifacts: z.array(importerArtifactSchema),
});

export type ArtifactIndex = z.infer<typeof artifactIndexSchema>;
