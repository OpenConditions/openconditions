import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IngestRole } from "@openconditions/core/server";
import { createFetchState } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  requestRawPurges,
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
    conditions.source_poll_attempt, conditions.source_status, conditions.source_endpoint, conditions.source_approval,
    conditions.ingest_role_lease, conditions.raw_purge, conditions.source, conditions.feature, conditions.situation CASCADE`;
});
const volumes: string[] = [];
afterEach(async () => {
  for (const job of jobs.splice(0)) job.stop();
  for (const volume of volumes.splice(0)) await rm(volume, { recursive: true, force: true });
});
const newVolume = async () => {
  const volume = await mkdtemp(join(tmpdir(), "oc-restart-"));
  volumes.push(volume);
  return volume;
};
const partitions = () =>
  ensureObservationPartitions(sql, {
    now: new Date(start),
    classes: retentionClasses(productionRegistry()),
  });
/** What the source's status says last, as `/feeds/status` shows it. */
const said = async (feed: PermittedFeed) =>
  (
    await sql<{ last_error: string | null }[]>`
      SELECT last_error FROM conditions.source_status WHERE source = ${feed.id}`
  )[0]?.last_error;
/** What its last poll was held for, as a code. */
const heldFor = async (feed: PermittedFeed) =>
  (await sql`SELECT held_reason FROM conditions.source_status WHERE source = ${feed.id}`)[0]?.[
    "held_reason"
  ];
/** The situations a reader is shown on a map now, by the clock of the worker. */
const shownAt = async (seconds: number) =>
  sql`SELECT id FROM conditions.situation WHERE source_id = ${weather.id} AND geom IS NOT NULL
       AND tombstoned_at IS NULL AND expires_at > ${at(seconds)}`;
/** The process is gone, and nothing of it was given back or said. */
const crash = async (job: FeedJob) => {
  job.stop();
  await sql`UPDATE conditions.ingest_role_lease SET incarnation = incarnation + 1`;
};

/** A new process has neither validators nor answers unless it is given memory, or a volume with them. */
async function worker(
  feed: PermittedFeed,
  role: IngestRole,
  memory?: FeedMemory,
  fetchState = createFetchState(),
  volume?: string,
) {
  const calls: string[] = [];
  let now = at(0);
  let dying = false;
  let then: (() => Promise<void>) | undefined;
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
        // Nothing a dead process would have stored arrives. Its reservations did, before.
        const gone = new Proxy(sql, {
          get: (client, name) =>
            name === "begin"
              ? () => Promise.reject(new Error("the process is gone"))
              : Reflect.get(client, name),
        });
        poll.result = await runSource(src, dying ? { ...deps, sql: gone } : deps);
        await then?.();
        return poll.result;
      },
      ...(volume
        ? { keepsAnswers: true as const, env: { ...process.env, OPENCONDITIONS_RAW_DIR: volume } }
        : {}),
    },
    memory,
  );
  jobs.push(job);
  return {
    job,
    fetchState,
    calls,
    /**
     * One poll at that time. A process that `dies` stores nothing of it after its requests.
     * `before` happens between the poll and what the process keeps of it.
     */
    async tick(
      seconds: number,
      { dies = false, before }: { dies?: boolean; before?: () => Promise<void> } = {},
    ) {
      now = at(seconds);
      then = before;
      delete poll.result;
      dying = dies;
      await job.trigger();
      const result = poll.result as RunResult | undefined;
      if (!result) throw new Error("scheduled poll did not return");
      return result;
    },
  };
}

it("DriveBC keeps its interval while it runs, and its daily limit through any number of starts", async () => {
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
  for (const hours of [1, 23]) expect((await first.tick(hours * 3600)).notDue).toBe(true);
  expect(first.calls).toEqual(["main"]);
  first.job.stop();

  // A start without the answer asks again after an hour, as a new one would: no validator, a whole body.
  const next = await worker(await configured(), "primary");
  expect((await next.tick(3000)).notDue).toBe(true);
  expect((await next.tick(3600)).error).toBeUndefined();
  expect(next.calls).toEqual(["main"]);
  expect(next.fetchState.pacers.get(cameras.id)?.starts).toHaveLength(1);
  expect(
    await sql`SELECT 1 FROM conditions.dispatch_reservation WHERE source_id = ${cameras.id}
    AND clear_at - settled_at >= interval '60 seconds'`,
  ).toHaveLength(1);

  // The minute its pace leaves free is over by PostgreSQL's clock as well.
  await sql`UPDATE conditions.dispatch_reservation SET
    reserved_at = reserved_at - interval '1 hour', settled_at = settled_at - interval '1 hour',
    clear_at = clear_at - interval '1 hour'`;

  // Its publisher allows two a day. However often it starts, nothing more is asked today.
  const spent = () =>
    sql`SELECT requests FROM conditions.provider_account WHERE key = ${`daily source ${cameras.id}`}`;
  expect(await spent()).toMatchObject([{ requests: 2 }]);
  for (const hours of [2, 3, 4, 5]) {
    const again = await worker(await configured(), "primary");
    expect((await again.tick(hours * 3600 + 60)).notDue).toBe(true);
    expect(again.calls).toEqual([]);
    await crash(again.job);
  }
  expect(await spent()).toMatchObject([{ requests: 2 }]);
  await sql`UPDATE conditions.provider_account SET opened_at = opened_at - interval '1 day'
             WHERE key = ${`daily source ${cameras.id}`}`;
  const tomorrow = await worker(await configured(), "primary");
  expect((await tomorrow.tick(6 * 3600)).error).toBeUndefined();
  expect(tomorrow.calls).toEqual(["main"]);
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
  await cold.tick(1080);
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

it("a death at the first reservation delays just that role, and only until the next tick", async () => {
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
  expect((await next.tick(300)).error).toBe(
    `main: no retained answer available until the next permitted poll, from ${at(600)}`,
  );
  expect(await heldFor(irve)).toBe("interval");
  expect(next.calls).toEqual([]);
  expect(
    await sql`SELECT role FROM conditions.source_endpoint WHERE requested_at IS NOT NULL`,
  ).toHaveLength(1);
  expect(
    await sql`SELECT 1 FROM conditions.source_poll_attempt WHERE network_validated`,
  ).toHaveLength(0);
  await partitions();
  expect((await next.tick(600)).error).toBeUndefined();
  expect(next.calls).toEqual(["main", "status", "tariffs"]);
  expect(await heldFor(irve)).toBeNull();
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

it("MeteoAlarm asks for its lost shapes within a quarter of an hour, and says so until then", async () => {
  await syncSources(sql, [weather]);
  const primary = await worker(weather, "primary");
  expect((await primary.tick(0)).error).toBeUndefined();
  expect(primary.calls).toEqual(["alerts", "geocodes"]);
  const whole = (await shownAt(60)).length;
  expect(whole).toBeGreaterThan(0);
  await crash(primary.job);

  const next = await worker(weather, "primary");
  await next.tick(120);
  // Most warnings name their area by a code alone. Without its shape nobody can be shown one.
  expect(next.calls).toEqual(["alerts"]);
  expect((await shownAt(180)).length).toBeLessThan(whole);
  expect(await said(weather)).toContain(
    `geocodes: no retained answer available until the next permitted poll, from ${at(900)}`,
  );
  await next.tick(840);
  expect(next.calls).toEqual(["alerts", "alerts (conditional)"]);
  await next.tick(960);
  expect(next.calls.slice(2)).toEqual(["alerts (conditional)", "geocodes"]);
  expect((await shownAt(1020)).length).toBe(whole);
  expect(await said(weather)).toBeNull();
  // From here on it is a monthly file again.
  await next.tick(30 * DAY);
  expect(next.calls.slice(4)).toEqual(["alerts (conditional)"]);
  await next.tick(30 * DAY + 3600);
  expect(next.calls.slice(5)).toEqual(["alerts (conditional)", "geocodes (conditional)"]);
}, 60_000);

it.each([
  { feed: irve, fast: ["status"], slow: ["main", "tariffs"], everySec: 1200 },
  { feed: weather, fast: ["alerts"], slow: ["geocodes"], everySec: 900 },
])(
  "ten starts within an hour ask $feed.id for each slow file every $everySec seconds at the most",
  async ({ feed, fast, slow, everySec }) => {
    await syncSources(sql, [feed]);
    await partitions();
    const asked: string[] = [];
    const count = (role: string) => asked.filter((call) => call.startsWith(role)).length;
    for (let n = 0; n < 10; n++) {
      const started = await worker(feed, "primary");
      await started.tick(n * 360).catch(() => {});
      asked.push(...started.calls);
      await crash(started.job);
    }
    const most = Math.ceil(3600 / everySec);
    for (const role of slow) expect(count(role), role).toBe(most);
    // The live endpoint is asked no more often than ever, and not at all without its base.
    for (const role of fast) expect(count(role), role).toBe(feed === irve ? most : 10);

    const last = await worker(feed, "primary");
    expect((await last.tick(4200)).error).toBeUndefined();
    for (const role of slow) expect(last.calls).toContain(role);
  },
  60_000,
);

it.each([
  { feed: irve, slow: "main", most: 3 },
  { feed: weather, slow: "geocodes", most: 6 },
])(
  "ten starts that each die before $feed.id is accepted ask less and less often",
  async ({ feed, slow, most }) => {
    await syncSources(sql, [feed]);
    await partitions();
    let asked = 0;
    for (let n = 0; n < 10; n++) {
      const dying = await worker(feed, "primary");
      // It is gone before anything of the poll is stored: only its reservations stay.
      const tick = dying.tick(n * 360, { dies: true });
      await tick.catch(() => {});
      asked += dying.calls.filter((call) => call === slow).length;
      await crash(dying.job);
      await sql`UPDATE conditions.dispatch_reservation SET
        reserved_at = reserved_at - interval '1 hour', clear_at = clear_at - interval '1 hour'`;
    }
    expect(asked).toBeGreaterThan(1);
    expect(asked).toBeLessThanOrEqual(most);
    const [row] = await sql<{ failures: number }[]>`
      SELECT failures FROM conditions.source_endpoint WHERE role = ${slow}`;
    expect(row!.failures).toBe(asked);

    // The first process that lives has everything within the hour.
    const last = await worker(feed, "primary");
    expect((await last.tick(7200)).error).toBeUndefined();
    expect(last.calls).toContain(slow);
    expect(await sql`SELECT 1 FROM conditions.source_endpoint WHERE failures > 0`).toHaveLength(0);
  },
  60_000,
);

it("IRVE moves between workers within the hour, and comes back to what still stands", async () => {
  await syncSources(sql, [irve]);
  await partitions();
  const primary = await worker(irve, "primary");
  expect((await primary.tick(0)).error).toBeUndefined();
  const parked = primary.job.retire("delegated");

  const heavy = await worker(irve, "heavy");
  const { error } = await heavy.tick(600);
  expect(error).toContain(`from ${at(1200)}`);
  expect(await said(irve)).toBe(error);
  expect(heavy.calls).toEqual([]);
  // Sites and prices stay with readers meanwhile. Only the live states wait for the register.
  expect(
    await sql`SELECT 1 FROM conditions.feature WHERE source_id = ${irve.id} AND tombstoned_at IS NULL`,
  ).toHaveLength(5);
  // They stand for 40 minutes, and it is back after 20.
  expect((await heavy.tick(1200)).error).toBeUndefined();
  expect(heavy.calls).toEqual(["main", "status", "tariffs"]);
  heavy.job.stop();

  // Its own copy is older than the one the other worker was answered since: it is not used.
  const back = await worker(irve, "primary", parked, primary.fetchState);
  expect((await back.tick(1800)).error).toContain(`from ${at(2400)}`);
  expect(back.calls).toEqual([]);
  expect((await back.tick(2400)).error).toBeUndefined();
  expect(back.calls).toEqual(["main", "status", "tariffs"]);
}, 60_000);

it("IRVE goes on from its volume after a start, with validators and without another download", async () => {
  await syncSources(sql, [irve]);
  await partitions();
  const volume = await newVolume();
  const onVolume = (role: IngestRole = "primary") =>
    worker(irve, role, undefined, createFetchState(), volume);
  const first = await onVolume();
  expect((await first.tick(0)).error).toBeUndefined();
  await crash(first.job);

  const next = await onVolume();
  expect(await next.tick(600)).toMatchObject({ outcome: "changed" });
  expect(next.calls).toEqual(["status"]);
  expect((await next.tick(DAY)).error).toBeUndefined();
  expect(next.calls.slice(1)).toEqual([
    "main (conditional)",
    "status (conditional)",
    "tariffs (conditional)",
  ]);
  await crash(next.job);

  // A database that was put back may lack what the volume has. Its answers are not relied on.
  await sql`INSERT INTO conditions.instance_recovery
      (origin, exported_at, exported_revision, restored_at, resumed_at)
    VALUES ('database', now(), 0, now() + interval '1 minute', now() + interval '2 minutes')`;
  const restored = await onVolume();
  expect((await restored.tick(DAY + 600)).error).toContain(`from ${at(DAY + 1200)}`);
  expect(restored.calls).toEqual([]);
  await sql`DELETE FROM conditions.instance_recovery`;
  await rm(join(volume, "acquisition"), { recursive: true });
  const lost = await onVolume();
  expect((await lost.tick(DAY + 3600)).error).toBeUndefined();
  expect(lost.calls).toEqual(["main", "status", "tariffs"]);
}, 60_000);

/** Nothing of the source may be kept: what was downloaded before is to go. */
const forbidsFiles = (feed: PermittedFeed) =>
  sql.begin(async (tx) => {
    await tx`UPDATE conditions.source SET raw_retention = 'none' WHERE id = ${feed.id}`;
    await requestRawPurges(tx, [feed.id]);
  });
const allowsFiles = (feed: PermittedFeed) =>
  sql`UPDATE conditions.source SET raw_retention = 'default' WHERE id = ${feed.id}`;
const keptIn = (volume: string) => readdir(join(volume, "acquisition")).catch(() => []);

it("IRVE writes no answer beside an erasure it cannot place it before or after", async () => {
  await syncSources(sql, [irve]);
  await partitions();
  const volume = await newVolume();
  const { job, tick, calls } = await worker(irve, "primary", undefined, createFetchState(), volume);
  // Nothing may be kept as it starts, so nobody tells it what was erased last.
  await forbidsFiles(irve);
  const first = await tick(0, {
    before: async () => {
      await forbidsFiles(irve);
      await allowsFiles(irve);
    },
  });
  expect(first.error).toBeUndefined();
  expect(await keptIn(volume)).toEqual([]);
  // What it was answered before is asked for again, and that may be kept.
  expect((await tick(3600)).error).toBeUndefined();
  expect(calls).toEqual(["main", "status", "tariffs", "main", "status (conditional)", "tariffs"]);
  expect(await keptIn(volume)).toHaveLength(1);
  job.stop();
}, 60_000);

it("IRVE goes on after a pause without what was erased meanwhile", async () => {
  await syncSources(sql, [irve]);
  await partitions();
  const volume = await newVolume();
  const first = await worker(irve, "primary", undefined, createFetchState(), volume);
  expect((await first.tick(0)).error).toBeUndefined();
  const memory = first.job.retire("paused");
  await forbidsFiles(irve);
  await allowsFiles(irve);
  const next = await worker(irve, "primary", memory, first.fetchState, volume);
  expect((await next.tick(3600)).error).toBeUndefined();
  expect(next.calls).toEqual(["main", "status (conditional)", "tariffs"]);
}, 60_000);

it("a feed of one daily file needs no second download after a start with its volume", async () => {
  const single = { ...cameras, requestLimits: undefined };
  await syncSources(sql, [single]);
  const volume = await newVolume();
  const onVolume = () => worker(single, "primary", undefined, createFetchState(), volume);
  const first = await onVolume();
  expect((await first.tick(0)).error).toBeUndefined();
  await crash(first.job);
  const next = await onVolume();
  for (const hours of [1, 12, 23]) expect((await next.tick(hours * 3600)).notDue).toBe(true);
  expect((await next.tick(DAY)).error).toBeUndefined();
  // It kept when it was answered, not what: no body, so no validator either.
  expect(next.calls).toEqual(["main"]);
}, 60_000);
