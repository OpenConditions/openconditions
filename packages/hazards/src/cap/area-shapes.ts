import { DERIVED_SHAPE_TOLERANCE_DEG, derivedShape } from "../geometry.js";
import { isRecord } from "../records.js";

type AreaKey = (properties: Record<string, unknown>) => string | undefined;

function indexAreas(bodies: readonly Buffer[], keyOf: AreaKey) {
  const raw = new Map<string, unknown>();
  for (const body of bodies) {
    try {
      const root: unknown = JSON.parse(body.toString("utf8"));
      const features = isRecord(root) ? root["features"] : undefined;
      if (!Array.isArray(features)) continue;
      for (const feature of features) {
        if (!isRecord(feature) || !isRecord(feature["properties"])) continue;
        const key = keyOf(feature["properties"]);
        if (key !== undefined && !raw.has(key)) raw.set(key, feature["geometry"]);
      }
    } catch {
      // Unreadable optional layers leave the warnings with their codes.
    }
  }
  return raw;
}

/** Per poll, index on first use and simplify each shape at most once, including failures. */
export function areaShapes(bodies: readonly Buffer[], keyOf: AreaKey) {
  let index: Map<string, unknown> | undefined;
  const raw = () => (index ??= indexAreas(bodies, keyOf));
  const shapes = new Map<string, ReturnType<typeof derivedShape>>();
  return {
    has: (key: string) => raw().has(key),
    shapeOf(key: string) {
      const known = shapes.get(key);
      if (known !== undefined) return known;
      const shape = derivedShape(raw().get(key), DERIVED_SHAPE_TOLERANCE_DEG);
      shapes.set(key, shape);
      return shape;
    },
  };
}
