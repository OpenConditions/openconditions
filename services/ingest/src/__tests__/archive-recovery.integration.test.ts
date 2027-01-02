import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { holdRestored, releaseHold, sealInstanceId } from "@openconditions/core/server";
import { ensureJournalEpoch } from "@openconditions/federation";
import { archiveBuild, readRecordArchive } from "@openconditions/publishers";
import { acceptSource } from "@openconditions/test-database";
import type { FastifyInstance } from "fastify";
import type postgres from "postgres";
import { expect, it, onTestFinished } from "vitest";
import { buildDailyArchive, pruneWithdrawnArchives } from "../pipeline/archive-build.js";
import { archiveReadiness } from "../setup/recovery.js";
import { seedFlowSource, writeSiteFeature } from "./helpers/flow-series.js";
import { useTestSql } from "./helpers/integration-sql.js";
import { succeededAt } from "./helpers/source-status.js";

let sql: postgres.Sql;
useTestSql((client) => {
  sql = client;
});

/** Exercise the anonymous route against the build's actual index without compiling the sibling service here. */
async function publicOutbox() {
  const service = join(import.meta.dirname, "../../../federation/src");
  const { build } = await import(join(service, "server.ts"));
  const { peerSettingsEnv } = await import(join(service, "__tests__/actor-fixtures.ts"));
  const env = peerSettingsEnv();
  await sealInstanceId(sql, env.OPENCONDITIONS_INSTANCE_ID);
  const app: FastifyInstance = await build({ sql, env, logger: false });
  onTestFinished(() => app.close());
  return async () => {
    // A restore ends the history peers read. The service begins another as it starts.
    await ensureJournalEpoch(sql, { now: new Date().toISOString() });
    // A pruned journal position puts the first anonymous page beyond its live window.
    await sql`UPDATE conditions.federation_journal SET pruned_xid = '3'::xid8, pruned_seq = 1`;
    const res = await app.inject({ method: "GET", url: "/peer/outbox" });
    expect(res.statusCode, res.body).toBe(200);
    const page = res.json();
    expect(page.beyondWindow).toBe(true);
    return page.archive;
  };
}

async function ids(file: string) {
  const result: unknown[] = [];
  for await (const page of readRecordArchive(file)) result.push(...page.map((r) => r["id"]));
  return result;
}

it("keeps dated partial files and advertises only a new complete build after restore", async () => {
  const outputDir = await mkdtemp(join(tmpdir(), "oc-recovery-archive-"));
  onTestFinished(() => rm(outputDir, { recursive: true, force: true }));
  const discover = await publicOutbox();
  const latest = join(outputDir, "archive-feature.parquet");
  const night = (day: number) =>
    buildDailyArchive(sql, { outputDir, now: () => new Date(Date.UTC(2026, 8, day, 3)) });
  const before = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const sources = ["nl-back", "nl-missing"];
  const both = ["oc:feature:nl-back:site", "oc:feature:nl-missing:site"];
  for (const source of sources) {
    await seedFlowSource(sql, source);
    await writeSiteFeature(
      sql,
      source,
      "site",
      { type: "Point", coordinates: [4.9, 52.4] },
      [{ ref: "A1" }],
      before,
    );
    await succeededAt(sql, source, before);
    await sql`INSERT INTO conditions.source_approval (source_id, review, reviewed, execution, schedule)
      VALUES (${source}, 'approved', '{}', 'test', 'test')`;
  }
  const original = (await night(1))!.feature.path;
  expect(await ids(original)).toEqual(both);
  expect(await discover()).toBeDefined();

  await holdRestored(sql);
  expect(await archiveReadiness(sql)).toBe("waiting");
  await sql.begin((tx) => releaseHold(tx));
  await acceptSource(sql, "nl-back", new Date());
  expect(await discover()).toBeUndefined();
  await pruneWithdrawnArchives(sql, outputDir);
  await expect(stat(latest)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await night(2)).toBeNull();
  await sql`UPDATE conditions.instance_recovery SET restored_at = now() - interval '9 days',
    resumed_at = now() - interval '8 days'`;
  await acceptSource(sql, "nl-missing", new Date(), { records: "2026-01-01T00:00:00Z" });
  expect(await archiveReadiness(sql)).toBe("partial");
  const partial = (await night(10))!.feature.path;
  expect(await ids(partial)).toEqual([both[0]]);
  expect(await archiveBuild(partial)).toMatchObject({ partial: true });
  expect(await discover()).toBeUndefined();
  await expect(stat(latest)).rejects.toMatchObject({ code: "ENOENT" });

  await acceptSource(sql, "nl-missing", new Date());
  expect(await archiveReadiness(sql)).toBe("ready");
  // Neither restarting ingest nor a later poll can make a partial build complete.
  await pruneWithdrawnArchives(sql, outputDir);
  expect(await discover()).toBeUndefined();
  await expect(stat(latest)).rejects.toMatchObject({ code: "ENOENT" });
  const full = (await night(11))!.feature.path;
  expect(await ids(latest)).toEqual(both);
  const contents = await readFile(full);
  expect((await discover()).files.feature).toEqual({
    url: expect.stringContaining(`/${basename(full)}`),
    bytes: contents.length,
    sha256: createHash("sha256").update(contents).digest("hex"),
  });
  expect(await ids(original)).toEqual(both);
  expect(await ids(partial)).toEqual([both[0]]);

  // Even when every feed returns before the next scan, the previous
  // recovery's complete file is dated history, not this restore's build.
  await holdRestored(sql);
  await sql.begin((tx) => releaseHold(tx));
  for (const source of ["nl-back", "nl-missing"]) await acceptSource(sql, source, new Date());
  expect(await archiveReadiness(sql)).toBe("ready");
  await pruneWithdrawnArchives(sql, outputDir);
  expect(await discover()).toBeUndefined();
  await expect(stat(latest)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await ids(full)).toEqual(both);
}, 60_000);
