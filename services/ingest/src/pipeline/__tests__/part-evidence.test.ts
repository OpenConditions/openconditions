import { expect, it } from "vitest";
import { type Acceptance, joinPart } from "../part-evidence.js";

const DAY = 86_400;
const T0 = Date.parse("2026-12-30T12:00:00Z");
const accepted = (sec: number, intervalSec = DAY): Acceptance => ({
  at: new Date(T0 + sec * 1000).toISOString(),
  intervalSec,
});
/** Seconds after the first poll at which a part lapses, as the evidence view counts it. */
const until = ({ at, intervalSec }: Acceptance, leastSec = 3600) =>
  (Date.parse(at) - T0) / 1000 + Math.max(leastSec, 2 * intervalSec);

it("renews prices read from two endpoints that never answer in the same poll", () => {
  let whole = accepted(0);
  let inputs: Record<string, Acceptance> = {};
  const ends: number[] = [];
  for (let day = 1; day <= 3; day++) {
    for (const [role, late] of [
      ["tariffs", 0],
      ["associations", 300],
    ] as const) {
      const answered = { tariffs: role === "tariffs", associations: role === "associations" };
      const next = joinPart("offers", answered, accepted(day * DAY + late), whole, inputs);
      if (next.kind !== "joined") throw new Error(next.kind);
      ({ evidence: whole, inputs } = next);
      ends.push(until(whole));
    }
  }
  // Each time two days from the endpoint that answered longer ago.
  expect(ends).toEqual([2 * DAY, 3 * DAY, 3 * DAY + 300, 4 * DAY, 4 * DAY + 300, 5 * DAY]);
});

it("leaves a part as it was without an answer, and shares a poll that brought all of it", () => {
  const whole = accepted(0);
  const now = accepted(DAY);
  expect(joinPart("offers", { a: false, b: false }, now, whole)).toEqual({ kind: "held" });
  expect(joinPart("offers", null, now, whole)).toEqual({ kind: "held" });
  expect(joinPart("offers", { a: true, b: true }, now, whole)).toEqual({ kind: "shared" });
  expect(joinPart("offers", undefined, now, whole)).toEqual({ kind: "shared" });
});

it("waits for an endpoint nobody ever accepted, and then counts from the one before it", () => {
  const first = joinPart("records", { main: true, points: false }, accepted(0), undefined);
  expect(first).toEqual({ kind: "held", inputs: { main: accepted(0) } });
  const then = joinPart(
    "records",
    { main: false, points: true },
    accepted(300),
    undefined,
    first.kind === "held" ? first.inputs : {},
  );
  expect(then).toMatchObject({ kind: "joined", evidence: accepted(0) });
});

it("keeps every endpoint on the interval that accepted it", () => {
  // The older one was accepted at a day, the other at an hour: that one lapses first.
  const faster = joinPart(
    "offers",
    { tariffs: true, associations: false },
    accepted(DAY, 3600),
    accepted(0),
  );
  if (faster.kind !== "joined") throw new Error(faster.kind);
  // As old as the older one, for a handback waits for both.
  expect(faster.evidence.at).toBe(accepted(0).at);
  expect(until(faster.evidence)).toBe(DAY + 7200);
  // The other way round the older one is the first to lapse.
  const slower = joinPart(
    "offers",
    { tariffs: true, associations: false },
    accepted(3600, DAY),
    accepted(0, 3600),
  );
  expect(slower).toMatchObject({ kind: "joined", evidence: accepted(0, 3600) });
  // Below the least time a part stands, that is what counts.
  const quick = joinPart("offers", { a: true, b: false }, accepted(60, 60), accepted(0, 60));
  expect(quick).toMatchObject({ kind: "joined", evidence: accepted(0, 60) });
});

it("joins the freshness windows of readings with their intervals", () => {
  const readings = (sec: number, intervalSec: number, windowSec: number) => ({
    ...accepted(sec, intervalSec),
    windowSec,
  });
  const next = joinPart(
    "readings",
    { status: true, prices: false },
    readings(600, 600, 900),
    readings(0, 3600, 7200),
  );
  if (next.kind !== "joined") throw new Error(next.kind);
  expect(next.evidence).toEqual(readings(0, 1200, 1500));
  expect(until(next.evidence, 1800)).toBe(600 + 1800);
});
