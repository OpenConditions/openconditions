import { createHash } from "node:crypto";
import type { DirectionRef, Effect, Validity } from "@openconditions/model";
import type { CifsType, CifsXsdSubtype } from "@openconditions/model-roads";
import { xmlChars } from "./xml.js";

export type CifsRec = Record<string, unknown>;

export interface CifsLane {
  order: number;
  type: "LANE";
  status: "OPEN" | "CLOSED";
}

export interface CifsSchedule {
  everyday?: string;
  monday?: string;
  tuesday?: string;
  wednesday?: string;
  thursday?: string;
  friday?: string;
  saturday?: string;
  sunday?: string;
}

export interface CifsSource {
  reference: string;
  name?: string;
  url?: string;
}

export interface CifsParentEvent {
  id: string;
}

export interface CifsIncident {
  id: string;
  parent_event?: CifsParentEvent;
  creationtime?: string;
  updatetime?: string;
  source?: CifsSource;
  type: Exclude<CifsType, "CONSTRUCTION" | "CHIT_CHAT">;
  subtype?: CifsXsdSubtype;
  description: string;
  street: string;
  polyline: string;
  direction: "ONE_DIRECTION" | "BOTH_DIRECTIONS";
  lanes?: CifsLane[];
  starttime?: string;
  endtime?: string;
  schedule?: CifsSchedule;
}

export interface CifsFeed {
  timestamp?: string;
  incidents: CifsIncident[];
}

export interface InternalIncidentResult {
  incident: CifsIncident;
  isSplit: boolean;
  rawSituationId: string;
  splitEffectId?: string;
}

/**
 * `xs:dateTime` in XML Schema 1.0 (as enforced by `xmllint-wasm`) rejects year
 * `0000`, so timestamps clamp to `[0001-01-01T00:00:00Z, 9999-12-31T23:59:59Z]`.
 */
const FIRST_WIRE_TIME = Date.parse("0001-01-01T00:00:00Z");
const LAST_WIRE_TIME = Date.parse("9999-12-31T23:59:59Z");

/** Unicode scalar value (code-point) length matching XML Schema `xs:minLength`. */
export function codePointLength(value: string): number {
  let count = 0;
  for (const _ of value) count++;
  return count;
}

export function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

export function wireTime(value: string): string {
  const ms = Date.parse(value);
  const clamped = Number.isFinite(ms)
    ? Math.min(Math.max(ms, FIRST_WIRE_TIME), LAST_WIRE_TIME)
    : FIRST_WIRE_TIME;
  return new Date(clamped).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = xmlChars(value).trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Encodes an incident ID segment so root IDs (no `#`) and split IDs (`root#effect`)
 * occupy disjoint, poll-stable namespaces and XML 1.0 §3.3.3 attribute whitespace
 * normalization (`\t`, `\n`, `\r` → space) cannot collapse distinct IDs.
 */
export function encodeIdPart(value: string): string {
  return xmlChars(value)
    .trim()
    .replace(/%/g, "%25")
    .replace(/#/g, "%23")
    .replace(/\t/g, "%09")
    .replace(/\n/g, "%0A")
    .replace(/\r/g, "%0D");
}

export const firstText = (value: unknown): string | undefined =>
  cleanText((value as { text?: string }[] | undefined)?.[0]?.text);

export function fmtCoord(n: number): string {
  const s = n.toFixed(6);
  return s === "-0.000000" ? "0.000000" : s;
}

export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as CifsRec)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, item]) => [k, sort(item)]),
      );
    }
    return v;
  };
  return JSON.stringify(sort(value));
}

export function validityKey(v: Validity): string {
  const start = v.start !== undefined ? Date.parse(v.start) : null;
  const end = v.end !== undefined ? Date.parse(v.end) : null;
  return canonicalJson({
    start: Number.isFinite(start) ? start : null,
    end: Number.isFinite(end) ? end : null,
    periods: v.periods ?? null,
    exceptions: v.exceptions ?? null,
  });
}

export function directionKey(d: DirectionRef | undefined): string {
  return canonicalJson(d ?? null);
}

export const hasOwnPlace = (effect: Effect): boolean =>
  (effect.location as { geometry?: unknown } | undefined)?.geometry != null;

export function effectiveLocationOf(situation: CifsRec, effect?: Effect): CifsRec {
  const base = situation["location"] as CifsRec;
  if (!effect || !hasOwnPlace(effect)) return base;
  return { ...base, ...(effect.location as CifsRec) };
}

export function effectiveDirectionOf(
  situation: CifsRec,
  effect?: Effect,
): DirectionRef | undefined {
  if (effect?.direction !== undefined) return effect.direction;
  if (effect?.location?.direction !== undefined) return effect.location.direction;
  return (situation["location"] as CifsRec | undefined)?.["direction"] as DirectionRef | undefined;
}
