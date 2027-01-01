import { accountFor, readList, setAside } from "@openconditions/ingest-framework/importer";
import { DERIVED_SHAPE_TOLERANCE_DEG, derivedShape } from "../geometry.js";
import { isRecord } from "../records.js";

type AreaKey = (properties: Record<string, unknown>) => string | undefined;

function indexAreas(sourceId: string, bodies: readonly Buffer[], keyOf: AreaKey) {
  const raw = new Map<string, unknown>();
  for (const body of bodies) {
    let features: unknown[];
    try {
      features = readList(body, "the area layer", "features");
    } catch {
      // Without an optional layer the warnings keep their codes.
      setAside(sourceId, body);
      continue;
    }
    for (const feature of features) {
      if (!isRecord(feature) || !isRecord(feature["properties"])) continue;
      const key = keyOf(feature["properties"]);
      if (key !== undefined && !raw.has(key)) raw.set(key, feature["geometry"]);
    }
  }
  return raw;
}

/** Per poll, index on first use and simplify each shape at most once, including failures. */
export function areaShapes(sourceId: string, bodies: readonly Buffer[], keyOf: AreaKey) {
  // A layer no warning asks for stays unread, which ends nothing.
  for (const body of bodies) accountFor(body);
  let index: Map<string, unknown> | undefined;
  const raw = () => (index ??= indexAreas(sourceId, bodies, keyOf));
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
