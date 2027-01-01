import { category, reading, silentOn } from "../select.js";
import type { SlotFacts } from "./index.js";

const wait = (value: Record<string, unknown>) => ({
  type: "structured",
  schema: "border_wait",
  value,
});

export const facts: SlotFacts = {
  "border/cbp-bwt": [
    {
      // "At 9:00 pm EDT" on a page of 19:33: the evening before.
      record: reading("070801", "border.wait", "passenger/standard"),
      expect: {
        result: wait({ status: "no_delay", waitMinutes: 0, lanesOpen: 2 }),
        phenomenonTime: { instant: "2026-10-14T01:00:00Z" },
      },
    },
    {
      // "At 7:00 pm EST" in October, when Michigan is on daylight time.
      record: reading("380201", "border.wait", "commercial/standard"),
      expect: {
        result: wait({ status: "no_delay", waitMinutes: 5, lanesOpen: 4 }),
        phenomenonTime: { instant: "2026-10-14T23:00:00Z" },
      },
    },
    {
      // "At 4:00 pm PST" in Arizona, which keeps UTC-7.
      record: reading("260101", "border.wait", "passenger/standard"),
      expect: {
        result: wait({ status: "delay", waitMinutes: 60, lanesOpen: 4 }),
        phenomenonTime: { instant: "2026-10-14T23:00:00Z" },
      },
    },
    {
      // "At 5:00 pm MST" by a page clock that runs an hour ahead of Arizona.
      record: reading("260802", "border.wait", "commercial/standard"),
      expect: {
        result: wait({ status: "delay", waitMinutes: 10, lanesOpen: 2 }),
        phenomenonTime: { instant: "2026-10-14T23:00:00Z" },
      },
    },
    { record: reading("011502", "facility.open_status"), expect: { result: category("closed") } },
    {
      record: "us-cbp-waits:011502",
      expect: {
        openingHours: { osm: "08:00-16:00", timezone: "America/New_York" },
        components: [
          { key: "passenger/standard", details: { direction: { from: "CA", to: "US" } } },
        ],
      },
    },
    {
      // "Update Pending" is a queue nobody knows, without minutes.
      record: reading("300403", "border.wait", "passenger/standard"),
      expect: { result: { value: silentOn("waitMinutes") } },
    },
    {
      record: "us-cbp-waits:090101",
      expect: {
        description: [{ text: "A Ready Lane is available from 2-6pm Monday through Thursday." }],
      },
    },
  ],
  "border/cbsa-bwt": [
    {
      // 11:35 ADT. "Temporarily closed" for travellers, and no commercial lanes ("Not Applicable").
      record: reading("st-stephen", "border.wait", "passenger"),
      expect: {
        result: wait({ status: "closed" }),
        phenomenonTime: { instant: "2026-10-14T14:35:00Z" },
      },
    },
    {
      record: "ca-cbsa-waits:st-stephen",
      expect: {
        components: [{ key: "passenger", details: { direction: { from: "US", to: "CA" } } }],
      },
    },
    {
      // 16:15 CST: Saskatchewan has no daylight time.
      record: reading("north-portal", "border.wait", "passenger"),
      expect: {
        result: wait({ status: "no_delay" }),
        phenomenonTime: { instant: "2026-10-14T22:15:00Z" },
      },
    },
    {
      record: reading("blue-water-bridge", "border.wait", "commercial"),
      expect: {
        result: wait({ status: "delay", waitMinutes: 20 }),
        phenomenonTime: { instant: "2026-10-14T23:23:00Z" },
      },
    },
    {
      record: reading("abbotsford-huntingdon", "border.wait", "commercial"),
      expect: { result: wait({ status: "closed" }) },
    },
  ],
  "border/granica-html": [
    {
      // Updated 08:17 in Warsaw: 16:00 hours for lorries above 7.5 t, 2:00 for cars, 1:00 for coaches.
      record: reading("401030", "border.wait", "pl-ua-dmc-gt7500"),
      expect: {
        result: wait({ status: "delay", waitMinutes: 960 }),
        phenomenonTime: { instant: "2026-11-08T07:17:00Z" },
      },
    },
    {
      record: reading("401030", "border.wait", "pl-ua-car"),
      expect: { result: wait({ status: "delay", waitMinutes: 120 }) },
    },
    {
      record: reading("303020", "border.wait", "pl-ua-car"),
      expect: {
        result: wait({ status: "no_delay", waitMinutes: 0 }),
        phenomenonTime: { instant: "2026-11-08T07:15:00Z" },
      },
    },
    {
      record: reading("303020", "border.wait", "pl-ua-dmc-gt7500"),
      expect: { result: wait({ status: "delay", waitMinutes: 1500 }) },
    },
  ],
};
