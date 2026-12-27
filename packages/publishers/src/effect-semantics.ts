import { type Effect, effectValidity, type Validity } from "@openconditions/model";

export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, item]) => [k, sort(item)]),
      );
    }
    return v;
  };
  return JSON.stringify(sort(value));
}

/** Whether the effect has its own geometry instead of inheriting the situation's. */
export const hasOwnPlace = (effect: Effect): boolean =>
  (effect.location as { geometry?: unknown } | undefined)?.geometry != null;

/** Stable comparison of canonical semantics, excluding record identity/provenance.
 * Keep unprojected fields: equal wire events can still describe different restrictions.
 */
export function effectSemantics(effect: Effect, validity: Validity): string {
  const { id: _id, sourceRecordRef: _ref, source: _source, ...fields } = effect;
  return canonicalJson({ ...fields, validity: effectValidity(effect, validity) });
}
