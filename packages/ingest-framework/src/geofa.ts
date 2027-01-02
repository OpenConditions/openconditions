import { createHash } from "node:crypto";
import { readAnswer } from "./answers.js";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}

/** Reviewed publication identity, independent of page boundaries and object-key order. */
export function geofaDigest(features: readonly unknown[]): string {
  return createHash("sha256")
    .update(JSON.stringify(features.map((f) => JSON.stringify(canonical(f))).sort()))
    .digest("hex");
}

export function collectionFeatures(doc: unknown): Record<string, unknown>[] {
  const { type, features } = (doc ?? {}) as { type?: unknown; features?: unknown };
  if (type !== "FeatureCollection" || !Array.isArray(features))
    throw new Error("GeoFA: invalid collection");
  return features;
}

export function geofaFeatures(buffers: readonly Buffer[]): Record<string, unknown>[] {
  return buffers.flatMap((buffer) => readAnswer(buffer, "the GeoFA page", collectionFeatures));
}
