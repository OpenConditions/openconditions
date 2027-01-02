import { describe, expect, it } from "vitest";
import { type CongestionBasis, congestionDrafts } from "../congestion.js";

const source = {
  id: "nl-ndw-flow",
  attribution: "NDW",
  license: "CC0-1.0",
  country: "NL",
};

const draft = (over: Partial<CongestionBasis> = {}, format = "bonn") =>
  congestionDrafts(
    [
      {
        site: "S4",
        geometry: { type: "Point", coordinates: [5, 52] },
        at: "2026-09-18T09:59:00.000Z",
        los: "stationary",
        fetchedAt: "2026-09-18T10:00:00.000Z",
        ...over,
      },
    ],
    { source, format },
  )[0]!;

describe("congestionDrafts", () => {
  const site = { class: "feature", id: "oc:feature:nl-ndw-flow:S4" };

  it("marks congestion computed from a site's readings as derived from that site", () => {
    const d = draft({ freeFlowSource: "native" });
    expect(d["id"]).toBe("oc:situation:nl-ndw-flow:S4:congestion");
    expect(d).not.toHaveProperty("headline");
    expect(d["provenance"]).toMatchObject({
      origin: "derived",
      recordId: "S4:congestion",
      derivedFrom: { records: [site], method: "los_threshold", version: "1" },
    });
    expect(d["details"]).toEqual({
      kind: "congestion",
      v: 1,
      los: "stationary",
      derivedFrom: site,
      freeFlowSource: "native",
    });
    expect(d["severity"]).toMatchObject({ source: "derived" });
  });

  it("drafts one per line of a site, each naming the site", () => {
    const d = draft({ line: "S4/2" });
    expect(d["id"]).toBe("oc:situation:nl-ndw-flow:S4/2:congestion");
    expect(d["details"]).toMatchObject({ derivedFrom: site });
  });

  it("keeps the level of a blocked road, which has no subtype", () => {
    const d = draft({ los: "blocked" });
    expect(d).not.toHaveProperty("subtype");
    expect(d["details"]).toMatchObject({ los: "blocked" });
  });

  it("holds for the readings' freshness window", () => {
    expect(draft()["freshness"]).toEqual({
      fetchedAt: "2026-09-18T10:00:00.000Z",
      expiresAt: "2026-09-18T10:15:00.000Z",
    });
  });

  it("keeps the record id a DATEX site's congestion is known by", () => {
    expect(draft()).not.toHaveProperty("externalIds");
    expect(draft({}, "datex2-measured")["externalIds"]).toEqual([
      { scheme: "datex:record", id: "S4:congestion" },
    ]);
  });
});
