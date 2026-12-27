import { drainSkipped } from "@openconditions/ingest-framework";
import { expect, test } from "vitest";
import { catalogFeed, parseContext } from "./helpers/charging-feed.js";
import { fullAndStatus } from "./helpers/status-only.js";

const ctx = parseContext("2026-10-06T06:00:00Z");
const json = (value: unknown) => [Buffer.from(JSON.stringify(value))];
const station = { StationID: "S", PositionLat: 25, PositionLon: 121 };
const plug = {
  StationID: "S",
  ChargingPointID: "P",
  ConnectorID: "C",
  ConnectorType: 5,
  ConnectorStatus: 1,
};
const rate = { RateType: 2, RatePrice: 7 };
const tdx = (rows: unknown[], tariffs: unknown[] = []) =>
  fullAndStatus(
    "tdx",
    catalogFeed("tw-tdx-charging"),
    {
      sites: json([station]),
      status: json(rows),
      tariffs: json(tariffs),
    },
    ctx,
  );

test("TDX indexes a plug once and reads each timestamp and correction once", () => {
  const later = { ...plug, LastUpdateTime: "2026-10-06T05:30:00Z", ConnectorStatus: 2 };
  const { full, status } = tdx([
    { ...plug, LastUpdateTime: "2026-10-06T05:00:00Z" },
    later,
    { ...later, ConnectorStatus: 3 },
  ]);
  expect(full.observations).toMatchObject([
    {
      subject: { componentKey: "P/C" },
      result: { value: "available" },
      phenomenonTime: { instant: "2026-10-06T05:00:00Z" },
    },
    {
      subject: { componentKey: "P/C" },
      result: { value: "occupied" },
      phenomenonTime: { instant: "2026-10-06T05:30:00Z" },
    },
    {
      subject: { componentKey: "P/C" },
      result: { value: "out_of_order" },
      phenomenonTime: { instant: "2026-10-06T05:30:00Z" },
    },
  ]);
  expect(status.observations).toEqual(full.observations);
});

test("TDX links only valid offers and shares a surviving rate across plugs", () => {
  const plugs = [plug, { ...plug, ConnectorID: "D" }, { ...plug, ConnectorID: "E" }];
  const { full } = tdx(
    plugs,
    plugs.map((row) => ({
      ...row,
      Rates: row.ConnectorID === "C" ? [{ ...rate, StartTime: "27:00" }] : [rate],
    })),
  );
  expect(full.offers).toHaveLength(1);
  const id = full.offers[0]!["id"];
  expect(full.features[0]).toMatchObject({
    components: [
      { key: "P" },
      { key: "P/C" },
      { key: "P/D", details: { tariffRefs: [id] } },
      { key: "P/E", details: { tariffRefs: [id] } },
    ],
  });
  expect(full.features[0]).not.toHaveProperty("components.1.details.tariffRefs");
});

test("TDX drops the whole tariff if any ordered rate is unreadable", () => {
  drainSkipped("tw-tdx-charging");
  const { full } = tdx([plug], [{ ...plug, Rates: [null, rate, "bad"] }]);
  expect(full.offers).toEqual([]);
  expect(full.features[0]).not.toHaveProperty("components.1.details.tariffRefs");
  expect(drainSkipped("tw-tdx-charging")).toEqual({ unknown_value: 2 });
});

test("KECO keeps the newest snapshot, takes the last tie, and still accepts a later change", () => {
  const row = {
    statId: "ME1",
    chgerId: "01",
    chgerType: "02",
    lat: 37,
    lng: 127,
    stat: "2",
    statUpdDt: "20261006100000",
  };
  const items = (...item: unknown[]) => json({ items: { item } });
  const { full, status } = fullAndStatus(
    "keco",
    catalogFeed("kr-keco-charging"),
    {
      main: items(row, row, { ...row, stat: "3" }, { ...row, statUpdDt: "20261006090000" }),
    },
    ctx,
    { status: items({ ...row, statUpdDt: "20261006120000" }) },
  );
  expect(full.observations).toMatchObject([
    {
      subject: { componentKey: "01" },
      result: { value: "charging" },
      phenomenonTime: { instant: "2026-10-06T01:00:00Z" },
    },
  ]);
  expect(status.observations).toMatchObject([
    {
      subject: { componentKey: "01" },
      result: { value: "available" },
      phenomenonTime: { instant: "2026-10-06T03:00:00Z" },
    },
  ]);
});
