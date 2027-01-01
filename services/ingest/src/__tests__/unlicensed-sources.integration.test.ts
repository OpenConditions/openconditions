import { readFileSync } from "node:fs";
import type { ChargingReaderFeed } from "@openconditions/charging";
import { chargingReaders } from "@openconditions/charging/test/readers";
import { coreLog } from "@openconditions/core/server";
import { drainSkipped } from "@openconditions/ingest-framework";
import { createTestDatabase } from "@openconditions/test-database";
import Fastify from "fastify";
import { afterEach, expect, test, vi } from "vitest";
import { slotOf } from "../domains.js";
import { FeedStatusStore } from "../feed-status.js";
import { PollSteps } from "../pipeline/poll-steps.js";
import { finishPoll } from "../pipeline/run-finish.js";
import { readSourceOperationalStatus } from "../pipeline/source-status.js";
import { registerFeedStatusRoute } from "../publish-routes.js";
import { pollOf, recordPoll } from "./helpers/authority.js";
import { REPO_CATALOG, repoFeed } from "./helpers/catalog.js";
import { stubAttempt, stubAuthority } from "./helpers/stub-authority.js";

const capture = (name: string) =>
  readFileSync(
    new URL(`../../../../packages/ocpi/src/__tests__/fixtures/${name}`, import.meta.url),
  );

afterEach(() => vi.restoreAllMocks());

test("a source whose licence text nobody knows is named, and its stored sites stay until the grace is over", async () => {
  const warn = vi.spyOn(coreLog, "warn").mockImplementation(() => {});
  const db = await createTestDatabase();
  const app = Fastify();
  const { sql } = db;
  const src = repoFeed("de-bw-mobidata-charging");

  /** A full poll of the captured page, EnBW's licence written as given. */
  const poll = async (at: string, license: string) => {
    const sources = JSON.parse(capture("ocpdb-sources.json").toString("utf8"));
    for (const source of sources.items)
      if (source.uid === "datex2_enbw")
        Object.assign(source, { attribution_license: license, attribution_url: null });
    const identity = await pollOf(sql, src, at);
    const start = Date.now();
    const parse = chargingReaders["ocpi"]!.parse(
      src as unknown as ChargingReaderFeed,
      {
        main: [capture("ocpdb-locations.json")],
        tariffs: [capture("ocpdb-tariffs.json")],
        associations: [capture("ocpdb-associations.json")],
        sources: [Buffer.from(JSON.stringify(sources))],
      },
      { fetchedAt: at, cadenceSec: 86_400, reference: {} },
    );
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
      parse,
      { heldPayload: true, skipped: drainSkipped(src.id) },
    );
  };
  /** What is stored and not ended, by the end of its id, with its expiry. */
  const stored = async (cls: "feature" | "offer") =>
    Object.fromEntries(
      (
        await sql<{ id: string; expires: Date | null }[]>`
          SELECT id, expires_at AS expires FROM conditions.${sql(cls)}
           WHERE source_id = ${src.id} AND tombstoned_at IS NULL ORDER BY id`
      ).map(({ id, expires }) => [
        id.replace(`oc:${cls}:${src.id}:`, ""),
        expires?.toISOString() ?? null,
      ]),
    );
  /** The sites whose readings still hold: an ended one keeps its row, with its end. */
  const live = async () =>
    (
      await sql<{ id: string }[]>`
        SELECT DISTINCT template #>> '{subject,featureId}' AS id FROM conditions.observation_latest
         WHERE source_id = ${src.id} AND NOT (reading ? 'validUntil')`
    )
      .map(({ id }) => id.replace(`oc:feature:${src.id}:`, ""))
      .sort();
  const named = () => warn.mock.calls.filter(([line]) => String(line).includes("EnBW Datex II"));

  try {
    registerFeedStatusRoute(
      app,
      new FeedStatusStore(),
      { ...REPO_CATALOG, feeds: [src], disabled: [], discovered: [] },
      async () => new Map(),
      () => readSourceOperationalStatus(sql),
    );
    const status = async () => (await app.inject("/feeds/status")).json().feeds[0];

    await poll("2026-10-06T03:00:00.000Z", "cc-by/4.0");
    const published = await stored("offer");
    expect(Object.keys(published).length).toBeGreaterThan(0);
    expect(await stored("feature")).toEqual({ 308744: null, 308745: null, 72555: null });
    expect(await live()).toEqual(["308744", "308745"]);
    expect(await status()).not.toHaveProperty("unlicensedSources");
    expect(named()).toEqual([]);

    // The text changes to one nobody knows: nothing of it is published, and its sites lapse in two weeks.
    const until = "2026-10-21T03:00:00.000Z";
    const held = {
      feature: { 308744: until, 308745: until, 72555: null },
      offer: Object.fromEntries(Object.keys(published).map((id) => [id, until])),
    };
    const sources = [{ source: "EnBW Datex II", license: "EnBW-Lizenz 5.0" }];
    // That these are all the live readings there are casts no doubt on the answer: the decode read them.
    expect(await poll("2026-10-07T03:00:00.000Z", "EnBW-Lizenz 5.0")).toMatchObject({
      outcome: "changed",
    });
    expect(await stored("feature")).toEqual(held.feature);
    expect(await stored("offer")).toEqual(held.offer);
    expect(await live()).toEqual([]);
    expect(await status()).toMatchObject({ unlicensedSources: sources });
    expect(named()).toHaveLength(1);
    expect(String(named()[0]?.[0])).toContain('"EnBW-Lizenz 5.0"');

    // A poll that read no licences leaves the name standing, and the next that does moves no deadline.
    await recordPoll(sql, src, {
      outcome: "validated_unchanged",
      attemptAt: "2026-10-07T04:00:00.000Z",
      freshnessWindowSec: 3600,
    });
    expect(await status()).toMatchObject({ unlicensedSources: sources });
    await poll("2026-10-08T03:00:00.000Z", "EnBW-Lizenz 5.0");
    expect(await stored("feature")).toEqual(held.feature);
    expect(named()).toHaveLength(1);

    // Once the licence can be read, the source is back whole.
    await poll("2026-10-09T03:00:00.000Z", "cc-zero");
    expect(await stored("feature")).toEqual({ 308744: null, 308745: null, 72555: null });
    expect(await stored("offer")).toEqual(published);
    expect(await live()).toEqual(["308744", "308745"]);
    expect(await status()).not.toHaveProperty("unlicensedSources");

    // A licence that is known to keep them from others ends them at once.
    expect(await poll("2026-10-10T03:00:00.000Z", "cc-by-nc/4.0")).toMatchObject({
      outcome: "changed",
    });
    expect(await stored("feature")).toEqual({ 72555: null });
    expect(await stored("offer")).toEqual({});
    expect(await live()).toEqual([]);
    expect(await status()).toMatchObject({
      unlicensedSources: [{ source: "EnBW Datex II", license: "cc-by-nc/4.0" }],
    });
    expect(named()).toHaveLength(2);
  } finally {
    await app.close();
    await db.close();
  }
});
