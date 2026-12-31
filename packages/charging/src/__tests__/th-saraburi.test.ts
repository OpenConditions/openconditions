import {
  __resetSkips,
  drainSkipped,
  type EgressRecord,
  isPublicRecord,
} from "@openconditions/ingest-framework";
import { beforeEach, describe, expect, test } from "vitest";
import { catalogFeed, fixture } from "./helpers/charging-feed.js";
import { chargingParser } from "./helpers/charging-parser.js";
import { connectorsOf, evsesOf, siteFor } from "./helpers/components.js";

const FEED = "th-saraburi-charging";
const parseList = chargingParser("csv", FEED, "2026-12-31T10:49:00Z", 86400);
const site = siteFor(FEED);
const parse = () => parseList({ main: [fixture("th-saraburi.csv")] });

const PHU_KAO_LORM = "62f873af-4a32-5b61-867b-42b94b88e8e9";
const rowId = (start: string) =>
  fixture("th-saraburi.csv")
    .toString("utf8")
    .split("\n")
    .find((line) => line.startsWith(start))
    ?.split(",")[0] ?? "";
const powers = (start: string) => {
  const draft = site(parse(), rowId(start));
  return evsesOf(draft).map((evse) => [
    evse.details["quantity"] ?? 1,
    connectorsOf(draft, evse.key)[0]?.details["standard"],
    connectorsOf(draft, evse.key)[0]?.details["maxPowerKw"],
  ]);
};

describe("Saraburi's list of charging stations", () => {
  beforeEach(() => __resetSkips());

  test("a station has its Thai name, its operator and a group of charge points per kind of plug", () => {
    const out = parse();
    const lorm = site(out, PHU_KAO_LORM);
    expect(lorm).toMatchObject({
      name: [{ lang: "th", text: "Phu Kao Lorm (ภูเขาล้อม)" }],
      operator: { name: [{ text: "iGreen+" }] },
      location: {
        geometry: { coordinates: [101.154864, 14.475827] },
        address: { region: "สระบุรี", country: "TH" },
      },
    });
    expect(powers("62f873af")).toEqual([
      [3, "IEC_62196_T2", 7.4],
      [2, "IEC_62196_T2_COMBO", 20],
    ]);
    expect(out.observations).toEqual([]);
    expect(out.offers).toEqual([]);
    expect(drainSkipped(FEED)).toEqual({});
  });

  test("the operator is the brand's Latin name, never the filling station that hosts the charger", () => {
    const out = parse();
    expect(site(out, rowId("433aaae4"))).toMatchObject({ operator: { name: [{ text: "PTT" }] } });
    expect(site(out, rowId("544fef3e"))).not.toHaveProperty("operator");
  });

  test("a power the plug cannot have is left out, its plugs kept", () => {
    expect(powers("5a840e53")).toEqual([[2, "IEC_62196_T2", undefined]]);
    expect(powers("544fef3e")).toEqual([
      [2, "IEC_62196_T2", 7.9],
      [6, "IEC_62196_T2_COMBO", undefined],
    ]);
  });

  test("the feed credits the office with the licence's notice and may be republished", () => {
    const feed = catalogFeed(FEED);
    expect(feed.attribution).toMatch(/Saraburi Provincial Energy Office/);
    expect(feed.attribution).toMatch(
      /The right to Use the Data is subject to the terms and conditions for DGA Open Government License\./,
    );
    const { features } = parse();
    expect(features.length).toBeGreaterThan(0);
    expect(features.every((f) => isPublicRecord(f as unknown as EgressRecord))).toBe(true);
  });
});
