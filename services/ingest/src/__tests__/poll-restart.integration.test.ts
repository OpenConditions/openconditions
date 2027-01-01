import { readFileSync } from "node:fs";
import type { IngestRole } from "@openconditions/core/server";
import { createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import type postgres from "postgres";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readAs } from "../acquisition/execution.js";
import { type PermittedFeed, permitAcquisition } from "../acquisition/permit.js";
import { workGate } from "../authority/dispatch.js";
import { FeedJob, type FeedMemory } from "../feed-job.js";
import { FeedStatusStore } from "../feed-status.js";
import {
  changed as changeConfiguration,
  DEFAULT_SETTINGS,
  readConfiguration,
  withSettings,
  writeConfiguration,
} from "../instance/configuration.js";
import { scheduledRequests } from "../pipeline/poll-schedule.js";
import { type RunResult, runSource } from "../pipeline/run.js";
import { admitWork, approveFeed, testAuthority } from "./helpers/authority.js";
import { repoFeed } from "./helpers/catalog.js";
import { useTestSql } from "./helpers/integration-sql.js";

let sql: postgres.Sql;
useTestSql((client) => {
  sql = client;
});
const jobs: FeedJob[] = [];
const DAY = 86_400;
const start = Date.parse("2026-10-08T15:00:00Z");
const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
const fixture = (domain: string, file: string) =>
  readFileSync(
    new URL(`../../../../packages/${domain}/src/__tests__/fixtures/${file}`, import.meta.url),
    "utf8",
  );

const drive = repoFeed("ca-bc-drivebc-cameras");
const cameras = {
  ...drive,
  disabled: undefined,
  snapshot: {
    ...drive.snapshot!,
    completeness: "complete" as const,
    qualification: "qualified" as const,
    minimumRecords: 1,
  },
};
const irve = { ...repoFeed("fr-irve-charging"), disabled: undefined };
const meteo = repoFeed("eu-meteoalarm-alerts");
const alerts = meteo.endpoints["alerts"]!;
const weather = {
  ...meteo,
  endpoints: {
    ...meteo.endpoints,
    alerts: {
      ...alerts,
      urls: alerts.urls!.filter((url) => url.endsWith("/feeds-france")),
    },
  },
};

beforeEach(async () => {
  await sql`TRUNCATE conditions.provider_account, conditions.dispatch_reservation,
    conditions.source_poll_attempt, conditions.source_status, conditions.source_approval,
    conditions.ingest_role_lease, conditions.source, conditions.feature, conditions.situation CASCADE`;
});
afterEach(() => {
  for (const job of jobs.splice(0)) job.stop();
});

/** A new process has neither validators nor answers unless we give it a cache. */
async function worker(
  feed: PermittedFeed,
  role: IngestRole,
  memory?: FeedMemory,
  fetchState = createFetchState(),
) {
  const calls: string[] = [];
  let now = at(0);
  const poll: { result?: RunResult } = {};
  const authority = await testAuthority(sql, role);
  await approveFeed(sql, feed, role);
  const job = new FeedJob(
    feed,
    {
      sql,
      statusStore: new FeedStatusStore(),
      deps: {
        sql,
        authority,
        fetchState,
        now: () => now,
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          const [name] = Object.entries(feed.endpoints).find(
            ([, e]) => e.url === url || e.urls?.includes(url),
          )!;
          const conditional = new Headers(init?.headers).get("if-none-match") !== null;
          calls.push(conditional ? `${name} (conditional)` : name);
          if (conditional) return new Response(null, { status: 304 });
          const body =
            feed.id === cameras.id
              ? fixture("cameras", "ca-bc-drivebc.csv")
              : feed.id === weather.id
                ? fixture(
                    "hazards",
                    name === "alerts" ? "meteoalarm-france.json" : "meteoalarm-geocodes.json",
                  )
                : fixture(
                    "charging",
                    name === "main"
                      ? "irve-static.csv"
                      : name === "tariffs"
                        ? "irve-tariffs.csv"
                        : "irve-dynamic.csv",
                  );
          return new Response(body, { headers: { etag: '"fixture"' } });
        }) as typeof fetch,
      },
      runSource: async (src, deps) => {
        poll.result = await runSource(src, deps);
        return poll.result;
      },
    },
    memory,
  );
  jobs.push(job);
  return {
    job,
    fetchState,
    calls,
    async tick(seconds: number) {
      now = at(seconds);
      delete poll.result;
      await job.trigger();
      const result = poll.result as RunResult | undefined;
      if (!result) throw new Error("scheduled poll did not return");
      return result;
    },
  };
}

it("DriveBC keeps its daily interval and validator through a lower rate and a restart", async () => {
  await syncSources(sql, [cameras]);
  const first = await worker(cameras, "primary");
  expect((await first.tick(0)).error).toBeUndefined();
  expect(first.calls).toEqual(["main"]);
  const prior = await readConfiguration(sql);
  const nextConfig = changeConfiguration(prior, {
    feeds: { [cameras.id]: { options: { perMinute: 1 } } },
  });
  await sql.begin((tx) => writeConfiguration(tx, prior, nextConfig));
  const configured = async () =>
    permitAcquisition(withSettings(cameras, (await readConfiguration(sql)).feeds.get(cameras.id)!));
  const limited = await configured();
  await approveFeed(sql, limited);
  first.job.adopt(limited);
  expect((await first.tick(3600)).notDue).toBe(true);
  expect(first.calls).toEqual(["main"]);
  first.job.stop();
  const next = await worker(await configured(), "primary", undefined, first.fetchState);
  expect((await next.tick(7200)).notDue).toBe(true);
  expect((await next.tick(23 * 3600)).notDue).toBe(true);
  expect(next.calls).toEqual([]);
  expect(next.fetchState.pacers.has(cameras.id)).toBe(false);
  expect(
    await sql`SELECT requests FROM conditions.provider_account WHERE key = ${`daily source ${cameras.id}`}`,
  ).toMatchObject([{ requests: 1 }]);
  expect((await next.tick(DAY)).error).toBeUndefined();
  expect(next.calls).toEqual(["main (conditional)"]);
  expect(next.fetchState.pacers.get(cameras.id)?.starts).toHaveLength(1);
  expect(
    await sql`SELECT 1 FROM conditions.dispatch_reservation WHERE source_id = ${cameras.id}
    AND clear_at - settled_at >= interval '60 seconds'`,
  ).toHaveLength(1);
}, 60_000);

it("IRVE keeps daily answers through a catalogue edit, a cold owner and a moved status URL", async () => {
  await syncSources(sql, [irve]);
  await ensureObservationPartitions(sql, {
    now: new Date(start),
    classes: retentionClasses(productionRegistry()),
  });
  const primary = await worker(irve, "primary");
  expect((await primary.tick(0)).error).toBeUndefined();
  const edited = {
    ...irve,
    name: "Corrected IRVE",
    terms: { ...irve.terms, reviewedAt: "2027-01-01" },
  };
  await approveFeed(sql, edited);
  primary.job.adopt(edited);
  expect((await primary.tick(600)).outcome).toBe("validated_unchanged");
  expect(primary.calls).toEqual(["main", "status", "tariffs", "status (conditional)"]);
  const parked = primary.job.retire("takeover");
  const cold = await worker(edited, "heavy");
  await cold.tick(1200);
  expect(cold.calls).toEqual([]);
  cold.job.stop();

  const status = { ...irve.endpoints["status"]!, url: "https://example.org/irve-status" };
  const moved = { ...edited, endpoints: { ...edited.endpoints, status } };
  const back = await worker(moved, "primary", parked, primary.fetchState);
  expect((await back.tick(1200)).error).toBeUndefined();
  expect(back.calls).toEqual(["status"]);
  expect((await back.tick(DAY)).error).toBeUndefined();
  expect(back.calls).toEqual([
    "status",
    "main (conditional)",
    "status (conditional)",
    "tariffs (conditional)",
  ]);
  const memory = back.job.retire("account changed");
  const other = await worker(
    permitAcquisition(readAs(moved, { publisher: 2 })),
    "primary",
    memory,
    back.fetchState,
  );
  expect((await other.tick(DAY + 600)).error).toBeUndefined();
  expect(other.calls).toEqual(["main", "status", "tariffs"]);
}, 60_000);

it("a death at the first reservation delays just that role, even after its transport deadline", async () => {
  await syncSources(sql, [irve]);
  const authority = await testAuthority(sql);
  await approveFeed(sql, irve);
  const admitted = await admitWork(authority, { feed: irve, purpose: "poll", at: at(0) });
  if (!("permit" in admitted)) throw new Error(JSON.stringify(admitted));
  const work = workGate(authority, admitted.permit);
  const pending = scheduledRequests(
    {
      sql,
      authority,
      fetch,
      now: () => at(0),
      scheduled: true,
      egress: { signal: authority.signal, gate: work.gate },
    },
    irve,
    ["main"],
  );
  await pending.egress!.gate({ host: "www.data.gouv.fr", timeoutMs: 1000 });
  // No response, settlement, close or release. A new process takes over.
  await sql`UPDATE conditions.ingest_role_lease SET incarnation=incarnation+1`;
  await sql`UPDATE conditions.dispatch_reservation SET reserved_at=reserved_at-interval '1 hour', clear_at=clear_at-interval '1 hour'`;
  const next = await worker(irve, "primary");
  expect((await next.tick(600)).error).toMatch(/main: no retained answer/);
  expect(next.calls).toEqual([]);
  expect(await sql`SELECT 1 FROM conditions.provider_account WHERE key LIKE 'poll %'`).toHaveLength(
    1,
  );
  expect(
    await sql`SELECT 1 FROM conditions.source_poll_attempt WHERE network_validated`,
  ).toHaveLength(0);
});

it("IRVE waits for its missing base on heavy, keeps live status on return, and respects a live interval change", async () => {
  await syncSources(sql, [irve]);
  await ensureObservationPartitions(sql, {
    now: new Date(start),
    classes: retentionClasses(productionRegistry()),
  });
  const primary = await worker(irve, "primary");
  expect((await primary.tick(0)).error).toBeUndefined();
  expect(primary.calls).toEqual(["main", "status", "tariffs"]);
  const parked = primary.job.retire("delegated");
  const heavy = await worker(irve, "heavy");
  expect((await heavy.tick(600)).error).toMatch(/main: no retained answer/);
  expect(heavy.calls).toEqual([]);
  heavy.job.stop();
  const back = await worker(irve, "primary", parked);
  expect((await back.tick(1200)).error).toBeUndefined();
  expect(back.calls).toEqual(["status"]);
  const changed = permitAcquisition(
    withSettings(irve, { ...DEFAULT_SETTINGS, cadence: { status: 1200 } }),
  );
  await approveFeed(sql, changed);
  back.job.adopt(changed);
  expect((await back.tick(1800)).notDue).toBe(true);
  expect((await back.tick(2400)).error).toBeUndefined();
  expect(back.calls).toEqual(["status", "status (conditional)"]);
  back.job.stop();
  const cold = await worker(changed, "heavy");
  await cold.tick(DAY);
  expect(cold.calls).toEqual(["main", "status", "tariffs"]);
}, 60_000);

it("MeteoAlarm can still read warnings without the optional shapes, but does not ask for them early", async () => {
  await syncSources(sql, [weather]);
  const primary = await worker(weather, "primary");
  expect((await primary.tick(0)).error).toBeUndefined();
  expect(primary.calls).toEqual(["alerts", "geocodes"]);
  primary.job.stop();
  const heavy = await worker(weather, "heavy");
  await heavy.tick(120);
  expect(heavy.calls).toEqual(["alerts"]);
  heavy.job.stop();
  const next = await worker(weather, "primary");
  await next.tick(30 * DAY);
  expect(next.calls).toEqual(["alerts", "geocodes"]);
}, 60_000);
