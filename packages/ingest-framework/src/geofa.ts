import { createHash } from "node:crypto";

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

export function collectionFeatures(doc: {
  type?: unknown;
  features?: unknown;
}): Record<string, unknown>[] {
  if (doc?.type !== "FeatureCollection" || !Array.isArray(doc.features))
    throw new Error("GeoFA: invalid collection");
  return doc.features;
}

export function geofaFeatures(buffers: readonly Buffer[]): Record<string, unknown>[] {
  return buffers.flatMap((buffer) => collectionFeatures(JSON.parse(buffer.toString("utf8"))));
}
