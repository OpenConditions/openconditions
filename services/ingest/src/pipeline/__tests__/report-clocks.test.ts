import { emptyParseOutput } from "@openconditions/ingest-framework";
import { expect, it, vi } from "vitest";
import { repoFeed } from "../../__tests__/helpers/catalog.js";
import { stubAttempt, stubAuthority, stubPermit } from "../../__tests__/helpers/stub-authority.js";
import { slotOf } from "../../domains.js";
import { heardWhole } from "../heard.js";
import { PollSteps } from "../poll-steps.js";
import { finishPoll } from "../run-finish.js";
import type { PollContext } from "../run-types.js";

it("refuses a decode that leaves out the clocks its slot has to state, before anything is read or written", async () => {
  const src = repoFeed("au-nsw-rfs-alerts");
  const recordStatus = vi.fn(async () => {});
  const sql = Object.assign(vi.fn(), { begin: vi.fn() });
  const start = Date.now();
  const at = "2026-11-07T17:13:00Z";
  const attempt = stubAttempt({ at, permit: stubPermit(src.id) });
  const poll: PollContext = {
    src,
    deps: { sql: sql as never, authority: stubAuthority(), fetch: vi.fn(), now: () => at },
    start,
    steps: new PollSteps(start),
    attempt,
    identity: { at, id: attempt.id, permit: attempt.permit, heard: () => heardWhole(src) },
    states: { confirmed: true, standIn: false },
    statesComplete: true,
    offersLeftOut: false,
    atomicCandidate: false,
    recordStatus,
  };
  const result = await finishPoll(
    poll,
    slotOf(src),
    { ...emptyParseOutput(), qualification: "reviewed", situationsComplete: true },
    { heldPayload: true, skipped: {} },
  );
  expect(result).toMatchObject({ outcome: "failed", error: expect.stringMatching(/clocks/) });
  expect(recordStatus).toHaveBeenCalledOnce();
  expect(recordStatus).toHaveBeenCalledWith(
    expect.objectContaining({ outcome: "failed", error: result.error, attemptAt: at }),
  );
  expect(sql).not.toHaveBeenCalled();
  expect(sql.begin).not.toHaveBeenCalled();
});
