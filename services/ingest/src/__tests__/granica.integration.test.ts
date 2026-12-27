import { expect, it } from "vitest";
import { useGranicaCapture } from "./helpers/granica.js";

const capture = useGranicaCapture("2026-11-08T07:22:57Z");
const { body, poll } = capture;

it("preserves waits through an older cached publication and a missing timestamp and hides expired waits before cleanup", async () => {
  await capture.firstPoll();
  const held = await capture.refresh("2026-11-08T08:00:00Z");
  capture.setTime("2026-11-08T08:31:00Z");
  // Synthetic older cached publication, independent of retrieval success/time.
  expect(
    (await poll(body.replaceAll("08:17", "07:17").replaceAll("08:15", "07:15"))).error,
  ).toBeUndefined();
  expect(await capture.readings()).toEqual(held);
  capture.setTime("2026-11-08T09:02:00Z");

  expect((await poll(body.replace("Godzina aktualizacji:", "Missing:"))).error).toBeDefined();
  expect(await capture.readings()).toEqual(held);
  await capture.checkExpiry("2026-11-08T09:33:00Z", "2026-11-08T10:04:00Z");
});
