import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { readJmaReport } from "../jma/report.js";
import { applyJmaReports } from "../jma/state.js";

const xml = readFileSync(new URL("./fixtures/jma/33_12_01_240613_VXSE52.xml", import.meta.url));
const report = readJmaReport(xml, "VXSE52");
test("family tombstones survive serialized state and block old replay", () => {
  const initial = applyJmaReports({}, [report]);
  const cancel = {
    ...report,
    cancelled: true,
    controlAt: "2012-02-14T13:00:00Z",
    earthquake: undefined,
  };
  const ended = applyJmaReports(initial, [cancel]);
  expect(applyJmaReports(JSON.parse(JSON.stringify(ended)), [report])).toEqual(ended);
  expect(Object.values(ended)[0]?.cancelled).toBe(true);
  expect(applyJmaReports(ended, [])).toEqual(ended);
});
test("conflicting same-clock revisions refuse the whole poll", () => {
  expect(() => applyJmaReports({}, [report, { ...report, serial: "2" }])).toThrow();
});

import { applyJmaAreaReports } from "../jma/state.js";

const rain = readJmaReport(
  readFileSync(new URL("./fixtures/jma/VPWW55_JPTF_170922.xml", import.meta.url)),
  "VPWW55",
);
test("area omissions and unchanged areas retain previous state across restart", () => {
  const state = applyJmaAreaReports({ areas: {}, products: {} }, [rain]);
  const changed = { ...rain, controlAt: "2026-02-17T01:00:00Z", warnings: [rain.warnings[0]!] };
  const next = applyJmaAreaReports(JSON.parse(JSON.stringify(state)), [changed]);
  expect(Object.keys(next.areas)).toHaveLength(Object.keys(state.areas).length);
  expect(applyJmaAreaReports(next, []).areas).toEqual(next.areas);
});
test("per-area releases survive old and empty replays", () => {
  const release = {
    ...rain,
    controlAt: "2026-02-17T01:00:00Z",
    warnings: [{ ...rain.warnings[0]!, status: "解除" }],
  };
  const state = applyJmaAreaReports({ areas: {}, products: {} }, [rain, release]);
  expect(Object.values(state.areas).filter((a) => a.ended)).toHaveLength(1);
  expect(applyJmaAreaReports(JSON.parse(JSON.stringify(state)), [rain])).toEqual(state);
});
test("cancelling one earthquake family leaves the other family intact", () => {
  const other = { ...report, family: "VXSE53" as const };
  const state = applyJmaReports({}, [report, other]);
  const next = applyJmaReports(state, [
    { ...report, cancelled: true, controlAt: "2012-02-14T13:00:00Z" },
  ]);
  expect(Object.values(next).find((r) => r.family === "VXSE53")?.cancelled).toBe(false);
});

test("batch recovery applies older area deltas before later partial reports", () => {
  const changed = { ...rain, controlAt: "2026-02-17T01:00:00Z", warnings: [rain.warnings[0]!] };
  const expected = applyJmaAreaReports(applyJmaAreaReports({ areas: {}, products: {} }, [rain]), [
    changed,
  ]);
  expect(applyJmaAreaReports({ areas: {}, products: {} }, [changed, rain])).toEqual(expected);
});

test("neither key order nor a second download turns a duplicate into a same-clock conflict", () => {
  const original = report;
  const reordered = Object.fromEntries(
    Object.entries(original).reverse(),
  ) as unknown as typeof original;
  const held = applyJmaAreaReports({ products: {}, areas: {} }, [original]);
  expect(() => applyJmaAreaReports(held, [reordered])).not.toThrow();
  const again = { ...original, acquiredAt: "2026-11-08T00:00:00Z" };
  expect(applyJmaAreaReports(held, [again])).toEqual(held);
});

test.each([
  ["VXSE51", "32-35_01_01_100806_VXSE51"],
  ["VXSE52", "33_12_01_240613_VXSE52"],
  ["VXSE53", "32-35_01_03_240613_VXSE53"],
  ["VPWW55", "VPWW55_JPTF_170922"],
  ["VPWW56", "synthetic-jma-only-VPWW56"],
  ["VPWW57", "VPWW57_JPTF_151056"],
  ["VFVO50", "45_01_01_200522_VFVO50"],
] as const)(
  "%s corrections replace state while exercises/tests cannot alter it",
  (family, name) => {
    const native = readFileSync(new URL(`./fixtures/jma/${name}.xml`, import.meta.url)).toString();
    const operational = native.replace(/<Status>[^<]+<\/Status>/, "<Status>通常</Status>");
    const first = readJmaReport(Buffer.from(operational), family);
    const state = applyJmaAreaReports({ products: {}, areas: {} }, [first]);
    const newer = operational
      .replace(/<DateTime>[^<]+<\/DateTime>/, "<DateTime>2026-11-07T00:00:00Z</DateTime>")
      .replace("<InfoType>発表</InfoType>", "<InfoType>訂正</InfoType>");
    for (const status of ["訓練", "試験"]) {
      const excluded = readJmaReport(
        Buffer.from(newer.replace("<Status>通常</Status>", `<Status>${status}</Status>`)),
        family,
      );
      expect(applyJmaAreaReports(state, [excluded])).toEqual(state);
    }
    const correction = readJmaReport(Buffer.from(newer), family);
    const corrected = applyJmaAreaReports(state, [correction]);
    expect(corrected).not.toEqual(state);
    expect(applyJmaAreaReports(JSON.parse(JSON.stringify(corrected)), [first])).toEqual(corrected);
    if (!family.startsWith("VXSE")) {
      const cancellation = readJmaReport(
        Buffer.from(newer.replace("<InfoType>訂正</InfoType>", "<InfoType>取消</InfoType>")),
        family,
      );
      const before = structuredClone(state);
      expect(() => applyJmaAreaReports(state, [cancellation])).toThrow("cancellation");
      expect(state).toEqual(before);
      expect(applyJmaAreaReports(state, [])).toEqual(before);
    }
  },
);
