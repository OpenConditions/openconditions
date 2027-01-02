import type { CatalogFeed, LookupFn } from "@openconditions/ingest-framework";
import type postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import { StorageGuard } from "../capacity/guard.js";
import { createRoleState, runSource } from "../pipeline/run.js";
import { repoFeed, testFeed } from "./helpers/catalog.js";
import { stubAuthority } from "./helpers/stub-authority.js";

vi.mock("../authority/work.js", async (original) =>
  (await import("./helpers/stub-authority.js")).admittingAll(await original()),
);
vi.mock("../authority/permit.js", async (original) =>
  (await import("./helpers/stub-authority.js")).guardingNothing(await original()),
);
vi.mock("../authority/dispatch.js", async () =>
  (await import("./helpers/stub-authority.js")).sendingAll(),
);
vi.mock("../pipeline/source-status.js", async (original) => ({
  ...(await original<typeof import("../pipeline/source-status.js")>()),
  recordAttempt: vi.fn(async (work: { closed: boolean }) => {
    work.closed = true;
  }),
}));

/**
 * A sql double whose transaction opener throws if the pipeline ever reaches
 * the publication. Every statement answers with one row.
 */
const noSwapSql = Object.assign(
  ((..._args: unknown[]) => Promise.resolve([{ id: "1", ended: [] }])) as unknown as Record<
    string,
    unknown
  >,
  {
    unsafe: () => "",
    begin: vi.fn(async () => {
      throw new Error("the publication opened a transaction for a blocked feed");
    }),
  },
) as unknown as postgres.Sql;

function blockedFeed(url: string): CatalogFeed {
  return testFeed({
    id: "blocked",
    format: "autobahn",
    homepage: "https://blocked.example",
    endpoints: { main: { url, cadenceSec: 300 } },
  });
}

describe("runSource egress guard", () => {
  it("blocks a feed pointing at the metadata IP and preserves last-good (no publication)", async () => {
    const upstream = vi.fn(async () => new Response("secret", { status: 200 }));
    const res = await runSource(blockedFeed("http://169.254.169.254/latest/meta-data"), {
      authority: stubAuthority(),
      sql: noSwapSql,
      fetch: upstream,
      now: () => new Date().toISOString(),
      openlrClient: null,
    });
    expect(res.count).toBe(0);
    expect(res.error).toMatch(/internal\/private/);
    expect(upstream).not.toHaveBeenCalled();
    expect(noSwapSql.begin).not.toHaveBeenCalled();
  });

  it("uses an injected lookup instead of performing a real DNS resolution", async () => {
    const seenHosts: string[] = [];
    const fakeLookup = (async (hostname: string) => {
      seenHosts.push(hostname);
      return [{ address: "93.184.216.34", family: 4 }];
    }) as unknown as LookupFn;

    const upstream = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;

    // A hostname under the RFC 2606 reserved .invalid TLD never resolves via
    // real DNS — if resolvePublicIps ever fell through to the real resolver
    // here it would throw, and runSource would swallow it into count:0 without
    // seenHosts ever being populated by our fake.
    await runSource(blockedFeed("https://feed.this-host-does-not-exist.invalid/feed.json"), {
      authority: stubAuthority(),
      sql: noSwapSql,
      fetch: upstream,
      now: () => new Date().toISOString(),
      openlrClient: null,
      lookup: fakeLookup,
    }).catch(() => {
      // Parsing an unrelated fixture may throw after the fetch — irrelevant
      // here, we only assert the injected lookup was actually consulted.
    });

    expect(seenHosts).toContain("feed.this-host-does-not-exist.invalid");
  });
});

it("waits for DWD station lists before reserving room, including a list too old to join", async () => {
  const dwd = repoFeed("de-dwd-cdc-weather");
  const roles = createRoleState();
  const then = Date.parse("2026-11-07T22:00:00Z");
  roles.lastFetchedAt["tu_stations"] = then;
  const now = () => new Date(then + 3600_000).toISOString();
  const storage = new StorageGuard(async () => ({}));
  const upstream = vi.fn(async () => new Response(null, { status: 404 }));
  for (const expired of [false, true]) {
    if (expired) roles.payloads["tu_stations"] = [{ data: Buffer.of(1), bytes: 1, gzipped: false }];
    const src = {
      ...dwd,
      endpoints: {
        ...dwd.endpoints,
        tu_stations: { ...dwd.endpoints["tu_stations"]!, maxPayloadAgeSec: 1800 },
      },
    };
    expect(
      await runSource(src, {
        authority: stubAuthority("heavy"),
        sql: noSwapSql,
        now,
        fetch: upstream,
        roles,
        scheduled: true,
        storage,
      }),
    ).toMatchObject({
      outcome: "held",
      error: expect.stringMatching(/tu_stations: no retained answer/),
    });
  }
  expect(upstream).not.toHaveBeenCalled();
});
