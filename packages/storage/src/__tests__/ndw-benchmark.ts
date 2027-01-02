import { lookupDrafts } from "./latest-lookup-fixture.js";

// A site speed and volume followed by ten channel readings.
export const indices = [0, 1, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3] as const;

const site = lookupDrafts(indices.length, 0, { indices, source: "nl-ndw-flow" })[0]!;
export const start = Date.parse((site["freshness"] as { fetchedAt: string }).fetchedAt);
export const cycleTime = (cycle: number) => start + cycle * 300_000;
