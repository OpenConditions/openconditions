import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { CatalogFeed } from "@openconditions/ingest-framework";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { approveFeed, runSource, testAuthority } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { registry } from "./helpers/situations.js";

const NOW = new Date("2026-10-01T10:00:00Z");
let db: TestDatabase;
/** A pool as the authority's, apart from the writers'. */
let store: postgres.Sql;
beforeAll(async () => {
  db = await createTestDatabase();
  store = postgres(db.url, { max: 1, onnotice: () => {} });
  await ensureObservationPartitions(db.sql, { classes: retentionClasses(registry), now: NOW });
}, 120_000);
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  await store?.end();
  await db?.close();
}, 30_000);

const publicHost = async () => [{ address: "93.184.216.34", family: 4 as const }];
const authority = async () => ({ ...(await testAuthority(db.sql)), store });

it("sends a request while publications hold every writer connection, within its own time", async () => {
  vi.stubEnv("OPENCONDITIONS_FETCH_TIMEOUT_MS", "1000");
  const feed = repoFeed("de-autobahn-events") as CatalogFeed;
  await syncSources(db.sql, [feed]);
  await approveFeed(db.sql, feed);
  const writers = postgres(db.url, { max: 2, onnotice: () => {} });
  const publications: Promise<unknown>[] = [];
  const started = Date.now();
  let sentAfter: number | undefined;
  try {
    const result = await runSource(feed, {
      sql: writers,
      authority: await authority(),
      now: () => NOW.toISOString(),
      // Admitted by now, the poll meets a pool that large publications hold.
      lookup: async () => {
        for (let i = publications.length; i < 2; i++) {
          publications.push(writers.begin((tx) => tx`SELECT pg_sleep(3)`));
        }
        await sleep(100);
        return publicHost();
      },
      model: { registry, instanceId: "test.local" },
      fetch: (async () => {
        sentAfter ??= Date.now() - started;
        return new Response("{}", { status: 500 });
      }) as typeof fetch,
    });
    // Its publisher failed, not its own database: no request waited for a writer.
    expect(result.error).toMatch(/failed/);
    expect(sentAfter).toBeLessThan(1_000);
  } finally {
    await Promise.all(publications);
    await writers.end();
  }
}, 30_000);

it("polls JMA with a single writer connection", async () => {
  vi.stubEnv("OPENCONDITIONS_JMA_EGRESS_ID", "pool-test");
  const feed = { ...repoFeed("jp-jma-quakes"), disabled: undefined } as unknown as CatalogFeed;
  await syncSources(db.sql, [{ ...feed, restricted: false }]);
  await approveFeed(db.sql, feed);
  const writers = postgres(db.url, { max: 1, onnotice: () => {} });
  const clock = "2026-10-01T10:01:00.000Z";
  const url = "https://www.data.jma.go.jp/developer/xml/data/20261001100001_0_VXSE52_010000.xml";
  const report = readFileSync(
    new URL(
      "../../../../packages/hazards/src/__tests__/fixtures/jma/33_12_01_240613_VXSE52.xml",
      import.meta.url,
    ),
    "utf8",
  ).replace("2012-02-14T12:42:53Z", clock);
  const index = `<feed xmlns="http://www.w3.org/2005/Atom"><updated>${clock}</updated>
    <entry><id>${url}</id><link href="${url}"/></entry></feed>`;
  const ended = new AbortController();
  try {
    const poll = runSource(feed, {
      sql: writers,
      authority: await authority(),
      retired: ended.signal,
      now: () => clock,
      lookup: publicHost,
      model: { registry, instanceId: "test.local" },
      fetch: (async (input: unknown) =>
        new Response(String(input).includes("/data/") ? report : index)) as typeof fetch,
    });
    expect(await Promise.race([poll, sleep(15_000).then(() => "deadlocked")])).toMatchObject({
      outcome: "partial",
    });
  } finally {
    ended.abort();
    await writers.end({ timeout: 1 });
  }
}, 40_000);
