import { readFileSync } from "node:fs";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { openAttempt } from "../../__tests__/helpers/authority.js";
import { repoFeed } from "../../__tests__/helpers/catalog.js";
import { testImporters } from "../../__tests__/helpers/importers.js";
import { JMA_ROOT, jmaPoll, jmaPort, jmaRead } from "../../__tests__/helpers/jma.js";
import { type WorkPermit, WorkSuperseded } from "../../authority/permit.js";
import { acquire } from "../../importers/plan.js";
import type { ImporterRunner } from "../../importers/runner.js";
import { confirmedIndexes, JMA_DAILY_BYTES } from "../jma-answers.js";
import { jmaDownloadStore } from "../jma-download-store.js";

let db: TestDatabase;
let permit: WorkPermit;
const importers = testImporters();
beforeAll(async () => {
  db = await createTestDatabase();
  permit = await openAttempt(db.sql, "jp-jma-quakes");
});
beforeEach(async () => {
  await db.sql`TRUNCATE conditions.jma_download, conditions.jma_budget`;
});
afterAll(async () => {
  await importers.close();
  await db?.close();
});

const message = "20261106104333_0_VXSE52_010000";
const body = readFileSync(
  new URL(
    "../../../../../packages/hazards/src/__tests__/fixtures/jma/33_12_01_240613_VXSE52.xml",
    import.meta.url,
  ),
);
const at = Date.parse("2026-11-07T01:00:00Z");
const atom = (entry = "") =>
  `<feed xmlns="http://www.w3.org/2005/Atom"><updated>2026-11-07T01:00:00Z</updated>${entry}</feed>`;
const port = (
  egress: string,
  fetch: typeof globalThis.fetch,
  now = () => at,
  store = jmaDownloadStore(db.sql, permit),
) => jmaPort({ store, egress, fetch, now, signal: AbortSignal.timeout(10_000) });
const budget = async (egress: string) => {
  const [row] = await db.sql<{ used: string; reserved: string }[]>`
    SELECT used, reserved FROM conditions.jma_budget WHERE egress = ${egress}`;
  return { used: Number(row?.used), reserved: Number(row?.reserved) };
};
const keptUrls = async () =>
  (await db.sql<{ url: string }[]>`SELECT url FROM conditions.jma_download ORDER BY url`).map(
    (r) => r.url,
  );

test("a report is downloaded once, whichever poll asks for it", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(body));
  expect(await jmaRead(port("once", fetch), "report", message)).toEqual(body);
  expect(await jmaRead(port("once", fetch), "report", message)).toEqual(body);
  expect(fetch).toHaveBeenCalledOnce();
  expect(await budget("once")).toEqual({ used: body.length, reserved: 0 });
  const [row] = await db.sql`SELECT source_id FROM conditions.jma_download`;
  expect(row).toEqual({ source_id: "jp-jma-quakes" });
});

test("a download whose poll lost its approval is not kept, and what it cost still counts", async () => {
  const lost = await openAttempt(db.sql, "jp-jma-alerts");
  const fetch: typeof globalThis.fetch = async () => {
    await db.sql`UPDATE conditions.source_approval SET epoch = epoch + 1 WHERE source_id = 'jp-jma-alerts'`;
    return new Response(body);
  };
  const store = jmaDownloadStore(db.sql, lost);
  await expect(jmaRead(port("lost", fetch, undefined, store), "report", message)).rejects.toThrow(
    WorkSuperseded,
  );
  expect(await keptUrls()).toEqual([]);
  expect((await budget("lost")).used).toBe(body.length);
});

test("both products share an atomic budget; reservations are not reported as bytes", async () => {
  const stores = [0, 1].map(() => jmaDownloadStore(db.sql, permit));
  await stores[0]!.reserve("shared", at, JMA_DAILY_BYTES - 10);
  const results = await Promise.allSettled(stores.map((store) => store.reserve("shared", at, 10)));
  await Promise.all(stores.map((store) => store.release()));
  expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(await budget("shared")).toEqual({ used: 0, reserved: JMA_DAILY_BYTES });
});

test("the budget is of the database's day, and a clock that is set back finds it spent", async () => {
  const store = jmaDownloadStore(db.sql, permit);
  const today = await store.reserve("stepped", at, JMA_DAILY_BYTES);
  const [now] = await db.sql<{ day: string }[]>`
    SELECT (clock_timestamp() AT TIME ZONE 'UTC')::date::text AS day`;
  expect(today).toBe(now?.day);
  // The clock ran ahead by years for a while, and every day it showed left a receipt.
  await db.sql`
    INSERT INTO conditions.jma_budget (egress, day, used)
    SELECT 'stepped', (clock_timestamp() AT TIME ZONE 'UTC')::date + 1000 + n, 1
      FROM generate_series(1, 3) AS n`;
  await expect(store.reserve("stepped", at, 1)).rejects.toThrow("daily budget unavailable");
  await store.release();
});

test("an exhausted budget sends nothing", async () => {
  const store = jmaDownloadStore(db.sql, permit);
  await store.reserve("spent", at, JMA_DAILY_BYTES - 7_999_999);
  await store.release();
  const fetch = vi.fn<typeof globalThis.fetch>();
  await expect(jmaRead(port("spent", fetch), "report", message)).rejects.toThrow(
    "daily budget unavailable",
  );
  expect(fetch).not.toHaveBeenCalled();
});

test("an index keeps its validators, and the long one its hourly cadence", async () => {
  let now = at;
  const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) =>
    new Headers(init?.headers).get("if-none-match") === '"jma"'
      ? new Response(null, { status: 304 })
      : new Response(atom(), { headers: { etag: '"jma"' } }),
  );
  const read = () =>
    jmaRead(
      port("conditional", fetch, () => now),
      "index",
      "extra_l",
    );
  await read();
  now += 60_000;
  await read();
  expect(fetch).toHaveBeenCalledTimes(1);
  now += 3_600_000;
  expect((await read()).toString()).toBe(atom());
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("follows no redirect", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(
    async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } }),
  );
  await expect(jmaRead(port("hostile", fetch), "index", "eqvol")).rejects.toThrow();
  expect(fetch).toHaveBeenCalledOnce();
});

test("an uncertain failure keeps its reservation apart from received bytes", async () => {
  const fetch: typeof globalThis.fetch = async () => {
    throw new Error("connection lost");
  };
  await expect(jmaRead(port("uncertain", fetch), "index", "extra")).rejects.toThrow(
    "connection lost",
  );
  expect(await budget("uncertain")).toEqual({ used: 0, reserved: 8_000_000 });
});

test("a retry pays again, and only received bytes on success", async () => {
  let calls = 0;
  const fetch: typeof globalThis.fetch = async () => {
    if (++calls === 1) throw new TypeError("network unavailable");
    return new Response(body);
  };
  await jmaRead(port("retry", fetch), "report", message);
  expect(calls).toBe(2);
  expect(await budget("retry")).toEqual({ used: body.length, reserved: 8_000_000 });
});

test("an answer past its ceiling is refused and its reservation stays", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(
    async () => new Response(Buffer.alloc(8_000_001, 32)),
  );
  await expect(jmaRead(port("ceiling", fetch), "report", message)).rejects.toThrow();
  expect(fetch).toHaveBeenCalledOnce();
  expect(await budget("ceiling")).toEqual({ used: 0, reserved: 8_000_000 });
  expect(await keptUrls()).toEqual([]);
});

test("a full store refuses a new body, and retention frees only expired ones", async () => {
  await db.sql`INSERT INTO conditions.jma_download (url, source_id, value)
    SELECT 'capacity-' || n, 'jp-jma-quakes', jsonb_build_object('body', '', 'checkedAt', ${at}::bigint)
      FROM generate_series(1, 25000) n`;
  const fetch: typeof globalThis.fetch = async () => new Response(body);
  await expect(jmaRead(port("full", fetch), "report", message)).rejects.toThrow("ceiling");
  await db.sql`UPDATE conditions.jma_download SET value = jsonb_set(value, '{checkedAt}', '0')
                WHERE url = 'capacity-1'`;
  // The reservation clears what has expired first.
  expect(await jmaRead(port("full", fetch), "report", message)).toEqual(body);
  expect(await db.sql`SELECT 1 FROM conditions.jma_download WHERE url = 'capacity-1'`).toEqual([]);
});

test("what is only kept neither validates the network nor changes when a report was acquired", async () => {
  let now = at;
  const report = `${JMA_ROOT}data/${message}.xml`;
  const fetch: typeof globalThis.fetch = async (input) =>
    new Response(
      String(input) === report
        ? body
        : atom(`<entry><id>${report}</id><link href="${report}"/></entry>`),
    );
  const poll = () =>
    jmaPoll(importers, {
      store: jmaDownloadStore(db.sql, permit),
      egress: "fresh",
      fetch,
      now: () => now,
      asOf: at,
    });
  const first = await poll();
  expect(confirmedIndexes(first.port)).toBe(true);
  expect(first.answers.map(({ fetchedAt }) => fetchedAt)).toEqual([
    "2026-11-07T01:00:00.000Z",
    "2026-11-07T01:00:00.000Z",
  ]);
  now += 1000;
  const kept = await poll();
  expect(confirmedIndexes(kept.port)).toBe(false);
  expect(kept.answers.map(({ fetchedAt }) => fetchedAt)).toEqual(
    first.answers.map(({ fetchedAt }) => fetchedAt),
  );
});

/** The session locks anybody holds in this database. */
const locksHeld = async () =>
  (
    await db.sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
  ).length;

test.each([1, 2])(
  "leaves no lock on a connection where %i unlocks in a row fail",
  async (times) => {
    const pool = postgres(db.url, { max: 1 });
    let failing = times;
    const flaky = new Proxy(pool, {
      get(target, key) {
        if (key !== "reserve") return Reflect.get(target, key);
        return async () =>
          new Proxy(await target.reserve(), {
            apply: (own, self, args: [readonly string[], ...unknown[]]) =>
              args[0].join("").includes("unlock") && failing-- > 0
                ? Promise.reject(new Error("canceling statement due to statement timeout"))
                : Reflect.apply(own, self, args),
          });
      },
    });
    try {
      const store = jmaDownloadStore(flaky, permit);
      for (const name of ["one", "two", "three"]) await store.hold(name);
      expect(await locksHeld()).toBe(3);
      await store.release().catch(() => {});
      await expect.poll(locksHeld).toBe(0);
      // The pool goes on with this connection, or with another one.
      expect(await pool`SELECT 1 AS one`).toEqual([{ one: 1 }]);
    } finally {
      await pool.end();
    }
  },
);

test("two polls that ask for the same reports in opposite order both get them", async () => {
  const names = [message, "20261106104334_0_VXSE52_010000"];
  const feed = repoFeed("jp-jma-quakes");
  let arrived = 0;
  const poll = (channel: string, order: readonly string[]) => {
    const steps = [
      { operations: [{ operation: "index", arguments: { channel } }] },
      {
        read: [{ receipt: 0, publishedAt: "2026-11-07T01:00:00Z" }],
        operations: order.map((name) => ({ operation: "report", arguments: { message: name } })),
      },
      { finish: true },
    ];
    const runner = {
      artifact: async (family: string) => ({
        family,
        digest: "0".repeat(64),
        slots: [{ slot: `hazards/${feed.format}`, plan: true }],
      }),
      run: async () => ({ done: { plan: steps.shift() }, artifacts: new Map() }),
    } as unknown as ImporterRunner;
    const own = port("opposite", async (input) => {
      if (String(input).includes("/feed/")) return new Response(atom(names.join(" ")));
      arrived++;
      // The other poll is at its first report too, unless it has to wait for this one.
      await vi.waitFor(() => expect(arrived).toBeGreaterThan(1), { timeout: 500 }).catch(() => {});
      return new Response(body);
    });
    return acquire(runner, { feed, facts: { fetchedAt: new Date(at).toISOString() }, port: own });
  };
  const both = await Promise.all([poll("eqvol", names), poll("eqvol_l", names.toReversed())]);
  expect(both.map(({ answers }) => answers.length)).toEqual([3, 3]);
  // Each was downloaded once, by whoever came first.
  expect(arrived).toBe(2);
  expect(await locksHeld()).toBe(0);
});

test("waits for another poll's document no longer than its own poll lasts", async () => {
  const [first, ended] = [jmaDownloadStore(db.sql, permit), new AbortController()];
  await first.hold("taken");
  const second = jmaDownloadStore(db.sql, permit, ended.signal);
  const waiting = second.hold("taken");
  setTimeout(() => ended.abort(new Error("the feed was paused")), 200);
  const before = performance.now();
  await expect(waiting).rejects.toThrow();
  expect(performance.now() - before).toBeLessThan(2_000);
  await second.release();
  await first.release();
  expect(await locksHeld()).toBe(0);
});

test("one connection is enough, two polls of one index ask once, and no lock is left", async () => {
  const single = await createTestDatabase({ pool: { max: 1 } });
  try {
    const own = await openAttempt(single.sql, "jp-jma-quakes");
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(atom()));
    const read = (channel: string) =>
      jmaRead(
        port("single", fetch, undefined, jmaDownloadStore(single.sql, own)),
        "index",
        channel,
      );
    const answers = await Promise.all([read("eqvol"), read("eqvol")]);
    expect(answers.map(String)).toEqual([atom(), atom()]);
    expect(fetch).toHaveBeenCalledOnce();
    fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(read("extra")).rejects.toThrow("JMA: HTTP 403");
    const [charge] = await single.sql`
      SELECT used::int, reserved::int FROM conditions.jma_budget WHERE egress = 'single'`;
    expect(charge).toEqual({ used: Buffer.byteLength(atom()), reserved: 8_000_000 });
    expect(
      await single.sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
    ).toHaveLength(0);
  } finally {
    await single.close();
  }
}, 30_000);
