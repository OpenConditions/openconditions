import { describe, expect, it } from "vitest";
import { routingSpeedCsv } from "../publish-routes.js";

const row = (wayId: number, derived: boolean) => ({
  wayId,
  dir: "f",
  currentKph: 72,
  freeFlowKph: 100,
  los: "heavy",
  fromFraction: 0,
  toFraction: 1,
  shape: null,
  permissionLicenses: ["CC0-1.0"],
  derived,
  speedSource: derived ? "nl-ndw-traveltimes" : "nl-ndw-flow",
  speedSites: [String(wayId)],
  validUntil: derived ? new Date(1_767_226_500_000) : null,
  refreshedAt: new Date(1_767_225_600_000),
});
const ways = (csv: string) =>
  csv
    .split("\n")
    .slice(1)
    .map((line) => Number(line.split(",")[0]));

describe("the routing speed feed", () => {
  const rows = [row(1, true), row(2, false), row(3, true), row(4, false)];

  it("lists measured speeds before those derived from travel times", () => {
    const { csv, served } = routingSpeedCsv(rows, true);
    expect(ways(csv)).toEqual([2, 4, 1, 3]);
    expect(served.map((r) => r.wayId)).toEqual([2, 4, 1, 3]);
    expect(csv.split("\n").map((line) => line.split(",")[8])).toEqual([
      "valid_until_ms",
      "",
      "",
      "1767226500000",
      "1767226500000",
    ]);
    expect(csv.split("\n").map((line) => line.split(",")[9])).toEqual([
      "speed_sites",
      "nl-ndw-flow:1767225600000:1",
      "nl-ndw-flow:1767225600000:2",
      "nl-ndw-traveltimes:1767225600000:3",
      "nl-ndw-traveltimes:1767225600000:4",
    ]);
  });

  it("leaves travel times out where they would make a router refuse the feed", () => {
    const measured = rows.filter((r) => !r.derived);
    for (const includeSites of [false, true]) {
      const alone = routingSpeedCsv(measured, includeSites).csv;
      // Room for the measured speeds to the byte.
      const { csv, served } = routingSpeedCsv(rows, includeSites, Buffer.byteLength(alone));
      expect(csv).toBe(alone);
      expect(served).toEqual(measured);
    }
  });

  it("returns a feed without travel times as it is", () => {
    const measured = rows.filter((r) => !r.derived);
    expect(routingSpeedCsv(measured, false, 1).served).toBe(measured);
  });
});
