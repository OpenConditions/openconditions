import { expect, it } from "vitest";
import { withHeldLock } from "./helpers/held-lock.js";

it("releases the transaction and waits for it to finish when the probe fails before release", async () => {
  let finished = false;
  await expect(
    withHeldLock(
      async (hold) => {
        await hold();
        finished = true;
      },
      async () => {
        throw new Error("probe failed");
      },
    ),
  ).rejects.toThrow("probe failed");
  expect(finished).toBe(true);
});

it("propagates acquisition failure without waiting for a lock or running the probe", async () => {
  const failed = Promise.reject(new Error("acquisition failed"));
  await expect(
    withHeldLock(
      () => failed,
      async () => {
        throw new Error("unexpected probe");
      },
    ),
  ).rejects.toThrow("acquisition failed");
});
