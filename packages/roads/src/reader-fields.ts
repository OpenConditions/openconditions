/** Preserve whitespace and numeric zero in IDs, provider codes and text fields. */
export function str(v: unknown): string | undefined {
  if (typeof v === "string") return v.length > 0 ? v : undefined;
  if (typeof v === "number") return String(v);
  return undefined;
}

/**
 * What an entry that cannot be read is listed under: the first of the ids it may have that it
 * states. One in a form nobody reads names nothing, and then no other does in its place.
 */
export function statedId(...ids: readonly unknown[]): string | undefined {
  const id = ids.find((one) => one != null && (typeof one !== "string" || one.trim() !== ""));
  return typeof id === "string" || typeof id === "number" ? String(id) : undefined;
}

export function num(raw: unknown): number | undefined {
  if (raw == null || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}
