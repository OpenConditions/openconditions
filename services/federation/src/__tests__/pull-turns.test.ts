import { expect, it } from "vitest";
import { PullTurns } from "../pull-turns.js";

it("keeps every current and history queue moving under continuous priority work", () => {
  const turns = new PullTurns();
  const walks: number[] = [];
  const events: number[] = [];
  for (let round = 0; round < 12; round++) {
    // The same early deadline wins every priority decision. Checks may
    // reorder the work and one sibling has no history to read.
    const refs = round % 2 === 0 ? [4, 1, 3, 2] : [2, 1, 4, 3];
    expect(turns.canPrioritize).toBe(true);
    turns.priority(1);
    expect(turns.canPrioritize).toBe(false);
    const [step] = turns.steps();
    const ready = step === "events" ? refs.filter((ref) => ref !== 3) : refs;
    const [ref] = turns.order(step, ready);
    (step === "walk" ? walks : events).push(ref!);
    turns.ordinary(step, ref!);
  }
  expect(walks).toEqual([2, 3, 4, 2, 3, 4]);
  expect(events).toEqual([1, 2, 4, 1, 2, 4]);
});

it("can use the ordinary turn for the priority grant if its siblings must wait", () => {
  const turns = new PullTurns();
  turns.priority(3);
  expect(turns.order("walk", [3])).toEqual([3]);
  turns.ordinary("walk", 3);
  expect(turns.steps()[0]).toBe("events");
  expect(turns.canPrioritize).toBe(true);
});

it("gives a fresh change priority after all previous work drained", () => {
  const turns = new PullTurns();
  turns.priority(1);
  turns.idle();
  expect(turns.canPrioritize).toBe(true);
});
