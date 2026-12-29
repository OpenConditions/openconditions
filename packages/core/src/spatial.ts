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

/**
 * Return a single open path in source order. Multipart lines must already
 * meet end-to-start. Never join a gap, reverse a part or choose a route
 * through a repeated vertex. Elevation does not affect the 2D endpoints.
 */
export function orderedLine(geometry: unknown): [number, number][] | undefined {
  const shape = geometry as { type?: string; coordinates?: unknown } | null;
  const parts =
    shape?.type === "LineString"
      ? [shape.coordinates]
      : shape?.type === "MultiLineString"
        ? shape.coordinates
        : undefined;
  if (!Array.isArray(parts) || !parts.length) return undefined;
  const path: [number, number][] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (!Array.isArray(part) || part.length < 2) return undefined;
    const before = path.length;
    for (const [i, point] of part.entries()) {
      if (!Array.isArray(point)) return undefined;
      const [x, y] = point;
      if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 90)
        return undefined;
      const last = path.at(-1);
      if (last && last[0] === x && last[1] === y) continue;
      if (i === 0 && last) return undefined;
      const key = `${x},${y}`;
      if (seen.has(key)) return undefined;
      seen.add(key);
      path.push([x, y]);
    }
    if (path.length <= Math.max(1, before)) return undefined;
  }
  return path;
}
