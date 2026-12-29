import { contentHash } from "@openconditions/model";
import { describe, expect, it } from "vitest";
import { expectValid, feature, m, observation, registry } from "./network-drafts.js";

describe("travel times", () => {
  const route = feature("travel_time_route", "100357", {
    length: m(2400),
    freeFlowTravelTime: { value: 120, unit: "s" },
    fromName: [{ lang: "nb", text: "Sandvika" }],
    toName: [{ lang: "nb", text: "Lysaker" }],
  });

  it("observes a journey time in seconds on its route", () => {
    expectValid(route);
    expectValid(
      observation(route, "traffic.travel_time", { type: "quantity", value: 142, unit: "s" }),
    );
    expect(
      registry.validateDraft(
        observation(route, "traffic.travel_time", { type: "quantity", value: 2.4, unit: "min" }),
      ).ok,
    ).toBe(false);
  });

  it("keeps how the time was made apart from what identifies its series", () => {
    const reading = (measurement?: Record<string, unknown>) => ({
      ...observation(route, "traffic.travel_time", { type: "quantity", value: 25.5, unit: "s" }),
      ...(measurement === undefined ? {} : { measurement }),
    });
    const published = {
      method: "reconstituted",
      routeLength: { value: 2400, unit: "m" },
      expected: { value: 34.2, unit: "s" },
      availabilityPct: 98.743774,
      coveragePct: 25,
      timelinessPct: 48.12018,
    };
    expectValid(reading());
    expectValid(reading(published));
    // An invalid score, an undeclared field and an empty object say nothing a reader could use.
    for (const wrong of [{ coveragePct: 101 }, { timelinessPct: -1 }, { vehicles: 12 }, {}]) {
      expect(registry.validateDraft(reading(wrong)).ok).toBe(false);
    }
    // The content hash covers it, so a correction to a score replaces the stored reading.
    expect(contentHash(reading(published))).not.toBe(
      contentHash(reading({ ...published, timelinessPct: 90 })),
    );
  });

  it("refuses a measurement on a property that declares none", () => {
    const level = observation(route, "traffic.los", {
      type: "category",
      value: "free_flow",
      vocabulary: "los",
    });
    expect(registry.validateDraft({ ...level, measurement: { method: "best" } }).ok).toBe(false);
  });

  it("states the carriageways a route joins and what observes its traffic", () => {
    expectValid({
      ...route,
      details: {
        ...(route["details"] as object),
        equipment: "probe",
        startCarriageway: "main",
        endCarriageway: "exit",
      },
    });
  });

  it("observes the level of service a publisher states per route", () => {
    expectValid(
      observation(route, "traffic.los", {
        type: "category",
        value: "free_flow",
        vocabulary: "los",
      }),
    );
  });

  it("reads DATEX travel times and their trend", () => {
    const cw = registry.crosswalk;
    expect(cw.property("datex2_v3", "TravelTimeData/travelTime")).toBe("traffic.travel_time");
    expect(cw.property("datex2_v3", "TravelTimeData/freeFlowTravelTime")).toBeUndefined();
    expect(cw.value("trend", "datex2_v3", "travelTimeTrendType:increasing")).toBe("rising");
    expect(cw.value("trend", "datex2_v2", "travelTimeTrendType:_extended")).toBeUndefined();
    expect(cw.valueTargetCode("trend", "datex2_v3", "falling", "travelTimeTrendType")).toBe(
      "travelTimeTrendType:decreasing",
    );
  });
});
