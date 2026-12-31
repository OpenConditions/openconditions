import { describe, expect, it } from "vitest";
import { readFintrafficFreeFlow, readFintrafficStations } from "../fintraffic-free-flow.js";

const read = (text: string, on: string) => readFintrafficFreeFlow(Buffer.from(text), { on });

const constants = JSON.stringify({
  id: 23001,
  sensorConstantValues: [
    { name: "VVAPAAS1", value: 100, validFrom: "01-01", validTo: "05-31" },
    { name: "VVAPAAS1", value: 120, validFrom: "06-01", validTo: "09-30" },
    { name: "VVAPAAS2", value: 110, validFrom: "01-01", validTo: "12-31" },
    { name: "MITTAUSVALI_1", value: 300, validFrom: "01-01", validTo: "12-31" },
  ],
});

describe("readFintrafficFreeFlow", () => {
  it("selects the VVAPAAS constant whose season contains the date", () => {
    const rows = read(constants, "2026-07-15T00:00:00Z");
    const byKey = new Map(rows.map((r) => [r.direction, r.freeFlowKph]));
    expect(byKey.get("1")).toBe(120); // summer window
    expect(byKey.get("2")).toBe(110);
  });

  it("selects the winter window for a January date", () => {
    const rows = read(constants, "2026-02-01T00:00:00Z");
    expect(rows.find((r) => r.direction === "1")!.freeFlowKph).toBe(100);
  });

  it("ignores composite percent-of-free-flow sensors, only bare VVAPAAS1/2", () => {
    const withComposite = JSON.stringify({
      id: 23001,
      sensorConstantValues: [
        { name: "VVAPAAS1", value: 100, validFrom: "01-01", validTo: "12-31" },
        { name: "OHITUKSET_VVAPAAS1", value: 85, validFrom: "01-01", validTo: "12-31" },
      ],
    });
    const rows = read(withComposite, "2026-07-15T00:00:00Z");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ direction: "1", freeFlowKph: 100 });
  });

  it("handles a wrap-around seasonal window (e.g. Nov–Mar)", () => {
    const wrap = JSON.stringify({
      id: 23001,
      sensorConstantValues: [
        { name: "VVAPAAS1", value: 90, validFrom: "11-01", validTo: "03-31" },
        { name: "VVAPAAS1", value: 110, validFrom: "04-01", validTo: "10-31" },
      ],
    });
    const winter = read(wrap, "2026-01-15T00:00:00Z");
    expect(winter.find((r) => r.direction === "1")!.freeFlowKph).toBe(90);

    const summer = read(wrap, "2026-07-15T00:00:00Z");
    expect(summer.find((r) => r.direction === "1")!.freeFlowKph).toBe(110);
  });

  it("refuses an answer that is no JSON", () => {
    expect(() => read("x", "2026-07-15T00:00:00Z")).toThrow();
  });

  it("reads the season of the day in UTC, whatever offset it is given in", () => {
    expect(read(constants, "2026-06-01T01:00:00+02:00")).toContainEqual({
      direction: "1",
      freeFlowKph: 100,
    });
  });

  it("returns empty when sensorConstantValues is missing", () => {
    expect(read(JSON.stringify({ id: 1 }), "2026-07-15T00:00:00Z")).toEqual([]);
  });

  it("skips non-positive or non-numeric values", () => {
    const bad = JSON.stringify({
      sensorConstantValues: [
        { name: "VVAPAAS1", value: 0, validFrom: "01-01", validTo: "12-31" },
        { name: "VVAPAAS2", value: "not-a-number", validFrom: "01-01", validTo: "12-31" },
      ],
    });
    expect(read(bad, "2026-01-15T00:00:00Z")).toEqual([]);
  });
});

describe("readFintrafficStations", () => {
  it("lists the placed stations a constants request can name", () => {
    const station = (id: unknown, coordinates: unknown = [24.9, 60.2]) => ({
      id,
      geometry: { type: "Point", coordinates },
    });
    const body = JSON.stringify({
      features: [station(23001), station("23002"), station(23003, null), station("../23004")],
    });
    expect(readFintrafficStations(Buffer.from(body))).toEqual([
      { station: "23001" },
      { station: "23002" },
    ]);
  });
});
