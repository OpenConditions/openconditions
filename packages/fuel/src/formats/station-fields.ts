/** A missing coordinate is unplaced. A present non-number is malformed. */
export const coordinate = (value: unknown): number | undefined =>
  value === undefined || value === null ? undefined : typeof value === "number" ? value : NaN;

export const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value.trim() || undefined : undefined;
