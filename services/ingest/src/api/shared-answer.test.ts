import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sharedAnswer } from "./shared-answer.js";

beforeEach(() => void vi.useFakeTimers({ toFake: ["performance"] }));
afterEach(() => void vi.useRealTimers());

/** Work whose answers are given by hand, in the order it was begun. */
function workshop() {
  const begun: { resolve: (answer: number) => void; reject: (error: Error) => void }[] = [];
  const work = () =>
    new Promise<number>((resolve, reject) => {
      begun.push({ resolve, reject });
    });
  return { begun, work };
}

it("begins once for everybody who asks while it is worked out, however long that takes", async () => {
  const ask = sharedAnswer<number>(1000);
  const { begun, work } = workshop();
  const first = ask("public", "1", work);
  vi.advanceTimersByTime(5000);
  const second = ask("public", "1", work);
  begun[0]!.resolve(1);
  expect(await Promise.all([first, second])).toEqual([1, 1]);
  expect(begun).toHaveLength(1);
  // By then it is too old to be given to anybody else.
  void ask("public", "1", work);
  expect(begun).toHaveLength(2);
});

it("gives the answer until it is too old, counted from when it was begun", async () => {
  const ask = sharedAnswer<number>(1000);
  const { begun, work } = workshop();
  const first = ask("public", "1", work);
  vi.advanceTimersByTime(600);
  begun[0]!.resolve(1);
  await first;
  vi.advanceTimersByTime(399);
  expect(await ask("public", "1", work)).toBe(1);
  vi.advanceTimersByTime(1);
  void ask("public", "1", work);
  expect(begun).toHaveLength(2);
});

it("shares nothing across keys, and nothing made on another basis, done or not", async () => {
  const ask = sharedAnswer<number>(1000);
  const { begun, work } = workshop();
  void ask("public", "1", work);
  void ask("operator", "1", work);
  expect(begun).toHaveLength(2);
  const after = ask("public", "2", work);
  expect(begun).toHaveLength(3);
  // The one before ends last, and is given to nobody who asks now.
  begun[2]!.resolve(3);
  begun[0]!.resolve(1);
  expect(await after).toBe(3);
  expect(await ask("public", "2", work)).toBe(3);
  void ask("public", "3", work);
  expect(begun).toHaveLength(4);
});

it("tells a failure to those who waited, and to nobody after", async () => {
  const ask = sharedAnswer<number>(1000);
  const { begun, work } = workshop();
  const waiting = [ask("public", "1", work), ask("public", "1", work)];
  begun[0]!.reject(new Error("the database is gone"));
  for (const asked of waiting) await expect(asked).rejects.toThrow("the database is gone");
  const next = ask("public", "1", work);
  begun[1]!.resolve(2);
  expect(await next).toBe(2);
});
