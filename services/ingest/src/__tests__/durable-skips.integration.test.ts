import { emptyParseOutput, type SkipCounts } from "@openconditions/ingest-framework";
import { createTestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { expect, test, vi } from "vitest";
import { slotOf } from "../domains.js";
import { FeedStatusStore } from "../feed-status.js";
import { PollSteps } from "../pipeline/poll-steps.js";
import { finishPoll } from "../pipeline/run-finish.js";
import { readSourceOperationalStatus } from "../pipeline/source-status.js";
import { registerFeedStatusRoute } from "../publish-routes.js";
import { pollOf, recordPoll } from "./helpers/authority.js";
import { REPO_CATALOG, repoFeed } from "./helpers/catalog.js";
import { situationDraft } from "./helpers/situations.js";
import { stubAttempt, stubAuthority } from "./helpers/stub-authority.js";

test("a separate primary sees parser reasons, independent of rejections, until the next clean success", async () => {
  const db = await createTestDatabase();
  const app = Fastify();
  const { sql } = db;
  const src = repoFeed("de-autobahn-events");
  const poll = async (at: string, skipped: SkipCounts = {}) => {
    const identity = await pollOf(sql, src, at);
    const start = Date.now();
    return finishPoll(
      {
        src,
        identity,
        start,
        steps: new PollSteps(start),
        attempt: stubAttempt(identity),
        deps: {
          authority: stubAuthority(),
          sql,
          now: () => at,
          fetch: vi.fn(),
          model: { instanceId: "test.local" },
        },
        recordStatus: async () => {},
        statesComplete: true,
        states: { confirmed: true, standIn: false },
        offersLeftOut: false,
        atomicCandidate: false,
      },
      slotOf(src),
      { ...emptyParseOutput(), situations: [situationDraft("one", {}, src.id)] },
      { heldPayload: false, skipped, snapshotInspection: { complete: true, completeEmpty: false } },
    );
  };
  try {
    registerFeedStatusRoute(
      app,
      new FeedStatusStore(),
      { ...REPO_CATALOG, feeds: [src], disabled: [], discovered: [] },
      async () => new Map(),
      () => readSourceOperationalStatus(sql),
    );
    const status = async () => {
      const res = await app.inject("/feeds/status");
      expect(res.statusCode).toBe(200);
      return res.json().feeds[0];
    };
    const skipped = { unknown_value: 5, no_geometry: 1 };
    expect(await poll("2026-09-11T11:00:00Z", skipped)).toMatchObject({
      rejected: 1,
      skipped: { unknown_value: 5, no_geometry: 1 },
    });
    expect(await status()).toMatchObject({
      lastRejected: 1,
      lastSkipped: { unknown_value: 5, no_geometry: 1 },
    });
    const write = (attemptAt: string, outcome: "failed" | "validated_unchanged") =>
      recordPoll(sql, src, { outcome, attemptAt, freshnessWindowSec: 900 });
    await write("2026-09-11T11:01:00Z", "failed");
    await write("2026-09-11T10:00:00Z", "validated_unchanged");
    expect(await status()).toMatchObject({ lastSkipped: { unknown_value: 5, no_geometry: 1 } });
    await write("2026-09-11T11:02:00Z", "validated_unchanged");
    expect(await status()).not.toHaveProperty("lastSkipped");
    await poll("2026-09-11T11:03:00Z", { unknown_value: 2 });
    expect(await status()).toMatchObject({ lastRejected: 0, lastSkipped: { unknown_value: 2 } });
    await poll("2026-09-11T11:04:00Z");
    expect(await status()).not.toHaveProperty("lastSkipped");
  } finally {
    await app.close();
    await db.close();
  }
});
