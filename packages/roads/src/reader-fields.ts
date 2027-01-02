/** A document for a reader that reports its own hard failure; undefined where it is no JSON. */
export function parseJson(input: string | Buffer): unknown {
  try {
    return JSON.parse(Buffer.isBuffer(input) ? input.toString("utf8") : input);
  } catch {
    return undefined;
  }
}

/** Preserve whitespace and numeric zero in IDs, provider codes and text fields. */
export function str(v: unknown): string | undefined {
  if (typeof v === "string") return v.length > 0 ? v : undefined;
  if (typeof v === "number") return String(v);
  return undefined;
}

export function num(raw: unknown): number | undefined {
  if (raw == null || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}
