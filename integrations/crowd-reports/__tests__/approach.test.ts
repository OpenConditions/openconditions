import type { IncidentAlert } from "@openmapx/web-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isCrowdIncident, selectCrowdApproach } from "../src/web/approach.js";
import { installWebSdkHost, resetWebSdkHost } from "./support/web-sdk.js";

function incident(
  id: string,
  alongMeters: number,
  origin: IncidentAlert["origin"] = "crowd",
): IncidentAlert {
  return {
    id,
    type: "traffic_incident",
    coord: [0, 0],
    alongMeters,
    kind: "incident",
    eventType: "obstruction",
    severity: "moderate",
    origin,
    headline: [{ lang: "en", text: "Hazard" }],
    closesRoad: false,
    geometry: { type: "Point", coordinates: [0, 0] },
    approach: { leadSec: 14, minM: 250, maxM: 1000 },
  };
}

describe("isCrowdIncident", () => {
  it("recognizes crowd reports by their origin, not their id", () => {
    expect(isCrowdIncident({ origin: "crowd" })).toBe(true);
    expect(isCrowdIncident({ origin: "feed" })).toBe(false);
    expect(isCrowdIncident({ origin: "federation" })).toBe(false);
    expect(isCrowdIncident({ origin: "derived" })).toBe(false);
  });
});

describe("selectCrowdApproach", () => {
  beforeEach(() => {
    installWebSdkHost();
  });

  afterEach(() => {
    resetWebSdkHost();
  });

  it("prompts on a crowd report ahead", () => {
    const chosen = selectCrowdApproach([incident("near", 200)], 0, 0);
    expect(chosen?.id).toBe("near");
  });

  it("ignores authoritative-feed incidents and reports behind the driver", () => {
    expect(selectCrowdApproach([incident("crowd:feed", 200, "feed")], 0, 0)).toBeNull();
    expect(selectCrowdApproach([incident("behind", 100)], 300, 0)).toBeNull();
  });

  it("suppresses dismissed ids", () => {
    const incidents = [incident("a", 200)];
    expect(selectCrowdApproach(incidents, 0, 0, ["a"])).toBeNull();
    expect(selectCrowdApproach(incidents, 0, 0, [])?.id).toBe("a");
  });
});
