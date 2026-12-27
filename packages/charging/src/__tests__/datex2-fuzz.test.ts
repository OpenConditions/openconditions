import { fuzzTimeout, pinnedOrUnavailable, xsdEnumerations } from "@openconditions/conformance";
import { DATEX2_V3 } from "@openconditions/conformance/standards/datex2-v3";
import { beforeAll, describe, expect, test } from "vitest";
import { catalogFeed, datexFixture, parseContext } from "./helpers/charging-feed.js";
import { fuzzXml, parseFeed, parseProblems } from "./helpers/fuzz.js";
import { lithuanianTable } from "./helpers/lithuanian-table.js";
import { fullAndStatus } from "./helpers/status-only.js";

/**
 * Random DATEX II v3 energy infrastructure publications through the real
 * format: the captured tables and status with elements deleted and repeated,
 * enumerated values swapped for others of the same DATEX enumeration, and
 * texts, numbers, times and language tags made awkward. Every record seals.
 */

let enumerations: string[][] = [];
let unavailable: string | undefined;

beforeAll(async () => {
  const pinned = await pinnedOrUnavailable(DATEX2_V3);
  if ("unavailable" in pinned) unavailable = pinned.unavailable;
  else enumerations = xsdEnumerations(pinned.files).map((e) => e.values);
}, 120_000);

/** Below the publication's table: the payload root and its type stay readable. */
const inTable = (path: string) => path.split("/").length > 2;

describe("DATEX II v3 energy infrastructure", () => {
  for (const [label, feed, name] of [
    ["the DGT table (energy infrastructure namespace)", "es-dgt-charging", "es-dgt-energy.xml"],
    ["the Slovenian table (AFIR profile)", "si-nap-charging", "si-nap-energy.xml"],
  ] as const) {
    test(
      label,
      async ({ skip }) => {
        if (unavailable) skip(unavailable);
        await fuzzXml(
          datexFixture(name).toString("utf8"),
          { enumerations, within: inTable, runs: 100 },
          (xml) => parseProblems(parseFeed(feed, { main: [Buffer.from(xml)] })),
        );
      },
      fuzzTimeout(10_000),
    );
  }

  test("a status publication for different sites leaves every reading unplaced", () => {
    const { full, status } = fullAndStatus(
      "datex2",
      catalogFeed("es-dgt-charging"),
      {
        main: [datexFixture("si-nap-energy.xml")],
        status: [datexFixture("lt-energy-status.xml")],
      },
      parseContext("2026-10-17T08:00:00Z"),
    );
    expect(full.features).toHaveLength(2);
    expect(full.observations).toEqual([]);
    expect(status.observations).toEqual([]);
    expect(status.rejected).toBe(17);
  });

  test(
    "a status publication",
    async ({ skip }) => {
      if (unavailable) skip(unavailable);
      const main = [Buffer.from(lithuanianTable)];
      const status = datexFixture("lt-energy-status.xml");
      const baseline = parseFeed("es-dgt-charging", { main, status: [status] });
      expect(parseProblems(baseline)).toEqual([]);
      expect(baseline.out.observations).toContainEqual(
        expect.objectContaining({
          subject: {
            kind: "feature",
            featureId: "oc:feature:es-dgt-charging:EGI-S-258",
            componentKey: "0",
          },
          result: expect.objectContaining({ value: "available" }),
        }),
      );
      await fuzzXml(status.toString("utf8"), { enumerations, within: inTable, runs: 100 }, (xml) =>
        parseProblems(parseFeed("es-dgt-charging", { main, status: [Buffer.from(xml)] })),
      );
    },
    fuzzTimeout(10_000),
  );
});
