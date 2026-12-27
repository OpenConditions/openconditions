import type { SituationClaim } from "@openconditions/contrib-client";
import { landClaim, sealRecord } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import { expect, it } from "vitest";
import {
  buildReportClaim,
  defaultSeverityForCategory,
  REPORT_CATEGORIES,
  type ReportCategory,
} from "../../integrations/crowd-reports/src/web/claim.js";

const expected = {
  road_closure: { kind: "closure", type: "closure", subtype: "full" },
  lane_closure: { kind: "closure", type: "closure", subtype: "lane" },
  accident: { kind: "incident", type: "accident" },
  stopped_vehicle: { kind: "incident", type: "breakdown", subtype: "disabled_vehicle" },
  hazard_object: { kind: "incident", type: "obstruction", subtype: "object" },
  hazard_weather: { kind: "weather_condition", type: "weather" },
  hazard_animal: { kind: "incident", type: "obstruction", subtype: "animal" },
  jam: { kind: "congestion", type: "congestion", subtype: "queuing" },
  roadworks: { kind: "roadworks", type: "works" },
  other: { kind: "other", type: "other" },
} satisfies Record<ReportCategory, Pick<SituationClaim, "kind" | "type" | "subtype">>;

it("lands and seals every report dialog category with the production registry", () => {
  const registry = productionRegistry();
  const instanceId = "oc.example.org";
  const now = "2026-10-01T12:00:00Z";
  const keyId = "GlQczzclqGJy6D0X9dNq8pSYKRfkCqszpEp5g3ZGlwY";
  expect([...REPORT_CATEGORIES].sort()).toEqual(Object.keys(expected).sort());
  for (const category of REPORT_CATEGORIES) {
    const claim = buildReportClaim({
      category,
      fuzziness: "here",
      lon: 8.5596,
      lat: 49.1463,
      severityLevel: defaultSeverityForCategory(category),
      reportedAt: "2026-10-01T11:59:00Z",
      nonce: `report-dialog-${category}`,
    });
    const landed = landClaim(
      registry,
      { claim, keyId },
      {
        instanceId,
        now,
        attribution: { provider: instanceId, license: "CC0-1.0" },
      },
    );
    expect(landed, category).toMatchObject({ ok: true });
    if (!landed.ok) continue;
    const sealed = sealRecord(registry, landed.draft, { instanceId, revision: 1, recordedAt: now });
    expect(sealed, category).toMatchObject({ ok: true, value: expected[category] });
    if (sealed.ok && category === "lane_closure") {
      expect(sealed.value["effects"]).toEqual([
        expect.objectContaining({
          kind: "lane_restriction",
          normalization: "complete",
          vehicleImpact: "some_lanes_closed",
        }),
      ]);
      expect(sealed.value).not.toHaveProperty("effects.0.lanesClosed");
    }
  }
});
