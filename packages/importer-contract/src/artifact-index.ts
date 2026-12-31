import { z } from "zod";
import { sha256Schema } from "./facts.js";
import { CAPABILITIES, servedAuxiliarySchema, servedSlotSchema } from "./messages.js";
import { PROTOCOL_VERSION } from "./protocol.js";

/** The domain and the reader package: `roads/datex2`. */
export const familyKeySchema = z.string().regex(/^[a-z][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/);

/**
 * What a native reader package may be built for: the system, the CPU as Node
 * names it, and the C library. `static` carries its own and runs beside any.
 */
export const NATIVE_PLATFORMS = ["linux-arm64-static", "linux-x64-static"] as const;

export type NativePlatform = (typeof NATIVE_PLATFORMS)[number];

const artifactBase = {
  family: familyKeySchema,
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
};

/**
 * One built reader package. A `node` target is a single ESM file. A `native`
 * one is an executable for the one platform it names.
 */
export const importerArtifactSchema = z.discriminatedUnion("target", [
  z.strictObject({ ...artifactBase, target: z.literal("node") }),
  z.strictObject({
    ...artifactBase,
    target: z.literal("native"),
    platform: z.enum(NATIVE_PLATFORMS),
  }),
]);

export type ImporterArtifact = z.infer<typeof importerArtifactSchema>;

/**
 * The built artifacts of one directory: what a host may run from it, and
 * nothing else. A family is listed once, a native one once for each platform.
 */
export const artifactIndexSchema = z.strictObject({
  protocol: z.literal(PROTOCOL_VERSION),
  artifacts: z.array(importerArtifactSchema),
});

export type ArtifactIndex = z.infer<typeof artifactIndexSchema>;
