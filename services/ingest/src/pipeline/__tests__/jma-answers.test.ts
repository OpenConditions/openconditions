import { readFileSync } from "node:fs";
import { afterAll, describe, expect, test, vi } from "vitest";
import { testImporters } from "../../__tests__/helpers/importers.js";
import { JMA_ROOT, jmaPoll, memoryStore } from "../../__tests__/helpers/jma.js";
import { acquisitionBudget } from "../acquisition-budget.js";
import { confirmedIndexes } from "../jma-answers.js";

const importers = testImporters();
afterAll(() => importers.close());
const now = Date.parse("2026-11-09T11:17:00Z");
const fixture = (name: string) =>
  readFileSync(
    new URL(
      `../../../../../packages/hazards/src/__tests__/fixtures/jma/${name}.xml`,
      import.meta.url,
    ),
    "utf8",
  );
const padded = (xml: string) =>
  xml.replace("</Body>", `<Text>${"x".repeat(240_000)}</Text></Body>`);
const url = (n: number, family = "VXSE52") =>
  `${JMA_ROOT}data/20261109010000_${n}_${family}_010000.xml`;
const index = (urls: readonly string[] = [], updated = "2026-11-09T11:01:10Z") =>
  `<feed xmlns="http://www.w3.org/2005/Atom"><updated>${updated}</updated>${urls
    .map((u) => `<entry><id>${u}</id><link href="${u}"/></entry>`)
    .join("")}</feed>`;

test("every request of a JMA poll passes its gate and its budget", async () => {
  const passed: string[] = [];
  const budget = acquisitionBudget({ requests: 1, bytes: 1_000_000, deadlineSec: 30 });
  try {
    const poll = jmaPoll(importers, {
      store: memoryStore(),
      fetch: async () =>
        new Response(index(), { headers: { date: new Date(now).toUTCString(), etag: '"a"' } }),
      now: () => now,
      work: {
        dispatch: async ({ host }) => {
          passed.push(host);
          return () => {};
        },
        metered: budget.metered,
      },
    });
    await expect(poll).rejects.toThrow("acquisition request budget exceeded");
    expect(passed).toEqual(["www.data.jma.go.jp", "www.data.jma.go.jp"]);
  } finally {
    budget.close();
  }
});

describe("the freshness of JMA's indexes", () => {
  function setup(response: () => Response) {
    const store = memoryStore();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
    let clock = now;
    return {
      kept: store.kept,
      fetch,
      poll: (asOf?: number) =>
        jmaPoll(importers, {
          store,
          fetch,
          now: () => clock,
          ...(asOf === undefined ? {} : { asOf }),
        }),
      advance: (ms: number) => {
        clock += ms;
        return clock;
      },
    };
  }

  test("a quiet publication accepts fresh transport, the cadence of what is kept and a conditional recovery", async () => {
    let conditional = false;
    const s = setup(() =>
      conditional
        ? new Response(null, {
            status: 304,
            headers: { date: new Date(now + 3_600_000).toUTCString() },
          })
        : new Response(index(), {
            headers: { date: new Date(now).toUTCString(), etag: '"quiet"' },
          }),
    );
    expect((await s.poll()).answers).toHaveLength(2);
    s.advance(1000);
    expect(confirmedIndexes((await s.poll(now)).port)).toBe(false);
    expect(s.fetch).toHaveBeenCalledTimes(2);
    conditional = true;
    s.advance(3_599_000);
    expect(confirmedIndexes((await s.poll(now)).port)).toBe(true);
    expect(s.fetch).toHaveBeenCalledTimes(4);
  });

  test.each<Record<string, string>>([
    { age: "601" },
    { date: new Date(now - 601_000).toUTCString() },
    { date: new Date(now + 61_000).toUTCString() },
    { age: "invalid" },
  ])(
    "stale or invalid transport metadata refuses the recent index, and no report is asked for: %j",
    async (headers) => {
      const s = setup(() => new Response(index([url(1)]), { headers }));
      await expect(s.poll(now)).rejects.toThrow("transport");
      expect(s.kept.size).toBe(0);
      expect(s.fetch).toHaveBeenCalledOnce();
    },
  );

  test("a future or a backward publication cannot replace an index, nor lead to a report", async () => {
    let updated = "2026-11-09T11:18:01Z";
    const s = setup(() => new Response(index([url(1)], updated)));
    await expect(s.poll(now)).rejects.toThrow("JMA: future index publication");
    expect(s.kept.size).toBe(0);
    const quiet = setup(() => new Response(index([], updated)));
    updated = "2026-11-09T11:01:10Z";
    await quiet.poll(now);
    const before = structuredClone([...quiet.kept]);
    updated = "2026-11-09T11:00:00Z";
    quiet.advance(60_000);
    await expect(quiet.poll(now)).rejects.toThrow("JMA: backward index publication");
    expect([...quiet.kept]).toEqual(before);
    expect(s.fetch).toHaveBeenCalledOnce();
  });

  test("a stale conditional answer cannot advance the kept validators or check time", async () => {
    let stale = false;
    const s = setup(() =>
      stale
        ? new Response(null, { status: 304, headers: { age: "601" } })
        : new Response(index(), { headers: { etag: '"quiet"' } }),
    );
    await s.poll(now);
    const before = structuredClone([...s.kept]);
    stale = true;
    s.advance(60_000);
    await expect(s.poll(now)).rejects.toThrow("transport");
    expect([...s.kept]).toEqual(before);
  });

  test("a check time of the future cannot pass for a validation", async () => {
    const s = setup(() => new Response(index()));
    s.kept.set(`${JMA_ROOT}feed/eqvol.xml`, {
      body: Buffer.from(index()).toString("base64"),
      checkedAt: now + 61_000,
      acquiredAt: now,
      publishedAt: "2026-11-09T11:01:10Z",
    });
    await expect(s.poll(now)).rejects.toThrow("transport check time");
    expect(s.fetch).not.toHaveBeenCalled();
  });
});

describe("the bounds of one JMA poll", () => {
  const report = padded(fixture("33_12_01_240613_VXSE52"));
  const urls = Array.from({ length: 40 }, (_, i) => url(i));
  const serve = (documents: ReadonlyMap<string, string>) =>
    vi.fn<typeof globalThis.fetch>(
      async (input) => new Response(documents.get(String(input)) ?? index()),
    );
  const kept = (body: string) => ({
    body: Buffer.from(body).toString("base64"),
    checkedAt: now,
    acquiredAt: now,
    publishedAt: "2026-11-09T11:01:10Z",
  });

  test("kept documents count like received ones: too many stop before the next is read", async () => {
    let reads = 0;
    const store = memoryStore({
      hold: async (asked) => {
        if (urls.includes(asked)) reads++;
        return kept(urls.includes(asked) ? report : index(urls));
      },
    });
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(jmaPoll(importers, { store, fetch, now: () => now, asOf: now })).rejects.toThrow(
      /byte budget/,
    );
    expect(reads).toBeLessThan(40);
    expect(fetch).not.toHaveBeenCalled();
  });

  test("received ones stop before the next reservation, and each one paid for is kept", async () => {
    let reservations = 0;
    const store = memoryStore({
      reserve: async () => {
        reservations++;
        return "2026-11-07";
      },
    });
    const fetch = serve(
      new Map([
        [`${JMA_ROOT}feed/eqvol.xml`, index(urls)],
        ...urls.map((u) => [u, report] as const),
      ]),
    );
    await expect(jmaPoll(importers, { store, fetch, now: () => now, asOf: now })).rejects.toThrow(
      /byte budget/,
    );
    expect(fetch.mock.calls.length).toBeLessThan(41);
    expect(reservations).toBe(fetch.mock.calls.length);
    expect(store.kept.size).toBe(reservations);
  });

  test("the warnings' two channels share one bound: the second index is not even looked up", async () => {
    const rain = padded(fixture("VPWW55_JPTF_170922"));
    const count = Math.ceil(8_000_000 / Buffer.byteLength(rain));
    const selected = Array.from({ length: count }, (_, i) => url(i, "VPWW55"));
    const looked: string[] = [];
    const store = memoryStore({
      hold: async (asked) => {
        looked.push(asked);
        return kept(selected.includes(asked) ? rain : index(selected));
      },
    });
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(
      jmaPoll(importers, { store, fetch, now: () => now, asOf: now, product: "alerts" }),
    ).rejects.toThrow(/byte budget/);
    expect(looked).toHaveLength(1 + count);
    expect(looked.some((u) => u.includes("eqvol"))).toBe(false);
  });

  test("a report that cannot be read is not kept, and the ones beside it are", async () => {
    const store = memoryStore();
    const fetch = serve(
      new Map([
        [`${JMA_ROOT}feed/eqvol.xml`, index(urls.slice(0, 3))],
        [url(0), report],
        [url(1), "<Report>"],
        [url(2), report],
      ]),
    );
    await expect(jmaPoll(importers, { store, fetch, now: () => now, asOf: now })).rejects.toThrow(
      "JMA: ",
    );
    expect([...store.kept.keys()]).toEqual([`${JMA_ROOT}feed/eqvol.xml`, url(0), url(2)]);
  });

  test("a cancelled poll lets go of what it holds and leaves the next one whole", async () => {
    const controller = new AbortController();
    const release = vi.fn(async () => {});
    let messages = 0;
    const store = memoryStore({
      release,
      hold: async (asked) => {
        if (urls.includes(asked) && ++messages === 2) {
          controller.abort(new Error("controlled cached cancellation"));
        }
        return kept(urls.includes(asked) ? report : index(urls.slice(0, 3)));
      },
    });
    const fetch = vi.fn<typeof globalThis.fetch>();
    const poll = (signal?: AbortSignal) =>
      jmaPoll(importers, {
        store,
        fetch,
        now: () => now,
        asOf: now,
        ...(signal ? { signal } : {}),
      });
    await expect(poll(controller.signal)).rejects.toThrow("controlled cached cancellation");
    expect(release).toHaveBeenCalled();
    expect((await poll()).answers).toHaveLength(4);
  });
});
