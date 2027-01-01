import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { readJmaReport } from "../jma/report.js";
import { jmaSituations } from "../jma/situations.js";
import { applyJmaAreaReports } from "../jma/state.js";

const report = readJmaReport(
  readFileSync(new URL("./fixtures/jma/33_12_01_240613_VXSE52.xml", import.meta.url)),
  "VXSE52",
);
const feed = {
  id: "jp-jma-quakes",
  format: "jma-xml",
  attribution: "JMA; normalized by OpenConditions",
  license: "CC-BY-4.0",
  country: "JP",
};
const url = "https://www.data.jma.go.jp/developer/xml/data/20261106104333_0_VXSE52_010000.xml";
test("native drafts retain unknown magnitude, source clock and XML without CAP", () => {
  const state = applyJmaAreaReports({ products: {}, areas: {} }, [{ ...report, messageUrl: url }]);
  const [draft] = jmaSituations(feed, state, "2012-02-14T01:00:00Z");
  expect(draft?.["details"]).toMatchObject({
    kind: "natural_hazard",
    jma: { messageUrl: url, nativeXml: report.nativeXml },
  });
  expect(draft?.["details"]).not.toHaveProperty("magnitude");
  expect(draft?.["location"]).toMatchObject({
    geometry: { type: "Point", coordinates: [136.6, 35.6] },
  });
  expect(
    jmaSituations(
      feed,
      applyJmaAreaReports(state, [
        { ...report, messageUrl: url, controlAt: "2012-02-15T00:00:00Z", cancelled: true },
      ]),
      "2012-02-15T00:00:00Z",
    ),
  ).toEqual([]);
});
test("unreviewed offices fail closed", () => {
  const state = applyJmaAreaReports({ products: {}, areas: {} }, [
    { ...report, messageUrl: url, publishingOffice: "uncleared partner" },
  ]);
  expect(() => jmaSituations(feed, state, "2012-02-14T01:00:00Z")).toThrow("office");
});

test("folds complementary fields from uncancelled earthquake families", () => {
  const older = {
    ...report,
    messageUrl: url,
    controlAt: "2012-02-14T12:40:00Z",
    earthquake: { ...report.earthquake, intensity: "5+" },
  };
  const newer = {
    ...report,
    family: "VXSE53" as const,
    messageUrl: url.replace("VXSE52", "VXSE53"),
    controlAt: "2012-02-14T12:43:00Z",
    earthquake: { magnitude: 6.1 },
  };
  const state = applyJmaAreaReports({ products: {}, areas: {} }, [older, newer]);
  const [draft] = jmaSituations(feed, state, "2012-02-14T13:00:00Z");
  expect(draft?.["details"]).toMatchObject({ jma: { intensity: "5+" }, magnitude: { value: 6.1 } });
  expect(draft?.["location"]).toMatchObject({ geometry: { coordinates: [136.6, 35.6] } });
});

test("explicit native unknowns replace older numeric values without losing shaking", () => {
  const known = {
    ...report,
    messageUrl: url,
    family: "VXSE53" as const,
    controlAt: "2012-02-14T12:40:00Z",
    earthquake: { ...report.earthquake, magnitude: 6, intensity: "3" },
  };
  const unknown = { ...report, messageUrl: url, controlAt: "2012-02-14T12:43:00Z" };
  const [draft] = jmaSituations(
    feed,
    applyJmaAreaReports({ products: {}, areas: {} }, [known, unknown]),
    "2012-02-14T13:00:00Z",
  );
  expect(draft?.["details"]).not.toHaveProperty("magnitude");
  expect(draft?.["details"]).toMatchObject({ jma: { intensity: "3" } });
});

test.each([
  "<OriginTime/>",
  '<OriginTime xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:nil="true"/>',
  "",
])("origin unknown versus absent survives order and restart: %s", (origin) => {
  const oldXml = readFileSync(
    new URL("./fixtures/jma/32-35_01_02_240613_VXSE52.xml", import.meta.url),
    "utf8",
  );
  const newXml = readFileSync(
    new URL("./fixtures/jma/32-35_01_03_240613_VXSE53.xml", import.meta.url),
    "utf8",
  ).replace(/<OriginTime>[^<]+<\/OriginTime>/, origin);
  const older = {
    ...readJmaReport(Buffer.from(oldXml), "VXSE52"),
    operational: true,
    messageUrl: url,
    controlAt: "2012-02-14T12:00:00Z",
  };
  const newer = {
    ...readJmaReport(Buffer.from(newXml), "VXSE53"),
    operational: true,
    eventId: older.eventId,
    messageUrl: url.replace("52", "53"),
    controlAt: "2012-02-14T12:02:00Z",
  };
  for (const sequence of [
    [older, newer],
    [newer, older],
  ]) {
    const state = JSON.parse(
      JSON.stringify(applyJmaAreaReports({ products: {}, areas: {} }, sequence)),
    );
    const [draft] = jmaSituations(feed, state, "2012-02-14T13:00:00Z");
    const ended = {
      status: "ended",
      start: "2009-10-01T13:45:00+09:00",
      end: "2009-10-01T13:45:00+09:00",
    };
    // An earthquake is over when it is reported, so one without its time ended by then.
    const undated = { status: "ended", end: newer.reportAt };
    expect(draft?.["validity"]).toEqual(origin ? undated : ended);
    const cancelled = { ...newer, cancelled: true, controlAt: "2012-02-14T12:04:00Z" };
    const afterCancel = applyJmaAreaReports(state, [cancelled]);
    expect(jmaSituations(feed, afterCancel, "2012-02-14T13:00:00Z")[0]?.["validity"]).toEqual(
      ended,
    );
    const restored = applyJmaAreaReports(JSON.parse(JSON.stringify(afterCancel)), [
      { ...newer, controlAt: "2012-02-14T12:06:00Z" },
    ]);
    const final = jmaSituations(feed, restored, "2012-02-14T13:00:00Z")[0];
    expect(final?.["validity"]).toEqual(origin ? undated : ended);
  }
});
