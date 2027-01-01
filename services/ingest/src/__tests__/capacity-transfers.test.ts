import { type CatalogFeed, createFetchState } from "@openconditions/ingest-framework";
import { expect, it } from "vitest";
import { requestDigest, scheduleKey } from "../acquisition/execution.js";
import { beginTransfer, spentBy, transfersOf } from "../authority/spent.js";
import { observedRoles } from "../capacity/measured.js";
import { recurringCosts, transferPeaks } from "../capacity/recurring.js";
import type { TrialSample } from "../capacity/sizing.js";
import { slotOf } from "../domains.js";
import { DEFAULT_SETTINGS, withSettings } from "../instance/configuration.js";
import { fetchDataRoles } from "../pipeline/run-fetch.js";
import { createRoleState } from "../pipeline/run-types.js";
import { repoFeed } from "./helpers/catalog.js";
import { stubAuthority, stubPermit } from "./helpers/stub-authority.js";

const feed = repoFeed("fr-irve-charging");
const daily = withSettings(feed, { ...DEFAULT_SETTINGS, cadence: { status: 86_400 } });
const bodies = { main: 100_000, status: 1000, tariffs: 10_000 };

// Run the real role fetches, retaining accepted answers across timer edits.
function worker() {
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
          return new Response(Buffer.alloc(bytes, 120), { headers: { etag: '"v1"' } });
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
    return {
      requestDigest: requestDigest(src),
      transfers: transferPeaks(transfersOf(spent), prior?.transfers),
      coldBytes: prior?.coldBytes ?? spent.receivedBytes,
      bytes: Math.max(prior?.bytes ?? 0, spent.receivedBytes),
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
  const complete = beginTransfer(spent, "main", 86_400);
  spent.requests += 2;
  spent.receivedBytes += 5000;
  complete();
  // This attempt stopped before finishing tariffs.
  beginTransfer(spent, "tariffs", 86_400);
  spent.requests++;
  spent.receivedBytes += 100;
  const { byRole, commonBytes, commonRequests } = transfersOf(spent);
  expect(commonBytes).toBe(100);
  expect(commonRequests).toBe(1);
  expect(byRole["main"]).toMatchObject({ requests: 2, bytes: 5000 });
});
