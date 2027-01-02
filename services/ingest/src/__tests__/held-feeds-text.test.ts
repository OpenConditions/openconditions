import { expect, it } from "vitest";
import { HOLD_REASONS } from "../capacity/reservations.js";
import type { InstanceStatus } from "../instance/status.js";
import { statusLines } from "../ops/instance-text.js";

type Feed = InstanceStatus["feeds"][number];

const lines = (feed: Partial<Feed>) =>
  statusLines({
    instance: "example",
    revision: 3,
    restricted: 0,
    withdrawn: [],
    roles: [],
    feeds: [{ id: "de-flow", role: "heavy", approved: true, adoption: "taken_up", ...feed }],
    decisions: [],
  }).filter((line) => line.startsWith("  held"));

const held = (reason: (typeof HOLD_REASONS)[number]) => ({
  lastOutcome: "held" as const,
  held: { reason, message: "held: a high-volume poll needs a database limit" },
});

it("names what a held feed waits for and what its operator can do", () => {
  const [line, ...more] = lines({ data: held("no_limit") });
  expect(more).toEqual([]);
  expect(line).toContain("a high-volume poll needs a database limit. ");
  expect(line).toContain("--limit database=<size>");
  // No two reasons call for the same thing.
  expect(new Set(HOLD_REASONS.flatMap((reason) => lines({ data: held(reason) }))).size).toBe(
    HOLD_REASONS.length,
  );
});

it("says nothing of it once the feed is paused or no longer approved", () => {
  expect(lines({ data: held("no_limit"), blocked: "paused" })).toEqual([]);
  expect(lines({ data: held("no_limit"), approved: false })).toEqual([]);
});
