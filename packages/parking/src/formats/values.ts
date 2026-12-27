export const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

export const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** A bare JSON array. The provider and role identify a malformed body. */
export function bareArray<T>(body: Buffer, label: string): T[] {
  const doc = JSON.parse(body.toString("utf8")) as unknown;
  if (!Array.isArray(doc)) throw new Error(`${label} body is not an array`);
  return doc as T[];
}
