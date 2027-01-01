/**
 * One measure published by two sources: a city's roadworks and the state's
 * or the motorway operator's record of the same works. Two publishers of one
 * measure agree on its dates and draw it one on top of the other, but share
 * neither their own types, nor often the exact validity or wording, so the
 * traffic-meaning key (`situationCompatibilityKey`) never matches them.
 * Distance is no signal either: a street crossing a motorway lies at 0 m.
 *
 * The rules come from 1,442 candidate pairs of 34 live feeds labelled by hand
 * (2026-10-28). Records of different sources are one measure when:
 *
 * - their kinds agree, works and closures counting as one;
 * - both state a start and an end, both within a day of the other's, or one
 *   within a day and the other within a month when the headlines also agree;
 * - one lies along the other (at least 80 %, 60 % with agreeing headlines, of
 *   its length within {@link COVER_M}) and, unless one is a point, the smaller
 *   covers at least 30 % of the larger: a ramp or a short section inside a
 *   long corridor record of the same works is another element of it;
 * - a point, which covers nothing, also says what the other says (agreeing
 *   headlines) and is not on another named road than the other record;
 * - both state no effects, or the same kinds of effect (a closure for a
 *   closure), so the survivor's say as much;
 * - their dates' slack is at most half the shorter record: a night closure a
 *   day later is the next night's.
 *
 * On the labelled pairs this finds 96 of 140 duplicates and 84 of 192
 * records covering part of another, against 3 of 1,109 pairs describing
 * different measures. The record covering the other survives, so a section
 * folds into the whole; a record carrying restriction evidence (an effect not
 * completely read, or one whose vehicles are unknown) is never dropped, and
 * two such records are never one; nor is a record stating effects dropped for
 * one that states none.
 */
type Rec = Record<string, unknown>;

const COVER_M = 15;
const SAME_DAY_H = 25;
const SAME_MONTH_H = 31 * 24;
const SAMPLES = 64;
/**
 * At most this many vertices per shape: comparing two shapes costs their
 * vertex counts multiplied, so a longer line is thinned evenly, keeping each
 * part's ends, and a shape of more parts than this is not compared.
 */
const MAX_VERTICES = 512;
/** Shorter than this, a geometry is a point: it cannot cover a line. */
const POINT_M = 20;
const M_PER_DEG = 111_320;
/** What looking one word up costs, in steps of a {@link FoldBudget}. */
const WORD_STEPS = 10;

type Part = [number, number][];

/**
 * What folding may still cost, in steps of about a distance between a point and
 * a segment (a few nanoseconds): publishers choose how many records lie at one
 * place and how finely they are drawn, so nothing else bounds it.
 */
export class FoldBudget {
  constructor(private left: number) {}

  spend(steps: number): void {
    this.left -= steps;
  }

  get spent(): boolean {
    return this.left <= 0;
  }
}

/** Segments whose common box is looked at before each of them. */
const RUN = 16;
/** Numbers per segment: both ends, in degrees. */
const ENDS = 4;

/** A record's place as lines, polygon rings and points, with its bounding box. */
export interface Shape {
  bbox: [number, number, number, number];
  /** Every part's segments, one after the other; a point is a segment of no length. */
  segments: Float64Array;
  /** The box of each {@link RUN} of them. */
  runs: Float64Array;
  lengthM: number;
  /** Points spread evenly along it, about {@link SAMPLES} of them. */
  samples: Float64Array;
}

const object = (value: unknown): Rec | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : undefined;

/** A record's geometry as a {@link Shape}, or undefined when it has no shape. */
function shapeOf(record: Rec): Shape | undefined {
  const parts: Part[] = [];
  const walk = (c: unknown): void => {
    if (!Array.isArray(c) || c.length === 0) return;
    if (typeof c[0] === "number" && typeof c[1] === "number") {
      parts.push([[c[0], c[1]]]);
      return;
    }
    const first = c[0] as unknown;
    if (Array.isArray(first) && typeof first[0] === "number") {
      parts.push((c as [number, number][]).map(([x, y]) => [x, y]));
      return;
    }
    for (const x of c) walk(x);
  };
  const geometry = object(object(record["location"])?.["geometry"]);
  if (!geometry) return undefined;
  const addGeometry = (g: Rec | undefined) => {
    const coords = g?.["coordinates"];
    if (g?.["type"] === "MultiPoint" && Array.isArray(coords)) {
      for (const point of coords) walk(point);
    } else walk(coords);
  };
  const nested = geometry["geometries"];
  if (Array.isArray(nested)) for (const g of nested) addGeometry(object(g));
  else addGeometry(geometry);
  if (parts.length === 0) return undefined;
  // A coordinate that is no longitude/latitude makes the record no shape to compare.
  const valid = ([x, y]: [number, number]) =>
    Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= 180 && Math.abs(y) <= 90;
  if (!parts.every((part) => part.every(valid))) return undefined;
  if (parts.length > MAX_VERTICES) return undefined;
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  if (total > MAX_VERTICES) {
    const stride = Math.ceil(total / MAX_VERTICES);
    for (const [i, part] of parts.entries())
      parts[i] = part.filter((_, k) => k % stride === 0 || k === part.length - 1);
  }
  const bbox: Shape["bbox"] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const part of parts)
    for (const [x, y] of part) {
      bbox[0] = Math.min(bbox[0], x);
      bbox[1] = Math.min(bbox[1], y);
      bbox[2] = Math.max(bbox[2], x);
      bbox[3] = Math.max(bbox[3], y);
    }
  const cos = cosAt(bbox);
  const segments = segmentsOf(parts);
  return { bbox, segments, runs: runsOf(segments), ...measured(parts, cos) };
}

/** How much shorter a degree of longitude is than one of latitude, half way up a box. */
const cosAt = ([, south, , north]: Shape["bbox"]): number =>
  Math.cos((((south + north) / 2) * Math.PI) / 180);

function segmentsOf(parts: Part[]): Float64Array {
  const all: number[] = [];
  for (const part of parts) {
    for (const [a, b] of pairs(part)) all.push(a[0], a[1], b[0], b[1]);
  }
  return Float64Array.from(all);
}

function runsOf(segments: Float64Array): Float64Array {
  const boxes: number[] = [];
  for (let from = 0; from < segments.length; from += RUN * ENDS) {
    const box: Shape["bbox"] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = from; i < Math.min(from + RUN * ENDS, segments.length); i += 2) {
      box[0] = Math.min(box[0], segments[i] as number);
      box[1] = Math.min(box[1], segments[i + 1] as number);
      box[2] = Math.max(box[2], segments[i] as number);
      box[3] = Math.max(box[3], segments[i + 1] as number);
    }
    boxes.push(...box);
  }
  return Float64Array.from(boxes);
}

const local = ([x, y]: [number, number], cos: number): [number, number] => [
  x * M_PER_DEG * cos,
  y * M_PER_DEG,
];

/** A line's consecutive vertex pairs; a point is one pair of itself. */
function* pairs(part: Part): Generator<[[number, number], [number, number]]> {
  let previous: [number, number] | undefined;
  for (const vertex of part) {
    if (previous) yield [previous, vertex];
    previous = vertex;
  }
  if (part.length === 1 && previous) yield [previous, previous];
}

function lengthM(parts: Part[], cos: number): number {
  let sum = 0;
  for (const part of parts)
    for (const [a, b] of pairs(part)) {
      const [ax, ay] = local(a, cos);
      const [bx, by] = local(b, cos);
      sum += Math.hypot(bx - ax, by - ay);
    }
  return sum;
}

/** A shape's length, and points spread evenly along its lines, about {@link SAMPLES} of them. */
function measured(parts: Part[], cos: number): Pick<Shape, "lengthM" | "samples"> {
  const length = lengthM(parts, cos);
  const step = length / SAMPLES;
  const out: number[] = [];
  for (const part of parts) {
    for (const [a, b] of pairs(part)) {
      const [lx, ly] = local(a, cos);
      const [mx, my] = local(b, cos);
      const n = step > 0 ? Math.max(1, Math.ceil(Math.hypot(mx - lx, my - ly) / step)) : 1;
      for (let k = 0; k < n; k++)
        out.push(a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n);
    }
    const last = part.at(-1);
    if (last && part.length > 1) out.push(last[0], last[1]);
  }
  return { lengthM: length, samples: Float64Array.from(out) };
}

/** The share of `a`'s length lying within {@link COVER_M} of `b`. */
function coverage(a: Shape, b: Shape, cos: number, budget: FoldBudget): number {
  const { samples } = a;
  const { segments, runs } = b;
  const perLat = M_PER_DEG;
  const perLon = M_PER_DEG * cos;
  const dLat = COVER_M / perLat;
  const dLon = COVER_M / Math.max(1, perLon);
  let near = 0;
  let steps = 0;
  /** Where the last sample lay near `b`: the next one most likely does too. */
  let hint = 0;
  const count = runs.length / ENDS;
  for (let s = 0; s < samples.length; s += 2) {
    const x = samples[s] as number;
    const y = samples[s + 1] as number;
    for (let tried = 0; tried < count; tried++) {
      const run = (hint + tried) % count;
      steps++;
      const box = run * ENDS;
      if (
        x < (runs[box] as number) - dLon ||
        y < (runs[box + 1] as number) - dLat ||
        x > (runs[box + 2] as number) + dLon ||
        y > (runs[box + 3] as number) + dLat
      )
        continue;
      const end = Math.min((run + 1) * RUN * ENDS, segments.length);
      let found = false;
      for (let i = run * RUN * ENDS; i < end && !found; i += ENDS) {
        steps++;
        const ax = ((segments[i] as number) - x) * perLon;
        const ay = ((segments[i + 1] as number) - y) * perLat;
        const dx = ((segments[i + 2] as number) - x) * perLon - ax;
        const dy = ((segments[i + 3] as number) - y) * perLat - ay;
        const len2 = dx * dx + dy * dy;
        const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
        const ex = ax + t * dx;
        const ey = ay + t * dy;
        found = ex * ex + ey * ey <= COVER_M * COVER_M;
      }
      if (found) {
        near++;
        hint = run;
        break;
      }
    }
  }
  budget.spend(steps);
  return samples.length === 0 ? 0 : near / (samples.length / 2);
}

/** Whether two shapes' bounding boxes come within {@link COVER_M} of each other. */
function shapesNear(a: Shape, b: Shape): boolean {
  const dLat = COVER_M / M_PER_DEG;
  const dLon = dLat / Math.max(0.1, Math.cos((((a.bbox[1] + a.bbox[3]) / 2) * Math.PI) / 180));
  return (
    a.bbox[0] - dLon <= b.bbox[2] &&
    b.bbox[0] - dLon <= a.bbox[2] &&
    a.bbox[1] - dLat <= b.bbox[3] &&
    b.bbox[1] - dLat <= a.bbox[3]
  );
}

const hours = (value: unknown): number | undefined => {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms / 3_600_000 : undefined;
};

const WORKS_OR_CLOSURE = new Set(["roadworks", "closure"]);
const kindsAgree = (a: unknown, b: unknown) =>
  a === b || (WORKS_OR_CLOSURE.has(a as string) && WORKS_OR_CLOSURE.has(b as string));

/** The overlap pass must protect restrictions in roadworks phases too. */
function statedEffects(record: Rec): unknown[] {
  const effects = record["effects"];
  const root: unknown[] = Array.isArray(effects) ? effects : [];
  const phases = object(record["details"])?.["phases"];
  if (!Array.isArray(phases)) return root;
  return root.concat(
    phases.flatMap((phase) => {
      const nested = object(phase)?.["effects"];
      return Array.isArray(nested) ? nested : [];
    }),
  );
}

/** An effect not completely read, or binding vehicles it does not name. */
function restrictionEvidence(value: unknown): boolean {
  const effect = object(value);
  return (
    effect !== undefined &&
    (object(effect["applicability"])?.["kind"] === "unknown" ||
      effect["normalization"] !== "complete")
  );
}

function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2),
  );
}

/** What a record's headlines say, one set of words for each language. */
const headlinesOf = (record: Rec): Set<string>[] =>
  (Array.isArray(record["headline"]) ? (record["headline"] as unknown[]) : [])
    .map(object)
    .flatMap((t) => (typeof t?.["text"] === "string" ? [words(t["text"])] : []))
    .filter((said) => said.size > 0);

/** Whether two records' headlines say the same, in any language they share. */
function headlinesAgree(a: Measure, b: Measure, budget: FoldBudget): boolean {
  return a.headlines.some((wa) =>
    b.headlines.some((wb) => {
      const [fewer, more] = wa.size < wb.size ? [wa, wb] : [wb, wa];
      budget.spend(WORD_STEPS * (1 + fewer.size));
      let shared = 0;
      for (const w of fewer) if (more.has(w)) shared++;
      return shared / (wa.size + wb.size - shared) >= 0.5;
    }),
  );
}

/** The road names and numbers a record states, normalised. */
function roadKeys(record: Rec): Set<string> {
  const roads = object(record["location"])?.["roads"];
  const keys = new Set<string>();
  for (const value of Array.isArray(roads) ? roads : []) {
    const road = object(value);
    if (typeof road?.["ref"] === "string") keys.add(road["ref"].replace(/\s+/g, "").toLowerCase());
    const names = road?.["name"];
    for (const name of Array.isArray(names) ? names : [names]) {
      const text = typeof name === "string" ? name : object(name)?.["text"];
      if (typeof text === "string" && text.trim()) keys.add(text.replace(/\s+/g, "").toLowerCase());
    }
  }
  return keys;
}

function roadsConflict({ roads: a }: Measure, { roads: b }: Measure, budget: FoldBudget): boolean {
  budget.spend(WORD_STEPS * a.size);
  return a.size > 0 && b.size > 0 && ![...a].some((road) => b.has(road));
}

const sourceOf = (record: Rec) => object(record["provenance"])?.["sourceId"];
/** The kinds of effect a record states, as one comparable key. */
const effectKinds = (effects: unknown[]) =>
  [...new Set(effects.map((e) => object(e)?.["kind"]))].map(String).sort().join(",");

/** A record as it is compared with others: everything a comparison asks of it, worked out once. */
export interface Measure {
  source: unknown;
  kind: unknown;
  shape: Shape;
  /** Hours since 1970; absent where the record states none. */
  start: number | undefined;
  end: number | undefined;
  /** Whether it states effects, and their kinds as one comparable text. */
  hasEffects: boolean;
  effectKinds: string;
  /** Whether an effect of it was not completely read, or binds vehicles it does not name. */
  evidence: boolean;
  headlines: readonly Set<string>[];
  roads: ReadonlySet<string>;
}

/** A record as a {@link Measure}, or undefined when it has no shape to compare. */
export function measureOf(record: Rec): Measure | undefined {
  const shape = shapeOf(record);
  if (shape === undefined) return undefined;
  const effects = statedEffects(record);
  const validity = object(record["validity"]);
  return {
    source: sourceOf(record),
    kind: record["kind"],
    shape,
    start: hours(validity?.["start"]),
    end: hours(validity?.["end"]),
    hasEffects: effects.length > 0,
    effectKinds: effectKinds(effects),
    evidence: effects.some(restrictionEvidence),
    headlines: headlinesOf(record),
    roads: roadKeys(record),
  };
}

/**
 * Whether `a` and `b`, of different sources, are one measure: undefined when
 * not, else the one whose record survives (the one covering the other).
 */
export function sameMeasureAcrossSources(
  a: Measure,
  b: Measure,
  budget: FoldBudget,
): Measure | undefined {
  budget.spend(1);
  if (a.source === b.source || !kindsAgree(a.kind, b.kind)) return undefined;
  if (a.hasEffects && b.hasEffects && a.effectKinds !== b.effectKinds) return undefined;
  if (a.evidence && b.evidence) return undefined;
  if (a.start === undefined || a.end === undefined || b.start === undefined || b.end === undefined)
    return undefined;
  const [sa, sb] = [a.shape, b.shape];
  if (!shapesNear(sa, sb)) return undefined;
  const dStart = Math.abs(a.start - b.start);
  const dEnd = Math.abs(a.end - b.end);
  // A day's slack absorbs dates written as days; a night closure a day later
  // is the next night's, so the slack is at most half the shorter record.
  const day = Math.min(SAME_DAY_H, Math.min(a.end - a.start, b.end - b.start) / 2);
  const sameDays = dStart <= day && dEnd <= day;
  const oneDay = (dStart <= day && dEnd <= SAME_MONTH_H) || (dEnd <= day && dStart <= SAME_MONTH_H);
  if (!sameDays && !(oneDay && headlinesAgree(a, b, budget))) return undefined;
  const point = sa.lengthM < POINT_M || sb.lengthM < POINT_M;
  // A point near a line or another point may be another report, or on a crossing road.
  if (point && (!headlinesAgree(a, b, budget) || roadsConflict(a, b, budget))) return undefined;
  const cos = cosAt(sa.bbox);
  const aInB = coverage(sa, sb, cos, budget);
  if (!point && aInB < 0.3) return undefined;
  const bInA = coverage(sb, sa, cos, budget);
  if (!point && bInA < 0.3) return undefined;
  if (Math.max(aInB, bInA) < (sameDays ? 0.8 : 0.6)) return undefined;
  if (a.evidence) return a;
  if (b.evidence) return b;
  // Stated effects (a closure, a limit) are what routing reads: their record stays.
  if (a.hasEffects && !b.hasEffects) return a;
  if (b.hasEffects && !a.hasEffects) return b;
  // `b` lies further along `a` than `a` along `b`: `a` covers it. Equal, the earlier stays.
  return aInB > bInA ? b : a;
}
