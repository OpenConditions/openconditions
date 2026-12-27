/** Great-circle distance in metres between two `[lon, lat]` points. */
export function haversineMeters(a: [number, number], b: [number, number]): number {
  const [lng1, lat1] = a;
  const [lng2, lat2] = b;
  const R = 6_371_000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h =
    sinDLat * sinDLat +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * sinDLng * sinDLng;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Walk vertices in input order, including closing vertices of rings. */
export function vertexMean(
  coordinates: unknown,
  geometries?: readonly { coordinates?: unknown }[],
): [number, number] | undefined {
  let sumLon = 0;
  let sumLat = 0;
  let count = 0;
  const walk = (c: unknown): void => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === "number" && typeof c[1] === "number") {
      sumLon += c[0];
      sumLat += c[1];
      count++;
      return;
    }
    for (const x of c) walk(x);
  };
  walk(coordinates);
  for (const part of geometries ?? []) walk(part.coordinates);
  return count === 0 ? undefined : [sumLon / count, sumLat / count];
}
