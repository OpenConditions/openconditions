import type { LineString, MultiLineString, Position } from "geojson";
import {
  type CongestionTrend,
  type CorridorTrend,
  classifyCorridorSeverity,
  DELAY_SPEED_FLOOR_KPH,
  type IrregularityCause,
  type IrregularityLevel,
  type RoadClassTier,
  roadClassTierOf,
} from "./congestion-irregularity.js";

/** Maximum length (meters) of a single unmeasured/estimated bridge segment that may bridge two active anomalous segments. */
export const MAX_CORRIDOR_BRIDGE_METERS = 500;

export interface CorridorSegmentNode {
  segmentId: string;
  highway: string;
  ref: string | null;
  /** Normalized uppercase whitespace-free ref tokens from `road_segment.ref_tokens`. */
  refTokens: readonly string[];
  lengthM: number;
  /** Directed geometry (upstream -> downstream). */
  coordinates: readonly Position[];
  /** True when the segment has a confirmed active anomaly. */
  isActive: boolean;
  /** Live measured speed (km/h); null for unmeasured bridge segments. */
  currentKph: number | null;
  /** Typical baseline speed (km/h); null for unmeasured bridge segments. */
  typicalKph: number | null;
  /** Positive projected delay (s); 0 for unmeasured bridge segments. */
  projectedDelaySec: number;
  congestionTrend: CongestionTrend | null;
  irregularityLevel?: IrregularityLevel | null;
  irregularityCause: IrregularityCause | null;
  irregularitySince: string | null;
  validUntil: string | null;
  holidayAdjusted: boolean;
}

export interface CorridorAdjacencyEdge {
  fromSegmentId: string;
  toSegmentId: string;
  /** True when exactly one endpoint is a `*_link` ramp (excluded from mainline corridor degree & stitching). */
  isLinkTransition: boolean;
  bearingDeltaDeg: number;
}

export interface StitchedCorridor {
  /** Downstream-head-anchored stable ID: `${scope}:${headSegmentId}`. */
  corridorId: string;
  headSegmentId: string;
  /** Ordered upstream -> downstream segment IDs (including any <=500 m bridged unmeasured way). */
  segmentIds: string[];
  /** Active measured anomalous constituent segment IDs only. */
  activeSegmentIds: string[];
  highway: string;
  ref: string | null;
  roadClassTier: RoadClassTier;
  /** Total corridor length in meters (active segments + any bridged segment). */
  lengthM: number;
  /** Harmonic space-mean speed across measured active segments (with 3 km/h floor matching delay). */
  currentKph: number;
  /** Harmonic space-mean typical speed across measured active segments. */
  typicalKph: number;
  typicalRatio: number;
  /** Sum of positive projected delays across measured active segments (bridged unmeasured ways contribute 0). */
  projectedDelaySec: number;
  delayRateSecPerKm: number;
  irregularityLevel: IrregularityLevel;
  congestionTrend: CorridorTrend | null;
  irregularityCause: IrregularityCause;
  holidayAdjusted: boolean;
  detectedAt: string;
  validUntil: string;
  geometry: LineString | MultiLineString;
}

function intersectTokens(a: readonly string[], b: readonly string[]): string[] {
  if (a.length === 0 || b.length === 0) return [];
  const setB = new Set(b);
  return a.filter((t) => setB.has(t));
}

function refsCompatible(a: CorridorSegmentNode, b: CorridorSegmentNode): boolean {
  if (a.refTokens.length > 0 && b.refTokens.length > 0) {
    return intersectTokens(a.refTokens, b.refTokens).length > 0;
  }
  return a.refTokens.length === 0 && b.refTokens.length === 0 && a.highway === b.highway;
}

function coordsCoincident(a: Position, b: Position): boolean {
  return Math.abs(a[0]! - b[0]!) <= 1e-6 && Math.abs(a[1]! - b[1]!) <= 1e-6;
}

/**
 * Stitches ordered segment polylines into a single `LineString` when consecutive
 * endpoints coincide (within ~10 cm), or an ordered `MultiLineString` preserving
 * real topological gaps cleanly.
 */
export function stitchCorridorGeometry(
  nodes: readonly CorridorSegmentNode[],
): LineString | MultiLineString {
  const parts: Position[][] = [];
  for (const node of nodes) {
    if (node.coordinates.length < 2) continue;
    const prev = parts.at(-1);
    if (prev !== undefined && coordsCoincident(prev.at(-1)!, node.coordinates[0]!)) {
      for (let i = 1; i < node.coordinates.length; i++) {
        prev.push(node.coordinates[i]!);
      }
    } else {
      parts.push(node.coordinates.map((c) => [...c]));
    }
  }
  if (parts.length === 1) {
    return { type: "LineString", coordinates: parts[0]! };
  }
  return { type: "MultiLineString", coordinates: parts };
}

const LEVEL_RANK: Record<IrregularityLevel, number> = {
  minor: 1,
  moderate: 2,
  major: 3,
  severe: 4,
};

function maxLevel(
  a: IrregularityLevel,
  b: IrregularityLevel | null | undefined,
): IrregularityLevel {
  if (!b) return a;
  return LEVEL_RANK[b] > LEVEL_RANK[a] ? b : a;
}

/**
 * Computes length-weighted consensus trend across active segments with a known trend.
 * Returns `null` when trended segments cover < 50% of active corridor length,
 * `'mixed'` when opposing improving and worsening segments each cover >= 25%,
 * otherwise `'improving' | 'worsening' | 'constant'`.
 */
export function computeCorridorTrend(
  activeNodes: readonly CorridorSegmentNode[],
): CorridorTrend | null {
  const totalActiveLen = activeNodes.reduce((s, n) => s + n.lengthM, 0);
  if (!(totalActiveLen > 0)) return null;

  let trendedLen = 0;
  let improvingLen = 0;
  let worseningLen = 0;
  for (const n of activeNodes) {
    if (n.congestionTrend === null) continue;
    trendedLen += n.lengthM;
    if (n.congestionTrend === "improving") improvingLen += n.lengthM;
    else if (n.congestionTrend === "worsening") worseningLen += n.lengthM;
  }
  if (trendedLen / totalActiveLen < 0.5) return null;

  const improvingShare = improvingLen / trendedLen;
  const worseningShare = worseningLen / trendedLen;
  if (improvingShare >= 0.25 && worseningShare >= 0.25) return "mixed";

  const netVote = (improvingLen - worseningLen) / trendedLen;
  if (netVote >= 0.5) return "improving";
  if (netVote <= -0.5) return "worsening";
  return "constant";
}

/**
 * Stitches active anomalous directed segments into unambiguous linear corridors:
 * - Physical degree is counted ONLY over non-link, same-tier, ref-compatible edges
 *   (bearing <= 60°), so motorway mainlines never split at off-ramps or on-ramps,
 *   while real mainline forks/merges cut cleanly.
 * - May bridge at most one consecutive unmeasured/estimated bridge segment <= 500 m
 *   between two active anomalous segments (counted in length, not in delay).
 * - Maintains running `refTokens` intersection so a chain cannot jump routes via
 *   `A -> A;B -> B`.
 * - Deterministic cycle cutting by lowest `segmentId`.
 */
export function stitchAnomalousCorridors(
  scope: "public" | "operator",
  nodes: readonly CorridorSegmentNode[],
  edges: readonly CorridorAdjacencyEdge[],
  physicalDegrees?: ReadonlyMap<string, { out: number; in: number }>,
): StitchedCorridor[] {
  const byId = new Map<string, CorridorSegmentNode>();
  for (const n of nodes) byId.set(n.segmentId, n);

  // Filter to corridor-eligible physical edges only (excludes link transitions and self-loops).
  const physOut = new Map<string, string[]>();
  const physIn = new Map<string, string[]>();
  for (const e of edges) {
    if (e.isLinkTransition || e.fromSegmentId === e.toSegmentId || e.bearingDeltaDeg > 60) {
      continue;
    }
    const u = byId.get(e.fromSegmentId);
    const v = byId.get(e.toSegmentId);
    if (!u || !v) continue;
    if (roadClassTierOf(u.highway) !== roadClassTierOf(v.highway)) continue;
    if (!refsCompatible(u, v)) continue;
    const outs = physOut.get(e.fromSegmentId) ?? [];
    if (!outs.includes(e.toSegmentId)) outs.push(e.toSegmentId);
    physOut.set(e.fromSegmentId, outs);
    const ins = physIn.get(e.toSegmentId) ?? [];
    if (!ins.includes(e.fromSegmentId)) ins.push(e.fromSegmentId);
    physIn.set(e.toSegmentId, ins);
  }

  const outDeg = (id: string) =>
    Math.max((physOut.get(id) ?? []).length, physicalDegrees?.get(id)?.out ?? 0);
  const inDeg = (id: string) =>
    Math.max((physIn.get(id) ?? []).length, physicalDegrees?.get(id)?.in ?? 0);

  // Build effective corridor edges between active nodes:
  // either direct `u -> v` (when outDeg(u)=1 and inDeg(v)=1)
  // or 1-hop bridge `u -> b -> v` where b is inactive, length <= 500m,
  // outDeg(u)=1, inDeg(b)=1, outDeg(b)=1, inDeg(v)=1.
  const nextActive = new Map<string, { to: string; bridge?: string }>();
  const prevActive = new Map<string, string>();

  const activeIds = [...byId.values()]
    .filter((n) => n.isActive)
    .map((n) => n.segmentId)
    .sort();

  for (const uId of activeIds) {
    const outs = physOut.get(uId) ?? [];
    if (outs.length !== 1 || outDeg(uId) !== 1) continue;
    const midId = outs[0]!;
    const mid = byId.get(midId);
    if (!mid) continue;
    if (inDeg(midId) !== 1) continue;

    if (mid.isActive) {
      nextActive.set(uId, { to: midId });
      prevActive.set(midId, uId);
    } else if (mid.lengthM <= MAX_CORRIDOR_BRIDGE_METERS) {
      const midOuts = physOut.get(midId) ?? [];
      if (midOuts.length !== 1 || outDeg(midId) !== 1) continue;
      const vId = midOuts[0]!;
      const v = byId.get(vId);
      if (!v || !v.isActive || vId === uId) continue;
      if (inDeg(vId) !== 1) continue;
      const u = byId.get(uId)!;
      if (!refsCompatible(u, v)) continue;
      nextActive.set(uId, { to: vId, bridge: midId });
      prevActive.set(vId, uId);
    }
  }

  // Break any pure active cycle deterministically by cutting the incoming edge of the lowest segmentId.
  const visitedForCycle = new Set<string>();
  for (const id of activeIds) {
    if (visitedForCycle.has(id)) continue;
    const path: string[] = [];
    const pathIndex = new Map<string, number>();
    let cur: string | undefined = id;
    while (cur !== undefined && !visitedForCycle.has(cur)) {
      const seenAt = pathIndex.get(cur);
      if (seenAt !== undefined) {
        const cycle = path.slice(seenAt);
        const minId = [...cycle].sort()[0]!;
        const pred = prevActive.get(minId);
        if (pred !== undefined) {
          nextActive.delete(pred);
          prevActive.delete(minId);
        }
        break;
      }
      pathIndex.set(cur, path.length);
      path.push(cur);
      cur = nextActive.get(cur)?.to;
    }
    for (const p of path) visitedForCycle.add(p);
  }

  // Walk maximal chains from every active start node, enforcing running ref-token intersection.
  const consumed = new Set<string>();
  const corridors: StitchedCorridor[] = [];

  const starts = activeIds.filter((id) => !prevActive.has(id));
  const walkQueue = [...starts];

  while (walkQueue.length > 0) {
    const startId = walkQueue.shift()!;
    if (consumed.has(startId)) continue;

    const chainNodes: CorridorSegmentNode[] = [];
    let curId: string | undefined = startId;
    let runningRefs: string[] | null = null;

    while (curId !== undefined && !consumed.has(curId)) {
      const node = byId.get(curId)!;
      if (runningRefs === null) {
        runningRefs = [...node.refTokens];
      } else if (runningRefs.length > 0 && node.refTokens.length > 0) {
        const nextRefs = intersectTokens(runningRefs, node.refTokens);
        if (nextRefs.length === 0) {
          // Route jump (A -> A;B -> B): split cleanly and start a new chain at curId.
          walkQueue.push(curId);
          break;
        }
        runningRefs = nextRefs;
      }
      consumed.add(curId);
      chainNodes.push(node);

      const step = nextActive.get(curId);
      if (!step) break;
      const nextNode = byId.get(step.to)!;
      let candidateRefs: string[] = runningRefs;
      let bridgeNode: CorridorSegmentNode | undefined;
      if (step.bridge !== undefined) {
        bridgeNode = byId.get(step.bridge);
        if (bridgeNode && candidateRefs.length > 0 && bridgeNode.refTokens.length > 0) {
          const bridgeRefs = intersectTokens(candidateRefs, bridgeNode.refTokens);
          if (bridgeRefs.length === 0) {
            walkQueue.push(step.to);
            break;
          }
          candidateRefs = bridgeRefs;
        }
      }
      if (candidateRefs.length > 0 && nextNode.refTokens.length > 0) {
        if (intersectTokens(candidateRefs, nextNode.refTokens).length === 0) {
          walkQueue.push(step.to);
          break;
        }
      }
      if (bridgeNode) {
        runningRefs = candidateRefs;
        chainNodes.push(bridgeNode);
      }
      curId = step.to;
    }

    const activeChain = chainNodes.filter((n) => n.isActive);
    if (activeChain.length === 0) continue;

    const head = activeChain.at(-1)!;
    const totalLengthM = chainNodes.reduce((s, n) => s + n.lengthM, 0);
    const activeLengthM = activeChain.reduce((s, n) => s + n.lengthM, 0);

    // Space-mean harmonic speeds over measured active segments (consistent 3 km/h floor).
    let liveTimeHours = 0;
    let typicalTimeHours = 0;
    let totalDelaySec = 0;
    let cause: IrregularityCause = "unattributed";
    let holidayAdjusted = false;
    let maxConstituentLevel: IrregularityLevel | null = null;
    let detectedAt = head.irregularitySince ?? new Date(0).toISOString();
    let validUntil = head.validUntil ?? new Date(0).toISOString();

    for (const seg of activeChain) {
      const lenKm = seg.lengthM / 1000;
      const effLive = Math.max(seg.currentKph ?? 0, DELAY_SPEED_FLOOR_KPH);
      const effTypical = Math.max(seg.typicalKph ?? DELAY_SPEED_FLOOR_KPH, DELAY_SPEED_FLOOR_KPH);
      liveTimeHours += lenKm / effLive;
      typicalTimeHours += lenKm / effTypical;
      totalDelaySec += Math.max(0, seg.projectedDelaySec);
      if (seg.irregularityLevel) {
        maxConstituentLevel = maxConstituentLevel
          ? maxLevel(maxConstituentLevel, seg.irregularityLevel)
          : seg.irregularityLevel;
      }
      if (seg.irregularityCause === "closure_associated") cause = "closure_associated";
      if (seg.holidayAdjusted) holidayAdjusted = true;
      if (seg.irregularitySince && Date.parse(seg.irregularitySince) < Date.parse(detectedAt)) {
        detectedAt = seg.irregularitySince;
      }
      if (seg.validUntil && Date.parse(seg.validUntil) < Date.parse(validUntil)) {
        validUntil = seg.validUntil;
      }
    }

    const activeLenKm = activeLengthM / 1000;
    const currentKph = liveTimeHours > 0 ? activeLenKm / liveTimeHours : DELAY_SPEED_FLOOR_KPH;
    const typicalKph =
      typicalTimeHours > 0 ? activeLenKm / typicalTimeHours : DELAY_SPEED_FLOOR_KPH;
    const tier = roadClassTierOf(head.highway);
    const delayRateSecPerKm = totalLengthM > 0 ? totalDelaySec / (totalLengthM / 1000) : 0;
    const corridorLevel = maxLevel(
      classifyCorridorSeverity(tier, totalDelaySec),
      maxConstituentLevel,
    );

    corridors.push({
      corridorId: `${scope}:${head.segmentId}`,
      headSegmentId: head.segmentId,
      segmentIds: chainNodes.map((n) => n.segmentId),
      activeSegmentIds: activeChain.map((n) => n.segmentId),
      highway: head.highway,
      ref: head.ref,
      roadClassTier: tier,
      lengthM: totalLengthM,
      currentKph,
      typicalKph,
      typicalRatio: typicalKph > 0 ? currentKph / typicalKph : 0,
      projectedDelaySec: totalDelaySec,
      delayRateSecPerKm,
      irregularityLevel: corridorLevel,
      congestionTrend: computeCorridorTrend(activeChain),
      irregularityCause: cause,
      holidayAdjusted,
      detectedAt,
      validUntil,
      geometry: stitchCorridorGeometry(chainNodes),
    });
  }

  return corridors.sort(
    (a, b) => b.projectedDelaySec - a.projectedDelaySec || a.corridorId.localeCompare(b.corridorId),
  );
}
