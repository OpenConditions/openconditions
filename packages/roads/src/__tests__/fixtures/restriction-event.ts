import { restrictionDetails } from "@openconditions/model-roads/testing";
import type { RoadEvent } from "../../model.js";

export { restrictionDetails };

export function restrictionEvent(): RoadEvent {
  return {
    id: "fi-digitraffic-events:GUID50465935",
    source: "fi-digitraffic-events",
    sourceFormat: "digitraffic",
    domain: "roads",
    kind: "event",
    type: "roadworks",
    category: "planned",
    isPlanned: true,
    severity: "high",
    severitySource: "declared",
    headline: "Tie 104, Raasepori. Tietyö.",
    geometry: { type: "Point", coordinates: [23.536928, 60.117282] },
    status: "active",
    validFrom: "2026-06-11T21:00:00.000Z",
    validTo: "2026-12-14T21:59:59.999Z",
    roads: [{ name: "104", ref: "104" }],
    direction: "both",
    origin: {
      kind: "feed",
      attribution: {
        provider: "Fintraffic / Digitraffic",
        license: "CC-BY-4.0",
        url: "https://creativecommons.org/licenses/by/4.0/",
      },
    },
    dataUpdatedAt: "2026-08-28T04:18:02.629Z",
    fetchedAt: "2026-09-12T07:14:00.000Z",
    isStale: false,
    restrictionDetails: restrictionDetails(),
  };
}
