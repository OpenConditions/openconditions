import { expect, it } from "vitest";
import { digitrafficRestrictionDetails } from "../digitraffic-restrictions.js";

it("keeps an unsupported height unit as record evidence beside a valid height limit", () => {
  const restrictions = [
    { type: "VEHICLE_HEIGHT_LIMIT", restriction: { quantity: 550, unit: "cm" } },
    { type: "VEHICLE_HEIGHT_LIMIT", restriction: { quantity: 4, unit: "m" } },
  ];
  const details = digitrafficRestrictionDetails(
    { situationId: "test", announcements: [{ roadWorkPhases: [{ restrictions }] }] },
    {
      id: "test-restrictions",
      attribution: "test",
      license: "CC0-1.0",
      licenseUrl: "https://example.test/license",
    },
  );
  expect(details).toMatchObject({
    completeness: "partial",
    facts: [{ dimension: "height", value: 4, unit: "m" }],
    issues: [
      {
        code: "unsupported_unit",
        factId: null,
        sourcePath: "announcements[0].roadWorkPhases[0].restrictions[0]",
        sourceTokens: { quantity: 550, unit: "cm" },
      },
    ],
  });
});
