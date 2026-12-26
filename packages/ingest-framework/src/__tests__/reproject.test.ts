import proj4 from "proj4";
import { describe, expect, it, vi } from "vitest";
import { epsgCode, mercToWgs84, reprojectorFor } from "../reproject.js";

vi.mock("proj4", { spy: true });

describe("reproject", () => {
  it("sets up one transform per reprojector and leaves input positions untouched", () => {
    vi.mocked(proj4).mockClear();
    const project = reprojectorFor("EPSG:31370")!;
    const point: [number, number] = [154002.27, 214715.4];
    Object.freeze(point);
    expect(project(point)).toEqual([4.4260701, 51.2423418]);
    expect(project([150000, 160000])).toEqual([4.3687508, 50.7505149]);
    expect(proj4).toHaveBeenCalledTimes(1);

    expect(reprojectorFor("EPSG:31370")!(point)).toEqual([4.4260701, 51.2423418]);
    expect(proj4).toHaveBeenCalledTimes(2);
  });

  it("strips each German zone prefix on every call without mixing zones", () => {
    vi.mocked(proj4).mockClear();
    const zone32 = reprojectorFor("EPSG:5652")!;
    const zone33 = reprojectorFor("EPSG:5650")!;
    expect(zone32([32_500_000, 5_650_000])).toEqual([9, 51.0015747]);
    expect(zone33([33_500_000, 5_650_000])).toEqual([15, 51.0015747]);
    expect(zone32([32_342_865.123, 5_987_654.321])).toEqual([6.6018312, 54.013222]);
    expect(zone33([33_342_865.123, 5_987_654.321])).toEqual([12.6018312, 54.013222]);
    expect(proj4).toHaveBeenCalledTimes(2);
  });

  it("picks up changes to an externally registered CRS", () => {
    const code = "EPSG:990001";
    const previous = proj4.defs(code);
    try {
      proj4.defs(code, proj4.defs("EPSG:25832"));
      const project = reprojectorFor(code)!;
      expect(project([500000, 5650000])).toEqual([9, 51.0015747]);
      proj4.defs(code, proj4.defs("EPSG:25833"));
      expect(project([500000, 5650000])).toEqual([15, 51.0015747]);
    } finally {
      proj4.defs(code, previous);
    }
  });

  it("reprojects EPSG:3812 (Belgian Lambert 2008) to WGS84 (Brussels control point)", () => {
    const fn = reprojectorFor("EPSG:3812")!;
    expect(fn).toBeTypeOf("function");
    const [lon, lat] = fn([648008.25588407, 669870.036804775]);
    expect(lon).toBeCloseTo(4.34, 1);
    expect(lat).toBeCloseTo(50.84, 1);
  });

  it("reprojects EPSG:31370 (Belgian Lambert 72, with datum shift) into Belgium", () => {
    const fn = reprojectorFor("urn:ogc:def:crs:EPSG::31370")!;
    const [lon, lat] = fn([154002.27, 214715.4]);
    expect(lon).toBeGreaterThan(2);
    expect(lon).toBeLessThan(7);
    expect(lat).toBeGreaterThan(49);
    expect(lat).toBeLessThan(52);
  });

  it("rounds a reprojected position to 1e-7 degrees, so every platform reads it alike", () => {
    const onGrid = (v: number) => v === Math.round(v * 1e7) / 1e7;
    for (const [crs, p] of [
      ["EPSG:3812", [648008.25588407, 669870.036804775]],
      ["EPSG:31370", [154002.27, 214715.4]],
      ["EPSG:5650", [33342865.123, 5987654.321]],
      ["EPSG:3857", [-8199872.4, 5701932.9]],
    ] as const) {
      const [lon, lat] = reprojectorFor(crs)!([p[0], p[1]]);
      expect(onGrid(lon) && onGrid(lat), crs).toBe(true);
    }
  });

  it("uses the closed-form Mercator transform for EPSG:3857", () => {
    const fn = reprojectorFor("urn:ogc:def:crs:EPSG::3857")!;
    expect(fn).toBe(mercToWgs84);
  });

  it("returns null for WGS84 / unknown CRS (caller leaves coords as-is)", () => {
    expect(reprojectorFor("urn:ogc:def:crs:OGC:1.3:CRS84")).toBeNull();
    expect(reprojectorFor("EPSG:4326")).toBeNull();
    expect(reprojectorFor(undefined)).toBeNull();
    expect(reprojectorFor("EPSG:9999")).toBeNull(); // not registered
  });

  it("normalises CRS name forms to EPSG codes", () => {
    expect(epsgCode("urn:ogc:def:crs:EPSG::3812")).toBe("EPSG:3812");
    expect(epsgCode("EPSG:31370")).toBe("EPSG:31370");
    expect(epsgCode("EPSG:4326")).toBeNull();
  });
});
