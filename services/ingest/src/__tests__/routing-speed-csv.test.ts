import { SegmentSpeedCsv, type SegmentSpeedCsvRow } from "@openconditions/publishers";
import { describe, expect, it } from "vitest";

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
  validUntil: new Date(derived ? 1_767_226_500_000 : 1_767_225_700_000),
  refreshedAt: new Date(1_767_225_600_000),
});
function routingSpeedCsv(
  rows: (SegmentSpeedCsvRow & { derived?: boolean })[],
  coverage: boolean,
  limit?: number,
) {
  const csv = new SegmentSpeedCsv(coverage ? "deadlines" : "plain", limit);
  for (const r of rows) csv.add(r);
  return csv.finish();
}

const ways = (csv: string) =>
  csv
    .split("\n")
    .slice(1)
    .map((line) => Number(line.split(",")[0]));

describe("the routing speed feed", () => {
  const rows = [row(1, true), row(2, false), row(3, true), row(4, false)];

  it("lists measured speeds before those derived from travel times", () => {
    const csv = routingSpeedCsv(rows, true);
    expect(ways(csv)).toEqual([2, 4, 1, 3]);
    expect(csv.split("\n").map((line) => line.split(",")[8])).toEqual([
      "valid_until_ms",
      "1767225700000",
      "1767225700000",
      "1767226500000",
      "1767226500000",
    ]);
    expect(csv.split("\n").map((line) => line.split(",")[9])).toEqual([
      "speed_sites",
      "nl-ndw-flow:1767225600000:2",
      "nl-ndw-flow:1767225600000:4",
      "nl-ndw-traveltimes:1767225600000:1",
      "nl-ndw-traveltimes:1767225600000:3",
    ]);
  });

  it("refuses a partial replacement even if all measured rows fit", () => {
    const measured = rows.filter((r) => !r.derived);
    for (const includeSites of [false, true]) {
      const alone = routingSpeedCsv(measured, includeSites);
      expect(() => routingSpeedCsv(rows, includeSites, Buffer.byteLength(alone))).toThrow(/limit/);
    }
  });

  it("counts the header, newlines and every measured row, even without coverage", () => {
    const measured = Array.from({ length: 5 }, (_, i) => row(i + 1, false));
    expect(() => routingSpeedCsv(measured, false, 128)).toThrow(/limit/);
    expect(() => routingSpeedCsv([], false, 1)).toThrow(/limit/);
    for (const includeSites of [false, true]) {
      const complete = routingSpeedCsv(measured, includeSites);
      const limit = Buffer.byteLength(complete);
      expect(routingSpeedCsv(measured, includeSites, limit)).toBe(complete);
      expect(() => routingSpeedCsv(measured, includeSites, limit - 1)).toThrow(/limit/);
    }
  });

  it("charges each clipped path to both its own and the document point limit", () => {
    const clipped = {
      ...row(1, false),
      toFraction: 0.5,
      shape: Array<[number, number]>(2048).fill([5.100000012, 52.123456789]),
    };
    const exact = Buffer.byteLength(routingSpeedCsv([clipped], true));
    expect(() => routingSpeedCsv([clipped], true, exact - 1)).toThrow(/byte limit/);
    const csv = new SegmentSpeedCsv("plain");
    for (let i = 0; i < 170; i++) csv.add(clipped);
    csv.add({ ...clipped, shape: clipped.shape.slice(0, 350_000 - 170 * 2048) });
    expect(() => csv.add(clipped)).toThrow(/geometry/);
    expect(() => routingSpeedCsv([{ ...clipped, shape: null }], false)).toThrow(/geometry/);
  });
});
