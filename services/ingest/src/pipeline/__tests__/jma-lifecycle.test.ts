import { readFileSync } from "node:fs";
import {
  type JmaLifecycle,
  type JmaReport,
  readJmaReport,
  reduceJma,
  writeJmaCheckpoint,
} from "@openconditions/hazards";
import { describe, expect, it } from "vitest";
import { JMA_ROOT, jmaRequest } from "../../__tests__/helpers/jma.js";
import type { Answered } from "../../importers/operations.js";
import { assertIndexes, checkLifecycle, inForce, readLifecycle } from "../jma-lifecycle.js";

/**
 * What the service itself holds a JMA reader to. Each case is a state the
 * reader's own rules would never propose.
 */

const AT = Date.parse("2026-11-09T12:00:00Z");
const fixture = (name: string) =>
  readFileSync(
    new URL(
      `../../../../../packages/hazards/src/__tests__/fixtures/jma/${name}.xml`,
      import.meta.url,
    ),
    "utf8",
  );
const rain = fixture("VPWW55_JPTF_170922");
const quake = fixture("33_12_01_240613_VXSE52");

/** A report as JMA sends it at `minute`, with the answer that brought it. */
function sent(xml: string, family: "VPWW55" | "VXSE52", minute: number, cancelled = false) {
  const clock = new Date(AT - 3_600_000 + minute * 60_000).toISOString();
  const body = Buffer.from(
    xml
      .replace(/<DateTime>[^<]+</, `<DateTime>${clock}<`)
      .replace("<Status>訓練</Status>", "<Status>通常</Status>")
      .replace(/<InfoType>[^<]+</, `<InfoType>${cancelled ? "取消" : "発表"}<`),
  );
  const message = `202611091100${String(minute).padStart(2, "0")}_0_${family}_010000`;
  const request = jmaRequest("report", message);
  const answer: Answered = { request, status: 200, body, fetchedAt: clock };
  const report: JmaReport = {
    ...readJmaReport(body, family),
    messageUrl: request.url,
    acquiredAt: clock,
  };
  return { report, answer };
}
const lifecycle = (held: JmaLifecycle | undefined, reports: JmaReport[], warnings = true) =>
  reduceJma(held, reports, { at: AT, warnings });
const seen = (held: JmaLifecycle) =>
  readLifecycle({ version: 1, data: writeJmaCheckpoint(held, 32_000_000) });
const check = (
  before: JmaLifecycle | undefined,
  after: JmaLifecycle,
  answers: readonly Answered[] = [],
) => checkLifecycle(before && seen(before), seen(after), { at: AT, answers });

const first = sent(rain, "VPWW55", 1);
const second = sent(rain, "VPWW55", 2);
const warned = lifecycle(undefined, [first.report]);

describe("a proposed JMA state", () => {
  it("stands where every unit moved by a report the poll received, or not at all", () => {
    expect(() => check(undefined, warned, [first.answer])).not.toThrow();
    expect(() => check(warned, warned)).not.toThrow();
    const newer = lifecycle(warned, [second.report]);
    expect(() => check(warned, newer, [second.answer])).not.toThrow();
  });

  it("may not hold a report nobody sent, nor one with other bytes or another clock", () => {
    expect(() => check(undefined, warned)).toThrow("was not received");
    const other = { ...first.answer, body: Buffer.from("<Report/>") };
    expect(() => check(undefined, warned, [other])).toThrow("was not received");
    const later = { ...first.answer, fetchedAt: "2026-11-09T11:59:00.000Z" };
    expect(() => check(undefined, warned, [later])).toThrow("was not received");
  });

  it("may not forget a warning, an area of it or its release", () => {
    const forgotten = { ...warned, native: { products: {}, areas: {} } };
    expect(() => check(warned, forgotten)).toThrow("forgets");
    const [, ...rest] = Object.entries(warned.native.areas);
    const partly = {
      ...warned,
      native: { ...warned.native, areas: Object.fromEntries(rest) },
    };
    expect(() => check(warned, partly)).toThrow("forgets");
  });

  it("may not go back to an older report, nor end a warning without a newer one", () => {
    const newer = lifecycle(warned, [second.report]);
    expect(() => check(newer, warned, [first.answer])).toThrow("back to");
    const ended = structuredClone(warned);
    for (const area of Object.values(ended.native.areas)) area.ended = true;
    expect(() => check(warned, ended)).toThrow("without a newer report");
  });

  it("may not cancel a warning as a whole", () => {
    const cancelled = sent(rain, "VPWW55", 3, true);
    const [unit] = Object.keys(warned.native.products);
    const next = {
      ...warned,
      native: { ...warned.native, products: { [unit!]: cancelled.report } },
    };
    expect(() => check(warned, next, [cancelled.answer])).toThrow("cancels a warning as a whole");
  });

  it("may not forget what is withheld, nor file a report under another unit", () => {
    const withheld = {
      ...warned,
      withheld: { unit: { controlAt: "2026-11-09T11:30:00Z", hash: "x" } },
    };
    expect(() => check(withheld, warned)).toThrow("is withheld");
    const refiled = {
      ...warned,
      native: { ...warned.native, products: { other: first.report } },
    };
    expect(() => check(undefined, refiled, [first.answer])).toThrow("under another unit");
  });

  it("keeps an earthquake's cancellation until its reports are past the horizon", () => {
    const shaken = sent(quake, "VXSE52", 1);
    const taken = sent(quake, "VXSE52", 2, true);
    const before = lifecycle(lifecycle(undefined, [shaken.report], false), [taken.report], false);
    expect([...inForce(seen(before), AT)]).toEqual([]);
    const without = { ...before, native: { products: {}, areas: {} } };
    expect(() => check(before, without)).toThrow("forgets");
    const later = AT + 31 * 86_400_000;
    expect(() =>
      checkLifecycle(seen(before), seen(without), { at: later, answers: [] }),
    ).not.toThrow();
  });

  it("is refused in a version the service cannot check", () => {
    expect(() => readLifecycle({ version: 2, data: Buffer.from("{}") })).toThrow("cannot check");
  });
});

it("a poll reads every index its product and a gap before it call for", () => {
  const read = (...channels: string[]) =>
    channels.map((channel) => ({
      request: jmaRequest("index", channel),
      status: 200,
      fetchedAt: new Date(AT).toISOString(),
    }));
  expect(() => assertIndexes("alerts", false, read("extra", "eqvol"))).not.toThrow();
  expect(() => assertIndexes("alerts", false, read("extra"))).toThrow("the index eqvol unread");
  expect(() => assertIndexes("quakes", true, read("eqvol"))).toThrow("the index eqvol_l unread");
  expect(read("eqvol")[0]!.request.url).toBe(`${JMA_ROOT}feed/eqvol.xml`);
});
