import { expect, it } from "vitest";
import { parseAutobahn } from "../autobahn.js";
import { DATEX_TEST_SOURCE, measuredDocument } from "./helpers/datex-records.js";
import { parseDatexMeasuredData } from "./oracle/measured-data.js";
import { parseDatexSiteTable, siteTableOf } from "./reference-documents.js";

it("keeps attribution and its license URL independent per feed event", () => {
  const events = parseAutobahn(
    JSON.stringify({
      warning: [
        { identifier: "a", coordinate: { lat: 52, long: 7 } },
        { identifier: "b", coordinate: { lat: 50, long: 8 } },
      ],
    }),
    {
      id: "de-test-events",
      country: "DE",
      attribution: "test",
      license: "CC0-1.0",
      licenseUrl: "https://example.org/license",
    },
  );
  const expected = {
    kind: "feed",
    attribution: { provider: "test", license: "CC0-1.0", url: "https://example.org/license" },
  };
  const origins = events.map((event) => event.origin);
  expect(origins).toEqual([expected, expected]);
  expect(origins[0]).not.toBe(origins[1]);
  expect(origins[0]?.attribution).not.toBe(origins[1]?.attribution);
});

it("appends valid lat/lon pairs per posList in both DATEX site and measurement records", () => {
  const lists = "<posList>52 7 NaN 8 123</posList><posList>53 9</posList>";
  const geometry = {
    type: "LineString",
    coordinates: [
      [7, 52],
      [9, 53],
    ],
  };
  const sites = parseDatexSiteTable(
    siteTableOf(
      `<measurementSiteRecord id="S1"><measurementSiteLocation>${lists}</measurementSiteLocation></measurementSiteRecord>`,
    ),
  );
  expect(sites.get("S1")?.geometry).toEqual(geometry);
  const document = measuredDocument("v2", [
    {
      type: "TrafficSpeed",
      body: "<:averageVehicleSpeed><:speed>55</:speed></:averageVehicleSpeed>",
    },
  ]).replace(/<posList>[^<]+<\/posList>/, lists);
  const { readings } = parseDatexMeasuredData(document, DATEX_TEST_SOURCE, undefined, {
    now: "2026-09-18T08:02:00Z",
    cadenceSec: 60,
  });
  expect(readings[0]?.geometry).toEqual(geometry);
});
