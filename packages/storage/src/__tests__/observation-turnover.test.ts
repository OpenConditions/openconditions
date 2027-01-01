import { expect, it } from "vitest";
import { checkTurnover, type TurnoverState } from "../observation-turnover.js";

const channel = "traffic.speed/channel";
const step = (
  state: TurnoverState | undefined,
  hour: number,
  births: number,
  options: {
    complete?: boolean;
    retired?: number;
    active?: number;
    revisions?: number;
    bytes?: number;
    stable?: boolean;
  } = {},
) =>
  checkTurnover(state, {
    hour,
    complete: options.complete ?? true,
    stable: options.stable ?? true,
    maxActive: 10,
    bytes: options.bytes ?? 1000,
    products: {
      [channel]: {
        births,
        overlap: 3 - births,
        revisions: options.revisions ?? 0,
        retired: options.retired ?? births,
        active: options.active ?? 3,
      },
    },
  });

it("persists one-at-a-time replacements across hour boundaries and restart", () => {
  const start = step(undefined, 0, 3, { retired: 0 });
  const first = step(start, 1, 1);
  const resumed = JSON.parse(JSON.stringify(first)) as TurnoverState;
  expect(() => step(resumed, 2, 1)).toThrow(/traffic.speed.*turnover/);
  expect(() => step(resumed, 2, 1, { stable: false })).not.toThrow();
  expect(() => step(resumed, 26, 1)).not.toThrow();
  expect(() => step(resumed, 2, 0, { retired: 2, active: 1, bytes: 0 })).not.toThrow();
});

it("bounds partial growth, revised metadata, and bytes without inferring exits", () => {
  const start = step(undefined, 0, 3, { retired: 0 });
  const one = step(start, 1, 2, { complete: false, retired: 0, active: 5 });
  expect(() => step(one, 2, 2, { complete: false, retired: 0, active: 7 })).toThrow(/births/);
  expect(() => step(start, 1, 1, { active: 11 })).toThrow(/active/);
  expect(() => step(start, 1, 0, { bytes: 2 ** 21 })).toThrow(/bytes/);
  let current = start;
  for (let i = 1; i <= 4; i++) current = step(current, i, 0, { revisions: 3 });
  expect(() => step(current, 5, 0, { revisions: 1 })).toThrow(/revisions/);
});

it("keeps bounded hourly counters under continuous churn", () => {
  let state = step(undefined, 0, 3, { retired: 0 });
  for (let hour = 1; hour <= 200; hour++) state = step(state, hour, 1, { stable: false });
  expect(state.hours).toHaveLength(25);
});

it("never learns a larger allowance from a stream of partial inventories", () => {
  let state = step(undefined, 0, 3, { retired: 0, complete: false });
  for (let hour = 1; hour <= 3; hour++)
    state = step(state, 0, 1, { complete: false, retired: 0, active: 3 + hour });
  expect(state.population).toEqual({});
  expect(() =>
    step(state, 0, 0, { complete: false, retired: 0, active: 6, bytes: 2 ** 21 }),
  ).toThrow(/bytes/);
  expect(() => step(state, 4, 1, { complete: false, retired: 0, active: 7 })).toThrow(/births/);
});

it("does not dilute channel replacements with a larger site population or approve a retry", () => {
  const snapshot = (births: number) => ({
    hour: 0,
    stable: true,
    complete: true,
    maxActive: 1000,
    bytes: 1000,
    products: {
      "traffic.speed": { births: 0, overlap: 100, active: 100, retired: 0, revisions: 0 },
      [channel]: { births, overlap: 3 - births, active: 3, retired: births, revisions: 0 },
    },
  });
  const first = checkTurnover(undefined, snapshot(1));
  for (let i = 0; i < 3; i++)
    expect(() => checkTurnover(first, snapshot(1))).toThrow(/channel.*2 replacements/);
});
