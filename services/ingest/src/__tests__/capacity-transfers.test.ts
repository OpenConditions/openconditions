import { type CatalogFeed, createFetchState } from "@openconditions/ingest-framework";
import { expect, it } from "vitest";
import { readAs, requestDigest, scheduleKey } from "../acquisition/execution.js";
import { beginTransfer, spentBy, transfersOf } from "../authority/spent.js";
import { observedRoles } from "../capacity/measured.js";
import { recurringCosts, transferPeaks } from "../capacity/recurring.js";
import type { TrialSample } from "../capacity/sizing.js";
import { qualifications } from "../capacity/telemetry.js";
import { slotOf } from "../domains.js";
import { DEFAULT_SETTINGS, withSettings } from "../instance/configuration.js";
import { fetchDataRoles } from "../pipeline/run-fetch.js";
import { createRoleState } from "../pipeline/run-types.js";
import { repoFeed } from "./helpers/catalog.js";
import { stubAuthority, stubPermit } from "./helpers/stub-authority.js";

const feed = repoFeed("fr-irve-charging");
const daily = withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { status: 86_400 } });
const bodies = { main: 100_000, status: 1000, tariffs: 10_000 };
const NOTHING = { commonBytes: 0, commonRequests: 0 };

// Run the real role fetches, retaining accepted answers across timer edits.
function worker(incompleteRole?: string) {
  const roles = createRoleState();
  const fetchState = createFetchState();
  return async (src: CatalogFeed, sizes: Record<string, number>, prior?: TrialSample) => {
    const spent = spentBy(stubPermit(src.id));
    const attemptAt = "2026-10-06T03:00:00Z";
    const result = await fetchDataRoles({
      src,
      spent,
      slot: slotOf(src),
      deps: {
        authority: stubAuthority(),
        sql: {} as never,
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        now: () => attemptAt,
        roles,
        fetchState,
        fetch: async (input, init) => {
          const [name] = Object.entries(src.endpoints).find(([, e]) => e.url === String(input))!;
          const bytes = sizes[name]!;
          spent.requests++;
          spent.receivedBytes += bytes;
          if (!bytes) {
            expect(new Headers(init?.headers).get("If-None-Match")).toBe('"v1"');
            return new Response(null, { status: 304 });
          }
          const headers = new Headers({ etag: '"v1"' });
          if (incompleteRole === name)
            headers.set("link", '<https://example.org/next>; rel="next"');
          return new Response(Buffer.alloc(bytes, 120), { headers });
        },
      },
      importers: {} as never,
      reader: "fixture",
      credentials: {},
      due: Object.keys(sizes),
      attemptAt,
      start: Date.now(),
      httpDeadline: Date.now() + 120_000,
      facts: { fetchedAt: attemptAt, cadenceSec: src.cadenceSec },
      statusState: { sourceClockNetworkValidated: false },
      recordStatus: async () => {},
      failFetch: async (error) => {
        throw error;
      },
    });
    if (result.status === "fetched") result.acceptFetch("fixture");
    else expect(result.result.outcome).toBe("validated_unchanged");
    const transfer = prior?.requestDigest === requestDigest(src) ? prior : undefined;
    return {
      requestDigest: requestDigest(src),
      transfers: transferPeaks(src, transfersOf(spent), prior),
      coldBytes: transfer?.coldBytes ?? spent.receivedBytes,
      bytes: Math.max(transfer?.bytes ?? 0, spent.receivedBytes),
      growthBytes: 0,
      wal: 100,
      outputs: 1,
      cadenceSec: src.cadenceSec,
      durationMs: 100,
    };
  };
}

function costs(src: CatalogFeed, sample: TrialSample) {
  const { requests, downloads } = recurringCosts(
    src.cadenceSec,
    undefined,
    sample,
    scheduleKey(src),
  );
  return [requests?.high, downloads?.high];
}

it("reprices just status when all endpoints were daily, including after a conditional poll", async () => {
  const poll = worker();
  const cold = await poll(daily, bodies);
  expect(costs(daily, cold)).toEqual([3, 111_000]);
  expect(costs(feed, cold)).toEqual([146, 254_000]);
  const unchanged = await poll(feed, { status: 0 }, cold);
  expect(costs(feed, unchanged)).toEqual([146, 254_000]);
  expect(costs(feed, await poll(feed, { status: 2000 }, unchanged))).toEqual([146, 398_000]);
});

it("counts daily inputs once after slowing status, even on a full refresh", async () => {
  const poll = worker();
  const cold = await poll(feed, bodies);
  expect(costs(daily, cold)).toEqual([3, 111_000]);
  const next = await poll(daily, bodies, cold);
  expect(costs(daily, next)).toEqual([3, 111_000]);
  expect(costs(feed, next)).toEqual([146, 254_000]);
});

it("reprices the rolling range without treating full bodies as average 304 traffic", async () => {
  const poll = worker();
  const first = await poll(daily, bodies);
  const next = await poll(feed, { status: 0 });
  const window = {
    polls: 2,
    commonBytes: { low: 0, mean: 0, high: 0 },
    commonRequests: { low: 0, mean: 0, high: 0 },
    byRole: observedRoles([next.transfers.byRole, first.transfers.byRole], 2),
  };
  const costs = recurringCosts(feed.cadenceSec, window, first, scheduleKey(feed));
  expect(costs.downloads).toEqual({ low: 0, expected: 182_000, high: 254_000 });
  expect(costs.requests).toEqual({ low: 144, expected: 146, high: 146 });
  expect(recurringCosts(86_400, window, undefined, scheduleKey(daily)).downloads).toEqual({
    low: 0,
    expected: 110_500,
    high: 111_000,
  });
});

it("charges retries with their successful endpoint and failed work at every poll", () => {
  const spent = spentBy(stubPermit(feed.id));
  const complete = beginTransfer(spent, feed, "main");
  spent.requests += 2;
  spent.receivedBytes += 5000;
  complete();
  // This attempt stopped before finishing tariffs.
  beginTransfer(spent, feed, "tariffs");
  spent.requests++;
  spent.receivedBytes += 100;
  const { byRole, commonBytes, commonRequests } = transfersOf(spent);
  expect(commonBytes).toBe(100);
  expect(commonRequests).toBe(1);
  expect(byRole["main"]).toMatchObject({ requests: 2, bytes: 5000 });
});

it("reprices only the replacement status file through held daily inputs and later 304s", async () => {
  const poll = worker();
  const first = await poll(feed, bodies);
  const status = { ...feed.endpoints["status"]!, url: "https://example.org/irve-status" };
  const moved = { ...feed, endpoints: { ...feed.endpoints, status } };
  const replaced = await poll(moved, { status: 500 }, first);
  expect(costs(moved, replaced)).toEqual([146, 182_000]);
  const unchanged = await poll(moved, { main: 0, status: 0, tariffs: 0 }, replaced);
  expect(costs(moved, unchanged)).toEqual([146, 182_000]);
  const larger = await poll(moved, { main: 200_000, status: 0, tariffs: 0 }, unchanged);
  expect(costs(moved, larger)).toEqual([146, 282_000]);
});

it("discards the previous account's peaks in qualification and recent history", async () => {
  const first = await worker()(feed, bodies);
  const other = readAs(feed, { publisher: 2 });
  const next = await worker()(other, { main: 300, status: 50, tariffs: 100 }, first);
  expect(costs(other, next)).toEqual([146, 7600]);
  const window = {
    polls: 2,
    commonBytes: { low: 0, mean: 0, high: 0 },
    commonRequests: { low: 0, mean: 0, high: 0 },
    byRole: observedRoles([next.transfers.byRole, first.transfers.byRole], 2),
  };
  expect(recurringCosts(600, window, undefined, scheduleKey(other)).downloads?.high).toBe(7600);
  // Admission sees the new reading before the poll closing it joins the window.
  const history = { ...window, byRole: observedRoles([first.transfers.byRole], 1) };
  expect(recurringCosts(600, history, next, scheduleKey(other)).downloads?.high).toBe(7600);
});

it("keeps an incomplete daily answer on the poll interval, even when the HTTP response succeeded", async () => {
  const reading = await worker("main")(feed, { main: 100, status: 30, tariffs: 200 });
  expect(costs(feed, reading)).toEqual([289, 18_920]);
});

it("keeps the transfers of an unchanged feed when a trial in between measured nothing, and after expiry", async () => {
  const poll = worker();
  const cold = await poll(feed, bodies);
  const stored = async (state: string, sample: unknown, prior_sample: unknown) =>
    (
      await qualifications(
        (async () => [{ source_id: feed.id, state, sample, prior_sample }]) as never,
        [feed.id],
      )
    ).get(feed.id)!;
  for (const held of [await stored("failed", null, cold), await stored("failed", cold, null)]) {
    // Neither qualifies anything. Only what the same requests transferred still counts.
    expect(held.sample).toBeUndefined();
    const transfers = transferPeaks(feed, { ...NOTHING, byRole: {} }, held.evidence);
    expect(costs(feed, { ...cold, transfers })).toEqual([146, 254_000]);
    const other = readAs(feed, { publisher: 2 });
    expect(transferPeaks(other, { ...NOTHING, byRole: {} }, held.evidence).byRole).toEqual({});
  }
  const qualified = await stored("qualified", cold, null);
  expect(qualified.sample).toEqual(cold);
  expect(qualified.evidence).toBeUndefined();
  expect((await stored("failed", null, null)).evidence).toBeUndefined();
});

it("counts the files a failed first trial fetched once another reader decodes them from memory", async () => {
  const failed = await worker()(feed, bodies);
  const status = { status: failed.transfers.byRole["status"]! };
  const recent = observedRoles([failed.transfers.byRole], 1);
  const current = { ...NOTHING, byRole: status };
  const transfers = transferPeaks(feed, current, undefined, recent);
  expect(costs(feed, { ...failed, transfers })).toEqual([146, 254_000]);
  const other = readAs(feed, { publisher: 2 });
  expect(transferPeaks(other, { ...NOTHING, byRole: {} }, undefined, recent).byRole).toEqual({});
});
