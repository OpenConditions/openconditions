import { fixture } from "./hazards-feed.js";

export interface Collection {
  features: { properties: Record<string, unknown>; geometry: unknown }[];
}

/** Each mutation starts from a fresh parse of the capture. */
export const collection = (name: string): Collection =>
  JSON.parse(fixture(name).toString("utf8")) as Collection;
export const buffer = (c: unknown) => Buffer.from(JSON.stringify(c));
