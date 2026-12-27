import { observationId } from "@openconditions/model";
import { lookupDrafts } from "./latest-lookup-fixture.js";

type Rec = Record<string, unknown>;
// A site speed and volume followed by ten channel readings.
export const indices = [0, 1, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3] as const;
export const source = "nl-ndw-flow";

// Decode and strip the NDW records before timing. The first reading is the site's
// own, so its provider record ID identifies the site shared by all the channels.
const samples = lookupDrafts(indices.length, 0, { indices, source });
const site = samples[0]!;
const featureId = `oc:feature:${source}:${(site["provenance"] as Rec)["recordId"]}`;
export const start = Date.parse((site["freshness"] as { fetchedAt: string }).fetchedAt);
export const cycleTime = (cycle: number) => start + cycle * 300_000;

/** The WAL experiment groups channels at a site. Lookup experiments use distinct sites. */
export function groupedDrafts(rows: number, cycle: number): Rec[] {
  return Array.from({ length: rows }, (_, i) => {
    const index = i % samples.length;
    const draft = samples[index]!;
    const subject = draft["subject"] as Rec;
    const end = new Date(cycleTime(cycle)).toISOString();
    const next = {
      ...draft,
      subject: {
        ...subject,
        featureId: `${featureId}-bench-${Math.floor(i / samples.length)}`,
        ...(subject["componentKey"] === undefined
          ? {}
          : { componentKey: `${subject["componentKey"]}-${Math.floor(index / 2)}` }),
      },
      provenance: { ...(draft["provenance"] as Rec) },
      phenomenonTime: { start: new Date(cycleTime(cycle) - 60_000).toISOString(), end },
      freshness: { fetchedAt: end },
    };
    return {
      ...next,
      id: observationId(source, next as unknown as Parameters<typeof observationId>[1]),
    };
  });
}
