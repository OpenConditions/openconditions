import { emptyParseOutput } from "@openconditions/ingest-framework";
import { expect, it, vi } from "vitest";
import { repoFeed } from "../../__tests__/helpers/catalog.js";
import { slotOf } from "../../domains.js";
import { finishPoll } from "../run-finish.js";
import type { PollContext } from "../run-types.js";

it("refuses a decode that leaves out the clocks its slot has to state, before anything is read or written", async () => {
  const src = repoFeed("au-nsw-rfs-alerts");
  const recordStatus = vi.fn(async () => {});
  const sql = vi.fn();
  const poll = {
    src,
    deps: { sql },
    start: Date.now(),
    identity: { at: "2026-11-07T17:13:00Z" },
    recordStatus,
  } as unknown as PollContext;
  const result = await finishPoll(
    poll,
    slotOf(src),
    { ...emptyParseOutput(), qualification: "reviewed", situationsComplete: true },
    { heldPayload: true, skipped: {} },
  );
  expect(result).toMatchObject({ outcome: "failed", error: expect.stringMatching(/clocks/) });
  expect(recordStatus).toHaveBeenCalledOnce();
  expect(sql).not.toHaveBeenCalled();
});
