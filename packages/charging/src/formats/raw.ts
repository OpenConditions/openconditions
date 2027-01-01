import { listAt, readAnswer } from "@openconditions/ingest-framework/importer";

/** A parsed JSON object whose members the format reads one by one. */
export type Raw = Record<string, unknown>;

export const isRecord = (value: unknown): value is Raw =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The records of an answer: the wrapper's list, or the list itself. Throws where it has neither. */
export function rowsOf(bodies: readonly Buffer[] | undefined, key = "data"): Raw[] {
  return (bodies ?? []).flatMap((body) => {
    const what = `the answer with ${key}`;
    return readAnswer(body, what, (doc) =>
      listAt(doc, what, Array.isArray(doc) ? undefined : key),
    ).filter(isRecord);
  });
}

/** A trimmed non-empty string, or a number as text; undefined for anything else. */
export const text = (value: unknown): string | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  return t === "" ? undefined : t;
};

/** A positive number written as a number or as text (`"230"`, `"3,5"`). */
export const positiveNumber = (value: unknown): number | undefined => {
  const t = text(value);
  const n = t === undefined ? Number.NaN : Number(t.replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** A positive whole number written as a number or as text, one a double holds exactly. */
export const positiveInteger = (value: unknown): number | undefined => {
  const n = positiveNumber(value);
  return n !== undefined && Number.isSafeInteger(n) ? n : undefined;
};

/** The three-phase IEC 60309 plug a facility's current rating names; unknown without one. */
export function threePhaseStandard(amperes: number | undefined): string {
  if (amperes === undefined) return "UNKNOWN";
  if (amperes <= 16) return "IEC_60309_2_three_16";
  if (amperes <= 32) return "IEC_60309_2_three_32";
  return "IEC_60309_2_three_64";
}

/** A `[lon, lat]` the model can place: inside the globe and not the null island. */
export function placeAt(lat: number, lon: number): [number, number] | undefined {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return undefined;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return undefined;
  return [lon, lat];
}

/** The `[lon, lat]` of a coordinate written with a decimal comma or point. */
export function placeFromText(lat: unknown, lon: unknown): [number, number] | undefined {
  const toNumber = (v: unknown) => {
    const t = text(v);
    return t === undefined ? Number.NaN : Number(t.replace(",", "."));
  };
  return placeAt(toNumber(lat), toNumber(lon));
}

/**
 * Why a coordinate pair placed nothing: a position not written at all, or
 * written as the null island a missing one stands in for, is no geometry; one
 * written but unreadable or off the globe is malformed.
 */
export function unplacedReason(lat: unknown, lon: unknown): "no_geometry" | "malformed" {
  const [a, b] = [text(lat), text(lon)];
  if (a === undefined || b === undefined) return "no_geometry";
  const zero = (t: string) => Number(t.replace(",", ".")) === 0;
  return zero(a) && zero(b) ? "no_geometry" : "malformed";
}
