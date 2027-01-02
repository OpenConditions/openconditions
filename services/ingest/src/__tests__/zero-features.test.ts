import { emptyParseOutput, type SkipCounts } from "@openconditions/ingest-framework";
import { expect, test, vi } from "vitest";
import { slotOf } from "../domains.js";
import { heardWhole } from "../pipeline/heard.js";
import { PollSteps } from "../pipeline/poll-steps.js";
import { finishPoll } from "../pipeline/run-finish.js";
import type { PollContext } from "../pipeline/run-types.js";
import { repoFeed } from "./helpers/catalog.js";
import { stubAttempt, stubAuthority, stubPermit } from "./helpers/stub-authority.js";

const AT = "2026-12-28T10:00:00Z";
const src = repoFeed("be-vlg-mow-charging");

function finishEmpty(skipped: SkipCounts = {}) {
  const recordStatus = vi.fn<PollContext["recordStatus"]>(async () => {});
  const identity = { at: AT, id: 1, permit: stubPermit(src.id), heard: () => heardWhole(src) };
  const result = finishPoll(
    {
      src,
      identity,
      start: Date.now(),
      steps: new PollSteps(Date.now()),
      attempt: stubAttempt(identity),
      deps: {
        authority: stubAuthority(),
        sql: vi.fn() as never,
        now: () => AT,
        fetch: vi.fn(),
        model: { instanceId: "test.local" },
      },
      recordStatus,
      statesComplete: true,
      states: { confirmed: true, standIn: false },
      offersLeftOut: false,
      atomicCandidate: false,
    },
    slotOf(src),
    emptyParseOutput(),
    { heldPayload: true, skipped },
  );
  return { result, recordStatus };
}

test("a payload whose every record was skipped fails with the reasons", async () => {
  const { result, recordStatus } = finishEmpty({ malformed: 12 });
  expect(await result).toMatchObject({
    outcome: "failed",
    rejected: 12,
    skipped: { malformed: 12 },
    error: expect.stringContaining("(skipped: malformed 12)"),
  });
  expect(recordStatus).toHaveBeenCalledWith(
    expect.objectContaining({
      outcome: "failed",
      error: expect.stringContaining("(skipped: malformed 12)"),
    }),
  );
});

test("a payload whose records the parser never found says so", async () => {
  const { result } = finishEmpty();
  expect(await result).toMatchObject({
    outcome: "failed",
    error: expect.stringContaining("(no record recognised or skipped)"),
  });
});
