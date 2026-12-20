/**
 * Spatial primitives for the same-source dedup pass (`dedupeRoadEvents`): a
 * lat-aware bucket grid for candidate generation, a union-find, and the
 * cluster-merge driver with an all-pairs guard.
 */

const BUCKET_DEG = 0.002;
const METERS_PER_DEG_LAT = 111_320;
const MIN_LAT_COS = 0.01;

export function bucketKey(pt: [number, number]): string {
  const bx = Math.floor(pt[0] / BUCKET_DEG);
  const by = Math.floor(pt[1] / BUCKET_DEG);
  return `${bx},${by}`;
}

function lngNeighborRange(lat: number, mergeDistanceM: number): number {
  const cosLat = Math.max(Math.cos((lat * Math.PI) / 180), MIN_LAT_COS);
  const maxLngDiffDeg = mergeDistanceM / (METERS_PER_DEG_LAT * cosLat);
  return Math.ceil(maxLngDiffDeg / BUCKET_DEG) + 1;
}

/**
 * Bucket keys within `mergeDistanceM` of `key` (at the given latitude). The
 * latitude widens the longitude span so the grid neighbourhood always covers the
 * merge radius even near the poles.
 */
export function neighborKeys(key: string, lat: number, mergeDistanceM: number): string[] {
  const [bx = 0, by = 0] = key.split(",").map(Number);
  const lngRange = lngNeighborRange(lat, mergeDistanceM);
  const out: string[] = [];
  for (let dx = -lngRange; dx <= lngRange; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      out.push(`${bx + dx},${by + dy}`);
    }
  }
  return out;
}

export class UnionFind {
  private parent: number[];
  private rank: number[];

  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i);
    this.rank = new Array(n).fill(0);
  }

  find(x: number): number {
    const p = this.parent[x];
    if (p === undefined) return x;
    if (p !== x) {
      const root = this.find(p);
      this.parent[x] = root;
      return root;
    }
    return p;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    const rankA = this.rank[ra] ?? 0;
    const rankB = this.rank[rb] ?? 0;
    if (rankA < rankB) this.parent[ra] = rb;
    else if (rankA > rankB) this.parent[rb] = ra;
    else {
      this.parent[rb] = ra;
      this.rank[ra] = rankA + 1;
    }
  }
}

/**
 * Single-linkage clustering with an all-pairs guard. Two clusters merge only when
 * EVERY cross pair between them satisfies `shouldMerge`, so a transitive A–B–C
 * chain whose ends don't themselves match (or whose ends must stay apart) never
 * collapses into one cluster.
 *
 * @param n           number of items (indices 0..n-1)
 * @param neighborsOf candidate partner indices for item i (cheap blocking; may
 *                    include i itself or j<=i, which are skipped)
 * @param shouldMerge symmetric predicate deciding whether two items may merge
 * @returns map of cluster-root index → member indices
 */
export function clusterIndices(
  n: number,
  neighborsOf: (i: number) => Iterable<number>,
  shouldMerge: (i: number, j: number) => boolean,
): Map<number, number[]> {
  const uf = new UnionFind(n);
  const clusterMembers = new Map<number, number[]>();
  for (let i = 0; i < n; i++) clusterMembers.set(i, [i]);

  for (let i = 0; i < n; i++) {
    for (const j of neighborsOf(i)) {
      if (j <= i) continue;
      if (!shouldMerge(i, j)) continue;
      const ri = uf.find(i);
      const rj = uf.find(j);
      if (ri === rj) continue;
      const ma = clusterMembers.get(ri);
      const mb = clusterMembers.get(rj);
      if (!ma || !mb) continue;
      let ok = true;
      outer: for (const a of ma) {
        for (const b of mb) {
          if (!shouldMerge(a, b)) {
            ok = false;
            break outer;
          }
        }
      }
      if (!ok) continue;
      uf.union(i, j);
      const newRoot = uf.find(i);
      const merged = [...ma, ...mb];
      if (newRoot !== ri) clusterMembers.delete(ri);
      if (newRoot !== rj) clusterMembers.delete(rj);
      clusterMembers.set(newRoot, merged);
    }
  }

  const clusters = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = uf.find(i);
    const existing = clusters.get(root);
    if (existing) existing.push(i);
    else clusters.set(root, [i]);
  }
  return clusters;
}
